// Bot targets belong to the plugin: DSH schedule only accepts Session destinations.
// Time arithmetic stays with DSH; execution uses the same path as a Bot chat send.
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mirrorTurnOpen } from './joined-mirror-writer.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const unfinished = run => run?.status === 'queued' || run?.status === 'running'
let timingApi
const timing = () => (timingApi ??= import('@deepseek-ai/dsh-schedule'))
const builders = new Map([
  ['at', 'createAtScheduleRecord'], ['every_seconds', 'createEveryScheduleRecord'],
  ['daily', 'createDailyScheduleRecord'], ['weekly', 'createWeeklyScheduleRecord'],
])

function buildSchedule(api, id, prompt, selector, title) {
  const keys = Object.keys(selector ?? {})
  const [kind] = keys
  const build = builders.get(kind)
  if (keys.length !== 1 || build === undefined) throw invalid('Choose exactly one routine schedule')
  return api[build](id, prompt, selector[kind], Date.now(), title)
}

export function installBotRoutines(rt) {
  const { ctx } = rt
  const jobs = new Map()
  const completions = new Map()
  let initialized = false
  let closed = false
  let timer
  let driving = Promise.resolve()

  const tasks = () => {
    rt.state.routines ??= {}
    return Object.values(rt.state.routines)
  }
  const warn = error => rt.warn?.('ds-bot: routine failed: %s', error?.message ?? error)
  const wake = () => { void runDueRoutines().catch(error => {
    warn(error)
    if (!closed) { timer = setTimeout(wake, 30_000); timer.unref?.() }
  }) }

  async function initialize() {
    await rt.load()
    if (initialized) return
    initialized = true
    let changed = false
    for (const task of tasks()) {
      if (task.lastRun !== undefined) task.lastRun = task.runs?.find(run => run.id === task.lastRun.id) ?? task.lastRun
      if (!unfinished(task.lastRun)) continue
      Object.assign(task.lastRun, { status: 'failed', error: 'Host restarted; execution was interrupted. Check the chat before retrying.', finishedAt: Date.now() })
      changed = true
    }
    if (changed) await rt.save()
  }

  function arm() {
    clearTimeout(timer)
    if (closed) return
    const next = tasks().filter(task => task.status === 'active' && !jobs.has(task.id))
      .reduce((at, task) => Math.min(at, Date.parse(task.scheduledAt)), Infinity)
    if (!Number.isFinite(next)) return
    timer = setTimeout(wake, Math.min(2_147_483_647, Math.max(0, next - Date.now())))
    timer.unref?.()
  }

  ctx.on('session/event', (session, event) => {
    const waiting = completions.get(session?.id)
    if (waiting === undefined) return
    if (event?.type === 'turn/start') waiting.started = true
    if (event?.type !== 'turn/end' || !waiting.started) return
    const reason = event.data?.reason
    if (reason?.kind === 'error') waiting.reject(new Error(reason.error?.message ?? reason.error?.code ?? 'Bot turn failed'))
    else if (reason?.kind !== undefined && reason.kind !== 'completed') waiting.reject(new Error(`Bot turn ended: ${reason.kind}`))
    else waiting.resolve()
  })
  ctx.on('session/disposed', session => completions.get(session?.id)?.reject(new Error('Bot Session was disposed')))

  async function execute(task, run, controller) {
    const botId = task.target.botId
    // A joined page turn is not in the local thread gate. Wait before claiming its
    // mirror, so a routine cannot interrupt it or be rejected merely for being busy.
    while (rt.joinedInFlight?.has(botId) || mirrorTurnOpen(rt, botId)) {
      await delay(100, undefined, { signal: controller.signal })
    }
    if (closed || controller.signal.aborted) throw new Error('Routine was cancelled')
    const bot = rt.botOf(botId)
    if (bot === undefined) throw new Error('No such Bot')
    if (bot.origin === 'peer') throw new Error('Peer Bot delivery is unavailable')
    const sessionId = rt.chatOf(botId)
    Object.assign(run, { status: 'running', sessionId, startedAt: Date.now() })
    await rt.save()
    const text = `[Scheduled task: ${task.title}]\n${task.prompt}`
    if (bot.origin === 'joined') {
      const result = await rt.sendUser({ sessionId: botId, requestId: run.id, content: [{ type: 'text', text }], wait: true })
      if (result?.ok === false) throw new Error('Bot turn was stopped')
    } else {
      let resolve
      let reject
      const done = new Promise((yes, no) => { resolve = yes; reject = no })
      // Attach before prompt: even a synchronous mock or a very fast model may end
      // its turn before the controller returns its acceptance acknowledgment.
      done.catch(() => {})
      const waiting = { resolve, reject, started: false }
      completions.set(sessionId, waiting)
      const watch = setTimeout(() => { if (!waiting.started) reject(new Error('Bot accepted the routine but never started its turn')) }, 60_000)
      watch.unref?.()
      const abort = () => reject(new Error('Routine was cancelled'))
      controller.signal.addEventListener('abort', abort, { once: true })
      try {
        await rt.sendUser({ sessionId, requestId: run.id, content: [{ type: 'text', text }], threadQueueAdmitted: true })
        await done
      } finally {
        clearTimeout(watch)
        controller.signal.removeEventListener('abort', abort)
        if (completions.get(sessionId) === waiting) completions.delete(sessionId)
      }
    }
    if (!closed) Object.assign(run, { status: 'succeeded', finishedAt: Date.now() })
  }

  async function queueRun(task, scheduledAt, scheduleChange) {
    const run = {
      id: randomUUID(), scheduledAt, status: 'queued', queuedAt: Date.now(),
      ...(scheduleChange === undefined ? { trigger: 'manual' } : {}),
    }
    const queued = { ...task, ...scheduleChange, runs: [...(task.runs ?? []).slice(-19), run], lastRun: run }
    // Reserve before dispatch so restart cannot replay a run with an unknown delivery outcome.
    await saveRoutine(task.id, queued)
    if (closed) throw invalid('The routine scheduler stopped before dispatch')
    const controller = new AbortController()
    jobs.set(task.id, controller)
    const finish = async error => {
      if (jobs.get(task.id) !== controller) return
      jobs.delete(task.id)
      if (error !== undefined) Object.assign(run, {
        status: 'failed', error: `${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}`, finishedAt: Date.now(),
      })
      try { await rt.save() } finally { arm() }
    }
    const runTurn = async () => {
      try { await execute(queued, run, controller) }
      catch (error) { await finish(error); return }
      await finish()
    }
    void rt.sendThreadTurn({
      botId: task.target.botId, kind: 'send', preview: task.prompt, releaseOn: 'run',
      signal: controller.signal, run: runTurn, onCancel: () => finish(new Error('Routine was cancelled before it started')),
    }).catch(error => finish(error).catch(warn))
    return run
  }

  async function drive(now) {
    await initialize()
    if (closed) return
    const api = tasks().length === 0 ? undefined : await timing()
    for (const task of tasks()) {
      if (task.status !== 'active' || jobs.has(task.id) || Date.parse(task.scheduledAt) > now) continue
      const occurrence = api.isRecurringScheduleRecord(task) ? api.resolveRecurringOccurrence(task, now) : { occurrenceAt: task.scheduledAt }
      const scheduleChange = occurrence.nextScheduledAt === undefined
        ? { status: 'ended' }
        : { scheduledAt: occurrence.nextScheduledAt }
      await queueRun(task, occurrence.occurrenceAt, scheduleChange)
    }
    arm()
  }

  function serialize(operation) {
    const next = driving.then(operation)
    driving = next.catch(() => {})
    return next
  }

  function runDueRoutines(now = Date.now()) {
    return serialize(() => drive(now))
  }

  async function saveRoutine(id, replacement) {
    const change = () => {
      const previous = rt.state.routines[id]
      if (replacement === undefined) delete rt.state.routines[id]
      else rt.state.routines[id] = replacement
      return () => {
        if (previous === undefined) delete rt.state.routines[id]
        else rt.state.routines[id] = previous
      }
    }
    await rt.save({ required: true, stage: change, commit: change })
  }

  const create = args => serialize(async () => {
    const { target, title, prompt, selector } = args
    await initialize()
    const bot = target?.kind === 'bot' ? rt.botOf(target.botId) : undefined
    if (bot === undefined) throw invalid('No such Bot')
    if (bot.origin === 'peer') throw invalid('Peer Bot delivery is unavailable')
    const api = await timing()
    const id = `routine-${randomUUID()}`
    const record = buildSchedule(api, id, prompt, selector, title)
    const task = { ...record, target: { kind: 'bot', botId: bot.id }, status: 'active', runs: [] }
    await saveRoutine(id, task)
    arm()
    return task
  })

  async function view() {
    await initialize()
    const now = Date.now()
    return tasks().map(task => {
      let state = 'finished'
      if (task.status === 'paused') state = 'paused'
      if (task.status === 'active') state = Date.parse(task.scheduledAt) <= now ? 'overdue' : 'scheduled'
      return { ...task, botId: task.target.botId, sessionId: rt.chatOf(task.target.botId), state }
    })
  }

  function ownedTask(id, target) {
    const task = Object.hasOwn(rt.state.routines, id) ? rt.state.routines[id] : undefined
    if (task === undefined || target?.kind !== 'bot' || target.botId !== task.target.botId) throw invalid('No such task')
    return task
  }

  const setActive = ({ id, target, active }) => serialize(async () => {
    await initialize()
    if (closed) throw invalid('The routine scheduler has stopped')
    const task = ownedTask(id, target)
    if (task.status === 'ended') throw invalid('This routine has finished. Update its schedule first.')
    const status = active ? 'active' : 'paused'
    if (task.status === status) return task
    let scheduledAt = task.scheduledAt
    const now = Date.now()
    if (active && Date.parse(scheduledAt) <= now) {
      const api = await timing()
      if (!api.isRecurringScheduleRecord(task)) throw invalid('The scheduled time has passed. Update it before resuming.')
      scheduledAt = api.resolveRecurringOccurrence(task, now).nextScheduledAt
      if (scheduledAt === undefined) throw invalid('This routine has no future occurrences. Update its schedule first.')
    }
    const replacement = { ...task, status, scheduledAt }
    await saveRoutine(id, replacement)
    arm()
    return replacement
  })

  const runNow = ({ id, target }) => serialize(async () => {
    await initialize()
    if (closed) throw invalid('The routine scheduler has stopped')
    const task = ownedTask(id, target)
    if (jobs.has(id)) throw invalid('This routine is already queued or running')
    const run = await queueRun(task, new Date().toISOString())
    arm()
    return run
  })

  const update = args => serialize(async () => {
    const { id, target, title, prompt, selector } = args
    await initialize()
    const task = ownedTask(id, target)
    if (jobs.has(id)) throw invalid('Wait for the current routine run to finish before editing')
    if (title === undefined && prompt === undefined && selector === undefined) throw invalid('Choose what to change')
    const api = await timing()
    const nextTitle = api.scheduleTitle(title ?? task.title)
    const nextPrompt = (prompt ?? task.prompt).trim()
    if (nextPrompt === '') throw invalid('Write what the Bot should do')
    // A content-only edit must keep the committed occurrence (including an ended one-time task).
    const replacement = selector === undefined
      ? { ...task, title: nextTitle, prompt: nextPrompt }
      : { ...buildSchedule(api, id, nextPrompt, selector, nextTitle), target: task.target, status: task.status === 'paused' ? 'paused' : 'active', runs: task.runs, lastRun: task.lastRun }
    await saveRoutine(id, replacement)
    arm()
    return replacement
  })

  const remove = args => serialize(async () => {
    const { id, target } = args
    await initialize()
    ownedTask(id, target)
    await saveRoutine(id, undefined)
    jobs.get(id)?.abort()
    jobs.delete(id)
    arm()
  })

  ctx.effect(() => {
    void Promise.resolve().then(() => { if (!closed) wake() })
    return async () => {
      closed = true
      clearTimeout(timer)
      for (const controller of jobs.values()) controller.abort()
      for (const task of tasks()) {
        if (unfinished(task.lastRun)) Object.assign(task.lastRun, { status: 'failed', error: 'Host stopped; execution was interrupted.', finishedAt: Date.now() })
      }
      if (jobs.size > 0) await rt.save().catch(warn)
    }
  }, 'ds-bot: Bot routines')

  rt.runDueRoutines = runDueRoutines
  return { create, view, update, remove, runNow, setActive }
}
