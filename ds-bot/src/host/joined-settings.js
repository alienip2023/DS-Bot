import { watchServices } from './services.js'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { ownNodeId } from './bot-link.js'
import { checkWorkDirRoots } from './joined-create.js'
import { applyRosterReport, joinedShadow, shadowId } from './roster-join.js'

const REQUEST = 'team/bot-settings'
const RESULT = 'team/bot-settings-result'
const PRIVACY = 'team/bot-privacy'
const TIMEOUT_MS = 8_000
const computerActions = new Set(['set-level', 'revoke-app', 'stop', 'takeover', 'handback', 'allow-foreground'])

async function onNode(rt, bot, op, args, requestId) {
  if (op === 'extra-folders') {
    if (!Array.isArray(args.extraDirs) || args.extraDirs.length > 8 ||
        args.extraDirs.some(dir => typeof dir !== 'string' || dir.length > 2048 || !isAbsolute(dir))) {
      throw new Error('Invalid extra folders')
    }
    const paths = []
    for (const dir of args.extraDirs) {
      const real = await rt.real(dir)
      if (real === undefined || checkWorkDirRoots(rt, real)) throw new Error('This folder is outside the node workspace')
      paths.push(real)
    }
    await rt.updateBot(bot.id, { extraDirs: paths })
  } else if (op === 'privacy') {
    if (typeof args.private !== 'boolean') throw new Error('Invalid privacy setting')
    await rt.updateBot(bot.id, { private: args.private })
  } else if (op === 'duplicate') {
    const copy = await rt.duplicateBot(bot.id, { requestId })
    return { copy: { id: copy.id, name: copy.name, role: copy.role, model: copy.model, workDir: copy.workDir } }
  } else if (op === 'capability') {
    if (typeof args.name !== 'string' || args.name.length > 128 || typeof args.attached !== 'boolean' ||
        !['always', 'catalog'].includes(args.mode)) throw new Error('Invalid capability selection')
    await rt.capabilityEndpoint('bot-capability', { botId: bot.id, name: args.name, attached: args.attached, mode: args.mode })
  } else if (computerActions.has(op)) {
    if (rt.computerView?.().enabled !== true) throw new Error('Computer use is off on this node')
    await rt.computerEndpoint(op, { botId: bot.id, level: args.level, appKey: args.appKey })
  } else if (op !== 'read') {
    throw new Error('Unknown node Bot setting')
  }
  const computer = rt.computerView?.()
  return {
    workDir: bot.workDir ?? null, extraDirs: bot.extraDirs ?? [], private: bot.private === true,
    capabilities: bot.capabilities ?? [], packs: bot.packs ?? [],
    library: (rt.capabilityLibraryView?.() ?? []).map(({ name, kind, items, transport, approved }) => ({ name, kind, items, transport, approved })),
    computer: { enabled: computer?.enabled === true, provider: { state: computer?.provider?.state ?? 'loading' }, ...computer?.bots?.[bot.id] },
  }
}

export function installJoinedSettings(rt) {
  const pending = new Map()
  let network
  let offRequest
  let offResult
  let offPrivacy
  const lastPrivacy = new Map()
  const publishPrivacy = () => {
    const own = ownNodeId(rt)
    if (network === undefined || own === undefined || own === 'hub' || rt.readOnly() !== undefined) return
    for (const bot of Object.values(rt.state.bots ?? {})) {
      if (bot.origin === 'peer' || joinedShadow(bot) || bot.type === 'remote-worker') continue
      const isPrivate = bot.private === true
      if (lastPrivacy.get(bot.id) === isPrivate) continue
      try {
        network.post(PRIVACY, { remoteBotId: bot.id, private: isPrivate, revision: rt.state.revision })
        lastPrivacy.set(bot.id, isPrivate)
      } catch { /* The next attachment or saved revision retries the report. */ }
    }
  }
  function attach() {
    let current
    try { current = rt.ctx.get?.('remote-agent:bot-network') } catch { current = undefined }
    if (typeof current?.onReliable !== 'function') current = undefined
    if (current === network) return
    offRequest?.()
    offResult?.()
    offPrivacy?.()
    offRequest = offResult = offPrivacy = undefined
    network = current
    lastPrivacy.clear()
    if (!current) return
    offRequest = current.onReliable(REQUEST, async ({ from, rid, data }) => {
      const own = ownNodeId(rt)
      if (from !== 'hub' || own === undefined || own === 'hub') return
      const { remoteBotId, expires, op } = data ?? {}
      if (!Number.isFinite(expires) || Date.now() > expires || expires > Date.now() + 2 * TIMEOUT_MS) return
      let result
      try {
        await rt.load()
        if (Date.now() > expires) return
        const bot = typeof remoteBotId === 'string' ? rt.botOf(remoteBotId) : undefined
        if (!bot || bot.origin === 'peer' || joinedShadow(bot) || bot.type === 'remote-worker') throw new Error('The Bot is not on this node')
        const readOnly = rt.readOnly()
        if (op !== 'read' && readOnly !== undefined) throw new Error(readOnly)
        if (op !== 'read' && Date.now() > expires) return
        result = { value: await onNode(rt, bot, op, data.args ?? {}, rid) }
      } catch (error) {
        const message = String(error.message ?? error)
        result = { error: (rt.redactSecrets?.(message) ?? message).slice(0, 240) }
      }
      current.post(RESULT, { requestId: rid, ...result })
    })
    offResult = current.onReliable(RESULT, ({ from, data }) => {
      const waiting = pending.get(data?.requestId)
      if (waiting?.nodeId === from) waiting.finish(data)
    })
    offPrivacy = current.onReliable(PRIVACY, async ({ from, data }) => {
      if (ownNodeId(rt) !== 'hub' || typeof data?.remoteBotId !== 'string' || typeof data.private !== 'boolean' ||
          !Number.isSafeInteger(data.revision) || data.revision < 0) return
      await rt.load()
      const bot = rt.botOf(shadowId(from, data.remoteBotId))
      if (!joinedShadow(bot)) throw new Error('The node Bot has not reported its roster yet')
      if (rt.readOnly() !== undefined) throw new Error('The Bot team is read-only')
      if (data.revision < (bot.nodePrivacyRevision ?? -1)) return
      // A reliable retry of the same revision still checks persistence if the previous save failed.
      bot.nodePrivacyRevision = data.revision
      if (data.private) bot.private = true
      else delete bot.private
      await rt.save({ required: true })
    })
    if (rt.hasLoaded?.()) publishPrivacy()
  }
  async function request(bot, op, args) {
    attach()
    const nodeId = bot.worker.nodeId
    if (bot.worker.online === false || typeof network?.post !== 'function') throw Object.assign(new Error('The node is offline'), { code: 'bot/refused' })
    const rid = randomUUID()
    const result = await new Promise((resolve, reject) => {
      const finish = (result) => {
        clearTimeout(timer)
        pending.delete(rid)
        if (result.error !== undefined) reject(Object.assign(new Error(result.error), { code: 'bot/refused' }))
        else resolve(result.value)
      }
      const timer = setTimeout(() => finish({ error: 'The node did not confirm this setting' }), TIMEOUT_MS)
      timer.unref?.()
      pending.set(rid, { nodeId, finish })
      try {
        network.post(nodeId, REQUEST, { remoteBotId: bot.worker.remoteBotId, op, args, expires: Date.now() + TIMEOUT_MS }, { rid })
      } catch (error) { finish({ error: error.message ?? String(error) }) }
    })
    if (result.copy !== undefined) {
      const { id, ...copy } = result.copy
      const copyId = shadowId(nodeId, id)
      if (rt.state.bots[copyId] === undefined) {
        applyRosterReport(rt.state, { nodeId, hostname: bot.worker.hostname, bots: [{ ...copy, id }], partial: true })
        if (copy.workDir) rt.state.bots[copyId].workDir = copy.workDir
      }
      await rt.save({ required: true })
      return { id: copyId }
    }
    if (op !== 'read') {
      const live = rt.botOf(bot.id)
      if (!joinedShadow(live) || live.worker.nodeId !== nodeId) throw new Error('The Bot left the node')
      if (op === 'extra-folders') live.extraDirs = result.extraDirs
      if (op === 'capability') {
        live.capabilities = result.capabilities
        live.packs = result.packs
      }
      await rt.save({ required: true })
    }
    return result
  }
  rt.joinedSettings = request
  attach()
  const offSaved = rt.onSaved?.(publishPrivacy)
  watchServices(rt, ['remote-agent:bot-network'], attach)
  const timer = setInterval(() => {
    attach()
    if (rt.hasLoaded?.()) publishPrivacy()
  }, 5_000)
  timer.unref?.()
  rt.ctx.effect?.(() => () => {
    clearInterval(timer)
    offRequest?.()
    offResult?.()
    offPrivacy?.()
    offSaved?.()
    for (const waiting of pending.values()) waiting.finish({ error: 'The Bot host stopped' })
  }, 'ds-bot: joined Bot settings')
}
