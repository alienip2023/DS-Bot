// The result of work a Bot handed on, when it is longer than state.json keeps: the
// whole result has to survive a restart, so the Bot that asked for it gets all of it.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { busyRename } from './busy-rename.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { coordinationPaths } from '../src/host/coordination-paths.js'
import { scopeTarget } from '@deepseek-ai/dsh-scope'

let rt

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
    d: { id: 'd', name: 'Editor', role: 'Edit', sessionId: 'd', createdAt: 4 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

// A host over the plugin's own folder. Starting the same folder again is a restart:
// the first host is closed before the second one starts.
async function startHost(home, team, configure) {
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const agents = new Map()
  // Every message any Session got, in order: a Bot's are those of its own chat and of its background tasks (its work
  // threads among them, work model W2), which `callsOf` and `turnTaker` follow.
  const log = []
  agents.botCalls = botId => log.filter(entry => entry.sessionId === botId || rt.taskOwners?.get(entry.sessionId)?.botId === botId
    || rt.pastOwners?.get(entry.sessionId)?.botId === botId).map(entry => entry.call)
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const note = call => { call.sessionId = sessionId; calls.push(call); log.push({ sessionId, call }) }
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { note(['followup', message]) },
        steer(message) { note(['steer', message]) },
        inject(message) { note(['inject', message]) },
        cancel(cause) { note(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s-${randomUUID().slice(0, 8)}` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  configure?.(rt)
  let seq = 0
  const emit = (id, type, data) => {
    if (type === 'turn/start') agentOf(id).status = 'running'
    if (type === 'turn/end') agentOf(id).status = 'idle'
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  // Scoped Cordis events (subagent lifecycle, tool results) reach the plugin
  // through a dispatch carrier DSH keys by the agent the event is for — that
  // carrier is what `this` is in a real listener call.
  const emitScoped = (parentId, name, ...args) => {
    const carrier = scopeTarget({}, agentOf(parentId))
    for (const listener of ctx.listeners.get(name) ?? []) listener.call(carrier, ...args)
  }
  // A Bot calls a tool from the turn it is running: its own chat, or the work thread it is working in (W2).
  const running = (id) => {
    if (rt.live.get(id)?.turn !== undefined || rt.botOf(id) === undefined) return id
    return (rt.botOf(id).tasks ?? []).find(task => rt.live.get(task.sessionId)?.turn !== undefined)?.sessionId ?? id
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: running(sessionId) } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  // Loading once fills the Session-owner indexes turns.js filters events by.
  await tool('list_bots', {}, 'a')
  return { rt, ctx, agents, agentOf, emit, emitScoped, tool, call, home, stop: () => ctx.dispose() }
}

// The plugin folder of a test, and the hosts over it. A second host over the same
// folder is a restart. Everything is closed and removed when the test ends.
function bench(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-handoff-results-'))
  const hosts = []
  t.after(async () => {
    for (const host of hosts.reverse()) await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { home, start: async (team, configure) => { const host = await startHost(home, team, configure); hosts.push(host); return host } }
}

const textBlock = content => [{ type: 'text', text: content }]
const assistantText = text => ({ message: { content: textBlock(text) } })
const textOf = content => content.map(block => block.text ?? '').join('\n')
const callsOf = (agents, id) => (agents.botCalls ? agents.botCalls(id) : agents.get(id)?.calls ?? [])
const settled = async (check, { timeoutMs = 15_000, signal, label = 'settled condition' } = {}) => {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`settled timed out waiting for ${label} after ${timeoutMs}ms`)
    }
    await delay(5, undefined, { signal })
  }
}
const waitOptions = (t, label) => ({ signal: t.signal, label })

// Each Session takes up the newest message it was sent as its next turn.
// A Bot's turn runs in the Session its message went to: its own chat, or a work thread (work model W2).
function turnTaker(agents, emit) {
  const turns = new Map()
  const at = new Map()
  const open = (id, message) => {
    const sessionId = message.sessionId ?? callsOf(agents, id).find(call => call[1] === message)?.sessionId ?? id
    at.set(id, sessionId)
    turns.set(sessionId, (turns.get(sessionId) ?? 0) + 1)
    emit(sessionId, 'turn/start', { turn: turns.get(sessionId) })
    emit(sessionId, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const take = id => open(id, callsOf(agents, id).at(-1)[1])
  const end = (id, text) => {
    const sessionId = at.get(id) ?? id
    if (text !== undefined) emit(sessionId, 'assistant/message', assistantText(text))
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }
  const userTurn = (id, text) => {
    at.set(id, id)
    turns.set(id, (turns.get(id) ?? 0) + 1)
    emit(id, 'turn/start', { turn: turns.get(id) })
    emit(id, 'user/message', { content: textBlock(text), source: { kind: 'user' } })
  }
  return { take, open, end, userTurn, sessionOf: id => at.get(id) ?? id }
}

// Read the team file after the saves made so far finish.
const stateIn = async ({ call, home }) => {
  await call('set-prefs', {})
  return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
}
const worksIn = async host => (await stateIn(host)).works ?? {}
const legacyResultsDir = home => join(home, coordinationPaths(home).legacyResults)
const keptIn = (home, kind = 'legacyResults') => {
  const dir = join(home, coordinationPaths(home)[kind])
  return existsSync(dir) ? readdirSync(dir) : []
}

// Chief asks Writer, which hands part of it on to Tester, which answers.
async function handedOn({ start, t }, review) {
  const first = await start(seed())
  const { agents, emit, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  await tool('message_bot', { to: 'Tester', message: 'review my work' }, 'b')
  turns.end('b', 'handed it on')
  turns.take('c')
  turns.end('c', review)
  await settled(() => callsOf(agents, 'b').length === 2, waitOptions(t, 'Writer to receive Tester result'))
  return { first, agents, result: callsOf(agents, 'b')[1][1] }
}

const LONG = '审查意见。'.repeat(1000)

async function answerChief(host, result, t) {
  const turns = turnTaker(host.agents, host.emit)
  turns.open('b', result)
  turns.end('b', 'fixed both')
  await settled(() => callsOf(host.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer'))
  return textOf(callsOf(host.agents, 'a')[0][1].content)
}

for (const restart of [false, true]) {
  test(`Chief receives the whole result after a busy rename ${restart ? 'with' : 'without'} a restart`, async (t) => {
    const { home, start } = bench(t)
    const resultsDir = legacyResultsDir(home)
    const attempts = busyRename(t, resultsDir)
    const { first, result } = await handedOn({ start, t }, LONG)
    const work = Object.values(await worksIn(first)).find(entry => entry.to === 'b')
    assert.equal(work.results[0].file, `${work.results[0].id}.txt`)
    assert.equal(readFileSync(join(resultsDir, work.results[0].file), 'utf8'), LONG)
    assert.ok(attempts() >= 2)
    let host = first
    if (restart) {
      await first.stop()
      host = await start()
    }
    assert.ok((await answerChief(host, result, t)).includes(LONG))
  })
}

test('Chief receives the whole result while its file stays busy', async (t) => {
  const { home, start } = bench(t)
  const attempts = busyRename(t, legacyResultsDir(home), Infinity)
  const { first, result } = await handedOn({ start, t }, LONG)
  const work = Object.values(await worksIn(first)).find(entry => entry.to === 'b')
  assert.ok(attempts() > 0)
  assert.equal(work.results[0].file, undefined)
  assert.ok((await answerChief(first, result, t)).includes(LONG))
})

test('a result longer than 2,000 characters survives a restart before the Bot that asked for it answers', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start, t }, LONG)
  // The whole result is in a file of its own, and the team file names it.
  const works = await worksIn(first)
  // Writer's work (Chief's own turn hangs it under a root work of Chief's).
  const work = Object.values(works).find(entry => entry.to === 'b')
  assert.equal(work.results.length, 1)
  assert.equal(work.results[0].text.length, 2000)
  assert.equal(work.results[0].length, LONG.length)
  assert.deepEqual(keptIn(home), [`${work.results[0].id}.txt`])
  assert.equal(readFileSync(join(legacyResultsDir(home), `${work.results[0].id}.txt`), 'utf8'), LONG)

  // The host restarts before the Writer answers.
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(answer.includes(LONG), 'the whole result goes up')
  assert.ok(!answer.includes('the rest was not kept'))
})

test('a short result stays in the team file, and no file of its own is made', async (t) => {
  const { home, start } = bench(t)
  const { first } = await handedOn({ start, t }, 'two things to fix')
  const works = await worksIn(first)
  // Writer's work (Chief's own turn hangs it under a root work of Chief's).
  const work = Object.values(works).find(entry => entry.to === 'b')
  assert.equal(work.results[0].text, 'two things to fix')
  assert.equal(work.results[0].length, undefined)
  assert.deepEqual(keptIn(home), [])
})

test('a result inside a result survives a restart too', async (t) => {
  const { home, start } = bench(t)
  const first = await start(seed())
  const { agents, emit, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  await tool('message_bot', { to: 'Tester', message: 'review my work' }, 'b')
  turns.end('b', 'handed it on')
  turns.take('c')
  await tool('message_bot', { to: 'Editor', message: 'proofread it' }, 'c')
  turns.end('c', 'handed it on')
  turns.take('d')
  turns.end('d', LONG)
  await settled(() => callsOf(agents, 'c').length === 2, waitOptions(t, 'Tester to receive Editor result'))
  const fromEditor = callsOf(agents, 'c')[1][1]
  const works = await worksIn(first)
  const [testerId, tester] = Object.entries(works).find(([, work]) => work.to === 'c')
  assert.equal(tester.results.length, 1)
  assert.equal(tester.results[0].length, LONG.length)
  assert.deepEqual(keptIn(home), [`${tester.results[0].id}.txt`])

  // The host restarts before the Tester answers.
  await first.stop()
  // Both work settlements can finish while the startup sweep is still pending.
  const startupSweep = Promise.withResolvers()
  t.after(() => startupSweep.resolve())
  const second = await start(undefined, (runtime) => {
    const adoptLiveWork = runtime.adoptLiveWork
    runtime.adoptLiveWork = async options => {
      await adoptLiveWork(options)
      await startupSweep.promise
    }
  })
  const again = turnTaker(second.agents, second.emit)
  again.open('c', fromEditor)
  again.end('c', 'the review is done')
  await settled(() => callsOf(second.agents, 'b').length === 1, waitOptions(t, 'Writer to receive nested review'))
  const toWriter = callsOf(second.agents, 'b')[0][1]
  assert.ok(textOf(toWriter.content).includes(LONG), 'the result inside the result goes up')
  // The old copy goes only after the replacement state has been saved.
  await settled(() => !keptIn(home).includes(`${tester.results[0].id}.txt`))
  assert.deepEqual(keptIn(home), [`${testerId}.txt`])

  // The Writer picks that up and answers the Chief.
  const last = turnTaker(second.agents, second.emit)
  last.open('b', toWriter)
  last.end('b', 'all done')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const toChief = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(toChief.includes(LONG), 'the result inside the result is still there')
  assert.ok(toChief.includes('the review is done'))
  // Chief goes on with it; its own work then closes, and no copy is left.
  last.open('a', callsOf(second.agents, 'a')[0][1])
  last.end('a', 'thanks, all done')
  await settled(() => keptIn(home).length === 0)
  assert.deepEqual(keptIn(home), [])
})

test('a result whose file is gone is reported, not passed on as if it were whole', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start, t }, LONG)
  rmSync(join(legacyResultsDir(home), result.source.results[0] + '.txt'), { force: true })
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(answer.includes(LONG.slice(0, 2000)))
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a result file that was cut short is reported as well', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start, t }, LONG)
  const works = await worksIn(first)
  // Writer's work (Chief's own turn hangs it under a root work of Chief's).
  const work = Object.values(works).find(entry => entry.to === 'b')
  writeFileSync(join(legacyResultsDir(home), `${work.results[0].id}.txt`), LONG.slice(0, 100), 'utf8')
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a result that could not be written is not claimed, and is reported after a restart', async (t) => {
  const { home, start } = bench(t)
  // A file where the folder of the results should be: the write cannot succeed.
  writeFileSync(legacyResultsDir(home), 'not a folder', 'utf8')
  const { first, result } = await handedOn({ start, t }, LONG)
  const works = await worksIn(first)
  // Writer's work (Chief's own turn hangs it under a root work of Chief's).
  const work = Object.values(works).find(entry => entry.to === 'b')
  assert.equal(work.results[0].length, LONG.length)
  assert.equal(work.results[0].file, undefined)
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('closing or dropping work keeps durable result files in coordination.sqlite across restart', async (t) => {
  const { home } = bench(t)
  const db1 = openCoordinationDb({ home })
  try {
    const rt = { home, coordDb: db1, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
    installHandoffs(rt)
    rt.openWork('parent', { from: 'a', to: 'b' })
    rt.openWork('child', { from: 'b', to: 'c', parent: 'parent' })
    rt.closeWork('child', 'Tester', LONG)
    assert.deepEqual(keptIn(home, 'schedulerResults'), ['child.txt'])
  } finally {
    db1.close()
  }

  const db2 = openCoordinationDb({ home })
  const restarted = { home, coordDb: db2, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  try {
    installHandoffs(restarted)
    assert.ok(restarted.answerText('parent', 'done', 'Writer').includes(LONG))
    restarted.dropWork('parent')
    assert.deepEqual(keptIn(home, 'schedulerResults'), ['child.txt'])
  } finally {
    db2.close()
  }
})

test('a durable result written on closeWork survives process restart in handoff-results', async (t) => {
  const { home } = bench(t)
  const db1 = openCoordinationDb({ home })
  try {
    const rt = { home, coordDb: db1, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
    installHandoffs(rt)
    rt.openWork('parent', { from: 'a', to: 'b' })
    rt.openWork('child', { from: 'b', to: 'c', parent: 'parent' })
    rt.closeWork('child', 'Tester', LONG)
    assert.deepEqual(keptIn(home, 'schedulerResults'), ['child.txt'])
  } finally {
    db1.close()
  }

  const db2 = openCoordinationDb({ home })
  try {
    const restarted = { home, coordDb: db2, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
    installHandoffs(restarted)
    assert.ok(restarted.answerText('parent', 'done', 'Writer').includes(LONG))
  } finally {
    db2.close()
  }
})

test('a team saved before the result was kept whole still answers, and says what is missing', async (t) => {
  const { start } = bench(t)
  const old = seed()
  old.works = { w1: { from: 'a', to: 'b', open: [], results: [{ id: 'w2', name: 'Tester', text: 'x'.repeat(2000), length: 5000 }], at: Date.now() } }
  const first = await start(old)
  const turns = turnTaker(first.agents, first.emit)
  turns.open('b', {
    content: textBlock('[Reply from Tester]\nthe review'),
    source: { kind: SOURCE_KIND, role: 'reply', exchangeId: 'x9', senderSessionId: 'c', senderName: 'Tester', work: 'w1', replyTo: 'w2' },
  })
  turns.end('b', 'fixed both')
  await settled(() => callsOf(first.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer'))
  const answer = textOf(callsOf(first.agents, 'a')[0][1].content)
  assert.match(answer, /Tester:\nx{2000}\n\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a subagent a Bot delegated to hands its result into the work the turn answered', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  // Writer delegates part of the work to a subagent instead of another Bot.
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped(turns.sessionOf('b'), 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get(turns.sessionOf('b')) }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit(turns.sessionOf('b'), 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The answer waits while the sub-work is out, like a handed-on request.
  await delay(50)
  assert.equal(callsOf(agents, 'a').length, 0)
  const works = await worksIn(first)
  const [work] = Object.values(works).filter(entry => entry.to === 'b')
  assert.deepEqual(work.open, ['r1'])
  // The child settles; its closing message is the sub-work's result. DSH opens
  // the turn first, then records the notice that filled its inbox.
  emitScoped(turns.sessionOf('b'), 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('reviewed: three findings') })
  emit(turns.sessionOf('b'), 'turn/start', { turn: 2 })
  emit(turns.sessionOf('b'), 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nreviewed: three findings'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit(turns.sessionOf('b'), 'assistant/message', assistantText('all reviewed'))
  emit(turns.sessionOf('b'), 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('all reviewed'), `own reply goes up: ${answer}`)
  assert.ok(answer.includes('subagent deep review'), `result is named: ${answer}`)
  assert.ok(answer.includes('reviewed: three findings'), `result text goes up: ${answer}`)
  // Chief goes on with it in its own chat; then nothing is left open.
  turns.take('a')
  turns.end('a', 'done')
  const after = await worksIn(first)
  assert.equal(Object.keys(after).length, 0)
})

// The user can give up the wait for a subagent run. When the run ends afterwards, its
// closing text still reaches the Bot that waited, marked late, and settles nothing a
// second time.
test('a subagent that ends after its wait was given up still hands over its closing text', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool, call } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped(turns.sessionOf('b'), 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get(turns.sessionOf('b')) }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit(turns.sessionOf('b'), 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  const before = callsOf(agents, 'b').length
  const started = await worksIn(first)
  const [parentId] = Object.entries(started).find(([, work]) => work.to === 'b')
  assert.deepEqual(started[parentId].open, ['r1'])

  // The user gives up the wait for the run.
  assert.equal((await call('abandon-work', { id: 'r1' })).ok, true)
  await settled(() => callsOf(agents, 'b').length === before + 1, waitOptions(t, 'Writer to receive wait abandonment notice'))
  // Giving up is that run's result: everything Writer handed on is back, so it goes on with the work once.
  assert.match(textOf(callsOf(agents, 'b').at(-1)[1].content), /^\[Work handed back to you · from subagent deep review · everything you handed on for the work Chief asked you for is back; your answer goes to Chief\]\nsubagent deep review:\nNo reply came back from subagent deep review, and the user gave up waiting for it\./)
  const abandonedState = await stateIn(first)
  assert.equal(abandonedState.abandonedWorks?.r1?.reason, 'user')

  // The run finishes after that: its closing text arrives, marked late.
  const completed = { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('reviewed: three findings') }
  emitScoped(turns.sessionOf('b'), 'subagent/end', completed)
  await settled(() => callsOf(agents, 'b').length === before + 2, waitOptions(t, 'Writer to receive late subagent result'))
  const late = callsOf(agents, 'b').at(-1)[1]
  const body = textOf(late.content)
  assert.match(body, /^\[Work completed by subagent deep review · closed;[^\n]*\]\n\[Late answer: the user had already given up waiting for this work/)
  assert.match(body, /reviewed: three findings/)
  assert.equal(late.source.work, undefined)
  assert.equal(late.source.replyTo, 'r1')
  emitScoped(turns.sessionOf('b'), 'subagent/end', completed)
  // It settles nothing twice: the one given-up result stays, and no wait is back.
  const finalState = await stateIn(first)
  const after = finalState.works ?? {}
  assert.equal(after.r1, undefined)
  assert.equal(after[parentId].results.length, 1)
  assert.equal(after[parentId].results[0].abandoned, true)
  assert.deepEqual(finalState.abandonedWorks ?? {}, {})
  await delay(50)
  assert.equal(callsOf(agents, 'b').length, before + 2)
  assert.equal((await call('state', {})).value.work.waiting.b, undefined)
})

test('a subagent started on a turn that answers no work changes nothing', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { emit, emitScoped } = first
  const turns = turnTaker(first.agents, first.emit)
  turns.userTurn('b', 'summarize this')
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'a summary', prompt: 'summarize' }) })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  turns.end('b', 'done')
  const works = await worksIn(first)
  assert.deepEqual(works, {})
})

for (const stopReason of ['aborted', 'error']) test(`a subagent ending with ${stopReason} hands up its partial work and reason`, async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped(turns.sessionOf('b'), 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get(turns.sessionOf('b')) }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit(turns.sessionOf('b'), 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The child was stopped with partial output: the result says so, it does not
  // read like a finished answer.
  emitScoped(turns.sessionOf('b'), 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason, lastAssistantMessage: textBlock('two of three findings') })
  emit(turns.sessionOf('b'), 'turn/start', { turn: 2 })
  emit(turns.sessionOf('b'), 'user/message', { content: textBlock('Background subagent sub1 was stopped before it finished.'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 was stopped before it finished.', senderSessionId: 'sub1' } })
  emit(turns.sessionOf('b'), 'assistant/message', assistantText('the review was stopped'))
  emit(turns.sessionOf('b'), 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes(`ended (${stopReason}) before it finished`), `the stop is in the result: ${answer}`)
  assert.ok(answer.includes('two of three findings'), `partial output stays: ${answer}`)
})

test('parallel delegations get each call\'s own description for its child', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call2', name: 'subagent_fork', arguments: JSON.stringify({ description: 'draft summary', prompt: 'summarize the plan' }) })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r2', provider: 'spawn', id: 'sub2', local: true })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  // Publication order differs from call order, and one child even settles before
  // its call returns. Only the result's child id identifies the right description.
  emitScoped(turns.sessionOf('b'), 'subagent/end', { runId: 'r2', provider: 'spawn', id: 'sub2', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('a summary') })
  emitScoped(turns.sessionOf('b'), 'tools/result', { callId: 'call2', name: 'subagent_fork', arguments: { description: 'draft summary', prompt: 'summarize the plan' }, agent: agents.get(turns.sessionOf('b')) }, { isError: false, value: { kind: 'activation', subagentId: 'sub2' } })
  emitScoped(turns.sessionOf('b'), 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get(turns.sessionOf('b')) }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit(turns.sessionOf('b'), 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  emit(turns.sessionOf('b'), 'tool/result', { callId: 'call2', message: { callId: 'call2', content: textBlock('started subagent sub2'), isError: false } })
  turns.end('b', 'subagents are on it')
  const works = await worksIn(first)
  assert.equal(Object.values(works).find(work => work.child === 'sub1').name, 'subagent deep review')
  assert.equal(Object.values(works).find(work => work.to === 'b').results.find(result => result.child === 'sub2').name, 'subagent draft summary')
  emit(turns.sessionOf('b'), 'turn/start', { turn: 2 })
  emit(turns.sessionOf('b'), 'user/message', { content: textBlock('Background subagent sub2 finished.\nIts closing message:\na summary'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub2 finished.', senderSessionId: 'sub2' } })
  emit(turns.sessionOf('b'), 'assistant/message', assistantText('summary back, review still out'))
  emit(turns.sessionOf('b'), 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await delay(50)
  assert.equal(callsOf(agents, 'a').length, 0)
  emitScoped(turns.sessionOf('b'), 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('three findings') })
  emit(turns.sessionOf('b'), 'turn/start', { turn: 3 })
  emit(turns.sessionOf('b'), 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nthree findings'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit(turns.sessionOf('b'), 'assistant/message', assistantText('all back'))
  emit(turns.sessionOf('b'), 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('subagent draft summary:\na summary'), `first child's own name: ${answer}`)
  assert.ok(answer.includes('subagent deep review:\nthree findings'), `second child's own name: ${answer}`)
})

// A child that finished can be sent more to do: DSH starts a fresh run on the
// same child id, with a new runId. Each run's result is its own, so the first
// one's is not lost to the second's.
test('a continued subagent hands up each run\'s own result', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit(turns.sessionOf('b'), 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'checks', prompt: 'check the plan' }) })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped(turns.sessionOf('b'), 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'checks', prompt: 'check the plan' }, agent: agents.get(turns.sessionOf('b')) }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit(turns.sessionOf('b'), 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The first run settles and the Bot reads its notice, then sends the same
  // child more work: DSH opens a second run on the same child id.
  emitScoped(turns.sessionOf('b'), 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('COST: 42') })
  emit(turns.sessionOf('b'), 'turn/start', { turn: 2 })
  emit(turns.sessionOf('b'), 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nCOST: 42'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emitScoped(turns.sessionOf('b'), 'subagent/start', { runId: 'r2', provider: 'spawn', id: 'sub1', local: true })
  emit(turns.sessionOf('b'), 'assistant/message', assistantText('sent it the schedule too'))
  emit(turns.sessionOf('b'), 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  // The answer still waits while the second run is out.
  await delay(50)
  assert.equal(callsOf(agents, 'a').length, 0)
  emitScoped(turns.sessionOf('b'), 'subagent/end', { runId: 'r2', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('SCHEDULE: Monday') })
  emit(turns.sessionOf('b'), 'turn/start', { turn: 3 })
  emit(turns.sessionOf('b'), 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nSCHEDULE: Monday'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit(turns.sessionOf('b'), 'assistant/message', assistantText('all back'))
  emit(turns.sessionOf('b'), 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('COST: 42'), `the first run's result goes up: ${answer}`)
  assert.ok(answer.includes('SCHEDULE: Monday'), `the second run's result goes up: ${answer}`)
  assert.ok(answer.indexOf('COST: 42') < answer.indexOf('SCHEDULE: Monday'), `in run order: ${answer}`)
})
