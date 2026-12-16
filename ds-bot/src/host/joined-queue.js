import { randomUUID } from 'node:crypto'
import { mainThreadId } from './bot-store.js'
import { attachmentsOf, forgetAttachments, holdAttachments, restoreQueuedAttachments, snapshotQueuedAttachments, stashAttachments } from './joined-attachments.js'
import { joinedBusy, startPageTurn } from './executor.js'
import { mirrorTurnOpen } from './joined-mirror-writer.js'
import { JOINED_TURN_TIMEOUT_MS } from './joined-turn.js'
import { joinedShadow } from './roster-join.js'

const POLL_MS = 250
const RETRY_MS = 2_000
const MAX_RETRY_MS = 30_000

export function installJoinedQueue(rt) {
  const active = new Map()
  const callbacks = new Map()
  const retryAt = new Map()
  const retryDelay = new Map()
  const offlineRetry = new Set()
  const committing = new Set()
  let changes = Promise.resolve()
  let timer
  let closed = false
  const items = botId => rt.state?.replicas?.[botId]?.queuedPrompts ?? []
  const has = (botId, requestId) => items(botId).some(item => item.requestId === requestId)
  const pending = botId => items(botId).filter(item => item.queueId !== active.get(botId))
  const list = botId => pending(botId).map((item, index) => ({
    queueId: item.queueId, requestId: item.requestId, threadId: mainThreadId(botId), preview: item.text.slice(0, 120),
    attachments: item.attachments?.blocks?.filter(block => block.attachment !== undefined) ?? [],
    enqueuedAt: item.enqueuedAt, position: index + 1,
  }))
  const change = fn => {
    const next = changes.then(fn)
    changes = next.catch(() => {})
    return next
  }
  const save = () => rt.save({ required: true })
  const deferRetry = botId => {
    const delay = Math.min((retryDelay.get(botId) ?? RETRY_MS / 2) * 2, MAX_RETRY_MS)
    retryDelay.set(botId, delay)
    retryAt.set(botId, Date.now() + delay)
  }

  const settled = (item, result, error) => {
    const callback = callbacks.get(item.queueId)
    callbacks.delete(item.queueId)
    if (error !== undefined) callback?.reject(error)
    else callback?.resolve(result)
  }

  async function remove(botId, item) {
    const rows = items(botId)
    const index = rows.indexOf(item)
    if (index < 0) return
    rows.splice(index, 1)
    try { await save() } catch (error) {
      rows.splice(index, 0, item)
      throw error
    }
    forgetAttachments(item.requestId)
  }

  async function run(bot, item) {
    try {
      if (item.attachments !== undefined && !attachmentsOf(item.requestId)?.items.length) {
        stashAttachments(item.requestId, await restoreQueuedAttachments(rt, item.attachments))
      }
      if (closed) return
      const started = startPageTurn({
        rt, bot, text: item.text, requestId: item.requestId, exchangeId: item.queueId,
        tracker: rt.turnTracker, timeoutMs: rt.joinedTurnTimeoutMs ?? JOINED_TURN_TIMEOUT_MS,
      })
      const result = await started.done
      if (closed) return
      await change(() => remove(bot.id, item))
      retryDelay.delete(bot.id)
      settled(item, result)
    } catch (error) {
      if (closed) return
      if (error?.code === 'E_BUSY' || error?.code === 'E_OFFLINE' || error?.code === 'E_TIMEOUT' || error?.code === undefined) {
        if (error?.code === 'E_OFFLINE') offlineRetry.add(bot.id)
        deferRetry(bot.id)
        rt.warn?.('ds-bot: queued message for %s will retry: %s', bot.id, error?.message ?? error)
        return
      }
      try {
        await change(() => remove(bot.id, item))
        settled(item, undefined, error)
        rt.warn?.('ds-bot: queued message for %s was refused: %s', bot.id, error?.message ?? error)
      } catch (saveError) {
        deferRetry(bot.id)
        rt.warn?.('ds-bot: saving the queue for %s failed: %s', bot.id, saveError?.message ?? saveError)
      }
    }
  }

  function flush(botId) {
    if (closed || rt.readOnly?.() !== undefined || active.has(botId) || (retryAt.get(botId) ?? 0) > Date.now()) return
    const item = items(botId)[0]
    if (item === undefined || committing.has(item.queueId)) return
    const bot = rt.botOf?.(botId)
    if (!joinedShadow(bot) || bot.worker.online === false || rt.joinedRosterReady?.(bot) === false || rt.joinedStopping?.has(botId) || mirrorTurnOpen(rt, botId)) return
    if (joinedBusy(rt, botId)) {
      const claim = rt.joinedInFlight?.get(botId)
      const timeout = rt.joinedTurnTimeoutMs ?? JOINED_TURN_TIMEOUT_MS
      if (item.abortStale === true && claim !== undefined && Date.now() - claim.startedAt >= timeout) claim.abort?.()
      return
    }
    retryAt.delete(botId)
    offlineRetry.delete(botId)
    active.set(botId, item.queueId)
    void run(bot, item).finally(() => {
      active.delete(botId)
      wake()
    })
  }

  function wake() {
    if (closed) return
    clearTimeout(timer)
    timer = undefined
    const ids = Object.keys(rt.state?.replicas ?? {}).filter(id => !active.has(id) && items(id).length > 0)
    for (const id of ids) flush(id)
    // An active turn wakes the scheduler on settlement; don't poll its saved head.
    const waiting = ids.filter(id => !active.has(id))
    if (waiting.length > 0) {
      const now = Date.now()
      const delays = []
      for (const id of waiting) {
        const bot = rt.botOf?.(id)
        // Tracked turns and mirror writes have explicit completion wakeups. A
        // queued prompt may still need one deadline wake to abort a stale page turn.
        if (joinedBusy(rt, id)) {
          const item = items(id)[0]
          const claim = rt.joinedInFlight?.get(id)
          if (item?.abortStale === true && claim) {
            const timeout = rt.joinedTurnTimeoutMs ?? JOINED_TURN_TIMEOUT_MS
            delays.push(Math.max(1, timeout - (now - claim.startedAt)))
          }
          continue
        }
        if (mirrorTurnOpen(rt, id) || rt.joinedStopping?.has(id)) continue
        if (!bot || bot.worker?.online === false || (joinedShadow(bot) && rt.joinedRosterReady?.(bot) === false)) {
          delays.push(RETRY_MS)
          continue
        }
        // Read-only mode has no completion event; retain a small safety poll for it.
        if (rt.readOnly?.() !== undefined) delays.push(POLL_MS)
        else if ((retryAt.get(id) ?? 0) > now) delays.push(retryAt.get(id) - now)
      }
      if (delays.length > 0) {
        timer = setTimeout(() => { timer = undefined; wake() }, Math.min(...delays))
        timer.unref?.()
      }
    }
  }

  async function enqueue(botId, { requestId, text, abortStale = false }) {
    const finished = await change(async () => {
      if (has(botId, requestId)) return
      const attachments = await snapshotQueuedAttachments(rt, attachmentsOf(requestId))
      const replicas = (rt.state.replicas ??= {})
      const replica = (replicas[botId] ??= { sessions: {} })
      const queue = (replica.queuedPrompts ??= [])
      const item = { queueId: randomUUID(), requestId, text, abortStale, enqueuedAt: Date.now(), attachments }
      committing.add(item.queueId)
      queue.push(item)
      try { await save() } catch (error) {
        queue.pop()
        forgetAttachments(requestId)
        throw error
      } finally {
        committing.delete(item.queueId)
      }
      holdAttachments(requestId)
      const done = new Promise((resolve, reject) => callbacks.set(item.queueId, { resolve, reject }))
      done.catch(() => {})
      return { done }
    })
    wake()
    return finished
  }

  async function cancel(botId, queueId) {
    return change(async () => {
      const item = pending(botId).find(row => row.queueId === queueId)
      if (item === undefined) return { cancelled: false, remaining: pending(botId).length }
      await remove(botId, item)
      if (items(botId).length === 0) {
        retryAt.delete(botId)
        retryDelay.delete(botId)
        offlineRetry.delete(botId)
      }
      settled(item, { ok: false, aborted: true })
      return { cancelled: true, remaining: pending(botId).length }
    })
  }

  // Only a definite offline refusal may skip its backoff. Busy, timeouts and
  // ambiguous failures keep their original deadlines and exchange IDs.
  function resume(botId) {
    if (closed || items(botId).length === 0) return
    if (offlineRetry.delete(botId)) {
      retryAt.delete(botId)
      retryDelay.delete(botId)
    }
    flush(botId)
  }

  rt.joinedQueue = { has, resume, hasWork: botId => items(botId).length > 0, list, enqueue, cancel, flush }
  void Promise.resolve().then(() => rt.load()).then(wake).catch(error => rt.warn?.('ds-bot: loading the joined queue failed: %s', error?.message ?? error))
  rt.ctx?.effect?.(() => () => {
    closed = true
    clearTimeout(timer)
    for (const item of callbacks.values()) item.resolve({ ok: false, aborted: true })
    callbacks.clear()
  }, 'ds-bot: persistent joined queue')
}
