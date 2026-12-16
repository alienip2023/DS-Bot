// msg-s2: a second message to a joined Bot is accepted at once, queued, and starts only when the
// running turn ends. A turn that itself outlives the timeout is let go and frees the Bot.
// The page is a copy of the node Bot's chat (W4): the hub writes nothing on it here.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { makeWorld, textRequest, types } from './joined-world.js'
import { createSendUser } from '../src/host/channel.js'
import { handleJoinedTurn } from '../src/host/joined-turn.js'

const MIRROR = 'mirror-1'
// How the n-th bot/turn frame's message ended (its tracker entry).
const outcome = (w, index) => { const entry = w.rt.turnTracker.get(w.frames[index].payload.exchangeId); return [entry.status, entry.error] }
const sleep = ms => new Promise(r => setTimeout(r, ms))

describe('msg-s2: a second message queues behind the running joined turn', () => {
  it('wakes another Bot queue immediately when its known busy turn ends', async (t) => {
    const w = makeWorld({ otherBots: [{}] })
    t.after(() => { for (const dispose of w.disposers.toReversed()) dispose() })
    const other = w.bots[1]
    w.bot.worker.online = false
    await w.rt.joinedQueue.enqueue(w.bot.id, { requestId: 'offline', text: 'offline' })
    w.rt.replicaOpen = new Set([other.id])
    await w.rt.joinedQueue.enqueue(other.id, { requestId: 'busy', text: 'busy' })
    w.rt.replicaOpen.delete(other.id)
    w.rt.joinedQueue.flush(other.id)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(w.frames.length, 1)
    assert.equal(w.frames[0].payload.text, 'busy')
    w.reply(0)
  })

  it('starts the saved page queue as soon as a Bot-to-Bot mirror turn closes', async (t) => {
    const w = makeWorld()
    t.after(() => { for (const dispose of w.disposers.toReversed()) dispose() })
    const exchange = handleJoinedTurn(w.rt, {
      fromId: 'local', toId: w.bot.id, text: 'bot-to-bot work', exchangeId: 'mirror-queue-wakeup', timeoutMs: 60_000,
    })
    await new Promise(resolve => setImmediate(resolve))
    const queued = await w.rt.joinedQueue.enqueue(w.bot.id, { requestId: 'page-after-mirror', text: 'page next' })
    assert.equal(w.frames.filter(frame => frame.type === 'bot/turn').length, 1)

    w.reply(0)
    await exchange
    assert.equal(w.frames.filter(frame => frame.type === 'bot/turn').length, 2, 'mirror close wakes the durable queue without a poll')
    assert.equal(w.frames.filter(frame => frame.type === 'bot/turn')[1].payload.text, 'page next')
    w.reply(1)
    await queued.done
  })

  it('waits while offline and delivers the saved message after the node returns', async (t) => {
    const w = makeWorld()
    t.after(() => { for (const dispose of w.disposers.toReversed()) dispose() })
    w.bot.worker.online = false
    const botOf = w.rt.botOf
    let lookups = 0
    w.rt.botOf = id => { lookups += 1; return botOf(id) }
    await w.rt.joinedQueue.enqueue(w.bot.id, { requestId: 'offline', text: 'deliver after reconnect' })
    await sleep(750)
    assert.ok(lookups <= 4, 'offline queue does not scan every 250ms')
    assert.equal(w.frames.length, 0)
    w.bot.worker.online = true
    for (let i = 0; i < 300 && w.frames.length === 0; i += 1) await sleep(10)
    assert.equal(w.frames.length, 1)
    assert.equal(w.frames[0].payload.text, 'deliver after reconnect')
    w.reply(0)
    for (let i = 0; i < 100 && w.rt.joinedQueue.hasWork(w.bot.id); i += 1) await sleep(10)
    assert.equal(w.rt.joinedQueue.hasWork(w.bot.id), false)
  })

  it('backs off repeated offline sends and keeps the queued message cancellable', async (t) => {
    const w = makeWorld()
    t.after(() => { for (const dispose of w.disposers.toReversed()) dispose() })
    const registry = w.rt.ctx.get('remote-agent:registry')
    let attempts = 0
    registry.send = () => { attempts += 1; return false }
    await w.rt.joinedQueue.enqueue(w.bot.id, { requestId: 'offline', text: 'wait for node' })
    for (let i = 0; i < 50 && attempts < 1; i += 1) await sleep(10)
    assert.equal(attempts, 1)
    for (let i = 0; i < 300 && attempts < 2; i += 1) await sleep(10)
    assert.equal(attempts, 2)
    await sleep(2300)
    assert.equal(attempts, 2, 'the second failure waits longer before retrying')
    const [queued] = w.rt.joinedQueue.list(w.bot.id)
    assert.equal(queued.preview, 'wait for node')
    assert.deepEqual(await w.rt.joinedQueue.cancel(w.bot.id, queued.queueId), { cancelled: true, remaining: 0 })
  })

  it('does not send a stopped prompt after its exchange save finishes', async () => {
    const w = makeWorld()
    const sendUser = createSendUser(w.rt)
    await sendUser({ sessionId: w.bot.id, requestId: 'r1', content: 'first' })
    await sendUser({ sessionId: w.bot.id, requestId: 'r2', content: 'waiting' })
    let finishSave
    w.rt.save = async () => {
      if (finishSave === undefined) await new Promise(resolve => { finishSave = resolve })
    }
    w.reply(0)
    for (let i = 0; i < 50 && finishSave === undefined; i += 1) await sleep(10)
    assert.equal(typeof finishSave, 'function')
    await w.cancel()
    const stop = w.frames.find(frame => frame.type === 'bot/stop')
    w.emitter.emit('botStopResult', { requestId: stop.payload.requestId, nodeId: stop.nodeId, ok: true, stopped: true })
    finishSave()
    await w.idle()
    assert.deepEqual(w.frames.filter(frame => frame.type === 'bot/turn').map(frame => frame.payload.text), ['first'])
    for (const dispose of w.disposers.toReversed()) dispose()
  })

  it('recovers the shared Hub queue in order and honors a durable cancellation', async () => {
    const before = makeWorld()
    const sendUser = createSendUser(before.rt)
    await sendUser({ sessionId: before.bot.id, requestId: 'running', content: 'running' })
    await before.prompt(textRequest('desktop', 'desktop'))
    await sendUser({ sessionId: before.bot.id, requestId: 'api', content: 'api' })
    await before.prompt(textRequest('cancel this', 'cancel'))
    const queue = before.rt.joinedQueue
    const list = queue?.list(before.bot.id)
    assert.deepEqual(list?.map(row => row.preview), ['desktop', 'api', 'cancel this'])
    assert.deepEqual(await queue.cancel(before.bot.id, list[2].queueId), { cancelled: true, remaining: 2 })
    const saved = JSON.parse(JSON.stringify(before.rt.state.replicas))
    for (const dispose of before.disposers.toReversed()) dispose()
    const after = makeWorld({ replicas: saved })
    for (let i = 0; i < 30 && after.frames.length < 1; i++) await sleep(10)
    assert.deepEqual(after.frames.map(frame => frame.payload.text), ['desktop'])
    const exchangeId = after.frames[0].payload.exchangeId
    assert.deepEqual(await after.prompt(textRequest('desktop', 'desktop')), { accepted: true })
    after.reply(0)
    for (let i = 0; i < 30 && after.frames.length < 2; i++) await sleep(10)
    assert.deepEqual(after.frames.map(frame => frame.payload.text), ['desktop', 'api'])
    assert.notEqual(after.frames[1].payload.exchangeId, exchangeId)
    after.reply(1)
    await after.idle()
    for (const dispose of after.disposers.toReversed()) dispose()
  })

  it('is accepted within 5s, queued at once, and starts only after the first turn ends', async () => {
    const w = makeWorld({ tracker: true })
    const sendUser = createSendUser(w.rt)
    await sendUser({ sessionId: w.bot.id, content: [{ type: 'text', text: 'first' }], requestId: 'r1' })
    assert.equal(w.frames.length, 1)

    const t0 = Date.now()
    const ack = await sendUser({ sessionId: w.bot.id, content: [{ type: 'text', text: 'second' }], requestId: 'r2' })
    const accepted = Date.now() - t0
    assert.ok(accepted < 5000)
    assert.equal(ack.accepted, true)
    // The page is a copy of the node Bot's chat (W4): the second waits in the queue, nothing is written here.
    assert.equal(ack.queued, true)
    assert.deepEqual(w.rt.joinedQueue.list(w.bot.id).map(item => item.preview), ['second'])
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])

    await sleep(200)
    assert.equal(w.frames.length, 1, 'second must not run before the first turn ends')

    w.reply(0)
    for (let i = 0; i < 40 && w.frames.length < 2; i++) await sleep(25)
    assert.equal(w.frames.length, 2, 'second starts once the first ends')
    assert.equal(w.frames[1].payload.text, 'second')
    assert.equal(w.rt.joinedQueue.list(w.bot.id).length, 0, 'the queue is empty: the second is in flight now')
    assert.equal(w.rt.joinedInFlight.get(w.bot.id).requestId, 'r2')

    w.reply(1)
    await w.idle()
    await sleep(100)
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.equal(w.frames.length, 2)
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false], [MIRROR, true], [MIRROR, false]], 'running true / false once per message')
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
  })

  it('a turn that outlives the timeout is let go, releases the queue, and the Bot stays usable', async () => {
    const w = makeWorld({ tracker: true, timeoutMs: 1000 })
    const sendUser = createSendUser(w.rt)
    await sendUser({ sessionId: w.bot.id, content: [{ type: 'text', text: 'long' }], requestId: 'r1' })
    await sendUser({ sessionId: w.bot.id, content: [{ type: 'text', text: 'next' }], requestId: 'r2' })
    for (let i = 0; i < 80 && w.frames.length < 2; i++) await sleep(50)
    assert.equal(w.frames.length, 2, 'the queue released after the timeout')
    // The page is a copy of the node Bot's chat (W4): no timeout row; the stuck message's claim was aborted.
    assert.deepEqual(outcome(w, 0), ['failed', 'E_ABORTED'])
    assert.equal(w.rt.joinedInFlight.get(w.bot.id).requestId, 'r2')
    w.reply(1)
    await w.idle()
    await sendUser({ sessionId: w.bot.id, content: [{ type: 'text', text: 'again' }], requestId: 'r3' })
    assert.equal(w.frames.length, 3, 'the Bot is usable afterwards')
    w.reply(2)
    await w.idle()
    assert.deepEqual(outcome(w, 1), ['done', undefined])
    assert.deepEqual(outcome(w, 2), ['done', undefined])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
  })
})


it('a new roster drains just the returning Bot immediately, without resending in-flight work', async t => {
  const { install } = await import('../src/host/roster-join.js')
  const w = makeWorld({ otherBots: [{}] })
  t.after(() => { for (const dispose of w.disposers.toReversed()) dispose() })
  w.rt.botOf = id => w.rt.state.bots[id]
  for (const bot of w.bots) bot.worker.online = false
  install(w.rt)
  const queued = await w.rt.joinedQueue.enqueue(w.bot.id, { requestId: 'resume', text: 'first' })
  await w.rt.joinedQueue.enqueue(w.bots[1].id, { requestId: 'wait', text: 'still offline' })
  const report = { nodeId: 'n1', bots: [{ id: 'rb1', name: 'Joined' }] }
  w.emitter.emit('roster', report)
  w.emitter.emit('roster', report)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(w.frames.map(f => f.payload.text), ['first'])
  w.reply(0)
  await queued.done
  assert.equal(w.rt.joinedQueue.hasWork(w.bots[1].id), true)
})
