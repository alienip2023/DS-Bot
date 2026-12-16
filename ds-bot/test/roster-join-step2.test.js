import test from 'node:test'
import assert from 'node:assert/strict'
import { shadowId } from '../src/host/roster-join.js'
import { handleJoinedTurn, createBotTurnReceiver } from '../src/host/joined-turn.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { createSendUser } from '../src/host/channel.js'
import { makeWorld } from './joined-world.js'

function shadowFor(nodeId, remoteBotId) {
  const id = shadowId(nodeId, remoteBotId)
  return {
    id,
    name: 'Alpha',
    origin: 'joined',
    worker: { home: 'remote', nodeId, remoteBotId, hostname: 'desk-1' },
  }
}

function registry() {
  const listeners = {}
  return {
    sent: [],
    send(nodeId, type, data) {
      this.sent.push({ nodeId, type, data })
      this.emit('botTurnResult', {
        nodeId,
        remoteBotId: data.remoteBotId,
        exchangeId: data.exchangeId,
        text: 'pong',
        ok: true,
      })
      return true
    },
    on(name, fn) { (listeners[name] ??= []).push(fn) },
    off(name, fn) { listeners[name] = (listeners[name] ?? []).filter((item) => item !== fn) },
    emit(name, payload) { for (const fn of [...(listeners[name] ?? [])]) fn(payload) },
  }
}

function controller(nodeId = 'node-a', remoteBotId = 'alpha') {
  const shadow = shadowFor(nodeId, remoteBotId)
  const local = { id: 'local', name: 'Local' }
  const bots = { [shadow.id]: shadow, [local.id]: local }
  const reg = registry()
  const dispatched = []
  const replies = []
  const rt = {
    ctx: { get(name) { return name === 'remote-agent:registry' ? reg : undefined } },
    state: { bots, exchanges: [] },
    botOf: (id) => bots[id],
    joinedTurnTimeoutMs: 50,
    tools: { dispatch: { execute(spec) { dispatched.push(spec); return { isError: false } } } },
    pickNode() { dispatched.push({ picked: true }) },
    async deliver(msg) { replies.push(msg); return msg.exchangeId },
  }
  rt.handleJoinedTurn = (msg) => handleJoinedTurn(rt, msg)
  return { rt, shadow, reg, dispatched, replies }
}

test('a joined shadow sends bot/turn and does not start an agent task', async () => {
  const { rt, shadow, reg, dispatched, replies } = controller()
  rt.ctx.on = () => {}
  const routedCalls = []
  rt.handleJoinedTurn = (msg) => {
    routedCalls.push(msg)
    return 'routed'
  }
  const receiveReply = rt.deliver
  rt.ledger = { importer() {}, records: () => [], append() {}, written: async () => {} }
  rt.chatOf = id => id
  installDelivery(rt)
  const routed = await rt.deliver({
    fromId: 'local',
    toId: shadow.id,
    text: 'go',
    role: 'request',
    exchangeId: 'ex-1',
  })
  rt.deliver = receiveReply
  assert.equal(routed, 'routed')
  assert.equal(routedCalls.length, 1)
  assert.equal(routedCalls[0].toId, shadow.id)
  assert.equal(routedCalls[0].role, 'request')
  assert.equal(routedCalls[0].exchangeId, 'ex-1')
  assert.deepEqual(dispatched, [])

  const result = await handleJoinedTurn(rt, {
    fromId: 'local',
    toId: shadow.id,
    text: 'go',
    role: 'request',
    exchangeId: 'ex-1',
  })
  assert.equal(result, 'ex-1')
  assert.equal(reg.sent.length, 1)
  assert.equal(reg.sent[0].type, 'bot/turn')
  assert.equal(reg.sent[0].nodeId, 'node-a')
  assert.deepEqual(reg.sent[0].data, {
    nodeId: 'node-a',
    remoteBotId: 'alpha',
    exchangeId: 'ex-1',
    text: 'go',
    senderBotId: 'local',
    senderName: 'Local',
  })
  assert.equal(reg.sent[0].data.mode, undefined)
  assert.deepEqual(dispatched, [])
  assert.equal(replies[0].role, 'reply')
  assert.equal(replies[0].toId, 'local')
  assert.equal(replies[0].replyTo, 'ex-1')
  assert.equal(replies[0].text, 'pong')
})

test('a missing remoteBotId is not rewritten into an agent task', async () => {
  const { rt, shadow, reg, dispatched } = controller()
  delete shadow.worker.remoteBotId
  const result = await handleJoinedTurn(rt, { fromId: 'local', toId: shadow.id, text: 'go', role: 'request' })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'joined shadow missing remoteBotId')
  assert.equal(reg.sent.length, 0)
  assert.deepEqual(dispatched, [])
})

test('a bot id that is not on the controller roster is not dispatched', async () => {
  const { rt, reg } = controller()
  const result = await handleJoinedTurn(rt, { fromId: 'local', toId: 'missing', text: 'go', role: 'request' })
  assert.equal(result.error, 'joined shadow cannot dispatch')
  assert.equal(reg.sent.length, 0)
})

test('delivery routes a joined request and still refuses when the handler is missing', async () => {
  const shadow = shadowFor('node-a', 'alpha')
  const calls = []
  const rt = {
    ctx: {},
    state: { bots: { [shadow.id]: shadow }, exchanges: [] },
    // v0.3.5 writes a pair's messages to the ledger before they go out.
    ledger: { importer() {}, records: () => [], append: async () => {}, written: async () => {} },
    botOf: (id) => (id === shadow.id ? shadow : undefined),
    handleRemoteTurn() { calls.push('remote') },
    handleJoinedTurn() { calls.push('joined'); return 'routed' },
    chatOf() { calls.push('chat') },
    hideBotUnusedTools() {},
  }
  installDelivery(rt)
  const routed = await rt.deliver({ fromId: 'local', toId: shadow.id, text: 'go', role: 'request' })
  assert.equal(routed, 'routed')
  const reply = await rt.deliver({ fromId: 'local', toId: shadow.id, text: 'back', role: 'reply' })
  assert.equal(reply.error, 'joined shadow cannot dispatch')
  delete rt.handleJoinedTurn
  const refused = await rt.deliver({ fromId: 'local', toId: shadow.id, text: 'go', role: 'request' })
  assert.equal(refused.error, 'joined shadow cannot dispatch')
  assert.deepEqual(calls, ['joined'])
})

test('a joined turn is in the book before it goes out', async () => {
  const shadow = shadowFor('node-a', 'alpha')
  // The sender is a real Bot: who wrote a pair's message decides which book keeps it.
  const sender = { id: 'local', name: 'Local', type: 'normal' }
  const events = []
  const records = []
  const book = `pair-${['local', shadow.id].sort().join('-')}`
  const rt = {
    ctx: {},
    state: { bots: { [shadow.id]: shadow, local: sender }, exchanges: [] },
    // v0.3.5 writes a pair's messages to the ledger before they go out.
    ledger: {
      importer() {},
      records: () => records,
      append: (name, record) => { events.push(`book:${name}`); if (record.event === undefined) records.push(record) },
      written: async () => { events.push('written') },
    },
    botOf: (id) => (id === shadow.id ? shadow : id === sender.id ? sender : undefined),
    handleJoinedTurn() { events.push('joined'); return 'routed' },
    chatOf() { return 'chat' },
    hideBotUnusedTools() {},
  }
  installDelivery(rt)
  assert.equal(await rt.deliver({ fromId: 'local', toId: shadow.id, text: 'go', role: 'request', exchangeId: 'ex-9' }), 'routed')
  // The record is written and flushed before the turn leaves this machine.
  // Then, once the node has it, the request is marked delivered (the pair's view shows it from then on).
  assert.deepEqual(events, [`book:${book}`, 'written', 'joined', `book:${book}`, 'written'])
  assert.equal(records.length, 1)
  assert.equal(records[0].id, 'ex-9')
  assert.equal(records[0].to, shadow.id)
  // A reply to a joined Bot is not dispatched, and books nothing new.
  const reply = await rt.deliver({ fromId: 'local', toId: shadow.id, text: 'back', role: 'reply' })
  assert.equal(reply.error, 'joined shadow cannot dispatch')
  assert.equal(records.length, 1)

  // Without the handler the turn is refused, and nothing more is booked.
  delete rt.handleJoinedTurn
  const refused = await rt.deliver({ fromId: 'local', toId: shadow.id, text: 'go', role: 'request' })
  assert.equal(refused.error, 'joined shadow cannot dispatch')
  assert.equal(records.length, 1)
})

test('the remote receiver only accepts a local non-worker bot and keeps the exchangeId', async () => {
  const sent = []
  const rt = {
    state: {
      bots: {
        alpha: { id: 'alpha', name: 'Alpha', type: 'normal' },
        worker: { id: 'worker', name: 'Worker', type: 'remote-worker' },
      },
    },
    chatOf: (id) => `chat:${id}`,
    // The turn is a user message in the Bot's own chat; the request id is the exchange id, and the
    // turn's end settles the waiter (turns.js, settleJoinForTurn).
    async sendUser({ sessionId, content, requestId }) {
      sent.push({ sessionId, text: content[0].text, requestId })
      rt.settleJoinedTurn(requestId, 'from-session')
      return { accepted: true }
    },
  }
  const accept = createBotTurnReceiver(rt, { timeoutMs: 30 })
  const ok = await accept({ nodeId: 'n', remoteBotId: 'alpha', exchangeId: 'e1', text: 'hi' })
  assert.equal(ok.ok, true)
  assert.equal(ok.exchangeId, 'e1')
  assert.equal(ok.text, 'from-session')
  assert.deepEqual(sent, [{ sessionId: 'chat:alpha', text: 'hi', requestId: 'e1' }])
  assert.equal((await accept({ nodeId: 'n', remoteBotId: 'worker', exchangeId: 'e2', text: 'hi' })).error, 'bot-not-on-roster')
  assert.equal((await accept({ nodeId: 'n', remoteBotId: 'missing', exchangeId: 'e3', text: 'hi' })).error, 'bot-not-on-roster')
  assert.equal(sent.length, 1, 'a worker or an unknown Bot is not sent anything')
})

test('a page send to a joined Bot whose bridge is down does not prompt a local session', async () => {
  const w = makeWorld({ sendResult: false, tracker: true })
  Object.assign(w.rt, {
    pastOwners: new Map(), chatOwners: new Map(), groupOwners: new Map(),
    roomOf: () => undefined, ensureCapabilities: async () => {},
  })
  const sendUser = createSendUser(w.rt, { ctx: w.rt.ctx })
  // The message cannot leave: the caller is told (W4: the page is a copy of the node Bot's chat, nothing is written there).
  await assert.rejects(sendUser({ sessionId: w.bot.sessionId, content: [{ type: 'text', text: 'hi' }], requestId: 'req-1' }), error => error?.code === 'E_OFFLINE')
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(w.originalCalls.length, 0, 'no local Session is prompted')
  assert.equal(w.sessionOf(w.bot.sessionId)?.log?.length ?? 0, 0, 'nothing is made up on the page')
})
