import assert from 'node:assert/strict'
import test from 'node:test'
import { install } from '../src/host/conv-replica.js'
import { fakeContext } from './fake-ctx.js'

test('a replaced legacy mirror log rebuilds replica state at the same sequence', async t => {
  const services = {
    'remote-agent:registry': { send() {} },
  }
  let receive
  services['remote-agent:bot-network'] = {
    onReliable(type, listener) {
      assert.equal(type, 'team/conv')
      receive = listener
      return () => { receive = undefined }
    },
  }
  const ctx = fakeContext({ services })
  ctx.sessions = { async flush() {} }
  const bot = {
    id: 'joined:node010:e10',
    name: 'Exec10',
    origin: 'joined',
    worker: { home: 'remote', nodeId: 'node010' },
    sessionId: 'mirror-session',
  }
  const session = {
    id: bot.sessionId,
    log: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
    ],
    get seq() { return this.log.length },
    snapshotEvents() { return this.log },
    append(type, data) {
      this.log.push({ type, data })
    },
  }
  const rt = {
    ctx,
    state: { bots: { [bot.id]: bot }, replicas: {} },
    botOf(id) { return this.state.bots[id] },
    async load() {},
    async resolveAgent() { return { session } },
    async save() {},
    warn() {},
  }
  install(rt)
  t.after(() => ctx.dispose())

  const send = (sid, seq, turn) => receive({
    from: 'node010',
    data: { bot: { id: bot.id, nodeId: 'node010' }, sid, seq, type: 'turn/start', data: { turn } },
  })
  await send('first-session', 1, 1)
  assert.equal(session.log.at(-1).data.turn, 2)

  session.log = [
    { type: 'turn/start', data: { turn: 40 } },
    { type: 'turn/end', data: { turn: 40 } },
    { type: 'turn/start', data: { turn: 50 } },
  ]
  await send('second-session', 1, 1)

  assert.deepEqual(
    session.log.filter(event => event.type === 'turn/start').map(event => event.data.turn),
    [40, 50, 51],
  )
})

test('incremental mirror frames do not rescan a long history', async t => {
  const services = {
    'remote-agent:registry': { send() {} },
  }
  let receive
  services['remote-agent:bot-network'] = {
    onReliable(type, listener) {
      assert.equal(type, 'team/conv')
      receive = listener
      return () => { receive = undefined }
    },
  }
  const ctx = fakeContext({ services })
  ctx.sessions = { async flush() {} }
  const bot = {
    id: 'joined:node010:e10',
    name: 'Exec10',
    origin: 'joined',
    worker: { home: 'remote', nodeId: 'node010' },
    sessionId: 'mirror-session',
  }
  let indexedReads = 0
  const events = new Proxy(
    Array.from({ length: 20_000 }, () => ({ type: 'user/message', data: {} })),
    {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) indexedReads += 1
        return Reflect.get(target, key, receiver)
      },
    },
  )
  const session = {
    id: bot.sessionId,
    log: events,
    get seq() { return this.log.length },
    snapshotEvents() { return this.log },
    append(type, data) {
      this.log.push({ type, data })
    },
  }
  const rt = {
    ctx,
    state: { bots: { [bot.id]: bot }, replicas: {} },
    botOf(id) { return this.state.bots[id] },
    async load() {},
    async resolveAgent() { return { session } },
    async save() {},
    warn() {},
  }
  install(rt)
  t.after(() => ctx.dispose())

  let seq = 0
  const send = async (type, data) => receive({
    from: 'node010',
    data: { bot: { id: bot.id, nodeId: 'node010' }, sid: 'long-session', seq: ++seq, type, data },
  })
  await send('turn/start', { turn: 1 })
  const readsAfterInitialSync = indexedReads
  for (let turn = 1; turn <= 24; turn += 1) {
    if (turn > 1) await send('turn/start', { turn })
    await send('user/message', { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Question ${turn}` }] })
    await send('step/start', { turn, step: 1 })
    await send('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `Answer ${turn}` }] } })
    await send('step/end', { turn, step: 1 })
    await send('turn/end', { turn, reason: { kind: 'completed' } })
  }

  assert.equal(seq, 144)
  assert.equal(session.seq, 20_144)
  assert.ok(indexedReads - readsAfterInitialSync < 500, `incremental frames read ${indexedReads - readsAfterInitialSync} history entries`)
})

test('failed or incomplete DSH history reads keep the cursor retryable and a reloaded Session rebuilds state', async t => {
  const services = {
    'remote-agent:registry': { send() {} },
  }
  let receive
  services['remote-agent:bot-network'] = {
    onReliable(type, listener) {
      assert.equal(type, 'team/conv')
      receive = listener
      return () => { receive = undefined }
    },
  }
  const ctx = fakeContext({ services })
  ctx.sessions = { async flush() {} }
  const bot = {
    id: 'joined:node010:e10',
    name: 'Exec10',
    origin: 'joined',
    worker: { home: 'remote', nodeId: 'node010' },
    sessionId: 'mirror-session',
  }
  const initialEvents = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const readCalls = []
  let failedReads = 2
  const makeSession = (id, events, guarded = false) => ({
    id,
    get seq() { return events.length },
    async readEvents(from, to) {
      readCalls.push([from, to])
      if (guarded && failedReads > 0) {
        failedReads -= 1
        if (failedReads === 1) throw new Error('temporary history read failure')
        return []
      }
      return events.slice(from, to)
    },
    append(type, data) {
      events.push({ type, data })
    },
  })
  let session = makeSession(bot.sessionId, initialEvents, true)
  const rt = {
    ctx,
    state: { bots: { [bot.id]: bot }, replicas: {} },
    botOf(id) { return this.state.bots[id] },
    async load() {},
    async resolveAgent() { return { session } },
    async save() {},
    warn() {},
  }
  install(rt)
  t.after(() => ctx.dispose())

  const send = (sid, seq, turn) => receive({
    from: 'node010',
    data: { bot: { id: bot.id, nodeId: 'node010' }, sid, seq, type: 'turn/start', data: { turn } },
  })
  await assert.rejects(send('retry-session', 1, 1), /temporary history read failure/)
  await assert.rejects(send('retry-session', 1, 1), /incomplete range/)
  await send('retry-session', 1, 1)
  assert.deepEqual(readCalls.slice(0, 3), [[0, 2], [0, 2], [0, 2]])
  assert.equal(session.seq, 3)

  const reloadedEvents = [
    { type: 'turn/start', data: { turn: 40 } },
    { type: 'turn/end', data: { turn: 40 } },
    { type: 'turn/start', data: { turn: 50 } },
  ]
  session = makeSession(bot.sessionId, reloadedEvents)
  await send('reloaded-session', 1, 1)

  assert.deepEqual(
    reloadedEvents.filter(event => event.type === 'turn/start').map(event => event.data.turn),
    [40, 50, 51],
  )
})
