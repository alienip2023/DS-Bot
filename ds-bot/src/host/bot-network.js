import { createHash, randomUUID } from 'node:crypto'
import { unwrapService, watchServices } from './services.js'
import { hostname as osHostname } from 'node:os'
// The hub publishes destinations; nodes keep the directory in remote-agent memory.
const DIRECTORY_PAGE_SIZE = 500
const DIRECTORY_MAX_BOTS = 4096
const DIRECTORY_DELAY_MS = 1_000
const DIRECTORY_BUFFER_LIMIT = 2 * 1024 * 1024
const NETWORK_ATTACH_MS = 5_000
const REFRESH_MS = 60_000
export const HUB_NODE = 'hub'
const HUB_ID = 'hub'
// Only the directory listener installed below holds this; a caller without it is not the hub.
const HUB_FRAME = Symbol('hub bot/directory')
const STALE_MS = 3 * REFRESH_MS
const peerAt = new WeakMap()

export const peerRowId = (hubId, nodeId, id) => `peer:${encodeURIComponent(hubId)}:${encodeURIComponent(nodeId)}:${encodeURIComponent(id)}`
const isSessionPeer = bot => bot?.origin === 'peer' && typeof bot.homeNodeId === 'string' && typeof bot.hubId === 'string'

// Turns the hub's directory into read-only, memory-only peer rows and reaps the rest.
// Returns the rows now present, or null when the frame was not the hub's.
export function applyDirectory(rt, payload, source) {
  if (source !== HUB_FRAME) return null
  const bots = Array.isArray(payload) ? payload : payload?.bots
  const rooms = Array.isArray(payload) ? [] : payload?.rooms
  rt.hubRooms = (Array.isArray(rooms) ? rooms : [])
    .filter(room => room && typeof room.id === 'string' && room.id.trim() !== '' && typeof room.name === 'string' && Number.isInteger(room.members) && room.members >= 0)
    .slice(0, 100)
    .map(room => {
      const entry = {
        id: room.id,
        name: room.name.trim().slice(0, 40),
        members: room.members,
      }
      // memberList carries {id, name} pairs so @Name routing works on node bots.
      // Only stored when non-empty so deep-equality checks against bare {id,name,members} still pass.
      if (Array.isArray(room.memberList)) {
        const list = room.memberList.filter(e => e && typeof e.id === 'string' && typeof e.name === 'string').slice(0, 64)
        if (list.length > 0) entry.memberList = list
      }
      return entry
    })
  const own = serviceOf(rt, 'remote-agent:bot-network')?.nodeId
  const next = {}
  for (const entry of Array.isArray(bots) ? bots : []) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.nodeId !== 'string' || entry.nodeId === '') continue
    if (entry.nodeId === own) continue
    const id = peerRowId(HUB_ID, entry.nodeId, entry.id)
    const online = entry.online !== false
    const name = String(entry.name || entry.id).slice(0, 40)
    const role = String(entry.role ?? '').slice(0, 24)
    const previous = rt.state.bots[id]
    if (isSessionPeer(previous) && previous.name === name && previous.role === role && previous.identityId === entry.identityId
      && previous.worker?.online === online && previous.worker.hostname === entry.hostname
      && previous.worker.state === entry.state && previous.worker.model === entry.model) {
      next[id] = previous
      continue
    }
    next[id] = {
      id, name, role,
      type: 'remote-worker', origin: 'peer', readonly: true, homeNodeId: entry.nodeId, hubId: HUB_ID,
      remoteBotId: entry.id, capabilities: [], createdAt: rt.state.bots[id]?.createdAt ?? Date.now(),
      ...(typeof entry.identityId === 'string' ? { identityId: entry.identityId } : {}),
      worker: {
        home: 'hub', hubId: HUB_ID, botId: entry.id, nodeId: entry.nodeId, online,
        ...(typeof entry.hostname === 'string' ? { hostname: entry.hostname } : {}),
        ...(typeof entry.state === 'string' ? { state: entry.state } : {}),
        ...(typeof entry.model === 'string' ? { model: entry.model } : {}),
        ...(typeof entry.identityId === 'string' ? { identityId: entry.identityId } : {}),
      },
    }
  }
  // The team's machines, as the hub sees them (memory only, like the rows).
  if (!Array.isArray(payload) && Array.isArray(payload?.machines)) {
    rt.hubMachines = payload.machines
      .filter(machine => machine && typeof machine.nodeId === 'string' && machine.nodeId !== '')
      .slice(0, 64)
      .map(machine => ({ ...machine, self: machine.nodeId === own }))
  }
  for (const [id, bot] of Object.entries(rt.state.bots)) if (isSessionPeer(bot) && !Object.hasOwn(next, id)) delete rt.state.bots[id]
  for (const [id, bot] of Object.entries(next)) if (rt.state.bots[id] !== bot) rt.state.bots[id] = bot
  peerAt.set(rt, Date.now())
  return Object.values(next)
}

export function reapStalePeers(rt, now = Date.now()) {
  const at = peerAt.get(rt)
  if (at !== undefined && now - at < STALE_MS) return false
  peerAt.delete(rt)
  rt.hubRooms = []
  rt.hubMachines = []
  let removed = false
  for (const [id, bot] of Object.entries(rt.state.bots)) if (isSessionPeer(bot)) { delete rt.state.bots[id]; removed = true }
  return removed
}

function serviceOf(rt, name) {
  try { return rt.ctx?.get?.(name) } catch { return undefined }
}

const IDENTITY_ID = /^[0-9a-f]{16}$/

// One word for what a Bot is doing, from the same status line the team tools show:
// available · working · waiting (for the user) · offline (its machine is not connected).
export function botStateOf(rt, bot) {
  if (bot.origin === 'joined' && bot.worker?.online === false) return 'offline'
  if (rt.joinedInFlight?.has?.(bot.id)) return 'working'
  // Joined Bots run on their own node. Do not query the hub's scheduler
  // and approval lists for every remote shadow on every directory refresh.
  if (bot.origin === 'joined') {
    if (bot.nodeCards?.length || bot.nodeTasks?.some(task => task.status === 'waiting_approval')) return 'waiting'
    if (bot.nodeTasks?.length || rt.joinedSide?.get?.(bot.id)?.size || rt.replicaOpen?.has?.(bot.id) || rt.live?.get?.(bot.sessionId)?.turn !== undefined) return 'working'
    return 'available'
  }
  let line = ''
  try { line = String(rt.statusOf?.(bot.id) ?? '') } catch { line = '' }
  if (/waiting for the user|waited for the user's answer/.test(line)) return 'waiting'
  if (/^(working|moving on|waiting for|about to go on)/.test(line)) return 'working'
  return 'available'
}

// The Bot's portable id: a node Bot reports its own (roster), a hub Bot gets one from AC's
// hub identity book. Undefined while neither is there (an old AC, a Bot never reported).
function identityIdOf(rt, bot) {
  if (bot.origin === 'joined') {
    const reported = bot.identityId ?? bot.worker?.identityId
    return IDENTITY_ID.test(reported ?? '') ? reported : undefined
  }
  if (IDENTITY_ID.test(bot.identityId ?? '')) return bot.identityId
  let id
  try { id = serviceOf(rt, 'remote-agent:bot-identity')?.identityOf?.(bot.id, { name: bot.name ?? '', role: bot.role ?? '' }) } catch { id = undefined }
  return IDENTITY_ID.test(id ?? '') ? id : undefined
}

export function directoryOf(rt, machines = machinesOf(rt)) {
  const hosts = new Map((machines ?? []).map(machine => [machine.nodeId, machine.hostname]))
  return Object.values(rt.state.bots ?? {}).filter(bot => bot && bot.origin !== 'peer' && bot.private !== true).map(bot => {
    const nodeId = bot.origin === 'joined' ? bot.worker?.nodeId ?? HUB_NODE : HUB_NODE
    const entry = { id: bot.id, name: bot.name || bot.id, role: bot.role ?? '', nodeId }
    const identityId = identityIdOf(rt, bot)
    if (identityId !== undefined) entry.identityId = identityId
    const host = bot.origin === 'joined' ? (bot.worker?.hostname || hosts.get(nodeId)) : hosts.get(HUB_NODE)
    if (typeof host === 'string' && host !== '') entry.hostname = host
    entry.online = !(bot.origin === 'joined' && bot.worker?.online === false)
    entry.state = botStateOf(rt, bot)
    const model = bot.appliedModel ?? bot.model ?? bot.worker?.model
    if (typeof model === 'string' && model !== '') entry.model = model
    return entry
  })
}

// Every machine in the team: this hub first, then each node the registry knows (online or not).
// Null when this is not a hub (no registry).
export function machinesOf(rt) {
  const registry = serviceOf(rt, 'remote-agent:registry')
  if (typeof registry?.directoryMachines !== 'function' && typeof registry?.list !== 'function') return null
  let nodes = []
  try { nodes = registry.directoryMachines?.() ?? registry.list() } catch { nodes = [] }
  const hub = { nodeId: HUB_NODE, hostname: osHostname(), os: process.platform, online: true, role: 'hub' }
  return [hub, ...nodes.filter(node => node && typeof node.nodeId === 'string' && node.nodeId !== HUB_NODE).map(node => ({
    nodeId: node.nodeId,
    hostname: node.hostname || node.nodeId,
    os: node.os,
    online: node.online === true,
    role: 'worker',
    ...(typeof node.acVersion === 'string' ? { acVersion: node.acVersion } : {}),
    ...(Number.isFinite(node.lastSeen) ? { lastSeen: node.lastSeen } : {}),
  }))]
}

export function roomsOf(rt) {
  // Hub view: bare {id, name, members} — members is the count of the room's
  // member array. No bot filtering here so a room with member ids that aren't
  // Bots (or a test with no bots defined) still reports the right count.
  return Object.values(rt.state.rooms ?? {})
    .filter(room => room.private !== true)
    .slice(0, 100)
    .map(room => ({ id: room.id, name: room.name, members: (room.members ?? []).length }))
}

function roomListsOf(rt, bots = directoryOf(rt)) {
  const nodeOf = new Map(bots.map(bot => [bot.id, bot.nodeId]))
  const lists = new Map([[HUB_NODE, []]])
  for (const room of Object.values(rt.state.rooms ?? {})) {
    if (room.private === true) continue
    const members = room.members ?? []
    // Send member ids + names per node so @Name routing works across nodes.
    // A member is visible to a node if it has a bot on that node or on the hub.
    const memberEntries = members
      .map(id => {
        const bot = rt.state.bots?.[id]
        if (!bot || bot.private === true) return null
        return { id: bot.id, name: bot.name || bot.id, nodeId: nodeOf.get(id) ?? HUB_NODE }
      })
      .filter(Boolean)
    const nodes = new Set([HUB_NODE])
    for (const { nodeId } of memberEntries) if (nodeId !== undefined) nodes.add(nodeId)
    for (const nodeId of nodes) {
      if (!lists.has(nodeId)) lists.set(nodeId, [])
      const rooms = lists.get(nodeId)
      // Published payload is bare {id, name, members}; member names are available
      // via the peer roster, so @Name routing uses roster lookup, not this frame.
      if (rooms.length < 100) rooms.push({ id: room.id, name: room.name, members: memberEntries.length })
    }
  }
  return lists
}

export async function publishDirectory(rt) {
  const registry = serviceOf(rt, 'remote-agent:registry')
  if (typeof registry?.send !== 'function' || typeof registry.onlineNodes !== 'function') return
  await rt.load?.()
  sendDirectory(rt, registry)
}

function sendDirectory(rt, registry, { previous, force, deferred, targeted } = {}) {
  const online = registry.onlineNodes()
  const peers = new Map(online.map(node => [node.nodeId, node]))
  for (const id of previous?.keys() ?? []) if (!peers.has(id)) previous.delete(id)
  if (!peers.size) return
  const machines = machinesOf(rt) ?? []
  const bots = directoryOf(rt, machines)
  if (bots.length > DIRECTORY_MAX_BOTS) {
    rt.warn?.('ds-bot: %d Bots exceed the directory limit of %d', bots.length, DIRECTORY_MAX_BOTS)
    return
  }
  const at = Date.now()
  const pages = []
  const batch = bots.length > DIRECTORY_PAGE_SIZE ? randomUUID() : undefined
  if (batch) {
    for (let start = 0; start < bots.length; start += DIRECTORY_PAGE_SIZE) {
      pages.push({ at, bots: bots.slice(start, start + DIRECTORY_PAGE_SIZE), page: { batch, index: pages.length, total: bots.length } })
    }
  }
  const rooms = roomListsOf(rt, bots)
  // A heartbeat changes lastSeen, but the next lease renewal already carries it.
  // Hash the shared portion once, then compare the room list visible to each node.
  const common = previous && createHash('sha256').update(JSON.stringify({ bots, machines },
    (key, value) => key === 'lastSeen' ? undefined : value)).digest('hex')
  for (const [nodeId, peer] of peers) {
    if (targeted && !force.has(nodeId)) continue
    const visible = rooms.get(nodeId) ?? []
    const key = previous && common + JSON.stringify(visible)
    if (previous && !force.has(nodeId) && previous.get(nodeId) === key) continue
    try {
      if (registry.e2eReady?.(nodeId) === false) {
        previous?.delete(nodeId)
        continue
      }
      if (deferred && registry.bufferedBytesOf?.(nodeId) > DIRECTORY_BUFFER_LIMIT) {
        deferred.add(nodeId)
        continue
      }
      if (batch && !peer.hello?.caps?.includes('bot-directory-pages/1')) {
        rt.warn?.('ds-bot: upgrade AC on %s for directories over 500 Bots', nodeId)
        previous?.delete(nodeId)
        continue
      }
      const first = { ...(pages[0] ?? { bots, at }), machines, rooms: visible }
      let sent = registry.send(nodeId, 'bot/directory', first) !== false
      for (let i = 1; sent && i < pages.length; i++) {
        if (registry.bufferedBytesOf?.(nodeId) > DIRECTORY_BUFFER_LIMIT) sent = false
        else sent = registry.send(nodeId, 'bot/directory', pages[i]) !== false
      }
      if (sent) previous?.set(nodeId, key)
      else {
        previous?.delete(nodeId)
        if (batch) deferred?.add(nodeId)
      }
    } catch (error) {
      previous?.delete(nodeId)
      if (batch) deferred?.add(nodeId)
      rt.warn?.('ds-bot: Bot directory send to %s failed: %s', nodeId, error)
    }
  }
}

export function install(rt) {
  const { ctx } = rt
  let stopped = false
  let attached
  let dirtyTimer
  let retryTimer
  let loading = false
  let fullRefresh = false
  const previous = new Map()
  const force = new Set()
  const publish = async (targeted = false) => {
    if (!targeted) fullRefresh = true
    const registry = attached
    if (stopped || loading || typeof registry?.send !== 'function' || typeof registry.onlineNodes !== 'function') return
    loading = true
    try {
      await rt.load?.()
      if (stopped || registry !== attached) return
      const targets = new Set(force)
      force.clear()
      const onlyTargets = !fullRefresh
      fullRefresh = false
      sendDirectory(rt, registry, { previous, force: targets, deferred: force, targeted: onlyTargets })
      if (force.size && retryTimer === undefined) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          if (force.size) void publish(true)
        }, NETWORK_ATTACH_MS)
        retryTimer.unref?.()
      }
    } catch (error) {
      rt.warn?.('ds-bot: Bot directory publish failed: %s', error)
    } finally {
      loading = false
      if (!stopped && registry !== attached) void publish()
    }
  }
  const dirty = () => {
    if (stopped || !attached || dirtyTimer !== undefined) return
    dirtyTimer = setTimeout(() => { dirtyTimer = undefined; void publish() }, DIRECTORY_DELAY_MS)
    dirtyTimer.unref?.()
  }
  const online = ({ nodeId } = {}) => {
    if (typeof nodeId === 'string') force.add(nodeId)
    // The joining machine gets a directory immediately. Other nodes share a
    // single refresh even when the handshakes span multiple event loop turns.
    void publish(typeof nodeId === 'string')
    dirty()
  }
  const detach = () => {
    attached?.off?.('nodeOnline', online)
    attached?.off?.('e2eEstablished', online)
    attached?.off?.('nodeOffline', dirty)
    attached?.off?.('roster', dirty)
  }
  const attach = () => {
    const registry = serviceOf(rt, 'remote-agent:registry')
    if (unwrapService(registry) === unwrapService(attached)) return
    detach()
    previous.clear()
    force.clear()
    attached = registry
    attached?.on?.('nodeOnline', online)
    attached?.on?.('e2eEstablished', online)
    attached?.on?.('nodeOffline', dirty)
    attached?.on?.('roster', dirty)
  }
  const offSaved = rt.onSaved?.(dirty)

  let offDirectory
  function attachDirectory() {
    const network = serviceOf(rt, 'remote-agent:bot-network')
    if (unwrapService(network) === unwrapService(rt.botNetwork)) return
    offDirectory?.()
    offDirectory = undefined
    if (rt.botNetwork !== undefined) reapStalePeers(rt, Infinity)
    rt.botNetwork = network
    // The first directory has a stale window; subsequent frames renew its lease.
    if (typeof network?.send === 'function') peerAt.set(rt, Date.now())
    if (typeof network?.on !== 'function') return
    const onDirectory = payload => {
      if (!stopped && rt.botNetwork === network) applyDirectory(rt, payload, HUB_FRAME)
    }
    network.on('directory', onDirectory)
    offDirectory = () => network.off?.('directory', onDirectory)
    // Cluster may have received the directory before DS Bot installed its listener.
    const bots = network.directory?.() ?? []
    const rooms = network.rooms?.() ?? []
    const machines = network.machines?.() ?? []
    if (bots.length || rooms.length || machines.length) onDirectory({ bots, rooms, machines })
  }
  attachDirectory()
  rt.hubOnline = () => !stopped && typeof rt.botNetwork?.send === 'function'
    && peerAt.has(rt) && Date.now() - peerAt.get(rt) < STALE_MS
  attach()
  publish()
  watchServices(rt, ['remote-agent:registry'], () => {
    const previous = attached
    attach()
    if (attached && previous !== attached) publish()
  })
  watchServices(rt, ['remote-agent:bot-network'], attachDirectory)
  const attachTimer = setInterval(attachDirectory, NETWORK_ATTACH_MS)
  attachTimer.unref?.()
  const timer = setInterval(() => { attach(); reapStalePeers(rt); previous.clear(); void publish() }, REFRESH_MS)
  timer.unref?.()
  ctx?.effect?.(() => () => {
    stopped = true
    clearTimeout(dirtyTimer)
    clearTimeout(retryTimer)
    clearInterval(attachTimer)
    clearInterval(timer)
    detach()
    offSaved?.()
    offDirectory?.()
    reapStalePeers(rt, Infinity)
    rt.botNetwork = undefined
    rt.hubOnline = undefined
  }, 'ds-bot: Bot network')
}
