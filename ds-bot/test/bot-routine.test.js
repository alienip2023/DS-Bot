import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Session } from '@deepseek-ai/dsh-session'
import { install } from '../src/host/schedules.js'
import { install as installQueue } from '../src/host/thread-queue.js'
import { createSendUser } from '../src/host/channel.js'
import { createBotTurnReceiver } from '../src/host/joined-turn.js'
import { install as installTools } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'
import { threadWorld, makeBot } from './thread-t2-world.js'

const drain = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)) }

function world(t, { offline = false, reject = false, state, hostSchedule = true } = {}) {
  const local = { id: 'writer', name: 'Writer', sessionId: 'part-1' }
  const joined = { id: 'joined:n1:remote', name: 'Node writer', sessionId: 'mirror', origin: 'joined', type: 'remote-worker', worker: { nodeId: 'n1', remoteBotId: 'remote', home: 'remote' } }
  const registry = new EventEmitter()
  const frames = []
  const prompts = []
  const nodePrompts = []
  const persisted = []
  const legacy = []
  const schedule = { edit() {}, catalog: async () => [], create: async (...args) => legacy.push(args) }
  const ctx = fakeContext({ services: { ...(hostSchedule ? { schedule } : {}), 'remote-agent:registry': registry } })
  const sessions = new Map([['mirror', new Session('mirror')]])
  const rt = {
    ctx, teamTools: [], state: state ?? { bots: { writer: local, [joined.id]: joined }, threads: {} },
    chatOwners: new Map([['part-1', 'writer'], ['mirror', joined.id]]), groupOwners: new Map(), pastOwners: new Map(),
    load: async () => {},
    loadSecrets: async () => {}, groupVaultMask: () => undefined, groupVaultUnavailable: () => false,
    save: async ({ stage, commit } = {}) => {
      const revert = stage?.()
      try { persisted.push(structuredClone(rt.state)) } finally { revert?.() }
      commit?.()
    },
    warn() {},
    roomOf: () => undefined, botOf: id => rt.state.bots[id], chatOf: id => rt.state.bots[id]?.sessionId,
    bySessionId: id => Object.values(rt.state.bots).find(bot => bot.sessionId === id),
    ensureCapabilities: async () => {}, resolveAgent: async id => ({ session: sessions.get(id) }),
  }
  const event = (id, type, data = {}) => { for (const listener of ctx.listeners.get('session/event') ?? []) listener({ id }, { type, data }) }
  ctx.sessionController = { prompt: async request => {
    prompts.push(request)
    event(request.sessionId, 'turn/start')
    if (reject) throw new Error('model unavailable')
    return { accepted: true }
  } }
  const node = { state: { bots: { remote: { id: 'remote', sessionId: 'node-real-session' } } }, chatOf: () => 'node-real-session' }
  node.sendUser = async request => { nodePrompts.push(request); setImmediate(() => node.settleJoinedTurn(request.requestId, 'node result')) }
  const receive = createBotTurnReceiver(node)
  registry.send = (nodeId, type, payload) => {
    frames.push({ nodeId, type, payload })
    if (offline) return false
    void receive(payload).then(result => registry.emit('botTurnResult', { ...result, nodeId, seq: frames.length }))
    return true
  }
  rt.sendUser = createSendUser(rt)
  installQueue(rt)
  install(rt)
  const call = (endpoint, body) => rt.scheduleEndpoint(endpoint, body)
  const create = (botId = 'writer', when = { kind: 'every', minutes: 1 }) => call('schedule-create', { target: { kind: 'bot', botId }, title: 'Routine', prompt: 'Check the work', when })
  const due = async () => {
    const view = await call('schedules')
    const task = view.tasks[0]
    await rt.runDueRoutines(Date.parse(task.scheduledAt))
    await drain()
    return (await call('schedules')).tasks[0]
  }
  t.after(async () => { registry.emit('nodeOffline', { nodeId: 'n1' }); await ctx.dispose(); await drain() })
  return { rt, ctx, local, joined, call, create, due, event, prompts, frames, nodePrompts, sessions, persisted, legacy }
}

test('a routine does not dispatch if the claim cannot be saved', async t => {
  const w = world(t)
  const [task] = (await w.create()).tasks
  const originalSave = w.rt.save
  w.rt.save = async options => {
    if (options?.required) throw new Error('lost write ownership')
    return originalSave()
  }
  await assert.rejects(w.rt.runDueRoutines(Date.parse(task.scheduledAt)), /lost write ownership/)
  assert.equal(w.prompts.length, 0)
  assert.equal(w.rt.state.routines[task.id].scheduledAt, task.scheduledAt)
})

test('a Bot target is stored and listed by stable Bot identity', async t => {
  const w = world(t)
  const view = await w.create()
  assert.equal(view.tasks.length, 1)
  assert.deepEqual(view.tasks[0].target, { kind: 'bot', botId: 'writer' })
  assert.equal(view.tasks[0].botId, 'writer')
  assert.equal(w.legacy.length, 0, 'unsupported targets must never be passed to DSH schedule')
  assert.equal(w.persisted.at(-1).routines[view.tasks[0].id].target.botId, 'writer')
})

function routineToolWorld(t) {
  const w = world(t, { hostSchedule: false })
  const { rt } = w
  Object.assign(rt, {
    teamTools: [], selfOf: id => rt.bySessionId(id)?.id, isMain: () => false,
    findBot: name => Object.values(rt.state.bots).find(bot => bot.name === name),
  })
  installTools(rt)
  const tool = rt.teamTools.find(tool => tool.name === 'record_routine')
  const call = (args, id = 'part-1') => tool.execute(args, { agent: { id } })
  return { ...w, callTool: call }
}

test('record_routine finds, updates and deletes an existing routine by ID', async t => {
  const w = routineToolWorld(t)
  const { rt, callTool: call } = w
  const created = await call({ bot: 'Writer', title: 'Check', prompt: 'Original prompt', when: { every_seconds: 120 } })
  const [before] = await rt.routines.view()
  assert.match(created, new RegExp(before.id))
  assert.match(await call({ action: 'list' }), new RegExp(before.id))
  assert.doesNotMatch(await call({ action: 'list' }, 'mirror'), new RegExp(before.id))
  assert.match(await call({ action: 'update', routine_id: before.id, prompt: 'Other Bot edit' }, 'mirror'), /No such routine/i)
  assert.match(await call({ action: 'delete', routine_id: before.id }, 'mirror'), /No such routine/i)
  assert.match(await call({ action: 'update', routine_id: before.id, title: 'Renamed' }), /updated/i)
  const [renamed] = await rt.routines.view()
  assert.equal(renamed.scheduledAt, before.scheduledAt)
  assert.equal(renamed.prompt, before.prompt)
  assert.match(await call({ action: 'update', routine_id: before.id, when: { every_seconds: 10 } }), /could not update/i)
  assert.match(await call({ action: 'update', routine_id: before.id, prompt: 'Revised prompt', when: { daily: '09:00' } }), /updated/i)
  const edited = w.persisted.at(-1).routines[before.id]
  assert.equal(edited.kind, 'daily')
  assert.equal(edited.prompt, 'Revised prompt')
  assert.equal(edited.title, 'Renamed')
  assert.equal(edited.everySeconds, undefined)
  assert.match(await call({ action: 'delete', routine_id: before.id }), /deleted/i)
  assert.deepEqual(w.persisted.at(-1).routines, {})
  await rt.runDueRoutines(Date.parse(edited.scheduledAt))
  assert.equal(w.prompts.length, 0)
})

test('record_routine manually queues one run, preserves the next occurrence and records completion', async t => {
  const w = routineToolWorld(t)
  await w.callTool({ title: 'Manual check', prompt: 'Saved instructions', when: { every_seconds: 120 } })
  const [task] = await w.rt.routines.view()
  const args = { action: 'run', routine_id: task.id }
  assert.match(await w.callTool(args, 'mirror'), /No such routine/i)
  assert.equal(w.prompts.length, 0)
  const save = w.rt.save
  w.rt.save = async () => { throw new Error('disk full') }
  assert.match(await w.callTool(args), /disk full/)
  assert.equal(w.prompts.length, 0)
  assert.equal((await w.rt.routines.view())[0].lastRun, undefined)
  w.rt.save = save
  const [accepted, duplicate] = await Promise.all([w.callTool(args), w.callTool(args)])
  assert.match(accepted, /queued/i)
  assert.match(duplicate, /already queued or running/i)
  await drain()
  assert.equal(w.prompts.length, 1)
  assert.match(w.prompts[0].content[0].text, /Saved instructions/)
  const persisted = w.persisted.at(-1).routines[task.id]
  assert.equal(persisted.lastRun.trigger, 'manual')
  assert.match(accepted, new RegExp(persisted.lastRun.id))
  assert.equal(persisted.scheduledAt, task.scheduledAt)
  assert.equal(persisted.status, task.status)
  w.event('part-1', 'turn/end', { reason: { kind: 'completed' } })
  await drain()
  assert.equal(w.persisted.at(-1).routines[task.id].lastRun.status, 'succeeded')
})

test('record_routine pauses and resumes a recurring schedule without replaying missed occurrences', async t => {
  const w = routineToolWorld(t)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await w.callTool({ title: 'Pausable', prompt: 'Check the work', when: { every_seconds: 120 } })
  const [task] = await w.rt.routines.view()
  const pause = { action: 'pause', routine_id: task.id }
  const resume = { action: 'resume', routine_id: task.id }
  assert.match(await w.callTool(pause, 'mirror'), /No such routine/i)
  assert.match(await w.callTool(pause), /paused/i)
  assert.equal(w.persisted.at(-1).routines[task.id].status, 'paused')
  assert.equal(JSON.parse(await w.callTool({ action: 'list' }))[0].status, 'paused')
  assert.match(await w.callTool({ action: 'update', routine_id: task.id, when: { every_seconds: 180 } }), /updated/i)
  const [paused] = await w.rt.routines.view()
  assert.equal(paused.status, 'paused')
  const scheduledAt = Date.parse(paused.scheduledAt)
  Date.now.mock.mockImplementation(() => scheduledAt + 1_000)
  await w.rt.runDueRoutines()
  assert.equal(w.prompts.length, 0)
  assert.match(await w.callTool(resume, 'mirror'), /No such routine/i)
  assert.match(await w.callTool(resume), /resumed/i)
  const [active] = await w.rt.routines.view()
  assert.equal(active.status, 'active')
  assert.equal(Date.parse(active.scheduledAt), scheduledAt + 180_000)
  await w.rt.runDueRoutines()
  assert.equal(w.prompts.length, 0)
  await w.rt.runDueRoutines(Date.parse(active.scheduledAt))
  await drain()
  assert.equal(w.prompts.length, 1)
  w.event('part-1', 'turn/end', { reason: { kind: 'completed' } })
  await drain()
})

test('record_routine preserves a future one-time occurrence and rejects resuming an expired one', async t => {
  const w = routineToolWorld(t)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const at = new Date(now + 600_000).toISOString()
  await w.callTool({ title: 'One-time check', prompt: 'Check once', when: { at } })
  const [task] = await w.rt.routines.view()
  const call = action => w.callTool({ action, routine_id: task.id })
  assert.match(await call('pause'), /paused/i)
  assert.match(await call('resume'), /resumed/i)
  assert.equal((await w.rt.routines.view())[0].scheduledAt, at)
  assert.match(await call('pause'), /paused/i)
  Date.now.mock.mockImplementation(() => Date.parse(at) + 1_000)
  assert.match(await call('resume'), /time has passed/i)
  assert.equal((await w.rt.routines.view())[0].status, 'paused')
  await w.rt.runDueRoutines()
  assert.equal(w.prompts.length, 0)
})

test('a manually triggered joined routine runs on the node without consuming its scheduled occurrence', async t => {
  const w = routineToolWorld(t)
  await w.callTool({ title: 'Node check', prompt: 'Check node', when: { at: new Date(Date.now() + 600_000).toISOString() } }, 'mirror')
  const [task] = await w.rt.routines.view()
  assert.match(await w.callTool({ action: 'run', routine_id: task.id }, 'mirror'), /queued/i)
  await drain()
  assert.equal(w.nodePrompts.length, 1)
  assert.equal(w.nodePrompts[0].sessionId, 'node-real-session')
  assert.equal(w.prompts.length, 0)
  const saved = w.persisted.at(-1).routines[task.id]
  assert.equal(saved.lastRun.status, 'succeeded')
  assert.equal(saved.scheduledAt, task.scheduledAt)
  assert.equal(saved.status, 'active')
})

test('existing Bot routines stay listed and manageable without the host schedule service', async t => {
  const original = world(t)
  await original.create('writer', { kind: 'every', minutes: 30 })
  const created = await original.create(original.joined.id, { kind: 'every', minutes: 60 })
  const w = world(t, { state: structuredClone(original.persisted.at(-1)), hostSchedule: false })
  const view = await w.call('schedules')
  assert.equal(view.available, false)
  assert.deepEqual(view.tasks.map(task => [task.id, task.botId, task.scheduledAt]),
    created.tasks.map(task => [task.id, task.botId, task.scheduledAt]))
  const [local, joined] = view.tasks
  await assert.rejects(w.call('schedule-delete', { id: joined.id, target: local.target }), /No such task/)
  const after = await w.call('schedule-delete', { id: joined.id, target: joined.target })
  assert.deepEqual(after.tasks.map(task => task.id), [local.id])
  assert.deepEqual(Object.keys(w.persisted.at(-1).routines), [local.id])
  assert.equal(w.legacy.length, 0)
  assert.equal(w.prompts.length + w.frames.length, 0)
})

test('a local routine resolves the current main chat and records actual completion', async t => {
  const w = world(t)
  await w.create()
  w.local.sessionId = 'part-2'
  const running = await w.due()
  assert.equal(w.prompts[0].sessionId, 'part-2')
  assert.match(w.prompts[0].content[0].text, /Check the work/)
  assert.equal(running.lastRun.status, 'running', 'acceptance is not successful execution')
  w.event('part-2', 'turn/end', { reason: { kind: 'completed' } })
  await drain()
  assert.equal((await w.call('schedules')).tasks[0].lastRun.status, 'succeeded')
})

test('a joined routine reaches the node real Session and mirrors the result without a local prompt', async t => {
  const w = world(t)
  await w.create(w.joined.id)
  const task = await w.due()
  assert.equal(w.frames.length, 1)
  assert.equal(w.frames[0].type, 'bot/turn')
  assert.equal(w.frames[0].payload.remoteBotId, 'remote')
  assert.equal(w.nodePrompts[0].sessionId, 'node-real-session')
  assert.equal(w.prompts.length, 0)
  // The page is a copy of the node Bot's chat (W4): the hub writes nothing there; the run's outcome is the node's answer.
  assert.equal(w.sessions.get('mirror')?.log?.length ?? 0, 0)
  assert.equal(task.lastRun.status, 'succeeded')
})

test('an offline joined node leaves a failed routine and visible mirror failure', async t => {
  const w = world(t, { offline: true })
  await w.create(w.joined.id)
  const task = await w.due()
  assert.equal(task.lastRun.status, 'failed')
  assert.match(task.lastRun.error, /E_OFFLINE|offline/i)
  // The failure is the run's, not a line on the page (W4: the page is a copy of the node Bot's chat).
  assert.equal(w.sessions.get('mirror')?.log?.length ?? 0, 0)
  assert.equal(w.prompts.length, 0)
})

test('prompt rejection is retained as a visible failed run', async t => {
  const w = world(t, { reject: true })
  await w.create()
  const task = await w.due()
  assert.equal(task.lastRun.status, 'failed')
  assert.match(task.lastRun.error, /model unavailable/)
})

test('a due routine queues behind the Bot running in another thread', async t => {
  const w = world(t)
  await w.rt.sendThreadTurn({ botId: 'writer', sessionId: 'part-1', kind: 'send', run: async () => {} })
  await w.create()
  const task = await w.due()
  assert.equal(task.lastRun.status, 'queued')
  assert.equal(w.prompts.length, 0)
  assert.equal(w.rt.threadQueueLive('writer').queued.length, 1)
  w.event('part-1', 'turn/end')
  await drain()
  assert.equal(w.prompts.length, 1)
  w.event('part-1', 'turn/end', { reason: { kind: 'completed' } })
  await drain()
  assert.equal((await w.call('schedules')).tasks[0].lastRun.status, 'succeeded')
})

test('a model turn error is failed even after the prompt was accepted', async t => {
  const w = world(t)
  await w.create()
  await w.due()
  w.event('part-1', 'turn/end', { reason: { kind: 'error', error: { message: 'quota exhausted' } } })
  await drain()
  const task = (await w.call('schedules')).tasks[0]
  assert.equal(task.lastRun.status, 'failed')
  assert.match(task.lastRun.error, /quota exhausted/)
})

test('a restart preserves Bot targets and reports interrupted work rather than replaying it', async t => {
  const w = world(t)
  await w.create()
  await w.due()
  const saved = JSON.parse(JSON.stringify(w.persisted.at(-1)))
  const restarted = world(t, { state: saved })
  await restarted.rt.runDueRoutines(Date.now())
  const task = (await restarted.call('schedules')).tasks[0]
  assert.deepEqual(task.target, { kind: 'bot', botId: 'writer' })
  assert.equal(task.lastRun.status, 'failed')
  assert.match(task.lastRun.error, /restart|interrupted/i)
  assert.equal(restarted.prompts.length, 0)
})

test('one-shot routines fire from the timer once and can be deleted by Bot target', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const w = world(t)
  const made = await w.create('writer', { kind: 'at', at: new Date(Date.now() + 1000).toISOString() })
  t.mock.timers.tick(1000)
  await drain()
  assert.equal(w.prompts.length, 1)
  w.event('part-1', 'turn/end', { reason: { kind: 'completed' } })
  await drain()
  t.mock.timers.tick(60_000)
  await drain()
  assert.equal(w.prompts.length, 1)
  assert.equal((await w.call('schedules')).tasks[0].status, 'ended')
  await w.call('schedule-delete', { id: made.tasks[0].id, target: { kind: 'bot', botId: 'writer' } })
  assert.deepEqual((await w.call('schedules')).tasks, [])
})

test('unknown Bot targets are refused without saving or sending', async t => {
  const w = world(t)
  await assert.rejects(w.create('missing'), /No such Bot/)
  assert.equal(w.persisted.length, 0)
  assert.equal(w.frames.length, 0)
})

test('cancelling a queued routine leaves a failed run instead of a stuck queued record', async t => {
  const w = world(t)
  await w.rt.sendThreadTurn({ botId: 'writer', kind: 'send', run: async () => {} })
  await w.create()
  await w.due()
  const [queued] = w.rt.threadQueueLive('writer').queued
  assert.equal(w.rt.threadQueueCancel('writer', queued.queueId).cancelled, true)
  await drain()
  assert.equal((await w.call('schedules')).tasks[0].lastRun.status, 'failed')
  assert.equal(w.prompts.length, 0)
})

test('node receipt respects the real Bot queue before sending to its real chat', async t => {
  const ctx = fakeContext()
  const calls = []
  const bot = { id: 'remote', sessionId: 'node-real-session' }
  const node = { ctx, state: { bots: { remote: bot }, threads: {} }, botOf: id => id === bot.id ? bot : undefined, chatOf: () => bot.sessionId }
  installQueue(node)
  node.sendUser = async request => { calls.push(request); setImmediate(() => node.settleJoinedTurn(request.requestId, 'finished on node')) }
  await node.sendThreadTurn({ botId: bot.id, kind: 'send', run: async () => {} })
  const receive = createBotTurnReceiver(node)
  const pending = receive({ remoteBotId: bot.id, exchangeId: 'node-routine', text: 'Check' })
  await drain()
  assert.equal(calls.length, 0)
  for (const listener of ctx.listeners.get('session/event')) listener({ id: bot.sessionId }, { type: 'turn/end' })
  assert.equal((await pending).text, 'finished on node')
  assert.equal(calls[0].sessionId, 'node-real-session')
  for (const listener of ctx.listeners.get('session/event')) listener({ id: bot.sessionId }, { type: 'turn/end' })
  t.after(() => ctx.dispose())
})

test('a joined routine waits for an existing page turn without dispatching twice', async t => {
  const w = world(t)
  w.rt.joinedInFlight = new Map([[w.joined.id, {}]])
  await w.create(w.joined.id)
  const task = await w.due()
  assert.equal(task.lastRun.status, 'queued')
  assert.equal(w.frames.length, 0)
  w.rt.joinedInFlight.clear()
  await new Promise(resolve => setTimeout(resolve, 120))
  await drain()
  assert.equal(w.frames.length, 1)
  assert.equal((await w.call('schedules')).tasks[0].lastRun.status, 'succeeded')
})

test('recurring routines skip old missed occurrences and hold while execution is unfinished', async t => {
  const w = world(t)
  const made = await w.create()
  const at = Date.parse(made.tasks[0].scheduledAt) + 10 * 60_000
  await w.rt.runDueRoutines(at)
  await drain()
  await w.rt.runDueRoutines(at + 60_000)
  assert.equal(w.prompts.length, 1)
  const task = (await w.call('schedules')).tasks[0]
  assert.equal(Date.parse(task.scheduledAt), at + 60_000)
  assert.equal(task.runs.length, 1)
  w.event('part-1', 'turn/end', { reason: { kind: 'completed' } })
})

test('daily and weekly Bot timing uses the selected time zone', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-01-06T00:00:00.000Z') })
  const w = world(t)
  await w.create('writer', { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' })
  const view = await w.create(w.joined.id, { kind: 'weekly', time: '09:00', timeZone: 'Asia/Shanghai', weekdays: [1] })
  assert.deepEqual(view.tasks.map(task => task.scheduledAt), ['2030-01-06T01:00:00.000Z', '2030-01-07T01:00:00.000Z'])
})

test('failure to save the occurrence prevents dispatch and keeps it due for retry', async t => {
  const w = world(t)
  const made = await w.create()
  const at = Date.parse(made.tasks[0].scheduledAt)
  const save = w.rt.save
  w.rt.save = async () => { throw new Error('disk full') }
  await assert.rejects(w.rt.runDueRoutines(at), /disk full/)
  assert.equal(w.prompts.length, 0)
  assert.equal((await w.call('schedules')).tasks[0].scheduledAt, made.tasks[0].scheduledAt)
  w.rt.save = save
  await w.rt.runDueRoutines(at)
  await drain()
  assert.equal(w.prompts.length, 1)
  w.event('part-1', 'turn/end', { reason: { kind: 'completed' } })
})

test('the real API, store and prompt wrappers execute and persist a Bot routine', async t => {
  const w = threadWorld({ services: { schedule: { edit() {}, catalog: async () => [] } } })
  t.after(async () => { await w.ctx.dispose(); rmSync(w.home, { recursive: true, force: true, maxRetries: 5 }) })
  const bot = await makeBot(w, 'Routine writer')
  const created = await w.call('schedule-create', { target: { kind: 'bot', botId: bot.id }, title: 'Check', prompt: 'Check the work', when: { kind: 'every', minutes: 1 } })
  assert.equal(created.ok, true)
  const task = created.value.tasks[0]
  await w.rt.runDueRoutines(Date.parse(task.scheduledAt))
  // The store serializes real disk writes before admitting the prompt.
  const deadline = Date.now() + 3000
  while (w.prompts.length === 0 && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
  assert.equal(w.prompts.length, 1, 'the admitted request must not queue behind its own routine')
  assert.equal(w.prompts[0].request.sessionId, w.rt.chatOf(bot.id))
  w.sessionEvent(w.rt.chatOf(bot.id), { type: 'turn/start', data: { turn: 1 } })
  w.sessionEvent(w.rt.chatOf(bot.id), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const readRoutine = () => JSON.parse(readFileSync(join(w.home, 'state.json'), 'utf8')).routines[task.id]
  let completed
  while (Date.now() < deadline) {
    const saved = readRoutine()
    if (saved.lastRun.status === 'succeeded') { completed = saved; break }
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(completed?.runs[0].status, 'succeeded', 'completed routine must be written to the real team store')

  const tool = w.rt.teamTools.find(tool => tool.name === 'record_routine')
  const call = args => tool.execute({ routine_id: task.id, ...args }, { agent: { id: w.rt.chatOf(bot.id) } })
  assert.match(await call({ action: 'update', prompt: 'Updated work', when: { every_seconds: 600 } }), /updated/i)
  const updated = readRoutine()
  assert.equal(updated.prompt, 'Updated work')
  assert.equal(updated.everySeconds, 600)
  assert.equal(updated.target.botId, bot.id)
  assert.deepEqual(updated.runs, completed.runs)
  assert.deepEqual(updated.lastRun, completed.lastRun)
  assert.match(await call({ action: 'run' }), /queued/i)
  const manual = readRoutine()
  assert.equal(manual.lastRun.trigger, 'manual')
  assert.equal(manual.scheduledAt, updated.scheduledAt)
  const manualDeadline = Date.now() + 3000
  while (w.prompts.length < 2 && Date.now() < manualDeadline) await new Promise(resolve => setImmediate(resolve))
  assert.equal(w.prompts.length, 2, 'the manually triggered run reaches the same real prompt wrapper')
  assert.match(w.prompts[1].request.content[0].text, /Updated work/)
  w.sessionEvent(w.rt.chatOf(bot.id), { type: 'turn/start', data: { turn: 2 } })
  w.sessionEvent(w.rt.chatOf(bot.id), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  while (readRoutine().lastRun.status !== 'succeeded' && Date.now() < manualDeadline) await new Promise(resolve => setImmediate(resolve))
  assert.equal(readRoutine().lastRun.status, 'succeeded')
  assert.match(await call({ action: 'delete' }), /deleted/i)
  assert.equal(readRoutine(), undefined)
})
