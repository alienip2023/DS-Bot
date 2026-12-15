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
    if (!joinedShadow(bot) || bot.worker.online === false || rt.joinedStopping?.has(botId) || mirrorTurnOpen(rt, botId)) return
    if (joinedBusy(rt, botId)) {
      const claim = rt.joinedInFlight?.get(botId)
      const timeout = rt.joinedTurnTimeoutMs ?? JOINED_TURN_TIMEOUT_MS
      if (item.abortStale === true && claim !== undefined && Date.now() - claim.startedAt >= timeout) claim.abort?.()
      return
    }
    retryAt.delete(botId)
    active.set(botId, item.queueId)
    void run(bot, item).finally(() => {
      active.delete(botId)
      flush(botId)
    })
  }

  function wake() {
    if (closed) return
    clearTimeout(timer)
    timer = undefined
    const ids = Object.keys(rt.state?.replicas ?? {}).filter(id => items(id).length > 0)
    for (const id of ids) flush(id)
    if (ids.length > 0) {
      const now = Date.now()
      const delay = Math.min(...ids.map(id => {
        if (rt.botOf?.(id)?.worker?.online === false) return RETRY_MS
        return Math.max(POLL_MS, (retryAt.get(id) ?? now) - now)
      }))
      timer = setTimeout(() => { timer = undefined; wake() }, delay)
      timer.unref?.()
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
      }
      settled(item, { ok: false, aborted: true })
      return { cancelled: true, remaining: pending(botId).length }
    })
  }

  rt.joinedQueue = { has, hasWork: botId => items(botId).length > 0, list, enqueue, cancel, flush }
  void Promise.resolve().then(() => rt.load()).then(wake).catch(error => rt.warn?.('ds-bot: loading the joined queue failed: %s', error?.message ?? error))
  rt.ctx?.effect?.(() => () => {
    closed = true
    clearTimeout(timer)
    for (const item of callbacks.values()) item.resolve({ ok: false, aborted: true })
    callbacks.clear()
  }, 'ds-bot: persistent joined queue')
}
