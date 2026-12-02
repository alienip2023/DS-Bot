import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const waitFor = async (check, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(r => setTimeout(r, 10))
  }
}

const makeTeam = (over = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    b: { id: 'b', name: 'Helper', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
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
})

async function startEnv() {
  const team = makeTeam()
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-fg-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const agentMap = new Map()
  const deliveries = []
  let seqId = 0

  const makeAgent = (id) => {
    const events = []
    const followups = []
    const injected = []
    const cancelled = []
    const session = {
      id,
      header: { cwd: workDir },
      events,
      _appending: false,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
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
        if (session._appending) throw new Error('session append cannot reenter while another append is being published')
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) { list.splice(at, 1); return true }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      inbox,
      send: (msg, target = 'next-turn') => { inbox.append(target, msg) },
      followup: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject: (msg) => { injected.push(msg) },
      cancel: (cause) => cancelled.push(cause),
      followups,
      injected,
      cancelled,
    }
    agentMap.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => {
        const sessionId = `ses-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      fork: async () => {
        const sessionId = `fork-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => {
        return { agent: agentMap.get(sessionId) ?? makeAgent(sessionId) }
      },
      selectModel: async () => {},
      prompt: async ({ sessionId, mode, content, requestId }) => {
        const agent = agentMap.get(sessionId)
        const message = { id: requestId, role: 'user', content, source: { kind: 'user', rpcId: requestId } }
        if (mode === 'steer') agent.steer(message)
        else agent.followup(message)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  ctx.connection.fetch.register = () => () => {}
  Object.assign(ctx, { get: name => (name === 'agents' ? agentMap : origGet(name)) })

  const rt = createRuntime(ctx, { home })
  await rt.load()
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    deliveries.push(opts)
    return origDeliver(opts)
  }

  const tool = name => rt.teamTools.find(item => item.name === name)
  const emit = async (sessionId, type, data = {}) => {
    const agent = agentMap.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    agent.session._appending = true
    try {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) await listener(agent.session, event)
      }
    } finally {
      agent.session._appending = false
    }
    if (type === 'agent/inbox/spliced') {
      for (const message of data.inserted ?? []) {
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      }
    }
    await new Promise(r => setTimeout(r, 0))
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, agentMap, deliveries, tool, emit, stop }
}

const execOf = (agent, callId = 'c1') => ({ agent, callId, name: 'message_bot', signal: AbortSignal.timeout(10_000) })

test('peer Bot assignments accepted while busy stay in Main when the user steers', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  dmB.followup = msg => dmB.inbox.append('next-turn', msg)
  dmB.steer = msg => dmB.inbox.append('next-step', msg)

  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'tool/call', { callId: 'tc-fg', name: 'bash', arguments: '{}' })

  const res = await env.tool('message_bot').execute({ to: 'Helper', message: 'Check API contract' }, execOf(dmA))
  assert.match(res, /^Delivered to Helper\./)
  assert.equal(env.rt.botOf('b').sessionId, 'dm-b')
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  assert.equal(dmB.inbox.nextStep.length, 0)
  assert.equal(dmB.inbox.nextTurn.length, 1)
  const [request] = dmB.inbox.nextTurn
  assert.equal(request.source.foregroundWork, true)
  assert.match(request.content[0].text, /Check API contract/)

  await env.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  dmB.inbox.remove(request.id)
  await env.emit('dm-b', 'turn/start', { turn: 2 })
  await env.emit('dm-b', 'user/message', { ...request, message: request })
  await env.emit('dm-b', 'tool/call', { callId: 'tc-work', name: 'bash', arguments: '{}' })

  const content = [{ type: 'text', text: 'What should I review next?' }]
  await env.rt.sendUser({ sessionId: 'dm-b', content, mode: 'steer', requestId: 'user-followup' })

  assert.equal(env.rt.botOf('b').sessionId, 'dm-b', 'a user steer must not move a Main assignment into a background task')
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  assert.equal(dmB.inbox.nextStep.length, 0)
  assert.deepEqual(dmB.inbox.nextTurn.map(message => message.content), [content], 'the user input must remain queued on Main')

  dmB.status = 'idle'
  await env.emit('dm-b', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'API contract verified.' }] } })
  await env.emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const replies = () => env.deliveries.filter(d => d.toId === 'a' && d.role === 'reply' && d.replyTo === request.source.exchangeId)
  await waitFor(() => replies().length > 0)
  assert.equal(replies().length, 1)
  assert.match(replies()[0].text, /API contract verified\./)
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)
})

test('Main dispatch rolls back a rejected request and retains an uncertain one', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  dmB.followup = msg => dmB.inbox.append('next-turn', msg)
  await env.emit('dm-b', 'turn/start', { turn: 1 })

  const resolveAgent = env.ctx.sessionController.resolveAgent
  let lookups = 0
  env.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-b' && ++lookups === 2) throw new Error('recipient unavailable before admission')
    return resolveAgent(id)
  }
  await assert.rejects(
    () => env.tool('message_bot').execute({ to: 'Helper', message: 'Rejected request' }, execOf(dmA)),
    /recipient unavailable before admission/,
  )
  assert.equal(dmB.inbox.nextTurn.length, 0)
  assert.deepEqual(env.rt.unreadOf('dm-b'), [])
  assert.deepEqual(env.rt.state.works, {})

  env.ctx.sessionController.resolveAgent = resolveAgent
  env.ctx.sessions.flush = async () => { throw new Error('flush outcome unknown') }
  await assert.rejects(
    () => env.tool('message_bot').execute({ to: 'Helper', message: 'Uncertain request' }, execOf(dmA)),
    /flush outcome unknown/,
  )
  assert.equal(dmB.inbox.nextTurn.length, 1)
  const [pending] = dmB.inbox.nextTurn
  assert.deepEqual(Object.keys(env.rt.state.works), [pending.source.exchangeId])
  assert.deepEqual(env.rt.unreadOf('dm-b').map(item => item.exchangeId), [pending.source.exchangeId])
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  assert.equal(env.deliveries.filter(d => d.toId === 'a' && d.role === 'reply').length, 0)
})

test('long (>20k) Main assignment reply holding attachLong does not send a false stopped receipt', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  dmB.followup = msg => dmB.inbox.append('next-turn', msg)

  // Hold attachLong unresolved only for the >20k reply (not the short incoming request).
  let releaseAttach
  const origAttachLong = env.rt.attachLong
  env.rt.attachLong = async (text, name) => {
    if (text.length <= 20_000) return origAttachLong(text, name)
    return new Promise((resolve) => {
      releaseAttach = () => resolve({ text: text.slice(0, 100), files: [], length: text.length })
    })
  }

  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'tool/call', { callId: 'tc1', name: 'bash', arguments: '{}' })
  const res = await env.tool('message_bot').execute({ to: 'Helper', message: 'Long audit' }, execOf(dmA))
  assert.match(res, /^Delivered to Helper\./)
  const [request] = dmB.inbox.nextTurn
  const { exchangeId } = request.source
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  await env.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(dmB.inbox.remove(request.id), true)
  await env.emit('dm-b', 'turn/start', { turn: 2 })
  await env.emit('dm-b', 'user/message', { ...request, message: request })
  const longText = 'X'.repeat(25_000)
  await env.emit('dm-b', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: longText }] } })
  dmB.status = 'idle'
  await env.emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await waitFor(() => releaseAttach !== undefined)
  assert.equal(typeof releaseAttach, 'function')

  // While attachLong is still pending, zero false "stopped" replies must have been sent!
  assert.equal(env.deliveries.filter(d => d.toId === 'a' && d.role === 'reply').length, 0)

  // Release attachLong -> single real reply lands cleanly.
  releaseAttach()
  await waitFor(() => env.deliveries.some(d => d.toId === 'a' && d.role === 'reply' && d.replyTo === exchangeId))
  const replies = env.deliveries.filter(d => d.toId === 'a' && d.role === 'reply' && d.replyTo === exchangeId)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /X{100}/)
  assert.equal(env.rt.state.works[exchangeId], undefined)
})

test('plugin reload adopts a running Main assignment and delivers its accumulated reply once', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  dmB.followup = msg => dmB.inbox.append('next-turn', msg)

  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'tool/call', { callId: 'tc1', name: 'bash', arguments: '{}' })
  const res = await env.tool('message_bot').execute({ to: 'Helper', message: 'Audit after reload' }, execOf(dmA))
  assert.match(res, /^Delivered to Helper\./)
  const [request] = dmB.inbox.nextTurn
  const { exchangeId } = request.source
  assert.equal(request.source.foregroundWork, true)
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  env.agentMap.list = () => [...env.agentMap.values()]
  env.rt.live.clear()
  await env.rt.adoptLiveWork()
  assert.equal(env.rt.live.get('dm-b')?.info, undefined, 'the queued assignment must not claim the active turn')
  await env.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(dmB.inbox.remove(request.id), true)
  await env.emit('dm-b', 'turn/start', { turn: 2 })
  await env.emit('dm-b', 'user/message', { ...request, message: request })
  await env.emit('dm-b', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Checked the API.' }] } })
  env.rt.live.clear()

  await env.rt.adoptLiveWork()
  assert.equal(env.rt.live.get('dm-b')?.info?.exchangeId, exchangeId)

  dmB.status = 'idle'
  await env.emit('dm-b', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Audit complete.' }] } })
  await env.emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.toId === 'a' && d.role === 'reply' && d.replyTo === exchangeId))

  const replies = env.deliveries.filter(d => d.toId === 'a' && d.role === 'reply' && d.replyTo === exchangeId)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /Checked the API\.[\s\S]*Audit complete\./)
  assert.equal(env.rt.state.works[exchangeId], undefined, 'work must be closed after adopted reply delivery')
})

test('peer Bot delegate_work to a busy Bot queues on Main without switching user foreground', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'

  // Helper (b) is busy with user's foreground tool work.
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'user/message', { content: [{ type: 'text', text: 'Review the current patch.' }], source: { kind: 'user' } })
  await env.emit('dm-b', 'tool/call', { callId: 'tc-fg', name: 'bash', arguments: '{}' })

  // Chief (a) calls delegate_work to Helper (b).
  const res = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Check API contract' }, execOf(dmA))
  assert.match(res, /Delegated work #W\d+ to Helper/)
  assert.equal(env.rt.botOf('b').sessionId, 'dm-b', 'user foreground sessionId must NOT switch when another Bot messages')
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  assert.equal(dmB.inbox.nextStep.length, 0)

  const deliveredReq = dmB.followups.find(m => m.source?.role === 'request')
  assert.ok(deliveredReq !== undefined)
  const workId = deliveredReq.source.coordWorkId
  assert.equal(env.rt.coordDb.getWork(workId).sessionId, 'dm-b')
  dmB.status = 'idle'
  await env.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(dmA.followups.filter(m => m.source?.replyTo === workId).length, 0)
  await env.emit('dm-b', 'turn/start', { turn: 2 })
  await env.emit('dm-b', 'user/message', {
    content: deliveredReq.content,
    source: deliveredReq.source,
  })
  await env.emit('dm-b', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'API contract verified.' }] } })
  await env.emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const matching = () => dmA.followups.filter(m => m.source?.role === 'reply' && m.source?.replyTo === workId)
  await waitFor(() => env.rt.coordDb.getWork(workId).status === 'done' && matching().length > 0)

  assert.equal(matching().length, 1)
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)
  assert.equal(env.rt.botOf('b').tasks?.length ?? 0, 0)
  const [reply] = matching()
  assert.match(reply.content.map(b => b.text ?? '').join('\n'), /API contract verified\./)
})
