// Recovery of the SQLite work scheduler against durable Harness delivery receipts.
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { reconcileCancelledRemoteWorks } from './bot-link.js'

const readJsonSafe = (filePath) => {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

export function install(rt) {
  const { home } = rt
  const inflightPath = join(home, 'inflight.json')
  const apiRunsPath = join(home, 'api-runs.json')
  /** @type {{ promise: Promise<void>, skipped: boolean } | null} */
  let adopting = null
  let migratedLegacy = false
  let disposed = false
  rt.ctx?.effect?.(() => () => { disposed = true }, 'ds-bot: resume lifecycle')

  function migrateLegacyToCoordDb() {
    if (migratedLegacy || disposed) return false
    if (rt.readOnly?.() !== undefined) return false
    const coordDb = rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return false

    // The legacy plugin still owns its v2 journal, its inflight mirror and the
    // cross-node work IDs. Importing those records here would create a second replay.
    if (rt.coordination !== undefined) {
      migratedLegacy = true
      return false
    }
    const inflight = existsSync(inflightPath) ? readJsonSafe(inflightPath) : undefined
    const hasLegacyState = Object.keys(rt.state?.bots ?? {}).length > 0
      || Object.keys(rt.state?.works ?? {}).length > 0
      || Object.keys(rt.state?.roomBatches ?? {}).length > 0
      || Object.keys(rt.state?.roomReports ?? {}).length > 0

    if (!hasLegacyState && !inflight) {
      migratedLegacy = true
      return false
    }

    // Legacy `api-runs.json` is migrated exclusively by `api/runs.js:migrateLegacyApiRuns()`
    // during `rt.reconcileApiRuns()` so full `idempotency`, `output`, `error`, `taskId`,
    // and `group` target fields are preserved without stub rows shadowing them.
    coordDb.importLegacyState({
      state: rt.state,
      inflight,
      hasDeliveredReply: (from, to, id) => rt.deliveredReplyOf?.(from, to, id) !== undefined,
    })

    if (existsSync(inflightPath)) {
      try {
        renameSync(inflightPath, `${inflightPath}.migrated`)
      } catch (error) {
        rt.warn?.('ds-bot: backing up migrated inflight.json failed: %s', error?.message ?? error)
      }
    }
    migratedLegacy = true
    return true
  }

  // Single startup/reload reconciler:
  // 1. Adopts live running DSH agents into `turns.js` UI maps (safe in read-only windows too).
  // 2. When holding `state.lock` (RW): runs idempotent legacy migration, ensures foreground works,
  //    reconciles every interrupted work against DSH D2 `queryDeliveryStatus` (never routing
  //    failed/unstarted background tasks into foreground private chat), and kicks the scheduler.
  function adoptLiveWork({ lazy = false } = {}) {
    if (adopting !== null) {
      const current = adopting
      if (lazy) return current.promise
      return current.promise.then(() => (current.skipped ? adoptLiveWork({ lazy: false }) : undefined))
    }
    const run = { promise: null, skipped: false }
    adopting = run
    run.promise = (async () => {
      await rt.load()
      if (disposed) return
      rt.refreshCoordDb?.()
      await rt.adoptLiveTurnMaps?.()
      if (disposed) return

      if (rt.readOnly?.() !== undefined) return
      if (lazy && typeof rt.hasExistingCoordDb === 'function' && !rt.hasExistingCoordDb()) {
        const hasLegacyWorkData = existsSync(apiRunsPath) || (rt.coordination === undefined && (
          Object.keys(rt.state?.works ?? {}).length > 0
          || Object.keys(rt.state?.roomBatches ?? {}).length > 0
          || Object.keys(rt.state?.roomReports ?? {}).length > 0
          || existsSync(inflightPath)
        ))
        const hasOpenBotTasks = Object.values(rt.state?.bots ?? {}).some(
          bot => Array.isArray(bot?.tasks) && bot.tasks.some(t => t && !['done', 'completed', 'cancelled', 'failed', 'interrupted', 'stopped'].includes(t.status)),
        )
        if (!hasLegacyWorkData && !hasOpenBotTasks) {
          rt.reconcileLostWorks?.()
          run.skipped = true
          return
        }
      }
      const coordDb = rt.coordDb
      if (disposed || !coordDb || coordDb.readonly || coordDb.isClosed()) return

      migrateLegacyToCoordDb()
      reconcileCancelledRemoteWorks(rt, coordDb)
      rt.reconcileLostWorks?.()
      for (const work of coordDb.listStoppedDeliveries()) {
        if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
        await rt.withdrawStoppedDelivery?.(work)
      }

      // Cancel orphan open `approval` waits whose in-memory approval no longer exists after
      // a host restart; otherwise their `required=1` wait would permanently deadlock the work.
      try {
        const liveApprovalIds = new Set(
          (rt.approvalsView?.() ?? [])
            .filter(item => typeof item?.fingerprint === 'string' && typeof item?.id === 'string')
            .map(item => item.id),
        )
        const openApprovalWaits = coordDb.listWaits({ kind: 'approval', status: 'open', limit: 500 })
        if (openApprovalWaits.length > 0) {
          coordDb.transaction(() => {
            for (const wait of openApprovalWaits) {
              const apprId = typeof wait.meta?.approvalId === 'string'
                ? wait.meta.approvalId
                : (typeof wait.targetId === 'string' && wait.targetId.startsWith('approval:')
                    ? wait.targetId.slice('approval:'.length)
                    : undefined)
              if (apprId !== undefined && liveApprovalIds.has(apprId)) continue
              coordDb.resolveWait({
                waitId: wait.waitId,
                status: 'cancelled',
                resolution: { reason: 'host_restarted' },
                wake: false,
              })
              const openReq = coordDb.listWaits({ workId: wait.workId, status: 'open', limit: 20 })
                .filter(item => item.required)
              if (openReq.length === 0) {
                const work = coordDb.getWork(wait.workId)
                if (work && (work.status === 'waiting' || work.status === 'idle')) {
                  const unreadWaking = coordDb.listInbox(wait.workId, { unreadOnly: true, includeNotes: false, limit: 1 })
                  if (unreadWaking.length > 0) {
                    coordDb.requeueInterruptedWork(wait.workId, { reason: 'orphan_approval_cleared' })
                  }
                }
              }
            }
          })
        }
      } catch (error) {
        rt.warn?.('ds-bot: cleaning orphan approval waits failed: %s', error?.message ?? error)
      }

      // Ensure every known Bot has its permanent foreground work bound to its latest session.
      for (const [id, bot] of Object.entries(rt.state?.bots ?? {})) {
        if (!bot || typeof bot !== 'object') continue
        const botId = typeof bot.id === 'string' && bot.id !== '' ? bot.id : id
        const fgSession = rt.chatOf?.(botId) ?? bot.sessionId ?? botId
        const { work } = coordDb.ensureForegroundWork({
          botId,
          sessionId: fgSession,
          workspaceDir: bot.workDir,
          privacyScoped: bot.private === true || bot.privacy === true,
        })
        if (fgSession && work.sessionId !== fgSession) {
          coordDb.rebindSession(work.workId, fgSession)
        }
      }

      const missingSessions = new Set(Object.values(rt.state?.bots ?? {}).map(bot => bot?.sessionMissing).filter(Boolean))
      for (const [sid, sw] of Object.entries(rt.state?.switching ?? {})) {
        if (sw?.missing === true) missingSessions.add(sid)
      }
      for (const sid of missingSessions) {
        try {
          await rt.restoreMissingSessionNotes?.(sid)
        } catch (error) {
          rt.warn?.('ds-bot: recovering silent notes for %s failed: %s', sid, error)
        }
      }

      const liveTaskSessions = new Set()
      for (const [sid, entry] of rt.live?.entries?.() ?? []) {
        if (entry?.turn !== undefined) liveTaskSessions.add(sid)
      }
      for (const [sid, agent] of rt.ctx?.get?.('agents')?.entries?.() ?? []) {
        if (agent?.status === 'running') liveTaskSessions.add(sid)
      }

      const interrupted = coordDb.listInterruptedWorks()
      for (const work of interrupted) {
        if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
        // Group-relay-managed room_call / room_caller works are reconciled via `groups.js` (`settleRoomBatches`),
        // never requeued into raw `dsh-adapter` dispatch bypassing `group_relay`.
        if (work.kind === 'room_work' && work.originKind === 'group') continue
        const sessionId = rt.resolveLogicalSession?.(work.logicalAddress) ?? work.sessionId
        if (!sessionId) {
          if (work.kind !== 'foreground') {
            const settled = coordDb.settleWork({
              workId: work.workId,
              outcome: 'failed',
              force: true,
              error: { code: 'coordination/session_missing', message: `Session for ${work.logicalAddress} is gone after restart` },
            })
            if (settled.settled) rt.emitWorkSettled?.({ outcome: 'failed', ...settled })
          }
          continue
        }

        const query = work.activeDeliveryKey
          ? { idempotencyKey: work.activeDeliveryKey }
          : (Number.isInteger(work.activeTurn) ? { turn: work.activeTurn } : undefined)

        if (!query) {
          // Direct-dispatched `task` works without a durable delivery key or unread inbox messages
          // (e.g. legacy `state.json` left-over tasks) cannot be replayed via `kickScheduler`; let
          // `reconcileTasksAfterRestart` inspect and settle them as `interrupted`.
          if (work.kind === 'task' && coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length === 0) {
            continue
          }
          coordDb.requeueInterruptedWork(work.workId, { reason: 'restart_no_delivery_key' })
          continue
        }

        let deliveryStatus
        try {
          deliveryStatus = await rt.queryDeliveryStatus(sessionId, query)
        } catch (error) {
          if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
          rt.warn?.('ds-bot: delivery status check for %s failed: %s', work.workId, error?.message ?? error)
          coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'delivery_status_unreadable',
            detail: {
              sessionId,
              query,
              code: error?.code ?? null,
              message: String(error?.message ?? error),
            },
          })
          continue
        }
        if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
        const reconciled = coordDb.reconcileDeliveryStatus({
          workId: work.workId,
          deliveryStatus,
          autoSettle: true,
        })
        if (reconciled.action === 'adopt_live') {
          liveTaskSessions.add(sessionId)
          await rt.adoptActiveDelivery?.(reconciled.work ?? work, sessionId, deliveryStatus)
        } else if (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped') {
          if (reconciled.settled) {
            rt.emitWorkSettled?.({
              outcome: reconciled.action === 'settled' ? 'done' : reconciled.action,
              ...reconciled,
            })
          }
        }
      }

      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      await rt.reconcileTasksAfterRestart?.(liveTaskSessions, { schedulerOnly: rt.coordination !== undefined })
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      await rt.settleRoomBatches?.({ startup: true })
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      await rt.reconcileApiRuns?.()
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      await rt.kickScheduler?.()
    })().finally(() => {
      if (adopting === run) adopting = null
    })
    return run.promise
  }

  // Process-local tracker for direct `rt.deliver()` messages (e.g. `role: 'kickoff'`)
  // queued in DSH awaiting `user/message`, so `greetingOut()` / `unreadOf()` stays exact
  // without writing any `inflight.json` file.
  /** @type {Map<string, Map<string, {exchangeId:string, role?:string, work?:string, replyTo?:string}>>} */
  const pendingDirectBySession = new Map()
  /** @type {Map<string, string>} exchangeId -> sessionId */
  const pendingDirectIndex = new Map()

  const notePendingDelivery = (sessionId, entry) => {
    if (typeof sessionId !== 'string' || sessionId === '' || !entry?.exchangeId) return
    let map = pendingDirectBySession.get(sessionId)
    if (map === undefined) pendingDirectBySession.set(sessionId, map = new Map())
    map.set(entry.exchangeId, entry)
    pendingDirectIndex.set(entry.exchangeId, sessionId)
  }

  const forgetDelivery = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    const sessionId = pendingDirectIndex.get(exchangeId)
    if (sessionId === undefined) return
    pendingDirectIndex.delete(exchangeId)
    const map = pendingDirectBySession.get(sessionId)
    map?.delete(exchangeId)
    if (map !== undefined && map.size === 0) pendingDirectBySession.delete(sessionId)
  }

  const forgetWorkDeliveries = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    for (const [sessionId, map] of pendingDirectBySession.entries()) {
      for (const [exchangeId, entry] of map.entries()) {
        if (entry.work === workId || entry.exchangeId === workId) {
          map.delete(exchangeId)
          pendingDirectIndex.delete(exchangeId)
        }
      }
      if (map.size === 0) pendingDirectBySession.delete(sessionId)
    }
  }

  // Compatibility helpers backed by `rt.coordDb` + process-local pending direct deliveries (zero `inflight.json`).
  const existingCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const hasPendingRecovery = (sessionId) => {
    if (!sessionId) return false
    if ((pendingDirectBySession.get(sessionId)?.size ?? 0) > 0) return true
    const coordDb = existingCoordDb()
    if (!coordDb || coordDb.isClosed()) return false
    const work = coordDb.getWorkBySessionId(sessionId)
    if (!work) return false
    return work.status === 'queued' || work.status === 'running' || work.activeDeliveryKey !== null
  }
  const hasPendingTaskReport = (taskId) => {
    if (!taskId) return false
    for (const map of pendingDirectBySession.values()) {
      for (const entry of map.values()) {
        if (entry.role === 'task-report' && (entry.taskId === taskId || entry.exchangeId === `task-report:${taskId}`)) {
          return true
        }
      }
    }
    const coordDb = existingCoordDb()
    if (!coordDb || coordDb.isClosed()) return false
    const work = coordDb.getWork(`task:${taskId}`) ?? coordDb.getWork(taskId)
    if (!work) return false
    return coordDb.listCalls({ childWorkId: work.workId, deliveryStatus: 'pending' }).length > 0
  }
  const unreadOf = (sessionId) => {
    if (!sessionId) return []
    const out = []
    const direct = pendingDirectBySession.get(sessionId)
    if (direct !== undefined) {
      for (const entry of direct.values()) out.push(entry)
    }
    const coordDb = existingCoordDb()
    if (coordDb && !coordDb.isClosed()) {
      const work = coordDb.getWorkBySessionId(sessionId)
      if (work && !['done', 'failed', 'stopped'].includes(work.status)) {
        for (const msg of coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false })) {
          out.push({
            ...msg,
            role: msg.payload?.role ?? msg.kind,
          })
        }
      }
    }
    return out
  }

  Object.assign(rt, {
    adoptLiveWork,
    migrateLegacyToCoordDb,
    hasPendingRecovery,
    hasPendingTaskReport,
    unreadOf,
    notePendingDelivery,
    forgetDelivery,
    forgetWorkDeliveries,
  })
}
