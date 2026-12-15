import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
      prompt: async ({ sessionId, mode, content, requestId }) => {
        const message = createUserMessage({ content, source: { kind: 'user', rpcId: requestId } })
        const agent = agents.get(sessionId)
        if (mode === 'steer') agent.steer(message)
        else agent.followup(message)
      },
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
        prompt: async ({ sessionId, mode, content, requestId }) => {
          const agent = agents.get(sessionId)
          const message = createUserMessage({ content, source: { kind: 'user', rpcId: requestId } })
          if (mode === 'steer') agent.steer(message)
          else agent.followup(message)
        },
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
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const run = index => (index < chain.length ? chain[index](payload, () => run(index + 1)) : next())
    if (typeof preStepHook === 'function') {
      const res = await preStepHook(payload, () => run(0))
      if (res !== undefined) return res
    }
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
  const requestId = 'user-steer-behind-peer-work'
  await rig.rt.sendUser({ sessionId: 'dm-b', mode: 'steer', content: textBlock('Hello Writer'), requestId })
  await settle(() => writer.inbox.nextTurn.some(item => item.source.rpcId === requestId), 4000, 'steer waits on Main')
  assert.equal(writer.inbox.nextStep.some(item => item.source.rpcId === requestId), false)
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
  const writerEvents = writer.session.snapshotEvents()
  const assignmentAt = writerEvents.findIndex(event => event.type === 'user/message' && textOf(event.data.content).includes('audit config'))
  const steeredAt = writerEvents.findIndex(event => event.type === 'user/message' && event.data.source?.rpcId === requestId)
  assert.ok(assignmentAt >= 0 && steeredAt > assignmentAt)
  const assignmentEnd = writerEvents.slice(assignmentAt + 1, steeredAt).find(event => event.type === 'turn/end')
  assert.ok(assignmentEnd, 'the user input belongs to a later turn')
  assert.deepEqual(rig.rt.state.exchangeTurns['dm-b'], [assignmentEnd.data.turn], 'only internal work is hidden from the user chat')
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

test('F1: user steer during a legacy hidden peer-Bot turn demotes to next-turn without STEER_CUT', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t, {
    team: makeTeam({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', model: 'local-cli/claude', createdAt: 2 },
      },
    }),
  })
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

  const requestId = 'user-followup'
  await rt.sendUser({ sessionId: 'dm-b', content: textBlock('User question for Writer'), mode: 'steer', requestId })

  assert.equal(dmB.inbox.nextStep.some(m => m.source.rpcId === requestId), false, 'user steer must stay out of next-step during hidden peer turn')
  assert.equal(dmB.inbox.nextTurn.some(m => m.source.rpcId === requestId), true, 'user steer must be demoted to next-turn')
  assert.equal(dmB.calls.some(([kind]) => kind === 'cancel'), false, 'steer.js must NOT fire STEER_CUT on a hidden peer turn')
})

test('F2: deleting the requester withdraws its queued work from the receiver Main', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)
  const reviewer = agents.get('dm-c')
  reviewer.status = 'running'
  emit('dm-c', 'turn/start', { turn: 1 })
  emit('dm-c', 'user/message', { content: textBlock('Finish the current review'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Reviewer', goal: 'review the patch for Writer' }, 'dm-b')
  const requestWork = rt.coordDb.listWorks({ botId: 'c', activeOnly: true, limit: null })
    .find(work => work.kind === 'task' && work.parentWorkId === 'fg:b' && work.title === 'review the patch for Writer')
  assert.ok(requestWork, 'Reviewer Main accepted the assignment during its current turn')
  const request = rt.coordDb.listInbox(requestWork.workId, { unreadOnly: true, limit: 1 })[0]
  assert.ok(request, 'Reviewer Main accepted the assignment during its current turn')
  assert.equal(rt.botOf('c').tasks?.length ?? 0, 0)
  await rt.deleteBot('b')
  assert.equal(rt.coordDb.getWork(requestWork.workId).status, 'stopped')
  assert.equal(rt.coordDb.peekReady({ workId: requestWork.workId }).length, 0)
  assert.equal(reviewer.inbox.nextTurn.some(message => message.source?.coordWorkId === requestWork.workId), false)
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
      rt.reconcileScheduler({ reason: 'test_resume_paused_work' })
      orphanSweepRanMidDispatch = true
      throw new Error('Main capability mount failed')
    }
    return origEnsure(sid)
  }
  await assert.rejects(() => rt.resumePausedWork('w-paused-busy-main'), /Main capability mount failed/)
  rt.ensureCapabilities = origEnsure
  assert.equal(orphanSweepRanMidDispatch, true, 'test must exercise scheduler reconciliation during dispatch')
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

test('F8: 3-Bot chain completes without false pause while hard-signal stagnation pauses only the stalled chain', async (t) => {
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
  //    Reviewer dispatches concurrently without waiting on a folder-level write lock.
  for (let i = 1; i <= 3; i += 1) {
    const out = await tool('delegate_work', { to: 'Writer', goal: `coordinate task ${i}` }, 'dm-a')
    assert.match(out, /^Delegated work #W/, `round ${i} must not pause`)
    const reqW = agents.get('dm-b').calls.at(-1)[1]
    emit('dm-b', 'turn/start', { turn: i * 10 + 1 })
    emit('dm-b', 'user/message', { content: reqW.content, source: reqW.source })
    await tool('delegate_work', { to: 'Reviewer', goal: `execute bash ${i}` }, 'dm-b')
    emit('dm-b', 'turn/end', { turn: i * 10 + 1, reason: { kind: 'completed' } })
    await settle(() => agents.get('dm-c').calls.length >= i, 2000, 'Reviewer must dispatch immediately')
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


  // 2) Hard-signal stagnation pauses ONLY the stalled chain when digests repeat unchanged.
  await tool("delegate_work", { to: "Writer", goal: "stagnation check" }, "dm-a")
  const reqT = agents.get("dm-b").calls.at(-1)[1]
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

test('a timed-out assignment retries twice while queued peer work also finishes without another message', async (t) => {
  const entered = Promise.withResolvers()
  const fail = Promise.withResolvers()
  let firstCalls = 0
  let queuedCalls = 0
  t.after(() => fail.resolve())
  const rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      let reply = 'Received.'
      if (options.sessionId === 'dm-b') {
        const firstId = delegationTo(rig.rt, 'a', 'b')
        const queuedId = delegationTo(rig.rt, 'c', 'b')
        if (rig.rt.hasActiveWorkClaim(firstId)) {
          firstCalls += 1
          if (firstCalls <= 2) {
            if (firstCalls === 1) {
              entered.resolve()
              await fail.promise
            }
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'model stream idle timeout' } } }
            return
          }
          reply = 'First assignment recovered.'
        } else {
          assert.equal(rig.rt.hasActiveWorkClaim(queuedId), true, 'Writer is currently running the queued assignment')
          queuedCalls += 1
          reply = 'Queued assignment done.'
        }
      }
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
  await settle(() => receipts('dm-a', firstId).length > 0 && receipts('dm-c', queuedId).length > 0, 8000, 'both assignments finish without external input')
  await Promise.all([...rig.agents.values()].map(agent => agent.whenIdle()))
  assert.deepEqual(receipts('dm-a', firstId).map(event => event.data.content).map(textOf).map(text => text.split('\n').at(-1)), ['First assignment recovered.'])
  assert.deepEqual(receipts('dm-c', queuedId).map(event => event.data.content).map(textOf).map(text => text.split('\n').at(-1)), ['Queued assignment done.'])
  assert.deepEqual(receipts('dm-a', queuedId), [])
  assert.deepEqual(receipts('dm-c', firstId), [])
  assert.equal(writer.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data?.source?.exchangeId === queuedId).length, 1)
  assert.equal(firstCalls, 3)
  assert.equal(queuedCalls, 1)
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
    const replyAt = events.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply' && textOf(ev.data?.content).includes('LOCAL_AGENT_MISSING'))
    return replyAt !== -1 && events.slice(replyAt + 1).some(ev => ev.type === 'turn/end')
  }, 4000, 'Chief must receive and finish the failure notice for preStep-errored work')
  assert.equal(rig.agents.get('dm-b').inbox.nextTurn.some(message => textOf(message.content).includes('run cli task')), false)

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
  // Mirror real DSH ReactLoopAgent inbox-claim events so D2 proves turn 13 carried this delivery
  // (without D2 proof, an unrelated user turn failing pre-commit must NOT touch activeClaim).
  const dmB = agents.get('dm-b')
  dmB.session.events.length = 0
  dmB.inbox.nextTurn.length = 0
  emit('dm-b', 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: reqMsg.id ?? 'm-prestep', source: reqMsg.source }] })
  emit('dm-b', 'turn/start', { turn: 13 })
  emit('dm-b', 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' })
  emit('dm-b', 'turn/end', { turn: 13, reason: { kind: 'error', error: { code: 'MODEL_ERR', message: 'pre-step boom' } } })
  await settle(() => rt.coordDb.getWork(workId).status === 'failed', 2000, 'pre-step hard failure must fail active claim')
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
