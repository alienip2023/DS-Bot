/**
 * M3: open the chat of a joined (remote) Bot.
 *
 * NODE SIDE (runs on the remote machine's ds-bot):
 *   createBotPageReceiver(rt) → async (spec) → { ok, sessionId, items, cursor }
 *   exposeBotPageReceiver(ctx, accept) → ctx.provide('remote-agent:bot-page', accept)
 *
 * HUB SIDE (runs on the controller's ds-bot):
 *   joinedChatPage(rt, botId, cursor) → { sessionId, items, cursor }
 *   Sends a bot/history frame to the node and waits for bot/history-result.
 *   On node offline or timeout returns { sessionId: botId, items: [offline-item], cursor: null }.
 */
import { randomUUID } from 'node:crypto'
import { checkWorkDirRoots, cleanMemory } from './joined-create.js'

const JOINED_HISTORY_TIMEOUT_MS = 15_000

// ── hub side ─────────────────────────────────────────────────────────────────

function listenBotHistoryResult(registry, requestId, nodeId, timeoutMs) {
  let settled = false
  let resolve
  const pending = new Promise((res) => { resolve = res })
  const finish = (value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    registry.off?.('botHistoryResult', onResult)
    registry.off?.('nodeOffline', onOffline)
    resolve(value)
  }
  const onResult = (payload) => {
    if (payload?.requestId !== requestId) return
    if (payload.nodeId && payload.nodeId !== nodeId) return
    finish(payload)
  }
  const onOffline = (payload) => {
    if (payload?.nodeId && payload.nodeId !== nodeId) return
    finish({ ok: false, error: 'bridge-down', requestId })
  }
  const timer = setTimeout(() => finish(undefined), timeoutMs)
  timer.unref?.()
  registry.on?.('botHistoryResult', onResult)
  registry.on?.('nodeOffline', onOffline)
  return { pending, cancel: () => finish({ ok: false, error: 'bridge-down', requestId }) }
}

export async function joinedChatPage(rt, botId, cursor) {
  const bot = rt.botOf?.(botId)
  const nid = bot?.worker?.nodeId ?? ''
  const remoteBotId = bot?.worker?.remoteBotId ?? ''
  const offlinePage = (message) => ({
    sessionId: botId,
    items: [{ kind: 'bot', text: message, time: Date.now() }],
    cursor: null,
  })
  if (nid === '' || remoteBotId === '') return offlinePage('副机 Bot 信息不完整，无法读取对话。')

  let registry
  try { registry = rt.ctx?.get?.('remote-agent:registry') } catch { registry = undefined }
  if (!registry) return offlinePage('副机插件不可用，暂时看不到对话。')

  const node = registry.nodes?.get?.(nid)
  if (!node?.online) return offlinePage('副机离线，暂时看不到对话。')

  const requestId = randomUUID()
  const timeoutMs = rt.joinedHistoryTimeoutMs ?? JOINED_HISTORY_TIMEOUT_MS
  const wait = listenBotHistoryResult(registry, requestId, nid, timeoutMs)
  let sent
  try {
    sent = registry.send(nid, 'bot/history', {
      nodeId: nid,
      requestId,
      remoteBotId,
      cursor: cursor ?? null,
    })
  } catch {
    wait.cancel()
    return offlinePage('副机桥已断，暂时看不到对话。')
  }
  if (sent !== true) {
    wait.cancel()
    return offlinePage('副机桥已断，暂时看不到对话。')
  }
  const result = await wait.pending
  if (!result || result.ok === false) {
    return offlinePage('副机暂时无法返回对话（' + (result?.error ?? '超时') + '）。')
  }
  return {
    sessionId: result.sessionId || botId,
    items: result.items ?? [],
    cursor: result.cursor ?? null,
  }
}

// ── node side ─────────────────────────────────────────────────────────────────

export function createBotPageReceiver(rt) {
  return async function acceptBotPage(spec) {
    const remoteBotId = typeof spec?.remoteBotId === 'string' ? spec.remoteBotId.trim() : ''
    if (remoteBotId === '') return { ok: false, error: 'bot-history-remoteBotId-missing' }
    if (typeof rt.chatPage !== 'function') return { ok: false, error: 'bot-history-no-chatPage' }
    try {
      const page = await rt.chatPage(remoteBotId, spec?.cursor ?? undefined, false, true)
      return { ok: true, sessionId: page.sessionId ?? '', items: page.items ?? [], cursor: page.cursor ?? null }
    } catch (err) {
      return { ok: false, error: 'bot-history-failed: ' + (err?.message ?? String(err)) }
    }
  }
}

export function exposeBotPageReceiver(ctx, accept) {
  try { ctx?.provide?.('remote-agent:bot-page', accept) } catch { /* registry plugin may be absent */ }
}

export function install(rt) {
  rt.joinedChatPage = (botId, cursor) => joinedChatPage(rt, botId, cursor)
  rt.joinedUpdateBot = (botId, patch) => joinedUpdateBot(rt, botId, patch)
  rt.joinedDeleteBot = (botIdOrBot) => joinedDeleteBot(rt, botIdOrBot)
  const pageAccept = createBotPageReceiver(rt)
  exposeBotPageReceiver(rt.ctx, pageAccept)
  const updateAccept = createBotUpdateReceiver(rt)
  exposeBotUpdateReceiver(rt.ctx, updateAccept)
  const deleteAccept = createBotDeleteReceiver(rt)
  exposeBotDeleteReceiver(rt.ctx, deleteAccept)
}
// ── bot/update hub side ───────────────────────────────────────────────────────
const BOT_UPDATE_TIMEOUT_MS = 30000
const PROFILE_FIELDS = ['name', 'role', 'color', 'avatar']

function listenBotUpdateResult(registry, requestId, nodeId, timeoutMs) {
  let settled = false
  let resolve
  const pending = new Promise(res => { resolve = res })
  const finish = value => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    registry.off?.('botUpdateResult', onResult)
    registry.off?.('nodeOffline', onOffline)
    resolve(value)
  }
  const onResult = (r) => {
    if (r?.requestId !== requestId) return
    if (r.nodeId && r.nodeId !== nodeId) return
    finish(r)
  }
  const onOffline = payload => {
    if (payload?.nodeId && payload.nodeId !== nodeId) return
    finish({ requestId, ok: false, error: 'bridge-down' })
  }
  const timer = setTimeout(() => finish({ requestId, ok: false, error: 'bot-update-timeout' }), timeoutMs)
  timer.unref?.()
  registry.on?.('botUpdateResult', onResult)
  registry.on?.('nodeOffline', onOffline)
  return { pending, cancel: () => finish({ requestId, ok: false, error: 'bridge-down' }) }
}

/**
 * Hub side: send bot/update to the node and await the result.
 * Updates the shadow row on success.
 */
export async function joinedUpdateBot(rt, botId, patch) {
  const bot = rt.botOf?.(botId)
  if (!bot || bot.origin !== 'joined' || bot.worker?.home !== 'remote') return { ok: false, error: 'bot-not-joined' }
  const { nodeId, remoteBotId } = bot.worker ?? {}
  if (!nodeId || !remoteBotId) return { ok: false, error: 'bot-update-missing-worker' }

  let registry
  try { registry = rt.ctx?.get?.('remote-agent:registry') } catch { registry = undefined }
  if (!registry || typeof registry.send !== 'function') return { ok: false, error: 'bridge-down' }

  const online = typeof registry.onlineNodes === 'function' ? registry.onlineNodes() : []
  const node = online.find(n => n.nodeId === nodeId)
  if (!node) return { ok: false, error: 'node-offline' }

  // Newer ai-cluster hubs expose a durable model-sync RPC. Prefer it for a
  // model/effort-only edit so the node applies the hub choice through the same
  // runtime path used by cluster-wide synchronization. Keep bot/update for
  // mixed profile edits and older nodes.
  const modelOnly = (patch.model !== undefined || patch.effort !== undefined)
    && patch.instructions === undefined
    && patch.workDir === undefined
    && patch.memoryConfig === undefined
    && patch.agentPreset === undefined
    && PROFILE_FIELDS.every(key => patch[key] === undefined)
  if (modelOnly && typeof registry.syncBotModel === 'function') {
    const modelRef = patch.model === undefined ? bot.model : patch.model
    if (typeof modelRef === 'string' && modelRef.trim() !== '') {
      const synced = await registry.syncBotModel(nodeId, {
        botId: remoteBotId,
        modelRef,
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      })
      if (!synced?.ok) return { ok: false, error: synced?.error ?? 'model-sync-failed' }
      if (!bot.worker) bot.worker = {}
      bot.worker.model = modelRef
      bot.model = modelRef
      if (patch.effort === null || patch.effort === '') delete bot.effort
      else if (patch.effort !== undefined) bot.effort = patch.effort
      delete bot.blocked
      await rt.save?.()
      return { ok: true, model: bot.model ?? null, effort: bot.effort ?? null }
    }
  }

  // The memory backend rides along with `bot/update`, but only to a node that can take
  // it: a node older than ra 0.10.1-fork.76 rejects a frame whose only content is
  // memoryConfig and sends no result, which would leave the hub waiting 30 seconds.
  // With an old node the field is dropped and the rest of the patch still goes.
  let requestedMemory = null
  if (patch.memoryConfig !== undefined && patch.memoryConfig !== null) {
    requestedMemory = cleanMemory(patch.memoryConfig)
    if (requestedMemory === null) return { ok: false, error: 'bot-update-memory-invalid' }
  }
  const caps = Array.isArray(node.hello?.caps) ? node.hello.caps : (Array.isArray(node.caps) ? node.caps : [])
  const listAgentPresets = patch.listAgentPresets === true
  const setAgentPreset = patch.agentPreset !== undefined
  if ((listAgentPresets || setAgentPreset) && !caps.includes('bot-agent-preset/1')) {
    return { ok: false, error: 'bot-agent-preset-unsupported' }
  }
  if (setAgentPreset && patch.agentPreset !== null &&
    (typeof patch.agentPreset !== 'string' || patch.agentPreset.trim().length > 128)) {
    return { ok: false, error: 'bot-update-agent-preset-invalid' }
  }
  const nodeTakesMemory = caps.includes('bot-memory-update/1')
  const modelChanged = (patch.model !== undefined && patch.model !== null)
    || patch.effort !== undefined
  const modelSync = typeof registry.syncBotModel === 'function' ? registry.syncBotModel.bind(registry) : null
  const sendModelSync = modelChanged && modelSync !== null
  const nodeTakesProfile = caps.includes('bot-profile-update/1')
  const requestedProfile = PROFILE_FIELDS.some(key => patch[key] !== undefined
    && (patch[key] !== null || key === 'color' || key === 'avatar'))
  const sentProfile = requestedProfile && nodeTakesProfile
  const sentMemory = requestedMemory !== null && nodeTakesMemory
  const needsBotUpdate = !sendModelSync
    || (patch.instructions !== undefined && patch.instructions !== null)
    || (patch.workDir !== undefined && patch.workDir !== null)
    || listAgentPresets || setAgentPreset || sentProfile || sentMemory
  const otherPatch = ['model', 'effort', 'instructions', 'workDir']
    .some(key => patch[key] !== undefined && patch[key] !== null)
  if (requestedProfile && !nodeTakesProfile && !otherPatch && !sentMemory) {
    return { ok: false, error: 'bot-update-profile-unsupported' }
  }
  if (requestedMemory !== null && !nodeTakesMemory && !otherPatch && !sentProfile) {
    return { ok: false, error: 'bot-update-memory-unsupported' }
  }

  let result = { ok: true }
  if (needsBotUpdate) {
    const requestId = crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)
    const timeoutMs = rt.botUpdateTimeoutMs ?? BOT_UPDATE_TIMEOUT_MS
    const waiter = listenBotUpdateResult(registry, requestId, nodeId, timeoutMs)

    const frame = {
      nodeId, requestId, remoteBotId,
      model: sendModelSync ? null : patch.model ?? null,
      effort: sendModelSync ? null : patch.effort ?? null,
      instructions: patch.instructions ?? null,
      workDir: patch.workDir ?? null,
      ...(listAgentPresets ? { listAgentPresets: true } : {}),
      ...(setAgentPreset ? { agentPreset: patch.agentPreset?.trim() ?? '' } : {}),
    }
    if (sentMemory) frame.memoryConfig = requestedMemory
    if (sentProfile) {
      for (const key of PROFILE_FIELDS) {
        if (patch[key] !== undefined && patch[key] !== null) frame[key] = patch[key]
      }
      // null is a no-op in bot/update. These values carry the UI's explicit Reset.
      if (patch.color === null) frame.color = ''
      if (patch.avatar === null) frame.avatar = {}
    }
    let sent
    try {
      sent = registry.send(nodeId, 'bot/update', frame)
    } catch {
      waiter.cancel()
      return { ok: false, error: 'bridge-down' }
    }
    if (sent !== true) {
      waiter.cancel()
      return { ok: false, error: 'bridge-down' }
    }

    result = await waiter.pending
    if (!result?.ok) return { ok: false, error: result?.error ?? 'bot-update-failed' }
  }

  let modelResult
  if (sendModelSync) {
    modelResult = await modelSync(nodeId, {
      botId: remoteBotId,
      modelRef: patch.model ?? bot.model ?? bot.appliedModel,
      ...(patch.effort !== undefined && patch.effort !== null ? { effort: patch.effort } : {}),
    })
    if (!modelResult?.ok) return { ok: false, error: modelResult?.error ?? 'model-sync-failed' }
  }
  if (listAgentPresets) {
    if (!Array.isArray(result.agentPresets)) return { ok: false, error: 'bot-agent-preset-unsupported' }
    return {
      ok: true, agentPresets: result.agentPresets, agentPreset: result.agentPreset || null,
      ...(result.dsBotDefault !== undefined ? { dsBotDefault: result.dsBotDefault } : {}),
    }
  }
  if (setAgentPreset && result.agentPreset === undefined) return { ok: false, error: 'bot-agent-preset-unsupported' }

  // Sync shadow row — write bot.model, bot.appliedModel, and bot.worker.model
  if (result.model !== undefined && result.model !== null) {
    if (!bot.worker) bot.worker = {}
    bot.worker.model = result.model
    bot.model = result.model
    bot.appliedModel = result.model
  }
  if (result.effort !== undefined) bot.effort = result.effort
  if (sendModelSync) {
    if (patch.model !== undefined && patch.model !== null) {
      if (!bot.worker) bot.worker = {}
      bot.worker.model = patch.model
      bot.model = patch.model
      bot.appliedModel = patch.model
    }
    if (patch.effort !== undefined && patch.effort !== null) bot.effort = patch.effort
  }
  if (typeof result.instructions === 'string') bot.instructions = result.instructions
  if (typeof result.workDir === 'string') bot.workDir = result.workDir
  if (setAgentPreset) {
    if (result.agentPreset) bot.agentPreset = result.agentPreset
    else delete bot.agentPreset
  }
  const appliedProfile = {}
  if (sentProfile) {
    for (const key of PROFILE_FIELDS) {
      if (result[key] === undefined) continue
      if (result[key] === null) {
        if (key !== 'color' && key !== 'avatar') continue
        delete bot[key]
      } else bot[key] = result[key]
      appliedProfile[key] = result[key]
    }
  }
  // Only trust the backend the node applied: it validates the enum on its own side, so
  // the shadow row must show what the Bot row there now says, not what we asked for.
  if (sentMemory) {
    if (result.memoryConfig === null || result.memoryConfig === undefined) delete bot.memoryConfig
    else {
      const applied = cleanMemory(result.memoryConfig)
      if (applied !== null) bot.memoryConfig = applied
    }
  }
  await rt.save?.()
  return {
    ok: true, model: result.model, effort: result.effort,
    instructions: result.instructions, workDir: result.workDir,
    ...appliedProfile,
    ...(setAgentPreset ? { agentPreset: bot.agentPreset ?? null } : {}),
    ...(sentMemory ? { memoryConfig: bot.memoryConfig ?? null } : {}),
  }
}

// ── bot/update node side ──────────────────────────────────────────────────────
export function createBotUpdateReceiver(rt) {
  return async function acceptBotUpdate(spec) {
    const remoteBotId = typeof spec?.remoteBotId === 'string' ? spec.remoteBotId.trim() : ''
    if (!remoteBotId) return { ok: false, error: 'bot-update-remoteBotId-missing' }
    if (typeof rt.updateBot !== 'function') return { ok: false, error: 'bot-update-no-roster' }

    if (spec.listAgentPresets === true) {
      await rt.load?.()
      const bot = rt.botOf(remoteBotId)
      if (bot === undefined || bot.origin === 'joined' || bot.origin === 'peer') return { ok: false, error: 'bot-update-not-found' }
      const catalog = await rt.agentPresetCatalog?.()
      return {
        ok: true,
        agentPreset: bot.agentPreset ?? null,
        agentPresets: catalog?.presets ?? await rt.agentPresetRows({ fit: true }),
        ...(catalog?.dsBotDefault !== undefined ? { dsBotDefault: catalog.dsBotDefault } : {}),
      }
    }

    const workDir = spec.workDir ?? null
    const modelRef = typeof spec.model === 'string' ? spec.model : null
    const memoryConfig = spec.memoryConfig ?? null
    // The hub already cleaned this, but a node must not take a malformed value from the
    // wire. Whether the backend exists is the roster's call: an unknown value is
    // dropped there exactly as it is on creation.
    if (memoryConfig !== null
      && (typeof memoryConfig !== 'object' || Array.isArray(memoryConfig)
        || typeof memoryConfig.backend !== 'string' || memoryConfig.backend.trim() === '')) {
      return { ok: false, error: 'bot-update-memoryConfig-invalid' }
    }

    // workDir boundary check — reuse shared checkWorkDirRoots (fail-closed, same as createBotCreateReceiver)
    if (workDir !== null) {
      const wdErr = checkWorkDirRoots(rt, workDir)
      if (wdErr) return { ok: false, error: 'bot-update-workdir-denied' }
    }

    // Config-sync can update the LLM service before the policy snapshot is reported
    // again. Validate against the live catalog, keeping the exact provider/model ref.
    if (modelRef !== null) {
      const nodePolicy = rt.ctx?.get?.('remote-agent:node-policy')
      let models = nodePolicy?.models
      if (typeof rt.catalog === 'function') {
        try { models = await rt.catalog({ fresh: true }) } catch { return { ok: false, error: 'bot-update-model-unknown' } }
      }
      const knownRefs = Array.isArray(models) ? new Set(models.filter(m => m.needsKey !== true).map(m => m.ref ?? `${m.provider ?? ''}/${m.id ?? ''}`)) : null
      if (knownRefs !== null && !knownRefs.has(modelRef)) {
        return { ok: false, error: 'bot-update-model-not-on-node' }
      }
      // Fallback: if no node-policy models available, check at least the provider via llm
      if (knownRefs === null) {
        const providerId = modelRef.includes('/') ? modelRef.split('/')[0] : modelRef
        const llm = rt.ctx?.get?.('llm') ?? rt.ctx?.llm
        if (!llm || typeof llm.listProviders !== 'function') {
          return { ok: false, error: 'bot-update-model-unknown' }
        }
        const providerIds = llm.listProviders().map(p => typeof p === 'string' ? p : p.id)
        if (!providerIds.includes(providerId)) return { ok: false, error: 'bot-update-model-unknown' }
      }
    }

    try {
      const patch = {}
      if (spec.model !== null) patch.model = spec.model
      if (spec.effort !== null) patch.effort = spec.effort
      if (spec.instructions !== null) patch.instructions = spec.instructions
      if (spec.workDir !== null) patch.workDir = spec.workDir
      if (memoryConfig !== null) patch.memoryConfig = { backend: memoryConfig.backend.trim() }
      for (const key of PROFILE_FIELDS) {
        if (spec[key] !== undefined && spec[key] !== null) patch[key] = spec[key]
      }
      if (spec.color === '') patch.color = null
      if (typeof spec.agentPreset === 'string') patch.agentPreset = spec.agentPreset || null
      // The hub is the one writer allowed to change a managed Bot's model and level.
      const bot = await rt.updateBot(remoteBotId, patch, undefined, undefined, { allowManagedModel: true })
      if (!bot) return { ok: false, error: 'bot-update-not-found' }
      return {
        ok: true,
        model: bot.model ?? null,
        effort: bot.effort ?? null,
        instructions: bot.instructions ?? null,
        workDir: bot.workDir ?? null,
        memoryConfig: bot.memoryConfig?.backend ? { backend: bot.memoryConfig.backend } : null,
        name: bot.name ?? null,
        role: bot.role ?? '',
        color: bot.color ?? null,
        avatar: bot.avatar ?? null,
        ...(Object.hasOwn(patch, 'agentPreset') ? { agentPreset: bot.agentPreset ?? null } : {}),
      }
    } catch (err) {
      return { ok: false, error: 'bot-update-failed: ' + (err?.message ?? String(err)) }
    }
  }
}

export function exposeBotUpdateReceiver(ctx, accept) {
  try { ctx?.provide?.('remote-agent:bot-update', accept) } catch { /* registry plugin may be absent */ }
}

// ── bot/delete hub side ───────────────────────────────────────────────────────
const BOT_DELETE_TIMEOUT_MS = 30000

function listenBotDeleteResult(registry, requestId, nodeId, timeoutMs) {
  let settled = false
  let resolve
  const pending = new Promise(res => { resolve = res })
  const finish = value => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    registry.off?.('botDeleteResult', onResult)
    registry.off?.('nodeOffline', onOffline)
    resolve(value)
  }
  const onResult = (r) => {
    if (r?.requestId !== requestId) return
    if (r.nodeId && r.nodeId !== nodeId) return
    finish(r)
  }
  const onOffline = payload => {
    if (payload?.nodeId && payload.nodeId !== nodeId) return
    finish({ requestId, ok: false, error: 'bridge-down' })
  }
  const timer = setTimeout(() => finish({ requestId, ok: false, error: 'bot-delete-timeout' }), timeoutMs)
  timer.unref?.()
  registry.on?.('botDeleteResult', onResult)
  registry.on?.('nodeOffline', onOffline)
  return { pending, cancel: () => finish({ requestId, ok: false, error: 'bridge-down' }) }
}

/**
 * Hub side: send bot/delete to the node and await the result.
 * The caller keeps the shadow until the owning node confirms the deletion.
 */
export async function joinedDeleteBot(rt, botIdOrBot) {
  const bot = typeof botIdOrBot === 'string' ? rt.botOf?.(botIdOrBot) : botIdOrBot
  if (!bot || bot.origin !== 'joined' || bot.worker?.home !== 'remote') return { ok: false, error: 'bot-not-joined' }
  const { nodeId, remoteBotId } = bot.worker ?? {}
  if (!nodeId || !remoteBotId) return { ok: false, error: 'bot-delete-missing-worker' }

  let registry
  try { registry = rt.ctx?.get?.('remote-agent:registry') } catch { registry = undefined }
  if (!registry || typeof registry.send !== 'function') return { ok: false, error: 'bridge-down' }

  const online = typeof registry.onlineNodes === 'function' ? registry.onlineNodes() : []
  if (!online.some(n => n.nodeId === nodeId)) return { ok: false, error: 'node-offline' }

  const requestId = crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)
  const timeoutMs = rt.botDeleteTimeoutMs ?? BOT_DELETE_TIMEOUT_MS
  const waiter = listenBotDeleteResult(registry, requestId, nodeId, timeoutMs)

  let sent
  try {
    sent = registry.send(nodeId, 'bot/delete', { nodeId, requestId, remoteBotId })
  } catch {
    waiter.cancel()
    return { ok: false, error: 'bridge-down' }
  }
  if (sent !== true) {
    waiter.cancel()
    return { ok: false, error: 'bridge-down' }
  }

  const result = await waiter.pending
  return result?.ok === true ? { ok: true } : { ok: false, error: result?.error ?? 'bot-delete-failed' }
}

// ── bot/delete node side ──────────────────────────────────────────────────────
export function createBotDeleteReceiver(rt) {
  return async function acceptBotDelete(spec) {
    const remoteBotId = typeof spec?.remoteBotId === 'string' ? spec.remoteBotId.trim() : ''
    if (!remoteBotId) return { ok: false, error: 'bot-delete-remoteBotId-missing' }
    if (typeof rt.deleteBot !== 'function') return { ok: false, error: 'bot-delete-no-roster' }
    try {
      await rt.deleteBot(remoteBotId)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: 'bot-delete-failed: ' + (err?.message ?? String(err)) }
    }
  }
}

export function exposeBotDeleteReceiver(ctx, accept) {
  try { ctx?.provide?.('remote-agent:bot-delete', accept) } catch { /* registry plugin may be absent */ }
}

