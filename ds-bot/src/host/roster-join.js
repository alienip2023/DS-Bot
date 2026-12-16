// Step 1: a remote DS-Bot roster becomes shadow rows in the controller sidebar.
// No turn is started here, and no local session is created.
import { unwrapService, watchServices } from './services.js'
import { readFileSync } from 'node:fs'
import { isColor } from './text.js'
import { ensureMainThread, mainThreadOf } from './bot-store.js'
import { mirrorTurnOpen } from './joined-mirror-writer.js'
import { applyBotIdentity } from './team-directory.js'
import { hasHistoryIdentity, syncJoinedHistory } from './joined-history.js'
import { applySharedSkills, sharedSkillSnapshot } from './skill-share.js'

const dsBotVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version

export function joinedShadow(bot) {
  return Boolean(bot && bot.origin === 'joined' && bot.worker && bot.worker.home === 'remote')
}

// Step 1 must not start a remote task and must not fall through to a local session.
export function refuseJoinedDispatch(bot) {
  if (!joinedShadow(bot)) return undefined
  return { ok: false, error: 'joined shadow cannot dispatch' }
}

// A control that cannot act on a node Bot says so instead of returning ok and changing only the
// hub's shadow row. The sentence is also the client's i18n key (error-text / hostText).
export const NODE_ONLY_REASON = 'This Bot runs on a node: change it there'
// update-bot fields that only mean something on the machine the Bot runs on.
const NODE_ONLY_UPDATE_KEYS = ['permission', 'type', 'worker', 'browserGrants']
const NODE_ONLY_ENDPOINTS = new Set([
  'browser-takeover', 'browser-give-back', 'browser-stop',
])

// The refusal text for a client call that would only edit a node Bot's shadow row, or undefined.
export function joinedRouteRefusal(rt, endpoint, body) {
  const id = endpoint === 'update-bot' ? body?.id : NODE_ONLY_ENDPOINTS.has(endpoint) ? (body?.botId ?? body?.id) : undefined
  if (typeof id !== 'string' || id === '') return undefined
  if (!joinedShadow(rt.botOf?.(id))) return undefined
  if (endpoint === 'update-bot') return NODE_ONLY_UPDATE_KEYS.some(key => body[key] !== undefined) ? NODE_ONLY_REASON : undefined
  return NODE_ONLY_REASON
}

export function shadowId(nodeId, remoteBotId) {
  return `joined:${encodeURIComponent(nodeId)}:${encodeURIComponent(remoteBotId)}`
}

const TASK_REPORT_MAX = 8
const ACTIVE_TASK_STATUS = new Set(['running', 'waiting_approval', 'waiting_work'])

// The running background tasks of a Bot, small enough to ride a roster report.
export function taskSummaryOf(taskView) {
  return (Array.isArray(taskView) ? taskView : [])
    .filter(task => task && ACTIVE_TASK_STATUS.has(task.status) && !task.roomId && typeof task.id === 'string')
    .slice(0, TASK_REPORT_MAX)
    .map(task => ({ id: task.id.slice(0, 64), title: String(task.title ?? '').slice(0, 80), status: task.status, startedAt: Number.isFinite(task.startedAt) ? task.startedAt : 0 }))
}

export function reportableBots(bots, taskViewOf, cardsOf) {
  return Object.values(bots ?? {}).flatMap((bot) => {
    if (!bot || typeof bot !== 'object') return []
    // Joined shadow rows (origin:'joined') are reported; legacy remote-worker dispatch rows and peer rows are not.
    if ((bot.type === 'remote-worker' && bot.origin !== 'joined') || bot.origin === 'peer') return []
    const id = typeof bot.id === 'string' ? bot.id.trim() : ''
    if (id === '') return []
    const entry = {
      id,
      name: typeof bot.name === 'string' ? bot.name : '',
      role: typeof bot.role === 'string' ? bot.role : '',
    }
    // Omit rather than send null/empty/over-long: the hub must not clear a known model.
    const model = typeof bot.model === 'string' ? bot.model.trim() : ''
    if (model !== '' && model.length <= 128) entry.model = model
    const clusterBotId = typeof bot.clusterBotId === 'string' ? bot.clusterBotId.trim() : ''
    if (clusterBotId !== '' && clusterBotId.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(clusterBotId)) {
      entry.clusterBotId = clusterBotId
    }
    // How the Bot looks and thinks: the hub row of a node Bot matches the Bot's own page.
    if (isColor(bot.color)) entry.color = bot.color
    if (typeof bot.avatar?.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(bot.avatar.shape)) entry.avatarShape = bot.avatar.shape
    if (typeof bot.effort === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(bot.effort)) entry.effort = bot.effort
    if (typeof taskViewOf === 'function') {
      try { entry.tasks = taskSummaryOf(taskViewOf(bot)) } catch { /* a task view must not take the roster down */ }
    }
    if (typeof cardsOf === 'function') {
      try { entry.cards = cardsOf(bot) } catch { /* a card view must not take the roster down */ }
    }
    return [entry]
  })
}

// The cards a node Bot is waiting on, as the hub keeps them: plain strings, small, nothing else.
export function cardSummaryOf(cards) {
  return (Array.isArray(cards) ? cards : []).slice(0, 8).flatMap((card) => {
    if (!card || typeof card.id !== 'string' || card.id === '') return []
    return [{
      id: card.id.slice(0, 200),
      kind: typeof card.kind === 'string' ? card.kind.slice(0, 32) : 'other',
      title: String(card.title ?? '').slice(0, 120),
      body: String(card.body ?? '').slice(0, 2000),
      ...(typeof card.data === 'string' && card.data.length <= 6000 ? { data: card.data } : {}),
      options: (Array.isArray(card.options) ? card.options : []).slice(0, 8)
        .filter(option => typeof option?.id === 'string' && option.id !== '').map(option => ({ id: option.id.slice(0, 64), label: String(option.label ?? option.id).slice(0, 60) })),
      input: card.input === true,
      at: Number.isFinite(card.at) ? card.at : 0,
    }]
  })
}

// A node's clock is not the hub's. A timestamp the node reports (a task's start, a card's age) that
// is in the hub's future by more than 5 s, or older than 30 days, would show a nonsense age; the hub
// uses the time it received the report instead, and keeps that first receive time (`previous`) so the
// row does not change on every report. 0 stays "unknown".
const NODE_CLOCK_FUTURE_MS = 5_000
const NODE_CLOCK_STALE_MS = 30 * 24 * 60 * 60 * 1000
export function clampNodeTime(at, now, previous) {
  if (!Number.isFinite(at) || at <= 0) return 0
  if (at <= now + NODE_CLOCK_FUTURE_MS && at >= now - NODE_CLOCK_STALE_MS) return at
  return Number.isFinite(previous) && previous > 0 ? previous : now
}

export function applyRosterReport(state, report, now = Date.now(), onChange) {
  if (!state.bots || typeof state.bots !== 'object') state.bots = {}
  const nodeId = typeof report?.nodeId === 'string' ? report.nodeId.trim() : ''
  if (nodeId === '') return []
  const hostname = typeof report?.hostname === 'string' && report.hostname !== '' ? report.hostname : nodeId
  const online = report?.online !== false
  const bots = Array.isArray(report?.bots) ? report.bots : []
  const seen = []
  const seenIds = new Set()
  let changed = false
  for (const bot of bots) {
    // The node reports its own Bots: every local Bot it runs. A legacy remote-worker row on
    // the node itself (not a joined shadow) is the retired dispatch path — kept readable.
    if (!bot || typeof bot !== 'object' || (bot.type === 'remote-worker' && bot.origin !== 'joined')) continue
    const remoteBotId = typeof bot.id === 'string' ? bot.id.trim() : ''
    if (remoteBotId === '') continue
    const id = shadowId(nodeId, remoteBotId)
    if (Array.isArray(state.deletedJoinedIds) && state.deletedJoinedIds.includes(id)) continue
    seenIds.add(id)
    const existing = state.bots[id]
    const reportedModel = typeof bot.model === 'string' ? bot.model.trim() : ''
    const clusterBotId = typeof bot.clusterBotId === 'string' ? bot.clusterBotId.trim() : ''
    const row = {
      ...(existing ?? {}),
      id,
      name: String(bot.name ?? existing?.name ?? remoteBotId).slice(0, 40),
      role: String(bot.role ?? existing?.role ?? '').slice(0, 24),
      // Phase 1: joined shadow rows no longer use type:'remote-worker'; origin:'joined' is the
      // canonical discriminator. Existing rows that still carry type:'remote-worker' are migrated
      // on first read (the type field is preserved but origin:'joined' takes precedence).
      origin: 'joined',
      homeNodeId: nodeId,
      createdAt: existing?.createdAt ?? now,
      capabilities: existing?.capabilities ?? [],
      worker: {
        ...(existing?.worker ?? {}),
        nodeId,
        remoteBotId,
        hostname,
        home: 'remote',
        online,
        lastSeen: now,
        // Seen in this report: the missing flag must not stick from an earlier absence.
        missingFromReport: false,
      },
    }
    // No model in this report keeps existing?.model. Do not write null or ''.
    if (reportedModel !== '') row.model = reportedModel
    // The node's own look. Not reported (an older node) keeps what the hub row has.
    if (isColor(bot.color)) row.color = bot.color
    if (bot.avatarShape !== existing?.avatar?.shape && typeof bot.avatarShape === 'string' && /^[a-z][\w-]{0,31}$/.test(bot.avatarShape)) row.avatar = { ...(existing?.avatar ?? {}), shape: bot.avatarShape }
    if (typeof bot.effort === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(bot.effort)) row.effort = bot.effort
    // The Bot's portable identity (AC 0.4.33+): 16-hex ed25519 public key fingerprint.
    // Promoted to top-level (Phase 1): the global primary key for cross-machine references.
    // An older node reports none; the last known id stays.
    if (typeof bot.identityId === 'string' && /^[0-9a-f]{16}$/.test(bot.identityId)) {
      row.identityId = bot.identityId
      row.worker.identityId = bot.identityId
      // Update the Team Directory with the latest identity + home information.
      applyBotIdentity(state, {
        identityId: bot.identityId, name: row.name, role: row.role, model: row.model,
        machineId: nodeId,
      }, { now })
    }
    // The node's running background tasks (read-only on the hub). A report from an older node has
    // none: what was known stays; an empty list clears it. Equal lists keep the old array so an
    // unchanged report does not count as a change.
    if (Array.isArray(bot.cards)) {
      const knownAt = new Map((existing?.nodeCards ?? []).map(card => [card.id, card.at]))
      const nextCards = cardSummaryOf(bot.cards).map(card => ({ ...card, at: clampNodeTime(card.at, now, knownAt.get(card.id)) }))
      row.nodeCards = JSON.stringify(nextCards) === JSON.stringify(existing?.nodeCards ?? []) ? (existing?.nodeCards ?? nextCards) : nextCards
      if (nextCards.length === 0 && existing?.nodeCards === undefined) delete row.nodeCards
    }
    if (Array.isArray(bot.tasks)) {
      const knownStart = new Map((existing?.nodeTasks ?? []).map(task => [task.id, task.startedAt]))
      const next = taskSummaryOf(bot.tasks).map(task => ({ ...task, startedAt: clampNodeTime(task.startedAt, now, knownStart.get(task.id)) }))
      row.nodeTasks = JSON.stringify(next) === JSON.stringify(existing?.nodeTasks ?? []) ? (existing?.nodeTasks ?? next) : next
      if (next.length === 0 && existing?.nodeTasks === undefined) delete row.nodeTasks
    }
    if (clusterBotId !== '' && clusterBotId.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(clusterBotId)) {
      row.clusterBotId = clusterBotId
    }
    if (!existing || Object.keys(row).some(key => key !== 'worker' && row[key] !== existing[key])
      || Object.keys(row.worker).some(key => key !== 'lastSeen' && row.worker[key] !== existing.worker?.[key])
      || mainThreadOf(state, id) === undefined) changed = true
    // Session indexes may still hold this row until the batch is saved.
    // Keep it current even for callers dispatching in the same callback.
    const current = existing?.origin === 'joined' ? Object.assign(existing, row) : row
    if (current.type === 'remote-worker') { delete current.type; changed = true }
    state.bots[id] = current
    // A shadow row without a Main Thread would route its messages to nowhere.
    ensureMainThread(state, current)
    seen.push(current)
  }
  // Mark joined bots from this node that are no longer in the report as missing.
  // They are NOT auto-deleted (the host-side tombstone is the authoritative delete action);
  // the missing flag lets the UI surface a warning so the user can delete explicitly.
  for (const bot of report.partial === true ? [] : Object.values(state.bots)) {
    if (bot?.origin !== 'joined' || bot?.worker?.nodeId !== nodeId || bot?.worker?.home !== 'remote') continue
    if (seenIds.has(bot.id)) continue
    if (!bot.worker) bot.worker = {}
    if (bot.worker.missingFromReport !== true) changed = true
    bot.worker.missingFromReport = true
    bot.worker.lastSeen = bot.worker.lastSeen ?? now
  }
  onChange?.(changed)
  return seen
}

export function markNodeOffline(state, nodeId, now = Date.now()) {
  for (const bot of Object.values(state?.bots ?? {})) {
    if (bot?.worker?.home === 'remote' && bot.worker.nodeId === nodeId && bot.origin === 'joined') {
      bot.worker.online = false
      bot.worker.lastSeen = now
    }
  }
}

/**
 * Restore joined history. Identified node parts append to the existing mirror;
 * durable Session markers, rather than the legacy scalar watermark, deduplicate.
 * Automatic calls defer ambiguous legacy/live mirrors. Explicit legacy calls keep
 * the old rebuild path for callers that deliberately request that migration.
 * dryRun reports planned writes; botIds limits the pass to scheduled Bots.
 */
const migrations = new WeakMap()

export function migrateLegacyJoined(rt, opts = {}) {
  const previous = migrations.get(rt) ?? Promise.resolve()
  const pending = previous.catch(() => {}).then(() => migrateJoined(rt, opts))
  migrations.set(rt, pending)
  return pending.finally(() => { if (migrations.get(rt) === pending) migrations.delete(rt) })
}

async function migrateJoined(rt, opts) {
  const { dryRun = false } = opts
  const { importHistory } = await import('./mirror.js')
  // Use rt.joinedChatPage if available (testability), else import from module
  // Normalise to uniform (botId, cursor) call convention
  const joinedChatPage = typeof rt.joinedChatPage === 'function'
    ? (botId, cursor) => rt.joinedChatPage(botId, cursor)
    : async (botId, cursor) => (await import('./joined-page.js')).joinedChatPage(rt, botId, cursor)
  const { existsSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { homedir } = await import('node:os')

  const bots = Object.values(rt?.state?.bots ?? {}).filter(b => b?.origin === 'joined' && (!opts.botIds || opts.botIds.includes(b.id)))
  const migrated = []
  const skipped = []
  const failed = []
  const errors = []
  const wouldRebuild = []
  const deferred = []

  // Snapshot state before any writes
  if (!dryRun && !opts.automatic && bots.length > 0) {
    const dshHome = rt.dshHome ?? join(homedir(), '.dsh')
    const backupData = JSON.stringify(rt.state?.bots, null, 2)
    let backupPath = join(dshHome, 'bot-home-s2-backup.json')
    if (existsSync(backupPath)) {
      backupPath = join(dshHome, `bot-home-s2-backup-${Date.now()}.json`)
    }
    try {
      mkdirSync(dshHome, { recursive: true })
      writeFileSync(backupPath, backupData, { encoding: 'utf8', flag: 'wx' })
    } catch (backupErr) {
      rt.warn?.('ds-bot: migrateLegacyJoined backup failed: %s', backupErr?.message ?? backupErr)
    }
  }

  for (let bot of bots) {
    try {
      const initialSessionId = bot.sessionId
      const originalSession = initialSessionId ? (await rt.resolveAgent(initialSessionId).catch(() => undefined))?.session : undefined
      const initialSeq = originalSession?.seq
      const initialLength = originalSession?.log?.length
      const unchanged = () => {
        const current = rt.botOf?.(bot.id) ?? rt.state.bots[bot.id]
        return current && current.sessionId === initialSessionId
          && originalSession?.seq === initialSeq && originalSession?.log?.length === initialLength
          && !rt.joinedInFlight?.has(bot.id) && !mirrorTurnOpen(rt, bot.id)
          && opts.isActive?.() !== false
      }
      // Fetch all history from node, paginating to cursor=null
      const allItems = []
      const pages = []
      let cursor = undefined
      let offlineDetected = false
      const cursors = new Set()
      let sourceSessionId

      do {
        const page = await joinedChatPage(bot.id, cursor)
        if (!page || !Array.isArray(page.items)) throw new Error('invalid history page')
        if (sourceSessionId && page.sessionId && sourceSessionId !== page.sessionId) throw new Error('node current part changed during history pagination')
        sourceSessionId ??= page.sessionId
        const items = page.items
        // Detect offline/error items (only 1 item with kind:'bot' and no seq)
        if (items.length === 1 && items[0].kind === 'bot' && typeof items[0].seq !== 'number') {
          offlineDetected = true
          break
        }
        allItems.push(...items)
        pages.push(items)
        // ?? null ensures undefined cursor stops the loop (undefined != null is true without this)
        cursor = page.cursor ?? null
        if (cursor !== null) {
          const key = JSON.stringify(cursor)
          if (cursors.has(key)) throw new Error('repeated history cursor')
          cursors.add(key)
        }
      } while (cursor != null)

      if (!unchanged()) { skipped.push(bot.id); continue }

      if (offlineDetected) {
        const msg = 'node offline or history unavailable'
        failed.push(bot.id)
        errors.push({ botId: bot.id, error: msg })
        rt.warn?.('ds-bot: migrateLegacyJoined %s failed: %s', bot.id, msg)
        continue
      }

      // Group items by turn into {userText, botText, turn, seq} pairs
      // Pages arrive newest first, but each page's text blocks are chronological.
      const orderedItems = pages.reverse().flat()
      if (hasHistoryIdentity(orderedItems)) {
        const result = await syncJoinedHistory(rt, bot, orderedItems, originalSession, unchanged, opts)
        if (result.deferred) deferred.push({ botId: bot.id, reason: result.deferred })
        else if (result.migrated) migrated.push(result.migrated)
        else if (result.wouldRebuild) wouldRebuild.push(result.wouldRebuild)
        else skipped.push(bot.id)
        continue
      }
      // Old peers have no durable part identity. Their existing mirrors must never
      // be replaced by a delayed automatic rebuild.
      if (opts.automatic && (initialSessionId || orderedItems.length > 0)) {
        deferred.push({ botId: bot.id, reason: 'legacy mirror requires remote part identity' })
        continue
      }
      const byTurn = new Map()
      let maxSeq = 0
      for (const item of orderedItems) {
        if (typeof item.seq === 'number' && item.seq > maxSeq) maxSeq = item.seq
        const t = item.turn ?? 0
        if (!byTurn.has(t)) byTurn.set(t, { turn: t, userText: '', botText: '', seq: null })
        const g = byTurn.get(t)
        // join multi-text blocks with newline (newest-first pagination can yield multiple per turn)
        if (item.kind === 'user') g.userText = g.userText ? g.userText + '\n' + (item.text ?? '') : (item.text ?? '')
        if (item.kind === 'bot') { g.botText = g.botText ? g.botText + '\n' + (item.text ?? '') : (item.text ?? ''); if (typeof item.seq === 'number' && (g.seq === null || item.seq > g.seq)) g.seq = item.seq }
      }

      // Filter: only complete pairs (user + bot)
      const groups = [...byTurn.values()]
        .filter(g => g.userText !== '' && g.botText !== '')
        .sort((a, b) => a.turn - b.turn)

      // Skip: empty history + existing mirror → preserve (node may have been wiped, don't clobber mirror)
      if (allItems.length === 0 && typeof bot.sessionId === 'string' && bot.sessionId !== '') {
        skipped.push(bot.id)
        continue
      }

      // Skip if bot already has a mirror session and watermark covers all items
      const currentWatermark = bot.mirrorWatermark ?? 0
      if (typeof bot.sessionId === 'string' && bot.sessionId !== '' && currentWatermark >= maxSeq) {
        // watermark >= maxSeq: mirror is up-to-date — preserve
        skipped.push(bot.id)
        continue
      }

      if (dryRun) {
        wouldRebuild.push({ botId: bot.id, turns: groups.length, maxSeq, currentWatermark })
        continue
      }

      // Rebuild: create new session
      const oldSessionId = bot.sessionId ?? null
      let newSessionId
      try {
        newSessionId = await rt.createSession(bot.id + ' (mirror)')
      } catch (createErr) {
        const msg = 'createSession failed: ' + (createErr?.message ?? createErr)
        failed.push(bot.id)
        errors.push({ botId: bot.id, error: msg })
        rt.warn?.('ds-bot: migrateLegacyJoined %s failed: %s', bot.id, msg)
        continue
      }

      let agent
      try {
        agent = await rt.resolveAgent(newSessionId)
      } catch (resolveErr) {
        const msg = 'resolveAgent failed: ' + (resolveErr?.message ?? resolveErr)
        failed.push(bot.id)
        errors.push({ botId: bot.id, error: msg })
        rt.warn?.('ds-bot: migrateLegacyJoined %s failed: %s', bot.id, msg)
        continue
      }

      const session = agent.session
      const seenKeys = new Set()
      const closedKeys = new Set()
      const seenSteps = new Set()

      let importResult
      try {
        importResult = await importHistory(session, groups, {
          botId: bot.id,
          watermark: 0,
          gapMode: 'turn',  // bulk migration: check turn order not seq continuity
          seenKeys,
          closedKeys,
          seenSteps,
        })
      } catch (importErr) {
        // Import failed: revert bot state (don't leave half-built session)
        const msg = 'importHistory failed: ' + (importErr?.message ?? importErr)
        failed.push(bot.id)
        errors.push({ botId: bot.id, error: msg })
        rt.warn?.('ds-bot: migrateLegacyJoined %s failed: %s', bot.id, msg)
        // Don't update bot.sessionId — leave it pointing to old session
        continue
      }

      if (importResult.imported + importResult.skipped !== groups.length) throw new Error('history import incomplete: ' + importResult.warnings.join('; '))
      await rt.ctx?.sessions?.flush?.(session)

      // Creation and import also await: a live page or a roster report may have
      // moved on meanwhile. Never replace that conversation with this snapshot.
      if (!unchanged()) { skipped.push(bot.id); continue }
      bot = rt.botOf?.(bot.id) ?? rt.state.bots[bot.id]
      // Update bot state, then save — rollback all fields if save fails
      const prevSessionId = bot.sessionId
      const prevLegacyMirrorSessionId = bot.legacyMirrorSessionId
      const prevWatermark = bot.mirrorWatermark
      const prevRebuiltAt = bot.mirrorRebuiltAt
      bot.legacyMirrorSessionId = oldSessionId
      bot.sessionId = newSessionId
      rt.updateBySessionId?.(bot.id, oldSessionId, newSessionId)
      bot.mirrorWatermark = maxSeq
      bot.mirrorRebuiltAt = new Date().toISOString()
      try {
        await rt.save?.()
      } catch (saveErr) {
        // Rollback all state changes
        bot.sessionId = prevSessionId
        bot.legacyMirrorSessionId = prevLegacyMirrorSessionId
        bot.mirrorWatermark = prevWatermark
        bot.mirrorRebuiltAt = prevRebuiltAt
        rt.updateBySessionId?.(bot.id, newSessionId, prevSessionId)
        throw saveErr
      }

      migrated.push({ botId: bot.id, imported: importResult.imported, warnings: importResult.warnings })
    } catch (err) {
      const msg = err?.message ?? String(err)
      failed.push(bot.id)
      errors.push({ botId: bot.id, error: msg })
      rt.warn?.('ds-bot: migrateLegacyJoined %s failed: %s', bot.id, msg)
    }
  }

  if (dryRun) return { wouldRebuild, skipped, failed, errors, deferred }
  return { migrated, skipped, failed, errors, deferred }
}

export function install(rt) {
  const ctx = rt.ctx
  let stopped = false
  let attached
  let migrateTimer
  let migrating = false
  const pending = new Set()
  const settled = new Set()
  const schedule = (delay = 0) => {
    if (stopped || migrating || migrateTimer !== undefined || pending.size === 0) return
    migrateTimer = setTimeout(() => {
      migrateTimer = undefined
      if (stopped) return
      const botIds = [...pending]
      pending.clear()
      migrating = true
      void migrateLegacyJoined(rt, { botIds, automatic: true, isActive: () => !stopped }).then(result => {
        for (const id of botIds) settled.add(id)
        for (const id of result.failed) pending.add(id)
        for (const item of result.deferred) {
          // Q3: suppress repeated "unclosed turns" spam — only warn once per botId per session
          const suppressKey = `deferred:${item.botId}:${item.reason}`
          if (!rt._migrationWarnSeen) rt._migrationWarnSeen = new Set()
          if (!rt._migrationWarnSeen.has(suppressKey)) {
            rt._migrationWarnSeen.add(suppressKey)
            rt.warn?.('ds-bot: history migration deferred for %s: %s', item.botId, item.reason)
          }
          if (item.reason === 'node history contains incomplete or unclosed turns') pending.add(item.botId)
        }
        for (const id of result.skipped) if (!rt.botOf?.(id)?.sessionId) pending.add(id)
      }).catch(error => {
        for (const id of botIds) pending.add(id)
        rt.warn?.('ds-bot: auto-migrate failed: %s', error?.message ?? error)
      }).finally(() => { migrating = false; schedule(5_000) })
    }, delay)
    migrateTimer.unref?.()
  }
  // Nodes that reported since this process started. A shadow row loaded from disk keeps the
  // `online: true` it was saved with; until its node reports again that is only a memory.
  const reportedNodes = new Map()
  // A connected transport can take reliable work. Replaying a saved prompt
  // additionally requires this Bot to be present, even for partial reports.
  rt.joinedRosterReady = bot => !stopped && !bot.worker.missingFromReport &&
    (reportedNodes.get(bot.worker.nodeId)?.has(bot.id) === true ||
      (loaded && rt.hasExistingTeamData?.() === false && typeof attached?.liveRosterReports !== 'function' && !reportedNodes.has(bot.worker.nodeId)))
  let sweptStale = false
  const sweepStale = () => {
    if (sweptStale) return
    sweptStale = true
    let swept = false
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.origin !== 'joined' || bot.worker?.home !== 'remote') continue
      if (reportedNodes.get(bot.worker.nodeId)?.has(bot.id) || bot.worker.online === false) continue
      try {
        if (attached?.getNode?.(bot.worker.nodeId)?.online === true) continue
      } catch { /* registry is being replaced */ }
      bot.worker.online = false
      swept = true
    }
    if (swept) void rt.save?.()
  }
  // The store rebuilds every Session index even for a deferred save. Apply
  // state immediately, then save a burst once, with the strongest requested
  // durability. The fixed window cannot be extended by more heartbeats.
  let saveTimer
  let changedInBatch = false
  const flushRoster = () => {
    if (saveTimer === undefined) return
    clearTimeout(saveTimer)
    saveTimer = undefined
    const immediate = changedInBatch
    changedInBatch = false
    return rt.save?.({ immediate })?.catch(error => rt.warn?.('ds-bot: joined roster not saved: %s', error))
  }
  const scheduleSave = changed => {
    changedInBatch ||= changed
    if (saveTimer !== undefined) return
    saveTimer = setTimeout(flushRoster, 20)
    saveTimer.unref?.()
  }
  const onRoster = (report) => {
    if (stopped) return
    const nodeId = typeof report?.nodeId === 'string' ? report.nodeId.trim() : ''
    if (!nodeId) return
    const previous = reportedNodes.get(nodeId)
    let changed = false
    const seen = applyRosterReport(rt.state, report, Date.now(), value => { changed = value })
    if (report.online === false) reportedNodes.delete(nodeId)
    else {
      const current = new Set(report.partial === true ? previous : undefined)
      reportedNodes.set(nodeId, current)
      for (const bot of seen) {
        if (current.has(bot.id)) continue
        current.add(bot.id)
        if (!previous?.has(bot.id)) rt.joinedQueue?.resume?.(bot.id)
      }
    }
    if (report.skills !== undefined) {
      void applySharedSkills(rt, `node:${nodeId}`, report.skills, { isActive: () => !stopped }).catch(error => rt.warn?.('ds-bot: skill roster not applied: %s', error?.message))
    }
    scheduleSave(changed)
    // No automatic history rebuild any more (work model W4): a node Bot's page is the copy of its chat, written only
    // by conv-replica.js, and what is already on it stays. Rebuilding swapped the page for an import of the node's
    // history and, with any unanswered turn there, retried every 5 seconds forever. `migrateLegacyJoined` stays for
    // an explicit call.
    if (rt.autoMigrateJoined === true) {
      for (const bot of Object.values(rt.state.bots ?? {})) {
        if (bot?.origin === 'joined' && (!settled.has(bot.id) || bot.mirrorHistory)) pending.add(bot.id)
      }
      schedule()
    }
  }
  const onOffline = ({ nodeId } = {}) => {
    if (typeof nodeId !== 'string' || nodeId === '') return
    reportedNodes.delete(nodeId)
    markNodeOffline(rt.state, nodeId)
    scheduleSave(true)
  }
  let loaded = false
  const adopt = () => {
    if (!loaded || stopped) return
    try {
      for (const report of attached?.liveRosterReports?.() ?? []) {
        if (report.online === true && !reportedNodes.has(report.nodeId)) onRoster(report)
      }
    } catch (error) { rt.warn?.('ds-bot: current roster unavailable: %s', error?.message) }
  }
  const attach = () => {
    if (stopped) return
    let registry
    try { registry = ctx?.get?.('remote-agent:registry') } catch { registry = undefined }
    if (unwrapService(registry) === unwrapService(attached)) return
    attached?.off?.('roster', onRoster)
    attached?.off?.('nodeOffline', onOffline)
    attached = typeof registry?.on === 'function' ? registry : undefined
    reportedNodes.clear()
    sweptStale = false
    attached?.on('roster', onRoster)
    attached?.on('nodeOffline', onOffline)
    adopt()
    if (loaded) sweepStale()
  }
  const publish = async () => {
    let report
    try { report = ctx?.get?.('remote-agent:roster-report') } catch { report = undefined }
    if (loaded && typeof report !== 'function') return
    await rt.load?.()
    if (stopped) return
    if (!loaded) {
      loaded = true
      adopt()
      // A newly created team has no on-disk shadows to invalidate.
      if (rt.hasExistingTeamData?.() !== false) sweepStale()
    }
    if (typeof report !== 'function') return
    await rt.loadSecrets?.()
    if (stopped) return
    report({ dsBotVersion, bots: reportableBots(rt.state?.bots, rt.taskViewOf, rt.nodeCardsOf), skills: sharedSkillSnapshot(rt) })
  }
  rt.publishSkillRoster = publish
  // Backfill homeNodeId for joined bots written before this field was introduced.
  let backfilled = 0
  for (const bot of Object.values(rt.state?.bots ?? {})) {
    if (bot?.origin === 'joined' && bot?.worker?.nodeId && bot.homeNodeId === undefined) {
      bot.homeNodeId = bot.worker.nodeId
      backfilled++
    }
  }
  if (backfilled > 0) void rt.save?.()
  attach()
  const publishSafe = () => { void Promise.resolve().then(publish).catch(error => rt.warn?.('ds-bot: skill roster publish failed: %s', error?.message)) }
  // A registry is independent of the worker's publisher (hub-only Desktop).
  // Subscribe before taking its snapshot so a live report cannot fall in a gap.
  watchServices(rt, ['remote-agent:registry'], attach)
  watchServices(rt, ['remote-agent:roster-report'], () => { if (loaded && !stopped) publishSafe() })
  publishSafe()
  const timer = setInterval(() => { attach(); publishSafe() }, 5_000)
  timer.unref?.()
  ctx?.effect?.(() => () => {
    stopped = true
    clearInterval(timer)
    clearTimeout(migrateTimer)
    attached?.off?.('roster', onRoster)
    attached?.off?.('nodeOffline', onOffline)
    attached = undefined
    return flushRoster()
  }, 'ds-bot: joined roster')
}
