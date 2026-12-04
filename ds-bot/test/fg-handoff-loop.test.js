import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), label)
}

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

async function createRealLoopRig(t, { prefs = {}, holdFirstModel = false, durable = false, slowSessionId = 'dm-a', withPeer = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-fg-loop-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
      ...(withPeer ? { b: { id: 'b', name: 'Peer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 } } : {}),
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    views: {},
    prefs,
    revision: 0,
  }))

  const root = new Context()
  const rootWarnings = []
  const origWarn = root.logger.warn.bind(root.logger)
  root.logger.warn = (...args) => {
    rootWarnings.push(args.map(String).join(' '))
    return origWarn(...args)
  }
  await mountAgentLoopTestDependencies(root)
  const sessionDir = join(home, 'sessions')
  if (durable) await root.plugin(SessionPersistence, { root: sessionDir })

  const toolStarted = Promise.withResolvers()
  const toolGate = Promise.withResolvers()
  const firstModelStarted = Promise.withResolvers()
  const firstModelGate = Promise.withResolvers()
  let callSeq = 0
  let modelCalls = 0
  const repliesBySession = new Map()

  root.tools.register({
    name: 'slow_check',
    description: 'Pause mid-turn so a Desktop user message arrives while busy',
    parameters: {},
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_args, exec) {
      toolStarted.resolve()
      await new Promise((resolve) => {
        if (exec?.signal?.aborted) { resolve(); return }
        const onAbort = () => resolve()
        exec?.signal?.addEventListener('abort', onAbort, { once: true })
        toolGate.promise.then(() => {
          exec?.signal?.removeEventListener('abort', onAbort)
          resolve()
        })
      })
      return { ok: true, detail: 'background check done' }
    },
  })

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } }
    }
    async *stream(options) {
      modelCalls += 1
      const callNo = modelCalls
      const last = options.messages.at(-1)
      const lastUser = options.messages.findLast(m => m.role === 'user' && (m.source?.kind === 'user' || m.source?.role === 'task-report' || m.source?.role === 'request'))
      const lastText = textOf(lastUser ?? last)

      if (holdFirstModel && options.sessionId === 'dm-a' && callNo === 1) {
        firstModelStarted.resolve()
        await new Promise((resolve) => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          firstModelGate.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
      }

      if (options.sessionId === slowSessionId && !options.messages.some(m => m.role === 'tool') && lastText.includes('run slow work')) {
        const id = `call_${++callSeq}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'slow_check', argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'slow_check', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const reply = options.sessionId === 'dm-a' && options.messages.some(m => m.role === 'tool')
        ? 'Background slow work finished.'
        : `Answered on ${options.sessionId}: ${lastText}`
      const list = repliesBySession.get(options.sessionId) ?? []
      list.push(reply)
      repliesBySession.set(options.sessionId, list)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['fg-test'], new TestAdapter())
  await mountAgentLoopTestHarness(root)
  root.on('session/flush', async () => {})

  const agents = new Map()
  const makeRealAgent = async (sid) => {
    const agent = await root.agentLoop.create(SessionId(sid), { provider: 'fg-test', model: 'test', cwd: workDir })
    agents.set(sid, agent)
    return agent
  }
  await makeRealAgent('dm-a')
  if (withPeer) await makeRealAgent('dm-b')

  let forkSeq = 0
  const ctx = fakeContext({
    services: {
      agents: root.agents,
      llm: root.llm,
      sessions: root.sessions,
      tools: root.tools,
      workspaceRegistry: {
        get: () => ({ id: 'w1', path: workDir }),
        list: () => [{ id: 'w1', path: workDir }],
        resolveByPath: async () => undefined,
        create: async path => ({ id: 'w1', path }),
        archiveSession: async () => {},
      },
      sessionController: {
        resolveAgent: async (sessionId) => {
          return { agent: agents.get(sessionId) ?? root.agents.get(sessionId) }
        },
        create: async () => {
          const sid = `new-${++forkSeq}`
          await makeRealAgent(sid)
          return { sessionId: sid }
        },
        fork: async () => {
          const sid = `fork-${++forkSeq}`
          await makeRealAgent(sid)
          return { sessionId: sid }
        },
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async sessionId => ({ events: (agents.get(sessionId) ?? root.agents.get(sessionId))?.session.snapshotEvents() ?? [] }),
      },
      sessionTitle: { rename: async () => {} },
    },
  })
  Object.assign(ctx, {
    agents: root.agents,
    llm: root.llm,
    sessions: root.sessions,
    tools: root.tools,
    workspaceRegistry: ctx.get('workspaceRegistry'),
    sessionController: ctx.get('sessionController'),
    sessionTitle: ctx.get('sessionTitle'),
  })

  // Forward real DSH session/event, agent/inbox/inserted, and agent/pre-step to the DS Bot runtime.
  root.on('session/event', (session, event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  })
  root.on('agent/inbox/inserted', (payload) => {
    for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
      listener(payload)
    }
  })
  root.on('agent/assistant-stream', (payload) => {
    for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
      listener(payload)
    }
  })
  root.on('agent/inbox/discarded', (payload) => {
    for (const listener of ctx.listeners.get('agent/inbox/discarded') ?? []) {
      listener(payload)
    }
  })
  root.on('agent/pre-step', (req, next) => {
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const run = index => (index < chain.length ? chain[index](req, () => run(index + 1)) : next())
    return run(0)
  })

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    for (const agent of agents.values()) {
      try { agent.cancel({ kind: 'disposed' }) } catch {}
    }
    toolGate.resolve()
    firstModelGate.resolve()
    if (durable) await Promise.all([...agents.values()].map(agent => agent.whenIdle()))
    await root.fiber.dispose()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await rt.load()
  return { root, rootWarnings, rt, agents, toolStarted, toolGate, firstModelStarted, firstModelGate, repliesBySession }
}

test('real SessionStore: hot reload recovers the Main assignment from Harness events', async (t) => {
  const rig = await createRealLoopRig(t, { withPeer: true })
  const dmA = rig.agents.get('dm-a')
  const dmB = rig.agents.get('dm-b')
  const tool = rig.rt.teamTools.find(item => item.name === 'message_bot')
  const delivered = await tool.execute({ to: 'Chief', message: 'Please run slow work' }, {
    agent: dmB, callId: 'real-adopt', name: 'message_bot', signal: AbortSignal.timeout(10_000),
  })
  assert.match(delivered, /^Delivered to Chief\./)
  await rig.toolStarted.promise
  const events = dmA.session.snapshotEvents()
  const request = events.find(event => event.type === 'user/message' && event.data?.source?.role === 'request')?.data?.source
  assert.equal(request?.foregroundWork, true)
  assert.equal(rig.rt.live.get('dm-a')?.info?.exchangeId, request.exchangeId)

  rig.rt.live.clear()
  await rig.rt.adoptLiveWork()
  assert.equal(rig.rt.live.get('dm-a')?.info?.exchangeId, request.exchangeId, JSON.stringify(events.map(event => event.type)))
  rig.toolGate.resolve()
  await settle(() => dmB.session.snapshotEvents().some(event => event.type === 'user/message' && event.data?.source?.replyTo === request.exchangeId))
  const replies = dmB.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data?.source?.replyTo === request.exchangeId)
  assert.equal(replies.length, 1)
  assert.match(textOf(replies[0].data), /Background slow work finished\./)
  assert.equal(rig.rt.state.works[request.exchangeId], undefined)
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0)
})

test('real DSH SessionStore + ReactLoopAgent: Desktop steer and queue while busy stay on the same session (#2077)', async (t) => {
  const rig = await createRealLoopRig(t, { prefs: { backgroundAfterSec: 0 } })
  const dmA = rig.agents.get('dm-a')

  // Start a busy foreground turn that invokes a slow tool.
  dmA.followup(createUserMessage({ content: [{ type: 'text', text: 'Please run slow work' }], source: { kind: 'user' } }))
  await rig.toolStarted.promise

  // Desktop/Web composer sends a steer while the slow tool is running -> stays on dm-a!
  dmA.steer(createUserMessage({ content: [{ type: 'text', text: 'Use option B instead' }], source: { kind: 'user' } }))
  assert.equal(rig.rootWarnings.some(line => line.includes('reenter')), false)
  assert.equal(rig.rt.botOf('a').sessionId, 'dm-a', 'steer must NOT fork or switch foreground')
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0, 'steer must NOT create a background task')
  assert.equal(dmA.inbox.nextStep.length, 1, 'steer remains in dm-a nextStep for the earliest safe boundary')

  // Queue another follow-up -> also stays on dm-a.
  dmA.followup(createUserMessage({ content: [{ type: 'text', text: 'Tell me when finished' }], source: { kind: 'user' } }))
  assert.equal(rig.rt.botOf('a').sessionId, 'dm-a')
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0)

  // Release slow tool -> dm-a consumes the steer and queued follow-up on the same session.
  rig.toolGate.resolve()
  await settle(() => (rig.repliesBySession.get('dm-a') ?? []).length >= 2, 5000, 'dm-a must finish slow work and answer queued follow-up')
  assert.equal(rig.rt.botOf('a').sessionId, 'dm-a')
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0)
})

test('real DSH SessionStore + ReactLoopAgent: steer after waitMs still cuts running model call immediately (#2077)', async (t) => {
  const rig = await createRealLoopRig(t, { prefs: { backgroundAfterSec: 1 }, holdFirstModel: true })
  const dmA = rig.agents.get('dm-a')

  dmA.followup(createUserMessage({ content: [{ type: 'text', text: 'Long first thought' }], source: { kind: 'user' } }))
  await rig.firstModelStarted.promise

  // Simulate a turn running well past backgroundAfterSec (1s): steer MUST still cut in-place!
  rig.rt.live.get('dm-a').since = Date.now() - 10_000
  dmA.steer(createUserMessage({ content: [{ type: 'text', text: 'Interrupt right now' }], source: { kind: 'user' } }))

  await settle(
    () => (rig.repliesBySession.get('dm-a') ?? []).some(r => r.includes('Interrupt right now')),
    4000,
    'steer past backgroundAfterSec must cut the running model call and be answered immediately',
  )
  assert.equal(rig.rt.botOf('a').sessionId, 'dm-a', 'steer must not hand off foreground')
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0)
  assert.equal(dmA.inbox.nextStep.length, 0)
})

test('real DSH SessionStore + ReactLoopAgent: threshold tick between spliced and maybeCut microtask cuts cleanly without double delivery or false handoff', async (t) => {
  const rig = await createRealLoopRig(t, { prefs: { backgroundAfterSec: 30 }, holdFirstModel: true })
  const dmA = rig.agents.get('dm-a')

  dmA.followup(createUserMessage({ content: [{ type: 'text', text: 'Long first thought' }], source: { kind: 'user' } }))
  await rig.firstModelStarted.promise

  dmA.steer(createUserMessage({ content: [{ type: 'text', text: 'Boundary steer' }], source: { kind: 'user' } }))
  rig.rt.live.get('dm-a').since = Date.now() - 31_000

  await settle(
    () => (rig.repliesBySession.get('dm-a') ?? []).some(r => r.includes('Boundary steer')),
    4000,
    'boundary steer must be cut and answered once on dm-a without handoff',
  )
  await realDelay(50)
  assert.equal(rig.rt.botOf('a').sessionId, 'dm-a', 'STEER_CUT turn must NOT be handed off to background')
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0, 'must not spawn a false background task for a STEER_CUT turn')
  assert.equal(
    (rig.repliesBySession.get('dm-a') ?? []).filter(r => r.includes('Boundary steer')).length,
    1,
    'boundary steer must be answered exactly once (no duplicate delivery)',
  )
  assert.equal(dmA.inbox.nextStep.length, 0)
})

test('real DSH SessionStore + ReactLoopAgent: inbox.replace() queue edit on a busy Bot keeps prompt queued instead of triggering handoff', async (t) => {
  const rig = await createRealLoopRig(t, { prefs: { backgroundAfterSec: 30 }, holdFirstModel: true })
  const dmA = rig.agents.get('dm-a')

  dmA.followup(createUserMessage({ content: [{ type: 'text', text: 'Long first thought' }], source: { kind: 'user' } }))
  await rig.firstModelStarted.promise

  const queued = createUserMessage({ content: [{ type: 'text', text: 'Draft queued prompt' }], source: { kind: 'user' } })
  dmA.followup(queued)
  assert.equal(dmA.inbox.nextTurn.length, 1)

  rig.rt.live.get('dm-a').since = Date.now() - 31_000
  const edited = Object.freeze({ ...queued, content: [{ type: 'text', text: 'Edited queued prompt' }] })
  assert.equal(dmA.inbox.replace(queued.id, edited), true)
  await realDelay(50)

  assert.equal(rig.rt.botOf('a').sessionId, 'dm-a', 'editing a queued prompt must not trigger foreground handoff')
  assert.equal(rig.rt.botOf('a').tasks?.length ?? 0, 0)
  assert.equal(dmA.inbox.nextTurn.length, 1, 'edited prompt must remain queued')
  assert.equal(textOf(dmA.inbox.nextTurn[0]), 'Edited queued prompt')
})

test('real DSH ReactLoopAgent: confirmSessionFlushed waits through idle inbox.claim() window until user/message lands and flushes true', async (t) => {
  const rig = await createRealLoopRig(t, { durable: true, holdFirstModel: true })
  const dmA = rig.agents.get('dm-a')
  const origFlush = rig.root.sessions.flush.bind(rig.root.sessions)
  const flushedIds = []
  rig.root.sessions.flush = async (session) => {
    flushedIds.push(session.id)
    return origFlush(session)
  }
  // Wire real DSH SessionController.prompt contract onto the real ReactLoopAgent.
  rig.rt.ctx.sessionController.prompt = async ({ sessionId, content, requestId, mode }) => {
    const agent = rig.agents.get(sessionId)
    const msg = createUserMessage({ content, source: { kind: 'user', rpcId: requestId } })
    if (mode === 'steer') agent.steer(msg)
    else agent.followup(msg)
    return { ok: true }
  }

  // Idle real ReactLoopAgent synchronously calls inbox.claim() inside agent.followup() before
  // preStep/step appends user/message; confirmSessionFlushed must wait for user/message and flush true.
  const requestId = 'im:telegram:c1:dm-u1:idle-claim-1'
  const releasePreStep = Promise.withResolvers()
  const offPreStep = rig.root.on('agent/pre-step', async ({ messages }, next) => {
    if (messages?.some(message => message.source?.rpcId === requestId)) await releasePreStep.promise
    return next()
  }, { prepend: true })
  const hasUserMessage = () => dmA.session.snapshotEvents().some(
    ev => ev.type === 'user/message' && ev.data?.source?.rpcId === requestId,
  )

  let confirmed
  try {
    const delivered = await rig.rt.sendUser({
      sessionId: 'a',
      content: [{ type: 'text', text: 'Idle IM prompt' }],
      requestId,
    })
    assert.equal(delivered.sessionId, 'dm-a')
    assert.equal(delivered.alreadyAdmitted, false)
    assert.equal(dmA.inbox.nextTurn.length, 0)
    assert.equal(hasUserMessage(), false)

    // Real capability reconciliation can hold pre-step past five seconds after claim.
    const confirmation = rig.rt.confirmSessionFlushed(delivered.sessionId, requestId)
    await realDelay(5500)
    assert.equal(hasUserMessage(), false)
    releasePreStep.resolve()
    confirmed = await confirmation
  } finally {
    releasePreStep.resolve()
    offPreStep()
  }
  assert.equal(confirmed, true, 'confirmSessionFlushed must wait for claimed prompt to land as user/message and flush true')
  assert.deepEqual(flushedIds, ['dm-a'])
  assert.equal(hasUserMessage(), true, 'user/message must be present before confirming durability')

  // Repeat lookup must now remember durable: true for that session.
  const repeat = await rig.rt.findAdmittedForSend({ ref: 'a', requestId, callerSupplied: true })
  assert.deepEqual(repeat, { admitted: true, sessionId: 'dm-a', durable: true, userMessage: true })

  rig.firstModelGate.resolve()
  await dmA.whenIdle()
})
