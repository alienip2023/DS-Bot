// fork.70: a joined Bot's page turn shows as running (so the composer offers Stop), Stop never
// loses an answer that already arrived, the phone's Stop reaches the page turn, unloading restores
// the controller. Real install(rt) (joined-world.js) + real Session events.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { makeWorld as makeJoinedWorld, textRequest, types } from './joined-world.js'
import { mirrorTurnStart, mirrorTurnFinish, mirrorTurnFail, mirrorTurnAbort, mirrorStateOf } from '../src/host/mirror.js'
import { startPageTurn, stopPageTurn } from '../src/host/executor.js'

const { Session } = await import('@deepseek-ai/dsh-session')
const MIRROR = 'mirror-1'
// The composer waits a moment for an immediate node refusal (joined-prompt.js REFUSAL_WAIT_MS); keep it short here.
const makeWorld = (options) => { const w = makeJoinedWorld(options); w.rt.joinedRefusalWaitMs = 5; return w }
// The tracker entry of the n-th bot/turn frame: how that page message ended (done / E_REJECTED / E_ABORTED).
const turnOf = (w, index = 0) => w.rt.turnTracker.get(w.frames.filter(frame => frame.type === 'bot/turn')[index].payload.exchangeId)

describe('S33-run: the mirror Session reports running while its page turn is in flight', () => {
  it('S33-run-a: the status event goes out once with true when the message is sent, and once with false when the node answered', async () => {
    const w = makeWorld()
    assert.deepEqual(w.statuses(), [])
    await w.prompt(textRequest('hello'))
    assert.deepEqual(w.statuses(), [[MIRROR, true]], 'running from the moment the turn starts')
    assert.equal(w.frames.filter(frame => frame.type === 'bot/turn').length, 1, 'the message went to the node')
    // The page is a copy of the node Bot's chat (W4): nothing is written here.
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
    w.reply(0)
    await w.idle()
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
  })

  it('S33-run-b: every way the turn ends brings running back to false — rejection, node offline, Stop — exactly once', async () => {
    for (const [name, setup, trigger] of [
      ['rejection', () => makeWorld(), async w => { w.reply(0, { ok: false, text: undefined, error: 'busy' }) }],
      ['offline', () => makeWorld(), async w => { w.emitter.emit('nodeOffline', { nodeId: 'n1' }) }],
      ['stop', () => makeWorld(), async w => { await w.cancel() }],
      ['send refused', () => makeWorld({ sendResult: false }), async () => {}],
    ]) {
      const w = setup()
      // A message that could not leave is the composer's error now (nothing is written on the page).
      if (name === 'send refused') await assert.rejects(w.prompt(textRequest('x')), { code: 'session/agent-unavailable' }, name)
      else await w.prompt(textRequest('x'))
      await trigger(w)
      await w.idle()
      assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]], name)
      assert.equal(w.rt.joinedInFlight.has(w.bot.id), false, `${name}: the Bot is free again`)
    }
  })

  it('S33-run-d: the session list marks the in-flight mirror Session running:true and returns every other item as the same object', async () => {
    const w = makeWorld()
    const idle = await w.controller.list({}, new AbortController().signal)
    assert.equal(idle, w.listResult, 'idle: the original result, untouched')
    await w.prompt(textRequest('x'))
    const busy = await w.controller.list({}, new AbortController().signal)
    assert.equal(busy.items.find(item => item.sessionId === MIRROR).running, true)
    assert.deepEqual(busy.items.find(item => item.sessionId === MIRROR), { ...w.listItems[0], running: true }, 'only running changed')
    assert.equal(busy.items[1], w.listItems[1], 'an ordinary item is the very same object')
    assert.equal(busy.items[2], w.listItems[2])
    assert.equal(w.listItems[0].running, false, 'the original item was not mutated')
    w.reply(0)
    await w.idle()
    assert.equal(await w.controller.list({}, new AbortController().signal), w.listResult, 'finished: untouched again')
  })

  it('S33-run-e: only a joined Session that is in flight is touched — another joined Bot\'s page stays as it is, and arguments reach the original list', async () => {
    const w = makeWorld({ listItems: [{ sessionId: 'mirror-1', running: false }, { sessionId: 'other-joined', running: false }] })
    await w.prompt(textRequest('x'))
    const signal = new AbortController().signal
    const result = await w.controller.list({ q: 1 }, signal)
    assert.deepEqual(result.items.map(item => item.running), [true, false])
    assert.deepEqual(w.listCalls.at(-1), [{ q: 1 }, signal])
  })

  it('S33-run-e2: a turn is in flight but the list holds nothing to change — the original result object comes back, not a copy', async () => {
    const w = makeWorld({ listItems: [{ sessionId: 'ordinary-1', running: false }, { sessionId: 'ordinary-2', running: true }] })
    await w.prompt(textRequest('x'))
    assert.equal(await w.controller.list({}, new AbortController().signal), w.listResult)
  })

  it('S33-run-f: the core re-sends a summary with running:false (an Agent came or went) — the bit is asserted again; an ordinary Session or an idle Bot is left alone', async () => {
    const w = makeWorld()
    w.added({ sessionId: MIRROR, running: false })
    assert.deepEqual(w.statuses(), [], 'idle joined Session: nothing')
    await w.prompt(textRequest('x'))
    const before = w.statuses().length
    w.added({ sessionId: 'ordinary-1', running: false })
    w.added({ sessionId: MIRROR, running: true })
    assert.equal(w.statuses().length, before, 'ordinary Session / already running: nothing')
    w.added({ sessionId: MIRROR, running: false })
    assert.deepEqual(w.statuses().slice(before), [[MIRROR, true]])
    w.reply(0)
    await w.idle()
    const done = w.statuses().length
    w.added({ sessionId: MIRROR, running: false })
    assert.equal(w.statuses().length, done, 'finished: not asserted any more')
  })

  it('S33-run-g: no live Agent is created for the mirror Session — the page turn does not touch the Agent surface', async () => {
    const w = makeWorld()
    await w.prompt(textRequest('x'))
    assert.equal(w.originalCalls.length, 0)
    assert.equal(w.cancelCalls.length, 0)
  })
})

describe('S33-unload: unloading restores the controller methods', () => {
  it('S33-unload-a: prompt, cancel and list are the original functions again after the effects are disposed', async () => {
    const w = makeWorld()
    for (const name of ['prompt', 'cancel', 'list']) assert.notEqual(w.controller[name], w.originals[name], `${name} is wrapped while installed`)
    for (const dispose of w.disposers) dispose()
    for (const name of ['prompt', 'cancel', 'list']) assert.equal(w.controller[name], w.originals[name], `${name} restored`)
    const result = await w.controller.cancel({ sessionId: MIRROR })
    assert.equal(result.from, 'original-cancel', 'a Stop after unload reaches the core again')
  })

  it('S33-unload-b: a wrapper another plugin put on top is not torn down by our dispose', async () => {
    const w = makeWorld()
    const outer = async (...args) => w.controller.cancel.call(null, ...args)
    const ours = w.controller.cancel
    w.controller.cancel = outer
    for (const dispose of w.disposers) dispose()
    assert.equal(w.controller.cancel, outer, 'only our own wrapper is restored')
    assert.notEqual(ours, w.originals.cancel)
  })
})

describe('S33-stop-received: Stop does not throw away an answer that has already arrived', () => {
  // The page is a copy of the node Bot's chat (W4): how a message ended is read from its tracker entry, not the page.
  it('S33-stop-h: the node answers and Stop comes in the same tick — the message ends as answered (done), not as stopped', async () => {
    const w = makeWorld({ tracker: true })
    await w.prompt(textRequest('x'))
    w.reply(0, { text: 'the real answer', seq: 5 })
    const ack = await w.cancel()   // same tick: settle() has not run yet
    assert.deepEqual(ack, { accepted: true })
    await w.idle()
    assert.equal(turnOf(w).status, 'done')
    assert.equal(turnOf(w).error, undefined)
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
    assert.equal(w.emitter.listenerCount('botTurnResult'), 0)
  })

  it('S33-stop-h2: a rejection that has already arrived ends the message as the rejection, not as a Stop', async () => {
    const w = makeWorld({ tracker: true })
    await w.prompt(textRequest('x'))
    w.reply(0, { ok: false, text: undefined, error: 'node-said-no' })
    await w.cancel()
    await w.idle()
    assert.deepEqual([turnOf(w).status, turnOf(w).error], ['failed', 'E_REJECTED'])
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
  })

  it('S33-stop-h3: the contrast — Stop before the node answers still stops (the slot frees at once; the answer after it settles nothing)', async () => {
    const w = makeWorld({ tracker: true })
    await w.prompt(textRequest('x'))
    await w.cancel()
    assert.deepEqual([turnOf(w).status, turnOf(w).error], ['failed', 'E_ABORTED'])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false, 'freed by the Stop itself')
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
    w.reply(0, { text: 'too late', seq: 7 })
    await w.idle()
    assert.deepEqual([turnOf(w).status, turnOf(w).error], ['failed', 'E_ABORTED'], 'the later answer does not reopen it')
    assert.equal(w.statuses().length, 2)
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
  })
})

describe('S33-abort-guard: one turn/end per turn, whichever of Finish / Fail / Abort comes first', () => {
  const opened = () => {
    const session = new Session('guard-1')
    mirrorTurnStart(session, { turn: 1, userText: 'q', rpcId: 'r1' })
    return { session, closedTurns: new Set() }
  }
  const ends = session => session.log.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)

  it('S33-abort-guard-a: Abort twice → one aborted turn/end and one stopped line; the second call reports it was skipped', () => {
    const { session, closedTurns } = opened()
    assert.deepEqual(mirrorTurnAbort(session, { turn: 1, closedTurns }), { skipped: false })
    const before = session.log.length
    assert.deepEqual(mirrorTurnAbort(session, { turn: 1, closedTurns }), { skipped: true, reason: 'already-closed:turn' })
    assert.equal(session.log.length, before)
    assert.deepEqual(ends(session), ['aborted'])
  })

  it('S33-abort-guard-b: Fail then Abort, and Finish then Abort — the Abort writes nothing', () => {
    for (const first of [
      ({ session, closedTurns }) => mirrorTurnFail(session, { turn: 1, code: 'E_TIMEOUT', message: 'late', closedTurns }),
      ({ session, closedTurns }) => mirrorTurnFinish(session, { turn: 1, botText: 'ok', closedTurns }),
    ]) {
      const world = opened()
      first(world)
      const before = world.session.log.length
      assert.equal(mirrorTurnAbort(world.session, { turn: 1, closedTurns: world.closedTurns }).skipped, true)
      assert.equal(world.session.log.length, before)
      assert.equal(ends(world.session).length, 1)
    }
  })

  it('S33-abort-guard-c: Abort then Fail, and Abort then Finish — the late writer writes nothing', () => {
    for (const second of [
      ({ session, closedTurns }) => mirrorTurnFail(session, { turn: 1, code: 'E_TIMEOUT', message: 'late', closedTurns }),
      ({ session, closedTurns }) => mirrorTurnFinish(session, { turn: 1, botText: 'ok', closedTurns }),
    ]) {
      const world = opened()
      mirrorTurnAbort(world.session, { turn: 1, closedTurns: world.closedTurns })
      const before = world.session.log.length
      second(world)
      assert.equal(world.session.log.length, before)
      assert.deepEqual(ends(world.session), ['aborted'])
    }
  })

  it('S33-abort-guard-d: a different turn is not blocked by the first one\'s closure', () => {
    const { session, closedTurns } = opened()
    mirrorTurnAbort(session, { turn: 1, closedTurns })
    mirrorTurnStart(session, { turn: 2, userText: 'q2', rpcId: 'r2' })
    assert.equal(mirrorTurnAbort(session, { turn: 2, closedTurns }).skipped, false)
    assert.deepEqual(ends(session), ['aborted', 'aborted'])
  })
})

describe('S33-phone: the phone\'s Stop reaches a joined Bot\'s page turn', () => {
  it('S33-phone-a: rt.stopJoinedTurn(botId) ends the page turn once and answers true; with nothing in flight it answers false', async () => {
    const w = makeWorld({ tracker: true })
    assert.equal(w.rt.stopJoinedTurn(w.bot.id), false)
    await w.prompt(textRequest('x'))
    assert.equal(w.rt.stopJoinedTurn(w.bot.id), true)
    // The page is a copy of the node Bot's chat (W4): the Stop frees the slot and writes nothing here.
    assert.deepEqual([turnOf(w).status, turnOf(w).error], ['failed', 'E_ABORTED'])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.equal(w.rt.stopJoinedTurn(w.bot.id), false)
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
  })

  it('S33-phone-b: another Bot id (an ordinary Bot) is not a joined page turn', async () => {
    const w = makeWorld()
    await w.prompt(textRequest('x'))
    assert.equal(w.rt.stopJoinedTurn('some-local-bot'), false)
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), true, 'the joined turn is still in flight')
  })
})

describe('S36-e4: another exchange\'s result is not "my answer has arrived"', () => {
  const OTHER = 'someone-elses-exchange'

  // The page is a copy of the node Bot's chat (W4): the outcome is the message's tracker entry, nothing is written here.
  it('S36-e4-a: a result for a DIFFERENT exchange (same node, another Bot) arrives, then Stop — the wait is stopped, no answer is invented', async () => {
    const w = makeWorld({ tracker: true })
    await w.prompt(textRequest('x'))
    w.emitter.emit('botTurnResult', { exchangeId: OTHER, ok: true, text: 'for another Bot', seq: 9 })
    assert.equal(turnOf(w).status, 'pending', 'another exchange\'s result did not settle this one')
    assert.deepEqual(await w.cancel(), { accepted: true })
    await w.idle()
    assert.deepEqual([turnOf(w).status, turnOf(w).error], ['failed', 'E_ABORTED'])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.deepEqual(types(w.sessionOf(MIRROR)), [])
  })

  it('S36-e4-b: the node answers two Bots; the answer for Bot 2 arrives first and Stop on Bot 1 still stops Bot 1 (and only Bot 1)', async () => {
    const w = makeWorld({ otherBots: [{}], tracker: true })
    const [first, second] = w.bots
    await w.prompt(textRequest('one', 'r1', first.sessionId))
    await w.prompt(textRequest('two', 'r2', second.sessionId))
    assert.equal(w.frames.length, 2)
    w.reply(1, { text: 'answer two', seq: 1 })
    await w.cancel(first.sessionId)
    await w.idle()
    assert.deepEqual([turnOf(w, 0).status, turnOf(w, 0).error], ['failed', 'E_ABORTED'], 'Bot 1 stopped')
    assert.equal(turnOf(w, 1).status, 'done', 'Bot 2 got its own answer')
    assert.equal(w.rt.joinedInFlight.size, 0)
    for (const each of [first, second]) assert.deepEqual(w.statuses().filter(([sid]) => sid === each.sessionId), [[each.sessionId, true], [each.sessionId, false]], each.sessionId)
    assert.deepEqual(types(w.sessionOf(first.sessionId)), [])
    assert.deepEqual(types(w.sessionOf(second.sessionId)), [])
  })

  it('S36-e4-c: once the real answer HAS arrived, a result for another exchange that follows changes nothing — the message stays answered', async () => {
    const w = makeWorld({ tracker: true })
    await w.prompt(textRequest('x'))
    w.reply(0, { text: 'mine', seq: 3 })
    w.emitter.emit('botTurnResult', { exchangeId: OTHER, ok: true, text: 'other', seq: 4 })
    await w.cancel()
    await w.idle()
    assert.equal(turnOf(w).status, 'done')
    assert.equal(turnOf(w).error, undefined)
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
  })
})

describe('S36-j4: two joined Bots, one in flight and one idle', () => {
  it('S36-j4-a: the session list marks only the Bot that is in flight — the idle Bot\'s row is the same object and stays running:false', async () => {
    const w = makeWorld({
      otherBots: [{}],
      listItems: [{ sessionId: 'mirror-1', running: false }, { sessionId: 'mirror-2', running: false }, { sessionId: 'ordinary-1', running: false }],
    })
    await w.prompt(textRequest('x', 'r1', 'mirror-1'))
    const busy = await w.controller.list({}, new AbortController().signal)
    assert.deepEqual(busy.items.map(item => [item.sessionId, item.running]), [['mirror-1', true], ['mirror-2', false], ['ordinary-1', false]])
    assert.equal(busy.items[1], w.listItems[1])
    await w.prompt(textRequest('y', 'r2', 'mirror-2'))
    const both = await w.controller.list({}, new AbortController().signal)
    assert.deepEqual(both.items.map(item => item.running), [true, true, false])
    w.reply(0)
    await new Promise(resolve => setTimeout(resolve, 20))   // Bot 2 is still in flight: idle() would wait for it
    const after = await w.controller.list({}, new AbortController().signal)
    assert.deepEqual(after.items.map(item => item.running), [false, true, false], 'Bot 1 is idle again, Bot 2 still running')
  })

  it('S36-j4-b: status events and re-assertions are per Bot — an added summary for the idle Bot is left alone', async () => {
    const w = makeWorld({ otherBots: [{}] })
    await w.prompt(textRequest('x', 'r1', 'mirror-1'))
    const before = w.statuses().length
    w.added({ sessionId: 'mirror-2', running: false })
    assert.equal(w.statuses().length, before, 'the idle Bot is not asserted running')
    assert.deepEqual(w.statuses(), [['mirror-1', true]])
    w.reply(0)
    await w.idle()
    assert.deepEqual(w.statuses(), [['mirror-1', true], ['mirror-1', false]])
  })
})

describe('S36-e9: what happens at the moment the slot is released', () => {
  // a first turn is stopped, a second turn is in flight, then the second turn ends: running goes false with the slot free
  async function lateWorld() {
    const w = makeWorld({ timeoutMs: 20 })
    await w.prompt(textRequest('first (slow)', 'req-1'))
    await w.cancel()
    const stop = w.frames.find(frame => frame.type === 'bot/stop')
    w.emitter.emit('botStopResult', { requestId: stop.payload.requestId, nodeId: 'n1', ok: true, stopped: true })
    await w.idle()
    w.rt.joinedTurnTimeoutMs = 5000
    await w.prompt(textRequest('second', 'req-2'))
    const session = w.sessionOf(MIRROR)
    const timeline = []
    const append = session.append.bind(session)
    session.append = (type, ...rest) => { timeline.push(`append:${type}`); return append(type, ...rest) }
    const emit = w.rt.ctx.emit
    w.rt.ctx.emit = (name, ...args) => {
      if (name === 'api-session/status') timeline.push(`status:${args[1]}:slot=${w.rt.joinedInFlight.has(w.bot.id) ? 'held' : 'free'}`)
      return emit(name, ...args)
    }
    return { w, session, timeline, append }
  }

  it('S36-e9-b: when running:false is sent the slot is already free — a list read at that moment says "not running", and a new message is accepted', async () => {
    const { w, timeline } = await lateWorld()
    w.reply(1, { text: 'second answer', seq: 2 })
    await w.idle()
    assert.ok(timeline.includes('status:false:slot=free'), timeline.join(','))
    assert.equal(timeline.some(entry => entry === 'status:false:slot=held'), false)
  })

  it('S36-e9-c: the late write failing does not lose running:false (it went out first) and does not leave the slot held', async () => {
    const { w, session, timeline } = await lateWorld()
    const original = session.append.bind(session)
    let armed = false
    session.append = (type, ...rest) => { if (armed && type === 'turn/start') throw new Error('disk full'); return original(type, ...rest) }
    w.reply(0, { text: 'late answer', seq: 1 })
    armed = true
    w.reply(1, { text: 'second answer', seq: 2 })
    await w.idle()
    assert.ok(timeline.some(entry => entry.startsWith('status:false')), timeline.join(','))
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
    assert.deepEqual(w.statuses().at(-1), [MIRROR, false])
  })
})

describe('S37-release: a slot released twice announces running:false once', () => {
  // Stop releases the slot; the turn's own `finally` releases it again a microtask later.
  const startDirect = (w, text, requestId) => startPageTurn({
    rt: w.rt, bot: w.bot, text, requestId, session: w.sessionOf(MIRROR), state: mirrorStateOf(w.rt, w.bot.id),
    tracker: w.rt.turnTracker, timeoutMs: 5000,
  })

  it('S37-release-a: Stop then the turn\'s own finally — exactly one running:false', async () => {
    const w = makeWorld({ tracker: true })
    const turn = startDirect(w, 'a', 'req-a')
    assert.equal(stopPageTurn(w.rt, w.bot.id), true)
    await turn.done
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false]])
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), false)
  })

  it('S37-release-b: a newer turn of the same Bot (even with the same requestId) started between the two releases keeps its slot and its running state', async () => {
    const w = makeWorld({ tracker: true })
    const older = startDirect(w, 'a', 'same-id')
    stopPageTurn(w.rt, w.bot.id)                      // release #1, running:false
    const newer = startDirect(w, 'b', 'same-id')      // takes the free slot, running:true
    await older.done                                   // release #2 of the OLDER turn
    assert.equal(w.rt.joinedInFlight.has(w.bot.id), true, 'the newer turn still holds the slot')
    assert.deepEqual(w.statuses(), [[MIRROR, true], [MIRROR, false], [MIRROR, true]], 'no false for the newer turn')
    assert.equal(stopPageTurn(w.rt, w.bot.id), true, 'and it can still be stopped')
    await newer.done
    assert.deepEqual(w.statuses().at(-1), [MIRROR, false])
    assert.equal(w.statuses().length, 4)
  })
})
