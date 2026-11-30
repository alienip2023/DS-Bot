import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))
const textBlock = text => [{ type: 'text', text }]
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })
const nodeFile = { artifactId: 'a'.repeat(48), sha256: 'b'.repeat(64), size: 12, mime: 'text/plain', name: 'outline.txt' }

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), label)
}

function makeTeam(over = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
      ...over.bots,
    },
    rooms: over.rooms ?? {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: over.works ?? {},
    questions: {},
    views: {},
    prefs: over.prefs ?? {},
    revision: 0,
  }
}

async function startHost(t, { team = makeTeam(), forkImpl, pageEvents = {}, network } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-work-tree-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const ctx = fakeContext()
  const agents = new Map()
  let seq = 0
  let nextFork = 0

  const makeAgent = (id) => {
    const events = []
    const calls = []
    const session = {
      id,
      header: { cwd: workDir },
      events,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
      deriveMessages: () => events.flatMap((ev) => {
        if (ev.type === 'user/message') return [{ role: 'user', content: ev.data?.content ?? [], source: ev.data?.source }]
        if (ev.type === 'assistant/message') return [{ ...ev.data?.message, role: 'assistant' }]
        return []
      }),
    }
    const inbox = {
      nextStep: [],
      nextTurn: [],
      locate(msgId) {
        for (const [target, list] of [['next-turn', this.nextTurn], ['next-step', this.nextStep]]) {
          const index = list.findIndex(item => item?.id === msgId)
          if (index !== -1) return { target, index }
        }
        return undefined
      },
      prepend(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) {
            const [removed] = list.splice(at, 1)
            // Match real DSH dsh-agent-loop: inbox.remove() synchronously emits agent/inbox/discarded.
            for (const listener of ctx.listeners.get('agent/inbox/discarded') ?? []) {
              listener({ agent, message: removed })
            }
            return true
          }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      calls,
      inbox,
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      send(message, target = 'next-turn') {
        calls.push([target === 'next-step' ? 'steer' : 'followup', message])
        inbox.append(target, message)
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      },
      followup(message) {
        calls.push(['followup', message])
        inbox.append('next-turn', message)
        events.push({ type: 'user/message', seq: ++seq, data: { source: message.source, message, content: message.content } })
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      },
      steer(message) {
        calls.push(['steer', message])
        inbox.append('next-step', message)
        events.push({ type: 'user/message', seq: ++seq, data: { source: message.source, message, content: message.content } })
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      },
      inject(message) {
        calls.push(['inject', message])
        // Match real DSH dsh-agent-loop: agent.inject() calls send(msg, 'next-step', false).
        inbox.append('next-step', message)
      },
      cancel(cause) {
        calls.push(['cancel', cause])
      },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)
  for (const room of Object.values(team.rooms ?? {})) {
    makeAgent(room.sessionId ?? room.id)
    for (const sid of Object.values(room.sessions ?? {})) makeAgent(sid)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      resolveByPath: async () => ({ id: 'w1', path: workDir }),
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => {
        const sid = `created-${++nextFork}`
        makeAgent(sid)
        return { sessionId: sid }
      },
      fork: async (opts) => {
        if (typeof forkImpl === 'function') return forkImpl(opts, () => {
          const sid = `fork-${++nextFork}`
          makeAgent(sid)
          return sid
        })
        const sid = `fork-${++nextFork}`
        makeAgent(sid)
        return { sessionId: sid }
      },
      resolveAgent: async (sessionId) => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      page: async (sessionId) => ({ records: pageEvents[sessionId] ?? [], hasMore: false }),
      inspect: async (sessionId) => ({ events: pageEvents[sessionId] ?? agents.get(sessionId)?.session?.snapshotEvents?.() ?? [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async () => {},
      messageProjections: [],
      get: id => (agents.get(id) ?? makeAgent(id)).session,
    },
  })
  ctx.get = key => (key === 'agents' ? agents : key === 'remote-agent:bot-network' ? network : undefined)

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const emit = (id, type, data, extra) => {
    const agent = agents.get(id) ?? makeAgent(id)
    if (type === 'user/message' && data?.source?.exchangeId !== undefined) {
      for (const list of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
        const at = list.findIndex(item => item?.source?.exchangeId === data.source.exchangeId)
        if (at !== -1) list.splice(at, 1)
      }
    }
    const event = { type, seq: ++seq, time: Date.now(), data, ...extra }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, event)
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name)
    .execute(args, { agent: agents.get(sessionId) ?? makeAgent(sessionId), ...exec })

  return { rt, ctx, agents, makeAgent, emit, tool, home, workDir }
}

test('a remote result and its replay produce one receipt and one delivery with its file', async (t) => {
  const handlers = new Map()
  const frames = []
  const network = {
    nodeId: 'hub',
    onReliable(type, fn) { handlers.set(type, fn); return () => handlers.delete(type) },
    post(nodeId, type, data) { frames.push({ nodeId, type, data }); return true },
  }
  const workerId = 'joined:node-b:worker'
  const team = makeTeam({ bots: {
    [workerId]: { id: workerId, name: 'Remote Worker', sessionId: 'mirror-worker', origin: 'joined', type: 'remote-worker',
      worker: { nodeId: 'node-b', remoteBotId: 'worker', home: 'remote', online: true }, createdAt: 4 },
  } })
  const { rt, agents, emit, tool } = await startHost(t, { team, network })
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { source: { kind: 'user' }, content: textBlock('Check the remote outline') })
  await tool('delegate_work', { to: 'Remote Worker', goal: 'Review the outline' }, 'dm-a')
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const sent = frames.find(frame => frame.type === 'work/handoff')
  assert.ok(sent)
  const id = sent.data.id
  assert.equal(rt.coordDb.getWork(id)?.originKind, 'remote_handoff')
  const result = { from: 'node-b', data: { id, outcome: 'done', text: 'Outline approved', artifacts: [nodeFile] } }
  await handlers.get('work/result')(result)
  const replies = () => agents.get('dm-a').calls.filter(([, message]) => message.source?.replyTo === id)
  await settle(() => replies().length === 1)
  const [, message] = replies()[0]
  assert.match(textOf(message.content), /Outline approved/)
  assert.deepEqual(message.source.workArtifacts, [{ ...nodeFile, nodeId: 'node-b' }])
  emit('dm-a', 'turn/start', { turn: 2 })
  emit('dm-a', 'user/message', { content: message.content, source: message.source })
  emit('dm-a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await handlers.get('work/result')(result)
  assert.equal(replies().length, 1)
  assert.deepEqual(rt.exchangesOf('a', workerId).filter(x => x.role === 'reply').map(x => x.id), [`work-result:${id}`])
})

for (const toolName of ['message_bot', 'delegate_work']) {
test(`stopping an idle Main cancels the outstanding remote ${toolName} handoff`, async (t) => {
  const frames = []
  const network = {
    nodeId: 'hub',
    onReliable() { return () => {} },
    post(nodeId, type, data) { frames.push({ nodeId, type, data }); return true },
  }
  const workerId = 'joined:node-b:worker'
  const team = makeTeam({ bots: {
    [workerId]: { id: workerId, name: 'Remote Worker', sessionId: 'mirror-worker', origin: 'joined', type: 'remote-worker',
      worker: { nodeId: 'node-b', remoteBotId: 'worker', home: 'remote', online: true }, createdAt: 4 },
  } })
  const { rt, emit, tool } = await startHost(t, { team, network })
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { source: { kind: 'user' }, content: textBlock('Check the remote outline') })
  const field = toolName === 'message_bot' ? 'message' : 'goal'
  await tool(toolName, { to: 'Remote Worker', [field]: 'Review the outline' }, 'dm-a')
  const id = frames.find(frame => frame.type === 'work/handoff')?.data.id
  assert.ok(id)
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(await rt.stopChat('a'), true)
  await settle(() => frames.some(frame => frame.type === 'work/cancel' && frame.data.id === id))
  assert.ok(rt.isStoppedWork(id) || rt.state.closedWorks?.[id]?.status === 'cancelled')
  if (toolName === 'delegate_work') assert.equal(rt.coordDb.getWork(id)?.status, 'stopped')
})
}

async function createRealAgentRig(t, { bots, rooms, prefs = {}, streamHandler, preStepHook } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-real-loop-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const team = makeTeam({ bots, rooms, prefs })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  const repliesBySession = new Map()

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      yield* streamHandler(options, { repliesBySession })
    }
  }

  root.llm.registerAdapter(['test'], new TestAdapter())
  await mountAgentLoopTestHarness(root)

  const agents = new Map()
  let nextFork = 0

  const registerSession = async (sid) => {
    const agent = await root.agentLoop.create(SessionId(sid), {
      provider: 'test',
      model: 'mock',
      cwd: workDir,
    })
    agents.set(sid, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) {
    await registerSession(bot.sessionId)
  }
  for (const room of Object.values(team.rooms)) {
    for (const sid of Object.values(room.sessions)) await registerSession(sid)
  }

  const ctx = fakeContext({
    services: {
      agents: root.agents,
      llm: root.llm,
      sessions: root.sessions,
      tools: root.tools,
      workspaceRegistry: {
        get: () => ({ id: 'w1', path: workDir }),
        list: () => [{ id: 'w1', path: workDir }],
        resolveByPath: async () => ({ id: 'w1', path: workDir }),
        create: async path => ({ id: 'w1', path }),
        archiveSession: async () => {},
      },
      sessionController: {
        create: async () => {
          const sid = `created-${++nextFork}`
          await registerSession(sid)
          return { sessionId: sid }
        },
        fork: async () => {
          const sid = `fork-${++nextFork}`
          await registerSession(sid)
          return { sessionId: sid }
        },
        resolveAgent: async (sessionId) => ({ agent: agents.get(sessionId) ?? root.agents.get(sessionId) ?? await registerSession(sessionId) }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async (sessionId) => ({ events: (agents.get(sessionId) ?? root.agents.get(sessionId))?.session?.snapshotEvents?.() ?? [] }),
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

  root.on('session/event', (session, event) => {
    if (event.type === 'assistant/message') {
      const reply = textOf(event.data?.message?.content)
      if (reply) {
        const list = repliesBySession.get(session.id) ?? []
        list.push(reply)
        repliesBySession.set(session.id, list)
      }
    }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  })
  for (const evName of ['agent/inbox/inserted', 'agent/inbox/claimed', 'agent/inbox/discarded']) {
    root.on(evName, (payload) => {
      for (const listener of ctx.listeners.get(evName) ?? []) listener(payload)
    })
  }
  root.on('agent/pre-step', async (payload, next) => {
    if (typeof preStepHook === 'function') {
      const res = await preStepHook(payload, next)
      if (res !== undefined) return res
    }
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const run = index => (index < chain.length ? chain[index](payload, () => run(index + 1)) : next())
    return run(0)
  })

  root.on('agent/request-error', async (payload, next) => {
    const chain = ctx.listeners.get('agent/request-error') ?? []
    const run = index => index < chain.length ? chain[index](payload, () => run(index + 1)) : next()
    return run(0)
  })
  const rigRt = createRuntime(ctx, { home })
  // Register team tools on root so real ReactLoopAgent tool calls execute them directly.
  for (const def of rigRt.teamTools) {
    root.tools.register(def)
  }

  t.after(async () => {
    await ctx.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await rigRt.load()

  const tool = (name, args, sessionId) => rigRt.teamTools.find(d => d.name === name)
    .execute(args, { agent: agents.get(sessionId) })

  return { rt: rigRt, ctx, root, agents, repliesBySession, tool, registerSession }
}

test('real Harness reads a completed child on the owning Main turn before a sibling completes', async (t) => {
  const atSecondStep = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  let mainCalls = 0
  let resultWasInPrompt = false
  const rig = await createRealAgentRig(t, {
    async preStepHook({ agent, step }) {
      if (agent.id === 'dm-a' && step === 2) {
        atSecondStep.resolve()
        await proceed.promise
      }
    },
    async *streamHandler({ messages, sessionId }) {
      if (sessionId === 'dm-a' && ++mainCalls === 1) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'list-first', name: 'list_bots', argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'list-first', name: 'list_bots', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      resultWasInPrompt ||= messages.some(m => textOf(m.content).includes('CHILD_FIRST_RESULT'))
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Progress received.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Progress received.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const main = rig.agents.get('dm-a')
  main.followup(createUserMessage({ content: textBlock('Check two jobs.'), source: { kind: 'user' } }))
  try {
    await atSecondStep.promise
    const db = rig.rt.coordDb
    const parent = db.ensureForegroundWork({ botId: 'a', sessionId: main.id }).work
    const turn = rig.rt.live.get(main.id).turn
    const children = ['b', 'c'].map(botId => {
      const { work } = db.createWork({ botId, kind: 'task' })
      db.createCall({
        parentWorkId: parent.workId, childWorkId: work.workId, callerBotId: 'a', calleeBotId: botId,
        meta: { foregroundReport: { sessionId: main.id, turn } },
      })
      return work
    })
    const workArtifacts = [{ ...nodeFile, nodeId: 'node-b' }]
    db.settleWork({ workId: children[0].workId, force: true, outcome: 'done', summary: 'CHILD_FIRST_RESULT', resultMeta: { workArtifacts } })
    await rig.rt.kickScheduler({ workId: parent.workId })
    proceed.resolve()
    await main.whenIdle()
    const journal = main.session.snapshotEvents()
    assert.equal(journal.filter(e => e.type === 'turn/start').length, 1)
    const receipts = journal.filter(e => e.type === 'user/message' && e.data.source?.foregroundReport)
    assert.equal(receipts.length, 1)
    assert.deepEqual(receipts[0].data.source.workArtifacts, workArtifacts)
    assert.equal(resultWasInPrompt, true)
    assert.equal(db.listInbox(parent.workId, { unreadOnly: true }).length, 0)
    assert.equal(db.listWaits({ workId: parent.workId, status: 'open' }).length, 1)
  } finally { proceed.resolve() }
})

test('F1 (real ReactLoopAgent): a steer queues behind peer work and both turns run in Main', async (t) => {
  const peerModelEntered = Promise.withResolvers()
  const peerModelRelease = Promise.withResolvers()
  let steerCutObserved = false
  let workTurns = 0
  t.after(() => peerModelRelease.resolve())

  const rig = await createRealAgentRig(t, {
    prefs: { backgroundAfterSec: 30 },
    async *streamHandler(options) {
      const allText = options.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n')
      if (options.sessionId === 'dm-b' && !allText.includes('Hello Writer') && allText.includes('audit config')) {
        workTurns += 1
        peerModelEntered.resolve()
        await new Promise((resolve) => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => { steerCutObserved = true; resolve() }
          options.signal?.addEventListener('abort', onAbort, { once: true })
          peerModelRelease.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Config audit complete.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Config audit complete.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const reply = allText.includes('Hello Writer') ? 'Hi user, ready to help!' : 'Noted.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })

  // Chief delegates #W1 to idle Writer on dm-b.
  const receipt = await rig.tool('delegate_work', { to: 'Writer', goal: 'audit config' }, 'dm-a')
  assert.match(receipt, /#W1/)
  await peerModelEntered.promise

  const writer = rig.agents.get('dm-b')
  assert.equal(rig.rt.shouldMoveForeground(rig.rt.botOf('b'), 'dm-b'), false)
  const steer = createUserMessage({ content: textBlock('Hello Writer'), source: { kind: 'user' } })
  writer.steer(steer)
  await settle(() => writer.inbox.nextTurn.some(item => item.id === steer.id), 4000, 'steer waits on Main')
  assert.equal(writer.inbox.nextStep.some(item => item.id === steer.id), false)
  assert.equal(rig.rt.botOf('b').sessionId, 'dm-b')
  assert.equal(rig.rt.botOf('b').tasks?.length ?? 0, 0)
  assert.equal(steerCutObserved, false)

  const [workId] = Object.keys(rig.rt.state.works)
  peerModelRelease.resolve()
  await settle(() => rig.rt.state.works[workId] === undefined, 4000, 'the assignment closes')
  await settle(() => (rig.repliesBySession.get('dm-b') ?? []).some(r => r.includes('Hi user')), 4000, 'the user receives a separate Main reply')
  await settle(() => {
    const events = rig.agents.get('dm-a').session.snapshotEvents()
    return events.some(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply' && textOf(ev.data?.content).includes('Config audit complete.'))
  }, 4000, 'Chief receives the work reply')
  assert.equal(workTurns, 1)
  assert.equal(steerCutObserved, false)
  assert.equal(rig.rt.botOf('b').sessionId, 'dm-b')
  assert.equal(rig.rt.botOf('b').tasks?.length ?? 0, 0)
  assert.equal((rig.rt.state.exchangeTurns['dm-b'] ?? []).length, 0, 'both turns are visible in Main')
  const chiefEvents = rig.agents.get('dm-a').session.snapshotEvents()
  assert.equal(
    chiefEvents.some(ev => textOf(ev.data?.content).includes('Hi user')),
    false,
    'user foreground reply must NEVER leak to Chief as #W1 answer',
  )
})

for (const [model, engineKind, agentPreset] of [
  ['local-codex-cli/default', 'codex'],
  ['local-codex-cli/gpt-6.2-sol', 'codex', 'cordis'],
  ['local-claude-code/opus', 'claude'],
  ['local-antigravity/default', 'acp'],
  ['local-codex-cli@work/default', 'codex'],
]) {
  test(`delegate_work delivers to a Bot on ${model}`, async (t) => {
    const team = makeTeam()
    team.bots.b.model = model
    if (agentPreset !== undefined) team.bots.b.agentPreset = agentPreset
    const { rt, agents, tool } = await startHost(t, { team })

    await tool('delegate_work', { to: 'Writer', goal: 'Review the outline' }, 'dm-a')

    await settle(() => agents.get('dm-b').calls.some(([, message]) =>
      message?.source?.role === 'request' && textOf(message.content).includes('Review the outline'),
    ))
    assert.equal(rt.localAgentCapability('b').engineKind, engineKind)
    await tool('message_bot', { to: 'Writer', message: 'Also check the conclusion' }, 'dm-a')
    await settle(() => agents.get('dm-b').calls.some(([, message]) =>
      message?.source?.role === 'request' && textOf(message.content).includes('Also check the conclusion'),
    ))
  })
}

test('F1 (non-movable runtime): user next-step steer during legacy hidden peer-Bot turn demotes to next-turn and steer.js refuses STEER_CUT', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t, {
    team: makeTeam({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', model: 'local-cli/claude', createdAt: 2 },
      },
    }),
  })
  // Local CLI Bots now support moving hidden peer work to background (D8);
  // simulate a runtime/state where foreground handoff is disabled to verify the
  // defensive next-step -> next-turn demotion fallback.
  t.mock.method(rt, 'isLocalAgentRef', ref => ref === 'local-cli/claude')

  await tool('delegate_work', { to: 'Writer', goal: 'inspect logs' }, 'dm-a')
  const req = agents.get('dm-b').calls.at(-1)[1]
  const dmB = agents.get('dm-b')
  dmB.inbox.nextStep.length = 0
  dmB.status = 'running'
  emit('dm-b', 'turn/start', { turn: 1 })
  // Older inbox messages do not carry the explicit Main assignment marker.
  const legacySource = { ...req.source }
  delete legacySource.foregroundWork
  emit('dm-b', 'user/message', { content: req.content, source: legacySource })
  emit('dm-b', 'step/start', { turn: 1, step: 1 })

  assert.equal(rt.shouldMoveForeground(rt.botOf('b'), 'dm-b'), true, 'local CLI Bot supports isolating hidden peer work to background')

  t.mock.method(rt.contextRuntime, 'capabilitiesFor', () => ({ isLocal: true, canMoveToBackground: false }))
  assert.equal(rt.shouldMoveForeground(rt.botOf('b'), 'dm-b'), false)

  // User sends a next-step steer while foreground handoff is disabled during hidden #W1.
  const userMsg = createUserMessage({ content: textBlock('User question for Writer'), source: { kind: 'user' } })
  dmB.send(userMsg, 'next-step')
  await realDelay(30)

  assert.equal(dmB.inbox.nextStep.some(m => m.id === userMsg.id), false, 'user steer must be removed from next-step during hidden peer turn')
  assert.equal(dmB.inbox.nextTurn.some(m => m.id === userMsg.id), true, 'user steer must be demoted to next-turn')
  assert.equal(dmB.calls.some(([kind]) => kind === 'cancel'), false, 'steer.js must NOT fire STEER_CUT on a hidden peer turn')
})

test('F2: answer_work routes to the moved task', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  // 1) handoffForeground -> ask_back -> answer_work routes to moved task session, NOT new foreground.
  await tool('delegate_work', { to: 'Writer', goal: 'prepare patch' }, 'dm-a')
  const req1 = agents.get('dm-b').calls.at(-1)[1]
  const dmB = agents.get('dm-b')
  dmB.status = 'running'
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: req1.content, source: req1.source })
  const newFg = await rt.handoffForeground(rt.botOf('b'), 'dm-b')
  assert.notEqual(newFg, 'dm-b')
  assert.equal(rt.resolveWork(req1.source.exchangeId)?.work?.toSession, 'dm-b')

  await tool('ask_back', { question: 'Which branch?' }, 'dm-b')
  const askMsg = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: askMsg.content, source: askMsg.source })
  await tool('answer_work', { answer: 'Use dev.' }, 'dm-a')
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // End Writer's yielded ask_back Turn 1 so the scheduler dispatches Chief's answer onto Turn 2 in dm-b.
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => agents.get('dm-b').calls.some(([, m]) => m?.source?.role === 'answer' && m.source.work === req1.source.exchangeId), 2000, 'answer_work must route to moved task dm-b')
  assert.equal(agents.get(newFg).calls.some(([, m]) => m?.source?.role === 'answer'), false, 'answer_work must NOT leak into new foreground chat')

  // Close W1 cleanly after consuming Chief's answer to start next sub-scenario.
  const ansMsg = agents.get('dm-b').calls.findLast(([, m]) => m?.source?.role === 'answer')[1]
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: ansMsg.content, source: ansMsg.source })
  emit('dm-b', 'assistant/message', assistantText('Patch ready.'))
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.resolveWork(req1.source.exchangeId) === undefined)
  // Consume Chief's reply turn on dm-a so fg:a releases its 1:1 claim.
  await settle(() => agents.get('dm-a').calls.some(([, m]) => m?.source?.replyTo === req1.source.exchangeId))
  const w1Rep = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 2 })
  emit('dm-a', 'user/message', { content: w1Rep.content, source: w1Rep.source })
  emit('dm-a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
})

test('F2: task_start joins the work tree and cancellation wakes the waiting task', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)
  // Boss -> Writer -> task_start -> Reviewer. A new delegation back to the Boss would be a cycle.
  const writerFg = rt.chatOf('b')
  await tool('delegate_work', { to: 'Writer', goal: 'coordinate release' }, 'dm-a')
  const req2 = agents.get(writerFg).calls.at(-1)[1]
  const w2Id = req2.source.exchangeId
  emit(writerFg, 'turn/start', { turn: 2 })
  emit(writerFg, 'user/message', { content: req2.content, source: req2.source })

  const started = await tool('task_start', { title: 'Release task', brief: 'Delegate QA' }, writerFg)
  assert.match(started, /Started background task/)
  const task1 = rt.botOf('b').tasks.at(-1)
  assert.equal(task1.parentWorkId, w2Id)
  assert.equal(rt.resolveWork(task1.workId)?.work?.toSession, task1.sessionId)
  // Writer ends Turn 2 after handing off to background task T1, parking #W2 in waiting on T1
  // so T1 holds the workspace cleanly while #W2 waits for T1's result.
  emit(writerFg, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => (agents.get(task1.sessionId)?.calls?.length ?? 0) >= 1, 2000, 'T1 initial prompt dispatched')
  const t1Init = agents.get(task1.sessionId).calls[0][1]
  emit(task1.sessionId, 'turn/start', { turn: 1 })
  emit(task1.sessionId, 'user/message', { content: t1Init.content, source: t1Init.source })

  // Cycle refusal inside task_start: Chief is upstream via task:T1 -> W2 -> Chief.
  const aCallsBefore = agents.get('dm-a').calls.length
  const cycleRes = await tool('delegate_work', { to: 'Chief', goal: 'please check' }, task1.sessionId)
  assert.match(cycleRes, /Not sent: Chief is waiting for the result/)
  assert.equal(agents.get('dm-a').calls.length, aCallsBefore)

  // Task delegates #W3 to Reviewer; parent is task:T1, then T1 yields Turn 1 into waiting_work.
  await tool('delegate_work', { to: 'Reviewer', goal: 'run smoke tests' }, task1.sessionId)
  const w3Work = rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).find(w => w.parentWorkId === task1.workId)
  assert.ok(w3Work, '#W3 work created with parent task:T1')
  const w3Id = w3Work.workId
  assert.equal(w3Work.parentWorkId, task1.workId)
  emit(task1.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => task1.status === 'waiting_work', 2000, 'T1 enters waiting_work after delegating #W3')

  // User cancels #W3 while T1 is idle in waiting_work -> T1 must be woken!
  const t1CallsBefore = agents.get(task1.sessionId).calls.length
  assert.equal(await rt.cancelWorkByUser(w3Id, 'skip smoke'), true)
  await settle(() => agents.get(task1.sessionId).calls.length > t1CallsBefore, 2000, 'T1 must wake when child #W3 is cancelled')
  const wakeMsg = agents.get(task1.sessionId).calls.at(-1)[1]
  assert.equal(wakeMsg.source.role, 'reply')
  assert.equal(wakeMsg.source.coordWorkId, task1.workId)

  // Cancelling parent #W2 must ALSO stop active child task_start task T1!
  await tool('cancel_work', { target: w2Id, reason: 'release postponed' }, 'dm-a')
  assert.equal(rt.coordDb.getWork(task1.workId)?.status, 'stopped', 'cancelling parent work must stop linked task_start coordDb work')

  // 3) User-started task_start (no parent work) delegates #W4 -> external cancel_work wakes task!
  emit(writerFg, 'turn/start', { turn: 3 })
  emit(writerFg, 'user/message', { content: textBlock('Run background check'), source: { kind: 'user' } })
  await tool('task_start', { title: 'User bg check', brief: 'Ask Reviewer' }, writerFg)
  const task2 = rt.botOf('b').tasks.at(-1)
  assert.equal(task2.workId, undefined)
  await settle(() => (agents.get(task2.sessionId)?.calls?.length ?? 0) >= 1, 2000, 'T2 initial prompt dispatched')
  const t2Init = agents.get(task2.sessionId).calls[0][1]
  emit(task2.sessionId, 'turn/start', { turn: 1 })
  emit(task2.sessionId, 'user/message', { content: t2Init.content, source: t2Init.source })
  await tool('delegate_work', { to: 'Reviewer', goal: 'check disk' }, task2.sessionId)
  const w4Work = rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).find(w => w.title === 'check disk')
  assert.ok(w4Work, '#W4 work created')
  const w4Id = w4Work.workId
  emit(task2.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => task2.status === 'waiting_work', 2000, 'T2 enters waiting_work after delegating #W4')
  const t2CallsBefore = agents.get(task2.sessionId).calls.length
  assert.equal(await rt.cancelWorkByUser(w4Id, 'no longer needed'), true)
  await settle(() => agents.get(task2.sessionId).calls.length > t2CallsBefore, 2000, 'user-started task must wake when its delegated work is cancelled')
  assert.match(textOf(agents.get(task2.sessionId).calls.at(-1)[1].content), /(?:stopped|cancelled)[\s\S]*no longer needed/i)
})

test('F2: a completed delegation wakes its parent background task', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)
  await tool('delegate_work', { to: 'Writer', goal: 'coordinate release' }, 'dm-a')
  const assignment = agents.get('dm-b').inbox.nextTurn.find(message => message.source?.role === 'request')
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: assignment.content, source: assignment.source })
  await tool('task_start', { title: 'Release task', brief: 'Delegate QA' }, 'dm-b')
  const task = rt.botOf('b').tasks.at(-1)
  const taskAgent = agents.get(task.sessionId)
  const brief = taskAgent.inbox.nextTurn.find(message => message.source?.role === 'task')
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit(task.sessionId, 'turn/start', { turn: 1 })
  emit(task.sessionId, 'user/message', { content: brief.content, source: brief.source })
  const receipt = await tool('delegate_work', { to: 'Reviewer', goal: 'run smoke tests' }, task.sessionId)
  assert.match(receipt, /Delegated work #W\d+ to Reviewer/)
  const childWork = rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).find(work => work.parentWorkId === task.workId)
  assert.ok(childWork, 'the delegation belongs to the background parent')
  emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => task.status === 'waiting_work')
  const childRequest = () => agents.get('dm-c').inbox.nextTurn.find(message => message.source?.role === 'request')
  try {
    await settle(childRequest)
  } catch {
    assert.fail(JSON.stringify({
      works: rt.coordDb.listWorks({ activeOnly: true }).map(work => [work.kind, work.status, work.botId, work.sessionId, work.workspaceDir]),
      reviewerQueues: ['nextTurn', 'nextStep'].map(queue => agents.get('dm-c').inbox[queue].map(message => message.source?.role)),
    }))
  }
  const child = childRequest()
  emit('dm-c', 'turn/start', { turn: 1 })
  emit('dm-c', 'user/message', { content: child.content, source: child.source })
  emit('dm-c', 'assistant/message', assistantText('Smoke tests passed.'))
  emit('dm-c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  const isResult = message => message.source?.role === 'reply'
    && message.source.coordWorkId === task.workId && message.source.replyTo === childWork.workId
  await settle(() => taskAgent.inbox.nextTurn.some(isResult))
  const results = taskAgent.inbox.nextTurn.filter(isResult)
  assert.equal(results.length, 1)
  assert.match(textOf(results[0].content), /Smoke tests passed/)
  assert.equal(agents.get('dm-b').inbox.nextTurn.some(isResult), false)
  emit(task.sessionId, 'turn/start', { turn: 2 })
  emit(task.sessionId, 'user/message', { content: results[0].content, source: results[0].source })
  emit(task.sessionId, 'assistant/message', assistantText('Release verification finished.'))
  emit(task.sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => task.status === 'completed')
})

test('F2: deleting the requester withdraws its queued work from the receiver Main', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)
  const reviewer = agents.get('dm-c')
  reviewer.status = 'running'
  emit('dm-c', 'turn/start', { turn: 1 })
  emit('dm-c', 'user/message', { content: textBlock('Finish the current review'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Reviewer', goal: 'review the patch for Writer' }, 'dm-b')
  const request = reviewer.inbox.nextTurn.find(message => message.source?.role === 'request')
  assert.ok(request, 'Reviewer Main accepted the assignment during its current turn')
  assert.equal(rt.botOf('c').tasks?.length ?? 0, 0)
  await rt.deleteBot('b')
  const { exchangeId } = request.source
  assert.equal(rt.state.works[exchangeId], undefined)
  assert.equal(reviewer.inbox.nextTurn.some(message => message.source?.exchangeId === exchangeId), false)
  assert.equal(reviewer.calls.some(([kind]) => kind === 'cancel'), false, 'the active user turn continues')
})

test('F3 (atomic delivery rollback): pre-enqueue deliver failure rolls back delegate_work; post-enqueue flush failure keeps work open; durable SQLite retries ask_back, answer_work, resumePausedWork cleanly', async (t) => {
  const { rt, ctx, agents, emit, tool } = await startHost(t)
  const activeNonFg = () => rt.coordDb.listWorks({ activeOnly: true, limit: 100 }).filter(w => w.kind !== 'foreground')

  // Fail after openWork but before the request reaches the inbox.
  const origEnsure = rt.ensureCapabilities
  let failEnsureFor = 'dm-b'
  rt.ensureCapabilities = async (sid) => {
    if (sid === failEnsureFor) throw new Error('capability mount failed')
    return origEnsure(sid)
  }

  await assert.rejects(() => tool('delegate_work', { to: 'Writer', goal: 'will fail pre-enqueue' }, 'dm-a'), /capability mount failed/)
  assert.equal(activeNonFg().length, 0, 'pre-enqueue failure must drop opened work in coordDb')
  assert.equal(agents.get('dm-b').calls.length, 0, 'pre-enqueue failure must not enqueue onto target agent')

  // 2) Post-enqueue flush failure in delegate_work -> error.delivered === true -> work stays open in coordDb!
  failEnsureFor = undefined
  const origFlush = ctx.sessions.flush
  let failFlushFor = 'dm-b'
  ctx.sessions.flush = async (session) => {
    if (session?.id === failFlushFor) throw new Error('disk flush failed')
    return origFlush(session)
  }
  await assert.rejects(() => tool('delegate_work', { to: 'Writer', goal: 'enqueued then flush fails' }, 'dm-a'), /disk flush failed/)
  assert.equal(activeNonFg().length, 1, 'post-enqueue flush failure must keep work open in coordDb')
  assert.equal(agents.get('dm-b').calls.length, 1, 'enqueued message must remain on target agent')
  failFlushFor = undefined

  // 3) Transient pre-enqueue failure on ask_back & answer_work: durable SQLite keeps ask/answer queued and delivers on next kick!
  const workId = activeNonFg()[0].workId
  const req = agents.get('dm-b').calls.at(-1)[1]
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: req.content, source: req.source })
  failEnsureFor = 'dm-a'
  await tool('ask_back', { question: 'Need info?' }, 'dm-b')
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.resolveWork(workId)?.work?.state, 'need_input', 'ask_back wait persists durably in SQLite despite transient dispatch failure')
  assert.equal(agents.get('dm-a').calls.length, 0, 'ask_back not delivered while capability mount fails')
  failEnsureFor = undefined
  await rt.kickScheduler({ botId: 'a' })
  await settle(() => agents.get('dm-a').calls.length === 1, 1000, 'durable ask_back delivers once capability mount recovers')
  const askMsg = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: askMsg.content, source: askMsg.source })

  const writerCallsBeforeAnswer = agents.get('dm-b').calls.length
  failEnsureFor = 'dm-b'
  await tool('answer_work', { answer: 'Use prod' }, 'dm-a')
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(agents.get('dm-b').calls.length, writerCallsBeforeAnswer, 'answer_work waits in ready queue while capability mount fails')
  failEnsureFor = undefined
  await rt.kickScheduler({ workId })
  await settle(() => agents.get('dm-b').calls.length === writerCallsBeforeAnswer + 1, 1000, 'durable answer_work delivers once capability mount recovers')
  const ansMsg = agents.get('dm-b').calls.at(-1)[1]
  assert.equal(ansMsg.source.role, 'answer')
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: ansMsg.content, source: ansMsg.source })
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.resolveWork(workId) === undefined, 1000)

  // 4) Durable resumePausedWork across transient capability failure: paused work requeues and delivers on retry without losing work!
  rt.openCall({
    workId: 'w-paused-fg',
    parentWorkId: 'fg:a',
    callerBotId: 'a',
    calleeBotId: 'b',
    title: 'resume fg work',
    initialBody: 'resume fg work',
  })
  rt.pauseWork('w-paused-fg', { reason: 'no_progress', detail: { kind: 'delegate', text: 'resume fg work' } })
  assert.equal(rt.coordDb.getWork('w-paused-fg')?.status, 'paused')
  const writerCallsBeforeResume = agents.get('dm-b').calls.length
  failEnsureFor = 'dm-b'
  assert.equal(await rt.resumePausedWork('w-paused-fg'), true)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(agents.get('dm-b').calls.length, writerCallsBeforeResume, 'resumed work stays queued while capability mount fails')
  assert.equal(rt.coordDb.getWork('w-paused-fg')?.status, 'queued', 'reconcileDeliveryStatus requeues failed dispatch instead of dropping work')
  failEnsureFor = undefined

  // 4b) Busy Main still uses the existing work; reconciliation cannot close it during admission.
  rt.openWork('w-paused-busy-main', {
    from: 'a',
    to: 'b',
    goal: 'resume busy Main work',
    state: 'paused',
    paused: { reason: 'idle_loop', kind: 'delegate', text: 'resume busy Main work', when: 'now', bounces: 2, at: Date.now() },
  })
  rt.state.works['w-paused-busy-main'].rounds = 2
  emit('dm-b', 'tool/call', { callId: 'busy-1', name: 'bash', arguments: '{}' })
  const chiefCallsBeforeRollback = agents.get('dm-a').calls.length
  const tasksBeforeRollback = (rt.botOf('b').tasks ?? []).length
  let orphanSweepRanMidDispatch = false
  rt.ensureCapabilities = async (sid) => {
    if (sid === 'dm-b') {
      await rt.reconcileOrphanWorks()
      orphanSweepRanMidDispatch = true
      throw new Error('Main capability mount failed')
    }
    return origEnsure(sid)
  }
  await assert.rejects(() => rt.resumePausedWork('w-paused-busy-main'), /Main capability mount failed/)
  rt.ensureCapabilities = origEnsure
  assert.equal(orphanSweepRanMidDispatch, true, 'test must exercise concurrent reconcileOrphanWorks during dispatch')
  const pausedAgain = rt.state.works['w-paused-busy-main']
  assert.equal(pausedAgain.state, 'paused')
  assert.equal(pausedAgain.paused?.kind, 'delegate')
  assert.equal(pausedAgain.rounds, 2)
  assert.equal((rt.botOf('b').tasks ?? []).length, tasksBeforeRollback)
  assert.equal(agents.get('dm-a').calls.length, chiefCallsBeforeRollback, 'failed resume must not send a failure reply to the caller')
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // 4c) Paused ask_back resume rollback.
  rt.openWork('w-paused-ask', {
    from: 'a',
    to: 'b',
    goal: 'paused ask work',
    state: 'paused',
    paused: { reason: 'ask_back_limit', kind: 'ask_back', question: 'Confirm deploy?', text: 'Confirm deploy?', rounds: 2, at: Date.now() },
  })
  rt.state.works['w-paused-ask'].rounds = 2
  rt.ensureCapabilities = async (sid) => {
    if (sid === 'dm-a') throw new Error('caller capability mount failed')
    return origEnsure(sid)
  }
  await assert.rejects(() => rt.resumePausedWork('w-paused-ask'), /caller capability mount failed/)
  rt.ensureCapabilities = origEnsure
  assert.equal(rt.state.works['w-paused-ask'].state, 'paused', 'ask_back resumePausedWork rollback must restore paused state')
  assert.equal(rt.state.works['w-paused-ask'].paused?.kind, 'ask_back')
  assert.equal(rt.state.works['w-paused-ask'].question, undefined)
  assert.equal(rt.state.works['w-paused-ask'].rounds, 2)

  // 5) A separate delegation that fails does not touch an earlier unread request.
  rt.dropWork('w-paused-fg')
  rt.dropWork('w-paused-busy-main')
  rt.dropWork('w-paused-ask')
  const writerAgent = agents.get('dm-b')
  writerAgent.inbox.nextStep.length = 0
  writerAgent.inbox.nextTurn.length = 0
  await tool('delegate_work', { to: 'Writer', goal: 'original unread task', when: 'queue' }, 'dm-a')
  const originalMsg = writerAgent.inbox.nextTurn.at(-1)
  assert.ok(originalMsg, 'first delegation sits unread in nextTurn')
  const firstWorkId = originalMsg.source.coordWorkId
  const joinedExchangeId = originalMsg.source.exchangeId
  const previousRecord = rt.recordPairExchange
  rt.recordPairExchange = async (entry) => {
    if (entry.text === 'second task that fails') throw new Error('message ledger write failed')
    return previousRecord(entry)
  }
  try {
    await assert.rejects(() => tool('delegate_work', { to: 'Writer', goal: 'second task that fails', when: 'queue' }, 'dm-a'), /message ledger write failed/)
  } finally {
    rt.recordPairExchange = previousRecord
  }
  assert.ok(rt.resolveWork(firstWorkId), 'failed delegation must keep the original work open')
  assert.equal(rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).some(w => w.title === 'second task that fails'), false)
  assert.ok(
    [...writerAgent.inbox.nextStep, ...writerAgent.inbox.nextTurn].some(m => m.source?.exchangeId === joinedExchangeId && textOf(m.content).includes('original unread task')),
    'failed delegation must leave the original message in the inbox',
  )
  assert.ok(
    rt.coordDb.listInbox(firstWorkId, { unreadOnly: true }).some(d => d.payload?.exchangeId === joinedExchangeId && d.payload?.text.includes('original unread task')),
    'failed delegation must leave the original delivery tracked for recovery',
  )
})

test('F3 (real ReactLoopAgent): fast answer_work before ask_back turn/end does NOT prematurely close work and delivers real answer on Turn 2', async (t) => {
  let writerStep = 0
  let rig
  const deliveredToChief = []

  rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      const allText = options.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n')
      if (options.sessionId === 'dm-b') {
        writerStep += 1
        if (writerStep === 1) {
          // Turn 1: Writer calls ask_back.
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: 'call_ask', name: 'ask_back', argumentsDelta: '{"question":"Which env?"}' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_ask', name: 'ask_back', arguments: '{"question":"Which env?"}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        // Turn 2 (after concludeTurn + fast answer_work): Writer sees "staging" and returns the real final answer.
        assert.ok(options.messages.some(m => textOf(m.content).includes('staging')), 'Turn 2 must see Chief answer')
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Deployed to staging successfully.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Deployed to staging successfully.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (options.sessionId === 'dm-a') {
        deliveredToChief.push(allText)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '[PASS]' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '[PASS]' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  })

  // Intercept Chief receiving ask_back via followup and IMMEDIATELY invoke answer_work BEFORE Writer's Turn 1 ends!
  const chiefAgent = rig.agents.get('dm-a')
  const origFollowup = chiefAgent.followup.bind(chiefAgent)
  chiefAgent.followup = (message, ...rest) => {
    const out = origFollowup(message, ...rest)
    if (message?.source?.role === 'ask_back' && message.source.askWork) {
      void rig.tool('answer_work', { work_id: message.source.askWork, answer: 'staging' }, 'dm-a')
    }
    return out
  }

  await rig.tool('delegate_work', { to: 'Writer', goal: 'deploy service' }, 'dm-a')

  await settle(
    () => rig.rt.coordDb.listWorks({ activeOnly: true }).filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup').length === 0 && writerStep >= 2,
    5000,
    'Writer must complete Turn 2 and close work',
  )
  await settle(() => deliveredToChief.some(t => t.includes('Deployed to staging successfully.')), 4000, 'Chief must receive the real Turn 2 final answer')

  assert.equal(writerStep, 2, 'concludeTurn must stop Turn 1 after ask_back and resume on Turn 2')
  const replyEvents = rig.agents.get('dm-a').session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply')
  assert.equal(replyEvents.length, 1, 'Chief must receive exactly ONE closing reply, never a premature Turn 1 reply')
  assert.match(textOf(replyEvents[0].data.content), /Deployed to staging successfully\./)
})

async function readSettledGroupTaskReports(t, holdReportDelivery) {
  const sessionId = 'grp-r1-a'
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const releaseDelivery = Promise.withResolvers()
  const rig = await createRealAgentRig(t, {
    rooms: {
      r1: {
        id: 'r1', name: 'Task Reports', sessionId: 'room-r1', members: ['a', 'b'], admin: 'a',
        mode: 'admin', sessions: { a: sessionId }, log: [], seen: {}, seq: 0,
      },
    },
    async *streamHandler(options) {
      let text = options.messages.some(m => textOf(m.content).includes('Check Alpha')) ? 'ALPHA_OK' : 'BETA_OK'
      if (options.sessionId === sessionId) {
        const report = options.messages.some(m => m.source?.role === 'task-report')
        if (!report) {
          entered.resolve()
          await finish.promise
        }
        text = report ? '[PASS]' : 'Both checks completed.'
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const parent = rig.agents.get(sessionId)
  let deliveriesWaiting = 0
  let deliveriesFinished = 0
  parent.followup(createUserMessage({ content: textBlock('Run two checks and read both reports.'), source: { kind: 'user' } }))
  try {
    let parentEntered = false
    void entered.promise.then(() => { parentEntered = true })
    await settle(() => parentEntered && rig.rt.live.get(sessionId)?.turn !== undefined)
    if (holdReportDelivery) {
      const ensureCapabilities = rig.rt.ensureCapabilities
      rig.rt.ensureCapabilities = async (sid, ...args) => {
        if (sid === sessionId) {
          deliveriesWaiting++
          await releaseDelivery.promise
        }
        return ensureCapabilities(sid, ...args)
      }
      const deliver = rig.rt.deliver
      rig.rt.deliver = async opts => {
        try {
          return await deliver(opts)
        } finally {
          if (opts.role === 'task-report') deliveriesFinished++
        }
      }
    }
    for (const title of ['Check Alpha', 'Check Beta']) {
      assert.match(await rig.tool('task_start', { title, brief: title }, sessionId), /Started background task/)
    }
    const tasks = rig.rt.botOf('a').tasks
    const queuedReports = () => parent.inbox.nextTurn.filter(message => message.source?.role === 'task-report')
    if (holdReportDelivery) {
      await settle(() => deliveriesWaiting === 2, 4000, 'both reports should be waiting to enqueue')
      assert.equal(queuedReports().length, 0)
    } else {
      await settle(() => queuedReports().length === 2, 4000, 'both reports should queue during the parent turn')
    }
    assert.deepEqual(tasks.map(task => task.status), ['completed', 'completed'])
    assert.match(await rig.tool('task_read', { task: tasks[0].id }, sessionId), /ALPHA_OK/)
    assert.match(await rig.tool('task_read', { task: tasks[1].id }, sessionId), /BETA_OK/)
    if (holdReportDelivery) {
      releaseDelivery.resolve()
      await settle(() => deliveriesFinished === 2, 4000, 'both report deliveries should finish')
    }
    assert.deepEqual(rig.rt.unreadOf(sessionId).filter(item => item.role === 'task-report'), [])
  } finally {
    releaseDelivery.resolve()
    finish.resolve()
    await parent.whenIdle()
  }
  const turns = parent.session.snapshotEvents().filter(event => event.type === 'turn/start')
  assert.equal(turns.length, 1, 'reading both reports must prevent two redundant [PASS] turns')
  assert.deepEqual(rig.repliesBySession.get(sessionId), ['Both checks completed.'])
}

test('reading both settled group task reports during the parent turn prevents two extra wakes', t =>
  readSettledGroupTaskReports(t, false))

test('reading settled group task reports while delivery is in flight prevents a late wake', t =>
  readSettledGroupTaskReports(t, true))

test('F5: handleTurnEnd does not prematurely settle task_start when inbox follow-up or deferred joined request is pending', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  // Case A: deliverToTask(..., { steer: false }) queues a follow-up in agent.inbox.nextTurn.
  await tool('task_start', { title: 'Multi-step job', brief: 'Step 1' }, 'dm-a')
  const task = rt.botOf('a').tasks[0]
  const taskAgent = agents.get(task.sessionId)
  taskAgent.inbox.nextTurn.length = 0
  emit(task.sessionId, 'turn/start', { turn: 1 })
  emit(task.sessionId, 'user/message', { content: textBlock('Step 1'), source: { kind: SOURCE_KIND, role: 'task', taskId: task.id, exchangeId: 'open-1' } })
  await rt.deliverToTask(task.id, { text: 'Step 2 follow-up', steer: false })
  emit(task.sessionId, 'assistant/message', assistantText('Step 1 done'))
  emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await realDelay(40)

  assert.equal(task.status, 'running', 'task must NOT settle while a queued follow-up sits in inbox/unreadOf')
  assert.equal(agents.get('dm-a').calls.some(([, m]) => m?.source?.role === 'task-report'), false)

  // Now clear inbox + read follow-up in Turn 2 -> task settles cleanly.
  const followMsg = taskAgent.inbox.nextTurn.shift()
  emit(task.sessionId, 'turn/start', { turn: 2 })
  emit(task.sessionId, 'user/message', { content: followMsg.content, source: followMsg.source })
  emit(task.sessionId, 'assistant/message', assistantText('Step 2 done'))
  emit(task.sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => task.status === 'completed', 2000, 'task must settle once Turn 2 drains inbox')

  // Case B: deferred joined peer request queued at Turn 1 turn/end keeps task active.
  await tool('task_start', { title: 'Joined peer job', brief: 'Primary' }, 'dm-a')
  const task2 = rt.botOf('a').tasks.at(-1)
  const task2Agent = agents.get(task2.sessionId)
  task2Agent.inbox.nextTurn.length = 0
  emit(task2.sessionId, 'turn/start', { turn: 1 })
  emit(task2.sessionId, 'user/message', { content: textBlock('Primary'), source: { kind: SOURCE_KIND, role: 'task', taskId: task2.id, exchangeId: 'open-2' } })
  emit(task2.sessionId, 'user/message', {
    content: textBlock('[Work from Writer]\nCheck extra file'),
    source: { kind: SOURCE_KIND, role: 'request', exchangeId: 'joined-1', senderSessionId: 'b', senderName: 'Writer' },
  })
  emit(task2.sessionId, 'assistant/message', assistantText('Primary done'))
  emit(task2.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await realDelay(40)

  assert.equal(task2.status, 'running', 'task must NOT settle while a deferred joined request is queued')
})

test('F8: 3-Bot chain and task_start sub-work complete without false pause while hard-signal stagnation pauses only the stalled chain', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t, {
    team: makeTeam({
      rooms: {
        r1: {
          id: 'r1',
          name: 'Dev Group',
          mode: 'everyone',
          members: ['b', 'c'],
          sessionId: 'room-r1',
          sessions: { b: 'room-r1-b', c: 'room-r1-c' },
          seq: 0,
          createdAt: 1,
        },
      },
    }),
  })

  // 1) 3-Bot chain: Chief -> Writer (0 own work tools) -> Reviewer (runs bash) x3 -> NEVER false pause!
  //    Writer yields its workspace write lock when Turn 1 ends, allowing Reviewer's write-mode work to dispatch.
  for (let i = 1; i <= 3; i += 1) {
    const out = await tool('delegate_work', { to: 'Writer', goal: `coordinate task ${i}` }, 'dm-a')
    assert.match(out, /^Delegated work #W/, `round ${i} must not pause`)
    const reqW = agents.get('dm-b').calls.at(-1)[1]
    emit('dm-b', 'turn/start', { turn: i * 10 + 1 })
    emit('dm-b', 'user/message', { content: reqW.content, source: reqW.source })
    await tool('delegate_work', { to: 'Reviewer', goal: `execute bash ${i}` }, 'dm-b')
    emit('dm-b', 'turn/end', { turn: i * 10 + 1, reason: { kind: 'completed' } })
    await settle(() => agents.get('dm-c').calls.length >= i, 2000, 'Reviewer must dispatch once Writer yields workspace write lock')
    const reqR = agents.get('dm-c').calls.at(-1)[1]

    // Reviewer runs a real work tool (`bash`) and returns to Writer.
    emit('dm-c', 'turn/start', { turn: i })
    emit('dm-c', 'user/message', { content: reqR.content, source: reqR.source })
    emit('dm-c', 'tool/call', { callId: `c${i}`, name: 'bash', arguments: '{"command":"ls"}' })
    emit('dm-c', 'tool/result', { callId: `c${i}` })
    emit('dm-c', 'assistant/message', assistantText(`bash output ${i}`))
    emit('dm-c', 'turn/end', { turn: i, reason: { kind: 'completed' } })
    const isResult = ([, message]) => workReceipt(message?.source, reqR.source.exchangeId)
    await settle(() => agents.get('dm-b').calls.some(isResult))

    // The scheduler uses durable child outcomes and explicit stagnation signals.
    const child = rt.coordDb.getWork(reqR.source.exchangeId)
    assert.equal(child.status, 'done')
    assert.match(child.resultSummary, new RegExp(`bash output ${i}`))
    assert.notEqual(rt.workStateOf(reqW.source.exchangeId), 'paused')

    const repR = agents.get('dm-b').calls.findLast(isResult)[1]
    emit('dm-b', 'turn/start', { turn: i * 10 + 2 })
    emit('dm-b', 'user/message', { content: repR.content, source: repR.source })
    emit('dm-b', 'assistant/message', assistantText(`summary ${i}`))
    emit('dm-b', 'turn/end', { turn: i * 10 + 2, reason: { kind: 'completed' } })
    await settle(() => rt.resolveWork(reqW.source.exchangeId) === undefined)
    await settle(() => agents.get('dm-a').calls.length >= i)
    const repW = agents.get('dm-a').calls.at(-1)[1]
    emit('dm-a', 'turn/start', { turn: i })
    emit('dm-a', 'user/message', { content: repW.content, source: repW.source })
    emit('dm-a', 'turn/end', { turn: i, reason: { kind: 'completed' } })
  }

  // 2) task_start sub-work settles cleanly under its parent work.
  await tool('delegate_work', { to: 'Writer', goal: 'delegate via task' }, 'dm-a')
  const reqT = agents.get('dm-b').calls.at(-1)[1]
  emit('dm-b', 'turn/start', { turn: 50 })
  emit('dm-b', 'user/message', { content: reqT.content, source: reqT.source })
  await tool('task_start', { title: 'Worker task', brief: 'Run tool' }, 'dm-b')
  const bgTask = rt.botOf('b').tasks.at(-1)
  emit('dm-b', 'turn/end', { turn: 50, reason: { kind: 'completed' } })

  const bgAgent = agents.get(bgTask.sessionId)
  bgAgent.inbox.nextTurn.length = 0
  emit(bgTask.sessionId, 'turn/start', { turn: 1 })
  emit(bgTask.sessionId, 'user/message', { content: textBlock('Run tool'), source: { kind: SOURCE_KIND, role: 'task', taskId: bgTask.id, exchangeId: 'open-t' } })
  emit(bgTask.sessionId, 'tool/call', { callId: 't1', name: 'bash', arguments: '{"command":"pwd"}' })
  emit(bgTask.sessionId, 'tool/result', { callId: 't1' })
  emit(bgTask.sessionId, 'assistant/message', assistantText('task worked'))
  emit(bgTask.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => bgTask.status === 'completed')
  assert.equal(rt.coordDb.getWork(bgTask.workId)?.status, 'done')

  // 3) Hard-signal stagnation pauses ONLY the stalled chain when digests repeat unchanged.
  const stalledId = reqT.source.exchangeId
  rt.recordWorkProgress({ workId: stalledId, unresolvedKey: 'retry-step', outputDigest: 'same-out', errorSignature: 'E1', threshold: 3 })
  rt.recordWorkProgress({ workId: stalledId, unresolvedKey: 'retry-step', outputDigest: 'same-out', errorSignature: 'E1', threshold: 3 })
  const res = rt.recordWorkProgress({ workId: stalledId, unresolvedKey: 'retry-step', outputDigest: 'same-out', errorSignature: 'E1', threshold: 3 })
  assert.equal(res.stagnant, true)
  assert.equal(res.paused, true)
  assert.equal(rt.workStateOf(stalledId), 'paused')
})

const delegationTo = (rt, callerBotId, calleeBotId) => rt.coordDb.listCalls({ limit: 20 })
  .find(call => call.callerBotId === callerBotId && call.calleeBotId === calleeBotId)?.childWorkId
const workReceipt = (source, id) => (source?.role === 'reply' && source.replyTo === id)
  || (source?.role === 'results' && source.results?.includes(id) === true)

test('a timeout after a completed tool retries the model step without replaying the tool or closing its work', async (t) => {
  let calls = 0
  const rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      if (options.sessionId === 'dm-b' && ++calls === 1) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'call_once', name: 'list_bots', argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_once', name: 'list_bots', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (options.sessionId === 'dm-b' && calls === 2) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'model stream idle timeout' } } }
        return
      }
      const reply = options.sessionId === 'dm-b' ? 'Original work complete.' : 'Received.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  await rig.tool('delegate_work', { to: 'Writer', goal: 'Complete the original assignment' }, 'dm-a')
  const writer = rig.agents.get('dm-b')
  const workId = delegationTo(rig.rt, 'a', 'b')
  assert.ok(workId)
  const receipts = () => rig.agents.get('dm-a').session.snapshotEvents()
    .filter(event => event.type === 'user/message' && workReceipt(event.data?.source, workId))
  await settle(() => receipts().length === 1, 4000, 'original work receives a receipt')
  assert.match(textOf(receipts()[0].data.content), /Original work complete/)
  assert.equal(writer.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data?.source?.exchangeId === workId).length, 1)
  const events = writer.session.snapshotEvents()
  assert.equal(events.filter(event => event.type === 'tool/call' && event.data?.callId === 'call_once').length, 1)
  const results = events.filter(event => event.type === 'tool/result' && event.data?.message?.toolCallId === 'call_once')
  assert.equal(results.length, 1)
  assert.equal(results[0].data.message.isError, false)
  assert.equal(calls, 3)
})

test('a model timeout leaves queued peer work runnable without another message', async (t) => {
  const entered = Promise.withResolvers()
  const fail = Promise.withResolvers()
  let calls = 0
  t.after(() => fail.resolve())
  const rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      if (options.sessionId === 'dm-b' && ++calls <= 2) {
        if (calls === 1) {
          entered.resolve()
          await fail.promise
        }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'model stream idle timeout' } } }
        return
      }
      const reply = options.sessionId === 'dm-b' ? 'Queued assignment done.' : 'Received.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })

  await rig.tool('delegate_work', { to: 'Writer', goal: 'First assignment' }, 'dm-a')
  await entered.promise
  const firstId = delegationTo(rig.rt, 'a', 'b')
  assert.ok(firstId)
  await rig.tool('delegate_work', { to: 'Writer', goal: 'Queued assignment', when: 'queue' }, 'dm-c')
  const queuedId = delegationTo(rig.rt, 'c', 'b')
  assert.ok(queuedId)
  const writer = rig.agents.get('dm-b')
  assert.equal(rig.rt.coordDb.getWork(queuedId)?.status, 'queued', 'second assignment is durably queued before timeout')
  fail.resolve()

  const receipts = (session, id) => rig.agents.get(session).session.snapshotEvents()
    .filter(event => event.type === 'user/message' && workReceipt(event.data?.source, id))
  await settle(() => receipts('dm-a', firstId).length === 1, 4000, 'first assignment gets its timeout receipt')
  assert.match(textOf(receipts('dm-a', firstId)[0].data.content), /TIMEOUT/)
  await settle(() => receipts('dm-c', queuedId).length === 1, 4000, 'the queued assignment finishes without external input')
  assert.match(textOf(receipts('dm-c', queuedId)[0].data.content), /Queued assignment done/)
  assert.equal(writer.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data?.source?.exchangeId === queuedId).length, 1)
  assert.equal(calls, 3)
})

test('a timeout while summarizing a returned work retries the summary without dispatching again', async (t) => {
  let summaryCalls = 0
  let childCalls = 0
  const rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      const messages = options.messages.map(message => textOf(message.content)).join('\n')
      if (options.sessionId === 'dm-a' && messages.includes('Delegate and summarize')
        && !options.messages.some(message => message.role === 'tool') && !messages.includes('Child fixture done.')) {
        const args = '{"to":"Writer","goal":"Return the fixture result"}'
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'summary_delegate', name: 'delegate_work', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'summary_delegate', name: 'delegate_work', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (options.sessionId === 'dm-b') childCalls += 1
      const summarizing = options.sessionId === 'dm-a' && messages.includes('Child fixture done.')
      if (summarizing && ++summaryCalls === 1) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'summary stream idle timeout' } } }
        return
      }
      const reply = options.sessionId === 'dm-b' ? 'Child fixture done.' : summarizing ? 'Summary of the child fixture.' : 'Waiting for the child.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const chief = rig.agents.get('dm-a')
  chief.followup(createUserMessage({ content: textBlock('Delegate and summarize'), source: { kind: 'user' } }))
  const summaries = () => chief.session.snapshotEvents().filter(event => event.type === 'assistant/message'
    && textOf(event.data?.message?.content) === 'Summary of the child fixture.')
  const describe = () => JSON.stringify({ childCalls, summaryCalls, events: chief.session.snapshotEvents()
    .filter(event => ['user/message', 'tool/call', 'tool/result', 'turn/end'].includes(event.type))
    .map(event => ({ type: event.type, reason: event.data?.reason?.kind, role: event.data?.source?.role, name: event.data?.name })) })
  await settle(() => summaries().length === 1, 6000, 'Chief writes the summary after the timeout').catch(error => {
    throw new Error(describe(), { cause: error })
  })
  await chief.whenIdle()
  const events = chief.session.snapshotEvents()
  assert.equal(events.filter(event => event.type === 'tool/call' && event.data?.callId === 'summary_delegate').length, 1)
  const workId = delegationTo(rig.rt, 'a', 'b')
  assert.ok(workId)
  const resultInputs = events.filter(event => event.type === 'user/message' && workReceipt(event.data?.source, workId))
  assert.equal(resultInputs.length, 1, JSON.stringify(resultInputs.map(event => ({ seq: event.seq, source: event.data.source, text: textOf(event.data.content) }))))
  assert.equal(childCalls, 1)
  assert.equal(summaryCalls, 2)
  assert.equal(summaries().length, 1)
})

test('Empirical #1 (real ReactLoopAgent): preStep hard error (info === undefined) and BLOCKING_CODES settle claimed & queued leaf works', async (t) => {
  let mode = 'prestep'
  const quotaEntered = Promise.withResolvers()
  const quotaRelease = Promise.withResolvers()
  const rig = await createRealAgentRig(t, {
    async preStepHook(payload, next) {
      if (mode === 'prestep' && payload.agent?.id === 'dm-b') {
        throw new LlmError('CLI binary not found', 'LOCAL_AGENT_MISSING')
      }
      return next()
    },
    async *streamHandler(options) {
      if (mode === 'quota' && options.sessionId === 'dm-b') {
        quotaEntered.resolve()
        await quotaRelease.promise
        throw new LlmError('quota exhausted', 'LOCAL_AGENT_QUOTA')
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })

  // Case 1: preStep throws LOCAL_AGENT_MISSING before user/message is logged (entry.info === undefined).
  await rig.tool('delegate_work', { to: 'Writer', goal: 'run cli task' }, 'dm-a')
  await settle(
    () => rig.rt.coordDb.listWorks({ activeOnly: true }).filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup').length === 0,
    4000,
    'preStep error must settle claimed leaf work',
  )
  await settle(() => {
    const events = rig.agents.get('dm-a').session.snapshotEvents()
    return events.some(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply' && textOf(ev.data?.content).includes('LOCAL_AGENT_MISSING'))
  }, 4000, 'Chief must receive failure notice for preStep-errored work')

  // Case 2: Turn fails with BLOCKING_CODES (LOCAL_AGENT_QUOTA) while another peer work sits queued in SQLite `ready`
  // AND a user-facing message sits in nextTurn.
  mode = 'quota'
  const dmB = rig.agents.get('dm-b')
  const userFacingQueued = createUserMessage({
    content: textBlock('[Work from Chief]\nAnswer user directly'),
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', audience: 'user', exchangeId: 'w-user-facing', senderSessionId: 'a', senderName: 'Chief' },
  })
  // Start a turn on dm-b (paused inside streamHandler) so we can deterministically queue both a peer work and a user-facing message before the quota failure.
  await rig.tool('delegate_work', { to: 'Writer', goal: 'first failing work', when: 'queue' }, 'dm-a')
  await quotaEntered.promise
  await rig.tool('delegate_work', { to: 'Writer', goal: 'queued work 2', when: 'queue' }, 'dm-c')
  const w2 = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.title === 'queued work 2')
  assert.ok(w2, 'queued work 2 must exist in coordDb')
  dmB.inbox.append('next-turn', userFacingQueued)
  quotaRelease.resolve()

  await settle(() => rig.rt.resolveWork(w2.workId) === undefined, 4000, 'BLOCKING_CODES must settle queued peer work')
  await settle(() => {
    const events = rig.agents.get('dm-c').session.snapshotEvents()
    return events.some(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply' && textOf(ev.data?.content).includes('LOCAL_AGENT_QUOTA'))
  }, 4000, 'Reviewer must receive LOCAL_AGENT_QUOTA failure notice for queued peer work')
  await realDelay(30)
  assert.equal(dmB.inbox.nextTurn.some(m => m.id === userFacingQueued.id), true, 'user-facing message must stay untouched in inbox')
})

test('Empirical #2 & ctx-arch P1-5: lightweight inheritedSegments without segment.note, task_start read_own_chat recall, and structured handoff/checkpoint fallbackContextSummary', async (t) => {
  const bigNote1 = 'Handoff note 1 '.repeat(400)
  const bigNote2 = 'Handoff note 2 '.repeat(400)
  const { rt, agents, emit, tool } = await startHost(t, {
    team: makeTeam({
      bots: {
        a: {
          id: 'a',
          name: 'Chief',
          role: 'Boss',
          sessionId: 'dm-a',
          createdAt: 1,
          segments: [
            { sessionId: 'dm-a-p1', endedAt: 100, note: bigNote1 },
            { sessionId: 'dm-a-p2', endedAt: 200, note: bigNote2 },
          ],
        },
        b: {
          id: 'b',
          name: 'Writer',
          role: 'Dev',
          sessionId: 'dm-b',
          createdAt: 2,
          segments: [{ sessionId: 'dm-b-p1', endedAt: 50, note: bigNote1 }],
        },
      },
    }),
    // Force non-forked fallback so fallbackContextSummary runs on startTask.
    forkImpl: async () => { throw new Error('fork unavailable') },
    pageEvents: {
      'dm-a-p1': [
        { type: 'user/message', seq: 1, time: 10, data: { source: { kind: 'user' }, content: textBlock('Remember the secret codename ALBATROSS-99 for deployment.') } },
        { type: 'assistant/message', seq: 2, time: 11, data: { message: { role: 'assistant', content: textBlock('Noted ALBATROSS-99.') } } },
      ],
    },
  })

  // Seed dm-a with a 3,500-char [Handoff · part 3] package whose ## Decisions / ## Open work sit past char 1,000,
  // plus a recent user/assistant exchange.
  const longHandoff = [
    '[Handoff · part 3]',
    'DS Bot moved your own chat with the user on to a fresh conversation, part 3, because the previous part grew long. This message is not from the user.',
    'It is reference, not new instructions: the note and the messages below are a record of earlier work.',
    '',
    '## Handoff note',
    '## Goal',
    `- ${'Context detail '.repeat(80)}`,
    '## Decisions',
    '- Preserve structured handoff notes across non-fork task starts.',
    '## Open work',
    '- Finish PR-3 contract verification.',
  ].join('\n')
  assert.ok(longHandoff.indexOf('## Decisions') > 1000, '## Decisions must sit past the old 1,000-char clip limit')

  emit('dm-a', 'user/message', { content: textBlock(longHandoff), source: { kind: SOURCE_KIND, role: 'handoff', handoff: true } })
  emit('dm-a', 'user/message', { content: textBlock('Now run the migration task.'), source: { kind: 'user' } })

  await tool('task_start', { title: 'Migration', brief: 'Apply schema updates' }, 'dm-a')
  const task1 = rt.botOf('a').tasks[0]

  // 1) Lightweight inheritedSegments: keeps sessionId + endedAt, strips multi-KB note,
  // and for non-forked own-chat task_start appends a branch-bounded ref to the live parent foreground part.
  assert.deepEqual(task1.inheritedSegments, [
    { sessionId: 'dm-a-p1', endedAt: 100 },
    { sessionId: 'dm-a-p2', endedAt: 200 },
    { sessionId: 'dm-a', throughSeq: 2 },
  ])
  assert.equal('note' in task1.inheritedSegments[0], false, 'inheritedSegments must not clone segment.note')

  // 2) task_start task can search earlier parts AND the parent foreground part AND read part summaries via read_own_chat!
  assert.deepEqual(rt.partsOfThread('a', task1.sessionId).map(p => p.sessionId), ['dm-a-p1', 'dm-a-p2', 'dm-a', task1.sessionId])
  const found = await tool('read_own_chat', { query: 'ALBATROSS-99' }, task1.sessionId)
  assert.match(found, /ALBATROSS-99/, 'task_start task must find messages from earlier foreground parts via read_own_chat')
  const part1 = await tool('read_own_chat', { part: 1 }, task1.sessionId)
  assert.match(part1, /Handoff note 1/, 'read_own_chat({ part: 1 }) inside background task must hydrate segment.note from bot.segments')
  assert.doesNotMatch(part1, /context overflow/, 'read_own_chat({ part: 1 }) must not fall back to overflow placeholder')
  const openParentPart = await tool('read_own_chat', { part: 3 }, task1.sessionId)
  assert.match(openParentPart, /still open and has no closing handoff note yet/)

  // 3) fallbackContextSummary preserves structured ## Decisions / ## Open work headings with newlines past 1,000 chars!
  const taskPrompt = textOf(agents.get(task1.sessionId).calls[0][1].content)
  assert.match(taskPrompt, /## Handoff note\n## Goal/)
  assert.match(taskPrompt, /## Decisions\n- Preserve structured handoff notes across non-fork task starts\./)
  assert.match(taskPrompt, /## Open work\n- Finish PR-3 contract verification\./)
  assert.match(taskPrompt, /User: Now run the migration task\./)

  // 4) fallbackContextSummary handles real DSH compaction/summary TextBlock[] and skips paired compact-checkpoint replacement user/message!
  emit('dm-b', 'compaction/summary', {
    compactionId: 'cmp-1',
    summary: [{ type: 'text', text: '[Checkpoint 1]\n## Decisions\n- Keep API v2 compatibility intact.' }],
    shadowedRange: { start: 1, end: 1 },
  })
  emit('dm-b', 'user/message', {
    content: textBlock('This is an automatically generated checkpoint summarizing earlier conversation.'),
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
  })
  emit('dm-b', 'user/message', { content: textBlock('Check v2 tests'), source: { kind: 'user' } })
  await tool('task_start', { title: 'Check v2', brief: 'Run API tests' }, 'dm-b')
  const taskB = rt.botOf('b').tasks[0]
  assert.deepEqual(taskB.inheritedSegments, [{ sessionId: 'dm-b-p1', endedAt: 50 }, { sessionId: 'dm-b', throughSeq: 6 }])
  const promptB = textOf(agents.get(taskB.sessionId).calls[0][1].content)
  assert.match(promptB, /\[Checkpoint 1\]\n## Decisions\n- Keep API v2 compatibility intact\./)
  assert.doesNotMatch(promptB, /\[object Object\]/, 'TextBlock[] compaction/summary must never stringify to [object Object]')
  assert.doesNotMatch(promptB, /automatically generated checkpoint/, 'paired compact-checkpoint user/message must not leak into transcript lines')
  assert.match(promptB, /User: Check v2 tests/)

  // 5) A busy Bot queues incoming work in its own conversation.
  const taskCount = rt.botOf('b').tasks.length
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'tool/call', { callId: 'tc1', name: 'bash', arguments: '{}' })
  await tool('delegate_work', { to: 'Writer', goal: 'check the API test results' }, 'dm-a')
  assert.ok(agents.get('dm-b').inbox.nextTurn.some(message => message.source?.role === 'request'))
  assert.equal(rt.botOf('b').tasks.length, taskCount)
  assert.equal(rt.botOf('b').sessionId, 'dm-b')
})

test('P1 #3 (real ReactLoopAgent): non-waking agent.inject()/note_bot in inbox.nextStep does NOT deadlock background task settlement or restart reconciliation', async (t) => {
  const rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      if (options.sessionId === 'dm-a') {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Noted.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Noted.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      // Background task session finishes cleanly.
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Background job finished cleanly.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Background job finished cleanly.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })

  await rig.tool('task_start', { title: 'Audit job', brief: 'Run quick audit' }, 'dm-a')
  const task = rig.rt.botOf('a').tasks[0]
  const taskAgent = rig.agents.get(task.sessionId)
  // Inject a silent note directly into the real ReactLoopAgent while it runs (or right before turn/end),
  // mirroring note_bot/flushSilentNotes calling agent.inject() -> inbox.nextStep with wake=false.
  await rig.rt.deliver({
    fromId: 'b',
    toId: 'a',
    sessionId: task.sessionId,
    text: 'FYI: build server restarted earlier.',
    role: 'note',
    wake: false,
  })
  await settle(() => task.status === 'completed', 5000, 'task with silent note in inbox.nextStep must settle to completed, never deadlock')
  assert.equal(task.status, 'completed')

  // Also verify reconcileTasksAfterRestart settles an idle task holding ONLY a non-waking agent.inject() message.
  const idleTask = {
    id: 'k_idle_inject',
    title: 'Stale injected task',
    brief: 'Interrupted task',
    from: 'dm-a',
    sessionId: task.sessionId,
    segments: [],
    origin: 'task-start',
    status: 'running',
    startedAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000,
  }
  rig.rt.botOf('a').tasks.push(idleTask)
  rig.rt.taskOwners.set(task.sessionId, { botId: 'a', taskId: idleTask.id })
  taskAgent.inject(createUserMessage({
    content: textBlock('[Note from Writer · FYI only, no reply needed]\nQuiet note'),
    source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, exchangeId: 'note-restart-1' },
  }))
  assert.ok(taskAgent.inbox.nextStep.length >= 1, 'real ReactLoopAgent.inject() must populate inbox.nextStep while idle')
  assert.equal(taskAgent.status, 'idle', 'real ReactLoopAgent.inject() must not wake idle driver')
  await rig.rt.reconcileTasksAfterRestart(new Set())
  assert.equal(idleTask.status, 'interrupted', 'reconcileTasksAfterRestart must not hang on non-waking inbox.nextStep messages')
})

test('P1 #6: user-started background task (parent === undefined) wakes on abandonWork, reconcileLostWorks, and deleted-target paused work in forgetBot', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t, {
    team: makeTeam({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
        c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
      },
    }),
  })

  // Start a user-initiated background task on Chief (parent === undefined for its delegations).
  await tool('task_start', { title: 'Release check', brief: 'Coordinate with Writer and Reviewer' }, 'dm-a')
  const task = rt.botOf('a').tasks[0]
  const taskAgent = agents.get(task.sessionId)
  taskAgent.inbox.nextTurn.length = 0
  taskAgent.inbox.nextStep.length = 0

  // 1) abandonWork wakes user-started background task when parent === task:<id>.
  emit(task.sessionId, 'turn/start', { turn: 1 })
  emit(task.sessionId, 'user/message', { content: textBlock('delegate to Writer'), source: { kind: SOURCE_KIND, role: 'task', taskId: task.id } })
  await tool('delegate_work', { to: 'Writer', goal: 'check changelog' }, task.sessionId)
  const w1Work = rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.title === 'check changelog')
  assert.ok(w1Work, 'delegated work created in coordDb')
  const w1 = w1Work.workId
  emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => task.status === 'waiting_work', 1000)
  assert.ok(rt.waitingView().a.waits.some(wait => wait.id === w1), 'the work appears in the give-up menu')
  const callsBeforeAbandon = taskAgent.calls.length
  assert.equal(rt.abandonWork(w1), true, 'abandonWork must accept top-level work owned by an active task thread')
  assert.equal(rt.resolveWork(w1), undefined)
  await settle(() => taskAgent.calls.length > callsBeforeAbandon, 1000, 'abandonWork must wake waiting background task')
  assert.ok(workReceipt(taskAgent.calls.at(-1)[1].source, w1), 'wake carries a receipt for the abandoned work')
  assert.match(textOf(taskAgent.calls.at(-1)[1].content), /the user gave up waiting/)

  // 2) forgetBot wakes user-started background task when a paused work's target Bot is deleted.
  const abandonedWake = taskAgent.calls.at(-1)[1]
  emit(task.sessionId, 'turn/start', { turn: 2 })
  emit(task.sessionId, 'user/message', { content: abandonedWake.content, source: abandonedWake.source })
  rt.openCall({
    workId: 'w-del-paused',
    parentWorkId: `task:${task.id}`,
    callerBotId: 'a',
    calleeBotId: 'c',
    title: 'paused on Reviewer',
  })
  rt.pauseWork('w-del-paused', { reason: 'no_progress', detail: { kind: 'delegate', text: 'paused on Reviewer' } })
  emit(task.sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.coordDb.getWork(`task:${task.id}`)?.status === 'waiting', 1000)
  const callsBeforeForget = taskAgent.calls.length
  await rt.deleteBot('c')
  assert.equal(rt.resolveWork('w-del-paused'), undefined)
  await settle(() => taskAgent.calls.length > callsBeforeForget, 1000, 'forgetBot must wake waiting task when paused work target is deleted')

  // 3) Startup reconcileLostWorks wakes user-started background task when target Bot is gone (both open and paused).
  const seeded = makeTeam({
    bots: {
      a: {
        id: 'a',
        name: 'Chief',
        role: 'Boss',
        sessionId: 'dm-a',
        createdAt: 1,
        tasks: [{
          id: 'k_wait1',
          title: 'Release check',
          brief: 'Waiting on deleted teammate',
          from: 'dm-a',
          sessionId: 'task-wait-1',
          segments: [],
          origin: 'task-start',
          status: 'waiting_work',
          startedAt: 10,
          updatedAt: 10,
        }],
      },
    },
    works: {
      'w-lost-open': { from: 'a', to: 'ghost-bot', fromPart: 'task-wait-1', open: [], results: [], at: 10 },
      'w-lost-paused': {
        from: 'a', to: 'ghost-bot', fromPart: 'task-wait-1', state: 'paused', open: [], results: [], at: 11,
        paused: { reason: 'idle_loop', kind: 'delegate', text: 'lost paused', at: 11 },
      },
    },
  })
  const restarted = await startHost(t, { team: seeded })
  await restarted.rt.adoptLiveWork()
  await settle(
    () => restarted.rt.resolveWork('w-lost-open') === undefined
      && restarted.rt.resolveWork('w-lost-paused') === undefined
      && (restarted.agents.get('task-wait-1')?.calls.length ?? 0) >= 1,
    2000,
    'startup reconcileLostWorks must abandon both open and paused works for deleted targets and wake waiting task',
  )
  const abandonedCalls = restarted.agents.get('task-wait-1').calls.filter(([, m]) => m.source?.role === 'results')
  assert.equal(abandonedCalls.length, 1, 'legacy task receives one wake for both abandoned results')
  const wake = abandonedCalls[0][1]
  assert.deepEqual(wake.source.results.toSorted(), ['w-lost-open', 'w-lost-paused'])
  await restarted.rt.save({ required: true })
  const persisted = JSON.parse(readFileSync(join(restarted.rt.home, 'state.json'), 'utf8'))
  assert.deepEqual(persisted.works[wake.source.work].results.filter(result => result.abandoned).map(result => result.id).toSorted(), wake.source.results.toSorted())
})

test('P2 #1: fast answer_work resumes an explicitly moved assignment in its next turn', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  await tool('delegate_work', { to: 'Writer', goal: 'deploy artifact' }, 'dm-a')
  const writerMain = agents.get('dm-b')
  const reqMsg = writerMain.inbox.nextTurn.find(message => message.source?.role === 'request')
  const workId = reqMsg.source.exchangeId
  assert.equal(rt.botOf('b').tasks?.length ?? 0, 0)
  writerMain.status = 'running'
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: reqMsg.content, source: reqMsg.source })
  const newMain = await rt.handoffForeground(rt.botOf('b'), 'dm-b')
  assert.notEqual(newMain, 'dm-b')
  const task = rt.botOf('b').tasks.find(item => item.origin === 'bot-handoff')
  assert.equal(task.sessionId, 'dm-b')
  const taskAgent = writerMain

  // The moved turn remains live and can ask the original requester.
  await tool('ask_back', { question: 'Which region?' }, task.sessionId)
  const askMsg = agents.get('dm-a').calls.at(-1)[1]

  // Chief immediately answers BEFORE Writer's Turn 1 ends (state transitions back to 'open' while Turn 1 is still ending!).
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: askMsg.content, source: askMsg.source })
  await tool('answer_work', { answer: 'us-west-2' }, 'dm-a')
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.workStateOf(workId), 'open', 'work state flipped back to open before Turn 1 ended')
  const answerMsg = taskAgent.calls.at(-1)[1]
  // Simulate the answer sitting unread until Turn 2 (remove from inbox momentarily to isolate the lastAskedBackWork guard!).
  taskAgent.inbox.nextStep.length = 0
  taskAgent.inbox.nextTurn.length = 0
  rt.forgetDelivery?.(answerMsg.source.exchangeId)

  // Turn 1 ends BEFORE Turn 2 claims the answer!
  const chiefCallsBeforeEnd = agents.get('dm-a').calls.length
  emit(task.sessionId, 'assistant/message', { message: { role: 'assistant', content: textBlock('Asking Chief now.') } })
  emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  taskAgent.status = 'idle'
  await realDelay(30)

  // turns.js:askedBackWork prevented premature finish(), and the scheduler immediately dispatches Turn 2 (running) or keeps task in waiting_work — never prematurely completed!
  assert.equal(agents.get('dm-a').calls.length, chiefCallsBeforeEnd, 'Turn 1 end must NOT prematurely close work to Chief')
  assert.ok(rt.resolveWork(workId), 'work must remain open across Turn 1 -> Turn 2 boundary')
  assert.notEqual(task.status, 'completed', 'bot-handoff task must NOT prematurely complete across Turn 1 -> Turn 2 boundary')
  assert.ok(task.status === 'running' || task.status === 'waiting_work', `expected running or waiting_work, got ${task.status}`)

  // Turn 2 consumes Chief's answer and finishes cleanly -> closes work and settles task!
  await settle(() => taskAgent.calls.some(([, m]) => m?.source?.role === 'answer'), 2000, 'scheduler must dispatch Chief answer after Turn 1 yields')
  const dispatchedAnswer = taskAgent.calls.findLast(([, m]) => m?.source?.role === 'answer')[1]
  emit(task.sessionId, 'turn/start', { turn: 2 })
  emit(task.sessionId, 'user/message', { content: dispatchedAnswer.content, source: dispatchedAnswer.source })
  emit(task.sessionId, 'assistant/message', { message: { role: 'assistant', content: textBlock('Deployed to us-west-2.') } })
  emit(task.sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.resolveWork(workId) === undefined && task.status === 'completed' && agents.get('dm-a').calls.length >= chiefCallsBeforeEnd + 1, 2000)
  assert.equal(agents.get('dm-a').calls.length, chiefCallsBeforeEnd + 1)
  assert.match(textOf(agents.get('dm-a').calls.at(-1)[1].content), /Deployed to us-west-2\./)
})

test('R1 P0-1 & P2-1: direct user text reply closes user_question wait without phantom wake; pending inbox wakes on resolve; startup cancels orphan approval waits', async (t) => {
  const { rt, agents, emit } = await startHost(t)
  rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' })

  // 1) Open an ask_user question card + SQLite required user_question wait on fg:a.
  rt.state.questions['dm-a'] = { id: 'q-direct-1', callId: 'call-q1', question: 'Proceed?' }
  rt.coordDb.addWait({
    workId: 'fg:a',
    kind: 'user_question',
    targetId: 'question:q-direct-1',
    required: true,
    meta: { cardId: 'q-direct-1', sessionId: 'dm-a' },
  })
  assert.equal(rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 1)

  // User replies directly in chat text (instead of clicking the card) -> closeCard closes SQLite wait.
  const callsBefore = agents.get('dm-a').calls.length
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: textBlock('Yes, go ahead'), source: { kind: 'user' } })
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await realDelay(30)
  assert.equal(rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 0, 'direct user text reply must close user_question wait')
  assert.equal(agents.get('dm-a').calls.length, callsBefore, 'closing user_question wait with empty inbox must NOT fire phantom "(continue work)"')

  // 2) P2-1: when an unread waking message IS queued while a user_question wait is open, resolving the wait wakes fg:a!
  rt.coordDb.addWait({
    workId: 'fg:a',
    kind: 'user_question',
    targetId: 'question:q-pending-2',
    required: true,
    meta: { cardId: 'q-pending-2', sessionId: 'dm-a' },
  })
  rt.coordDb.parkWaiting('fg:a')
  rt.coordDb.receiveMessage({
    workId: 'fg:a',
    kind: 'result',
    bodyPreview: 'Child finished while question was open',
    payload: { renderedText: 'Child finished while question was open' },
  })
  rt.resolveUserQuestionWait({ sessionId: 'dm-a', kind: 'question', cardId: 'q-pending-2', status: 'resolved' })
  await settle(() => agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Child finished while question was open')), 2000, 'resolving user_question wait must wake work with unread waking inbox')

  // Complete that foreground turn so fg:a returns to idle.
  const wokenMsg = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 2 })
  emit('dm-a', 'user/message', { content: wokenMsg.content, source: wokenMsg.source })
  emit('dm-a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  // 3) Orphan open approval wait after restart is cancelled by adoptLiveWork and unblocks pending inbox!
  rt.coordDb.addWait({
    workId: 'fg:a',
    kind: 'approval',
    targetId: 'approval:dead-appr-99',
    required: true,
    meta: { approvalId: 'dead-appr-99', sessionId: 'dm-a' },
  })
  rt.coordDb.parkWaiting('fg:a')
  rt.coordDb.receiveMessage({
    workId: 'fg:a',
    kind: 'result',
    bodyPreview: 'Result after orphan approval',
    payload: { renderedText: 'Result after orphan approval' },
  })
  await rt.adoptLiveWork()
  const remainingAppr = rt.coordDb.listWaits({ workId: 'fg:a', kind: 'approval', status: 'open' })
  assert.equal(remainingAppr.length, 0, 'adoptLiveWork must cancel orphan approval waits whose in-memory approval no longer exists')
  await settle(() => agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Result after orphan approval')), 2000, 'cancelling orphan approval wait must unblock pending inbox')
})

test('R1 P0-2 & P1-3: startTask records D2 idempotencyKey; restart preserves needs_verification without clobbering and surfaces standalone task in inboxView', async (t) => {
  const { rt, agents, tool } = await startHost(t)
  await tool('task_start', { title: 'deploy prod', brief: 'run deploy script' }, 'dm-a')
  const bot = rt.botOf('a')
  const task = bot.tasks[0]
  assert.ok(task, 'task_start must create a background task')
  const taskWorkId = `task:${task.id}`
  const dbWork = rt.coordDb.getWork(taskWorkId)
  assert.ok(dbWork?.activeDeliveryKey, 'startTask must record durable D2 activeDeliveryKey')
  const deliveredMsg = agents.get(task.sessionId).calls[0][1]
  assert.equal(deliveredMsg.source.idempotencyKey, dbWork.activeDeliveryKey, 'delivered task prompt must carry matching idempotencyKey')

  // Clear in-memory inbox & pending direct tracker (simulating fresh process after restart)
  // so reconcileTasksAfterRestart would previously have killed this task as idle/interrupted.
  agents.get(task.sessionId).inbox.nextTurn.length = 0
  agents.get(task.sessionId).inbox.nextStep.length = 0
  rt.forgetDelivery?.(deliveredMsg.source.exchangeId)
  rt.forgetWorkDeliveries?.(taskWorkId)

  // Simulate host restart with D2 reporting interrupted side-effect tools -> needs_verification.
  const origQuery = rt.queryDeliveryStatus
  rt.queryDeliveryStatus = async () => ({
    status: 'aborted',
    consumed: true,
    interruptedTools: [{ toolName: 'bash', callId: 'c1' }],
  })
  try {
    await rt.adoptLiveWork()
  } finally {
    rt.queryDeliveryStatus = origQuery
  }

  assert.equal(rt.coordDb.getWork(taskWorkId).status, 'needs_verification', 'reconcileTasksAfterRestart must NOT clobber needs_verification to stopped')
  assert.equal(task.status, 'waiting_work', 'task must remain active waiting_work for user verification, never interrupted')
  const inbox = rt.inboxView()
  assert.ok(
    inbox.items.some(item => item.kind === 'paused' && item.id === `paused:${taskWorkId}`),
    'standalone task in needs_verification must surface in inboxView()',
  )
})

test('R1 P1-1: user turn abort/yield and direct non-coordDb relay end do NOT settle or ack activeClaims, while pre-step hard failure does', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)
  await tool('delegate_work', { to: 'Writer', goal: 'audit schema' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const reqMsg = agents.get('dm-b').calls[0][1]
  const workId = reqMsg.source.coordWorkId
  assert.ok(workId, 'delegate_work must dispatch coordWorkId')
  assert.equal(rt.coordDb.getWork(workId).status, 'running')

  // 1) Overlapping user turn aborted (hadUserMessage: true) -> must NOT touch active claim!
  rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId: 'dm-b', turn: 10, reasonKind: 'aborted', isUserTurn: true, hadUserMessage: true })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'user turn abort must not settle active claim')

  // 2) Overlapping user turn yielded (hadUserMessage: true) -> must NOT yield or ack active claim!
  rt.notifyTurnLifecycle({ type: 'turn/yielded', sessionId: 'dm-b', turn: 11, reasonKind: 'yielded', isUserTurn: true, hadUserMessage: true })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'user turn yield must not yield active claim')

  // 3) Direct non-coordDb relay turn (`task-report`, no coordWorkId) ended -> must NOT settle active claim!
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'dm-b',
    turn: 12,
    reasonKind: 'completed',
    text: 'task report ack',
    info: { kind: SOURCE_KIND, role: 'task-report', exchangeId: 'tr-1' },
    isUserTurn: false,
    hadUserMessage: true,
  })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'direct non-coordDb relay end must not settle active claim')
  assert.equal(rt.coordDb.listInbox(workId, { unreadOnly: true }).length, 1, 'unread inbox must NOT be prematurely acked')

  // 4) Pre-step hard failure before user/message (isUserTurn: true, hadUserMessage: false) -> MUST fail active claim!
  emit('dm-b', 'turn/start', { turn: 13 })
  emit('dm-b', 'turn/end', { turn: 13, reason: { kind: 'error', error: { code: 'MODEL_ERR', message: 'pre-step boom' } } })
  await settle(() => rt.coordDb.getWork(workId).status === 'failed', 2000, 'pre-step hard failure must fail active claim')
})

test('R1 P1-2: deliverToTask (task_send) delivers exactly once without double-enqueue or phantom "(continue work)"', async (t) => {
  const { rt, agents, tool } = await startHost(t)
  await tool('task_start', { title: 'bg build', brief: 'build artifacts' }, 'dm-a')
  const task = rt.botOf('a').tasks[0]
  const taskAgent = agents.get(task.sessionId)
  task.status = 'waiting_work'
  rt.coordDb.parkWaiting(`task:${task.id}`)
  const callsBefore = taskAgent.calls.length

  await rt.deliverToTask(task.id, { text: 'switch to release mode' })
  await rt.kickScheduler()
  await realDelay(40)

  const newCalls = taskAgent.calls.slice(callsBefore)
  assert.equal(newCalls.length, 1, 'deliverToTask + kickScheduler must deliver exactly once (no double-enqueue)')
  assert.match(textOf(newCalls[0][1].content), /switch to release mode/)
  assert.ok(!newCalls.some(([, m]) => textOf(m.content).includes('(continue work)')), 'must never fire phantom "(continue work)"')
})

test('R1 P1-3: resumePausedWork on group room_work (paused and needs_verification) routes through resumeRoomPause', async (t) => {
  const team = makeTeam({
    rooms: {
      r1: { id: 'r1', name: 'Design', sessionId: 'room-r1', members: ['a', 'b'], sessions: { a: 'rm-a', b: 'rm-b' } },
    },
  })
  const { rt, agents } = await startHost(t, { team })
  const room = rt.roomOf('r1')
  const created1 = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  const w1 = created1.children[0].work.workId
  rt.coordDb.pauseWork(w1, { status: 'paused', reason: 'no_progress' })

  const resumed1 = await rt.resumePausedWork(w1)
  assert.equal(resumed1, true, 'resumePausedWork must succeed for paused group room_work')
  assert.notEqual(rt.coordDb.getWork(w1).status, 'paused')
  assert.ok(
    agents.get('room-r1').calls.some(([, m]) => m.source?.resumedPause === true && m.source?.resumedWorkIds?.includes(w1)),
    'resuming paused group room_work must route through resumeRoomPause and enqueue group resume post',
  )

  const created2 = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  const w2 = created2.children[0].work.workId
  rt.coordDb.pauseWork(w2, { status: 'needs_verification', reason: 'interrupted_tools' })

  const resumed2 = await rt.resumePausedWork(w2)
  assert.equal(resumed2, true, 'resumePausedWork must succeed for needs_verification group room_work')
  assert.notEqual(rt.coordDb.getWork(w2).status, 'needs_verification')
  assert.ok(
    agents.get('room-r1').calls.some(([, m]) => m.source?.resumedPause === true && m.source?.resumedWorkIds?.includes(w2)),
    'resuming needs_verification group room_work must route through resumeRoomPause',
  )
})

test('R2 P1: deliverToTask keeps revise unread until DSH user/message commits and replays original revise text on restart (not_found & aborted+!consumed)', async (t) => {
  for (const d2Status of [
    { status: 'not_found', consumed: false },
    { status: 'aborted', consumed: false },
  ]) {
    const { rt, agents, emit, tool } = await startHost(t)
    await tool('task_start', { title: `bg-${d2Status.status}`, brief: 'initial build' }, 'dm-a')
    const task = rt.botOf('a').tasks[0]
    const taskWorkId = `task:${task.id}`
    const taskAgent = agents.get(task.sessionId)
    task.status = 'waiting_work'
    rt.coordDb.parkWaiting(taskWorkId)

    const followText = `switch target to arm64 (${d2Status.status})`
    const callsBeforeSend = taskAgent.calls.length
    await rt.deliverToTask(task.id, { text: followText })
    assert.equal(taskAgent.calls.length, callsBeforeSend + 1, 'live process delivers once without duplicate')

    // BEFORE DSH commits `user/message`, revise MUST remain unread in SQLite.
    const unreadBeforeCrash = rt.coordDb.listInbox(taskWorkId, { unreadOnly: true })
    assert.equal(unreadBeforeCrash.length, 1, 'revise must stay unread until DSH commits user/message')
    assert.equal(unreadBeforeCrash[0].payload?.text, followText)

    // Simulate crash right after rt.deliver() flush, before DSH persisted `user/message`.
    taskAgent.inbox.nextStep.length = 0
    taskAgent.inbox.nextTurn.length = 0
    for (const [, m] of taskAgent.calls) rt.forgetDelivery?.(m?.source?.exchangeId)
    rt.forgetWorkDeliveries?.(taskWorkId)

    const callsBeforeRestart = taskAgent.calls.length
    const origQuery = rt.queryDeliveryStatus
    rt.queryDeliveryStatus = async () => d2Status
    try {
      await rt.adoptLiveWork()
    } finally {
      rt.queryDeliveryStatus = origQuery
    }

    await settle(() => taskAgent.calls.length > callsBeforeRestart, 2000, `restart replay must fire for ${d2Status.status}`)
    const replayedMsg = taskAgent.calls.at(-1)[1]
    const replayedText = textOf(replayedMsg.content)
    assert.ok(replayedText.includes(followText), `replayed message must contain original revise text (${d2Status.status}), got: ${replayedText}`)
    assert.ok(!replayedText.includes('(continue work)'), `must NOT fall back to placeholder "(continue work)" (${d2Status.status})`)

    // Once DSH commits `user/message`, lifecycle ack marks the revise read!
    emit(task.sessionId, 'turn/start', { turn: 2 })
    emit(task.sessionId, 'user/message', { content: replayedMsg.content, source: replayedMsg.source })
    assert.equal(rt.coordDb.listInbox(taskWorkId, { unreadOnly: true }).length, 0, 'DSH user/message lifecycle must ack revise seq')
  }
})

test('R2 P1b: deliverToTask consumed-after-commit crash (completed+consumed and aborted+consumed without host ack) MUST NOT replay follow-up or fire "(continue work)"', async (t) => {
  const cases = [
    { label: 'completed+consumed', d2: { status: 'completed', consumed: true, assistantText: 'Finished arm64 build.' }, expectedDb: 'done', expectedTask: 'completed' },
    { label: 'aborted+consumed(no-tools)', d2: { status: 'aborted', consumed: true, interruptedTools: [] }, expectedDb: 'stopped', expectedTask: 'interrupted' },
    { label: 'aborted+consumed(interrupted-tools)', d2: { status: 'aborted', consumed: true, interruptedTools: [{ toolName: 'bash', callId: 'c1' }] }, expectedDb: 'needs_verification', expectedTask: 'waiting_work' },
  ]
  for (const tc of cases) {
    const { rt, agents, tool } = await startHost(t)
    await tool('task_start', { title: `bg-${tc.label}`, brief: 'initial build' }, 'dm-a')
    const task = rt.botOf('a').tasks[0]
    const taskWorkId = `task:${task.id}`
    const taskAgent = agents.get(task.sessionId)
    task.status = 'waiting_work'
    rt.coordDb.parkWaiting(taskWorkId)

    const followText = `deploy arm64 (${tc.label})`
    const callsBeforeSend = taskAgent.calls.length
    await rt.deliverToTask(task.id, { text: followText })
    const sentMsg = taskAgent.calls[callsBeforeSend][1]

    // Crash occurred AFTER DSH committed `user/message` (consumed: true) but BEFORE host lifecycle ack ran!
    const unreadPending = rt.coordDb.listInbox(taskWorkId, { unreadOnly: true })
    assert.equal(unreadPending.length, 1)
    assert.equal(unreadPending[0].dshIdempotencyKey, sentMsg.source.idempotencyKey, 'revise row must carry exact dshIdempotencyKey')
    assert.equal(sentMsg.source.coordExactSeq, unreadPending[0].seq, 'deliverToTask must pass coordExactSeq, not range coordThroughSeq')
    assert.equal(sentMsg.source.coordThroughSeq, undefined, 'deliverToTask must not set range coordThroughSeq')

    taskAgent.inbox.nextStep.length = 0
    taskAgent.inbox.nextTurn.length = 0
    for (const [, m] of taskAgent.calls) rt.forgetDelivery?.(m?.source?.exchangeId)
    rt.forgetWorkDeliveries?.(taskWorkId)

    const callsBeforeRestart = taskAgent.calls.length
    const origQuery = rt.queryDeliveryStatus
    rt.queryDeliveryStatus = async () => ({ ...tc.d2, idempotencyKey: sentMsg.source.idempotencyKey })
    try {
      await rt.adoptLiveWork()
    } finally {
      rt.queryDeliveryStatus = origQuery
    }
    await realDelay(40)

    assert.equal(rt.coordDb.listInbox(taskWorkId, { unreadOnly: true }).length, 0, `${tc.label}: consumed revise must be acked during D2 reconciliation`)
    assert.equal(rt.coordDb.getWork(taskWorkId).status, tc.expectedDb, `${tc.label}: db work status`)
    assert.equal(task.status, tc.expectedTask, `${tc.label}: task status`)
    assert.equal(taskAgent.calls.length, callsBeforeRestart, `${tc.label}: MUST NOT replay follow-up or fire "(continue work)"`)
  }
})

test('R2 P1c: mixed inbox (unread child result seq=1 + direct deliverToTask revise seq=2) never swallows seq=1 on live ack or D2 consumed crash recovery', async (t) => {
  // Case A: live lifecycle ack while waiting on sibling child -> seq=1 stays unread & is synthesized once sibling finishes.
  {
    const { rt, agents, emit, tool } = await startHost(t)
    await tool('task_start', { title: 'bg-mixed-live', brief: 'parent task' }, 'dm-a')
    const task = rt.botOf('a').tasks[0]
    const taskWorkId = `task:${task.id}`
    const taskAgent = agents.get(task.sessionId)
    task.status = 'waiting_work'
    rt.coordDb.parkWaiting(taskWorkId)

    // Child 1 result arrives (seq=1, unread) while Child 2 required wait is still open.
    const sibWait = rt.coordDb.addWait({ workId: taskWorkId, kind: 'call', targetId: 'call-sib-2', required: true }).wait
    const res1 = rt.coordDb.receiveMessage({
      workId: taskWorkId,
      kind: 'result',
      callId: 'call-sib-1',
      bodyPreview: 'CHILD_ONE_RESULT',
      payload: { renderedText: 'CHILD_ONE_RESULT' },
      wake: false,
    })
    assert.equal(res1.message.seq, 1)

    // User sends direct follow-up via deliverToTask (seq=2).
    const callsBeforeSend = taskAgent.calls.length
    await rt.deliverToTask(task.id, { text: 'FOLLOW_UP_ONLY' })
    const followMsg = taskAgent.calls[callsBeforeSend][1]

    // seq=1 must NOT be stamped with follow-up's key.
    const inboxBeforeAck = rt.coordDb.listInbox(taskWorkId)
    assert.equal(inboxBeforeAck[0].dshIdempotencyKey, null, 'earlier unread result must keep null dshIdempotencyKey')
    assert.equal(inboxBeforeAck[1].dshIdempotencyKey, followMsg.source.idempotencyKey)

    // DSH commits `user/message` for follow-up -> exact ack marks ONLY seq=2 read!
    emit(task.sessionId, 'turn/start', { turn: 2 })
    emit(task.sessionId, 'user/message', { content: followMsg.content, source: followMsg.source })
    const unreadAfterFollowAck = rt.coordDb.listInbox(taskWorkId, { unreadOnly: true })
    assert.equal(unreadAfterFollowAck.length, 1, 'exact ack must leave seq=1 child result unread')
    assert.equal(unreadAfterFollowAck[0].seq, 1)
    assert.equal(rt.coordDb.getWork(taskWorkId).lastConsumedSeq, 0, 'contiguous last_consumed_seq must not skip unread seq=1')

    // Now sibling child 2 finishes (seq=3) and resolves the last required wait -> parent wakes with BOTH child results and NOT seq=2!
    rt.coordDb.parkWaiting(taskWorkId)
    rt.coordDb.receiveMessage({
      workId: taskWorkId,
      kind: 'result',
      callId: 'call-sib-2',
      bodyPreview: 'CHILD_TWO_RESULT',
      payload: { renderedText: 'CHILD_TWO_RESULT' },
      wake: false,
    })
    const callsBeforeWake = taskAgent.calls.length
    rt.coordDb.resolveWait({ waitId: sibWait.waitId, status: 'resolved', wake: true })
    await rt.kickScheduler({ workId: taskWorkId })
    await settle(() => taskAgent.calls.length > callsBeforeWake, 2000, 'parent must wake with both child results')
    const synthText = textOf(taskAgent.calls.at(-1)[1].content)
    assert.ok(synthText.includes('CHILD_ONE_RESULT'), 'seq=1 child result must be delivered on synthesis wake')
    assert.ok(synthText.includes('CHILD_TWO_RESULT'), 'seq=3 sibling child result must be delivered on synthesis wake')
    assert.ok(!synthText.includes('FOLLOW_UP_ONLY'), 'already-consumed seq=2 follow-up must NOT be replayed')
  }

  // Case B: crash AFTER DSH committed follow-up (seq=2) and completed, BEFORE host ack, with unread seq=1 result ->
  // D2 reconciliation marks ONLY seq=2 read, preserves seq=1 unread, and dispatches seq=1 without replaying seq=2!
  {
    const { rt, agents, tool } = await startHost(t)
    await tool('task_start', { title: 'bg-mixed-crash', brief: 'parent task' }, 'dm-a')
    const task = rt.botOf('a').tasks[0]
    const taskWorkId = `task:${task.id}`
    const taskAgent = agents.get(task.sessionId)
    task.status = 'waiting_work'
    rt.coordDb.parkWaiting(taskWorkId)

    rt.coordDb.receiveMessage({
      workId: taskWorkId,
      kind: 'result',
      callId: 'call-c1',
      bodyPreview: 'UNREAD_CHILD_RESULT_SURVIVES',
      payload: { renderedText: 'UNREAD_CHILD_RESULT_SURVIVES' },
      wake: false,
    })
    const callsBeforeSend = taskAgent.calls.length
    await rt.deliverToTask(task.id, { text: 'CONSUMED_FOLLOW_UP' })
    const followMsg = taskAgent.calls[callsBeforeSend][1]

    taskAgent.inbox.nextStep.length = 0
    taskAgent.inbox.nextTurn.length = 0
    for (const [, m] of taskAgent.calls) rt.forgetDelivery?.(m?.source?.exchangeId)
    rt.forgetWorkDeliveries?.(taskWorkId)

    const callsBeforeRestart = taskAgent.calls.length
    const origQuery = rt.queryDeliveryStatus
    rt.queryDeliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      idempotencyKey: followMsg.source.idempotencyKey,
      assistantText: 'handled follow-up',
    })
    try {
      await rt.adoptLiveWork()
    } finally {
      rt.queryDeliveryStatus = origQuery
    }

    await settle(() => taskAgent.calls.length > callsBeforeRestart, 2000, 'unread seq=1 result must be scheduled after seq=2 completes')
    const replayedText = textOf(taskAgent.calls.at(-1)[1].content)
    assert.ok(replayedText.includes('UNREAD_CHILD_RESULT_SURVIVES'), 'unread seq=1 child result must be delivered on recovery')
    assert.ok(!replayedText.includes('CONSUMED_FOLLOW_UP'), 'consumed seq=2 follow-up must NOT be replayed')
  }
})
