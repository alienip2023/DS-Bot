// Work across machines (work model W3, docs/plans/2026-11-24-work-model.md).
//
// A Bot handing work to a Bot of another machine opens a child work here, as it does for a Bot of this machine, and
// sends one `work/handoff` frame. The other machine queues the request in the Bot's foreground chat and,
// when its turn has answered it, sends `work/result` back; here the result is written into the work and the asker
// is resumed once everything it handed on is back (W1). Results are never delivered as messages, never steered.
//
// The frames go over AC's reliable link (dsh-ai-cluster docs/reliable-link.md): each is handled exactly once, kept
// while the other machine is away (no clock runs). Node-to-node frames go over a direct link between the two nodes when
// there is one (AC 0.4.40), else the hub stores and forwards them; the two ways keep no common order.
// Who sent a frame is the link's fact (`msg.from`), never what the frame says.
import { watchServices } from './services.js'
import { peerRowId } from './bot-network.js'
import { randomUUID } from 'node:crypto'
import { LATE_ANSWER, MESSAGE_INLINE_MAX, WORK_DEPTH_MAX } from './constants.js'
import { TERMINAL_WORK_STATUSES } from './coordination-db.js'
import { joinedShadow, shadowId } from './roster-join.js'
import { addressedSession, legacyReturnAddress, threadCurrentOfPart } from './threads.js'
import { checkedWorkArtifacts, grantWorkArtifacts, readGrantedWorkArtifact } from './work-artifacts.js'

const HUB = 'hub'
const TEXT_MAX = 65_536
// Match the reliable link's limit for the serialized inner data.
const CLARIFICATION_DATA_MAX = 262_144
const IDENTITY_ID = /^[0-9a-f]{16}$/
const ATTACH_MS = 5_000
const OUTCOMES = new Set(['done', 'failed', 'stopped'])
const CHAIN_MAX = 16
const sameRef = (a, b) => a?.id === b?.id && a?.nodeId === b?.nodeId
const sendingResults = new WeakSet()
const preparingResults = new WeakMap()
const sendingHandoffs = new WeakMap()
const sendingCancels = new WeakSet()
const admittingHandoffs = new WeakMap()
const closingResults = new WeakMap()
const sendingClarifications = new WeakSet()

/** The Bots waiting above work `parent`, root first, as team refs (fork.125): what came from another machine, then
 *  each asker here, then `sender`. Sent with `work/handoff` so the other machine can refuse loops and depth. */
export function chainFor(rt, parent, sender) {
  const { local = [], remote = [] } = parent === undefined ? {} : rt.chainOf?.(parent) ?? {}
  const refs = [...remote.filter(ref => ref && typeof ref.id === 'string' && typeof ref.nodeId === 'string').map(ref => ({ id: ref.id, nodeId: ref.nodeId }))]
  for (const botId of [...local, sender.id]) {
    const bot = rt.botOf(botId)
    const ref = bot === undefined ? undefined : refOf(rt, bot)
    if (ref !== undefined && !refs.some(other => sameRef(other, ref))) refs.push({ id: ref.id, nodeId: ref.nodeId })
  }
  return refs.slice(-CHAIN_MAX)
}

function serviceOf(rt, name) {
  try { return rt.ctx?.get?.(name) } catch { return undefined }
}
const networkOf = rt => serviceOf(rt, 'remote-agent:bot-network')
// Only the hub has AC's node registry.
const isHub = rt => {
  const registry = serviceOf(rt, 'remote-agent:registry')
  return typeof registry?.send === 'function' || typeof registry?.onlineNodes === 'function'
}

/** This machine's node id in the team: 'hub' on the hub, the node's id on a node. */
export function ownNodeId(rt) {
  if (isHub(rt)) return HUB
  const id = networkOf(rt)?.nodeId
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** A Bot that lives on another machine: a node's peer row, or the hub's joined shadow. */
export const isRemoteBot = bot => bot?.origin === 'peer' || joinedShadow(bot)

/** The machine a remote Bot lives on. */
export const machineOf = bot => (bot?.origin === 'peer' ? bot.homeNodeId : bot?.worker?.nodeId)

/** The team-wide reference of a Bot (`{ id, name, nodeId, identityId? }`), as every machine can resolve it. */
export function refOf(rt, bot) {
  const name = String(bot.name || bot.id).slice(0, 80)
  let ref
  if (bot.origin === 'peer') ref = { id: bot.remoteBotId, name, nodeId: bot.homeNodeId }
  else if (joinedShadow(bot)) ref = { id: bot.id, name, nodeId: bot.worker.nodeId }
  else {
    const own = ownNodeId(rt)
    if (own === undefined) return undefined
    ref = own === HUB ? { id: bot.id, name, nodeId: HUB } : { id: shadowId(own, bot.id), name, nodeId: own }
  }
  const identityId = bot.identityId ?? bot.worker?.identityId
  if (typeof identityId === 'string' && IDENTITY_ID.test(identityId)) ref.identityId = identityId
  return typeof ref.id === 'string' && ref.id !== '' && typeof ref.nodeId === 'string' && ref.nodeId !== '' ? ref : undefined
}

/** The Bot (local) or stand-in (remote) a team-wide reference names on this machine. */
export function botOfRef(rt, ref) {
  if (!ref || typeof ref !== 'object' || typeof ref.id !== 'string') return undefined
  const bots = rt.state.bots ?? {}
  const own = ownNodeId(rt)
  let found
  if (ref.nodeId === own) {
    const prefix = own === HUB ? undefined : `joined:${encodeURIComponent(own)}:`
    const local = prefix === undefined ? ref.id : ref.id.startsWith(prefix) ? decodeURIComponent(ref.id.slice(prefix.length)) : undefined
    const bot = local === undefined || !Object.hasOwn(bots, local) ? undefined : bots[local]
    found = bot !== undefined && !isRemoteBot(bot) ? bot : undefined
  } else if (own === HUB) {
    const bot = Object.hasOwn(bots, ref.id) ? bots[ref.id] : undefined
    found = joinedShadow(bot) && bot.worker.nodeId === ref.nodeId ? bot : undefined
  } else {
    const matches = bot => bot?.origin === 'peer' && bot.homeNodeId === ref.nodeId && bot.remoteBotId === ref.id
    const indexed = bots[peerRowId(HUB, ref.nodeId, ref.id)]
    found = matches(indexed) ? indexed : Object.values(bots).find(matches)
  }
  if (found !== undefined || typeof ref.identityId !== 'string' || !IDENTITY_ID.test(ref.identityId)) return found
  return Object.values(bots).find(bot => (bot.identityId ?? bot.worker?.identityId) === ref.identityId)
}

// One frame to the machine `nodeId` over AC's reliable link. False when this machine has no link at all.
function post(rt, nodeId, type, data, options) {
  const network = networkOf(rt)
  if (typeof network?.post !== 'function' || typeof nodeId !== 'string' || nodeId === '') return false
  return ownNodeId(rt) === HUB
    ? network.post(nodeId, type, data, options) !== false
    : network.post(type, data, { ...options, ...(nodeId === HUB ? {} : { to: nodeId }) }) !== false
}
/** One frame to the machine `nodeId` over the reliable link; false when it could not be handed to AC. */
export function postFrame(rt, nodeId, type, data) {
  try { return post(rt, nodeId, type, data) } catch { return false }
}
/** Durable awaitable admission, with compatibility for older AC installations. */
async function postDurable(rt, nodeId, type, data, options) {
  const network = networkOf(rt)
  if (typeof network?.postAsync !== 'function') return post(rt, nodeId, type, data, options)
  if (typeof nodeId !== 'string' || nodeId === '') return false
  const sent = ownNodeId(rt) === HUB
    ? await network.postAsync(nodeId, type, data, options)
    : await network.postAsync(type, data, { ...options, ...(nodeId === HUB ? {} : { to: nodeId }) })
  return sent !== false
}

export async function postFrameAsync(rt, nodeId, type, data) {
  try { return await postDurable(rt, nodeId, type, data) } catch { return false }
}
// What two Bots of two nodes say to each other is also kept on the hub, where the user sees the whole team.
async function copyToHub(rt, nodeId, pair) {
  const own = ownNodeId(rt)
  if (own === undefined || own === HUB || nodeId === HUB) return
  try { await postDurable(rt, HUB, 'team/pair', pair) } catch (error) { rt.warn?.('ds-bot: the hub copy of a message was not sent: %s', error?.message ?? error) }
}
const notePair = async (rt, pair) => rt.recordPairMessage?.(pair)

/**
 * Hand work to a Bot of another machine. Opens the child work under `parent` and sends `work/handoff`.
 * Returns `{ ok: true, id, away }`, or `{ ok: false, error }` when it cannot be addressed or there is no link.
 */
export async function handoff(rt, { sender, target, text, parent, fromPart, when = 'now', imOrigin, foregroundReport }) {
  const fromRef = refOf(rt, sender)
  const toRef = refOf(rt, target)
  const machine = machineOf(target)
  if (fromRef === undefined || toRef === undefined || typeof machine !== 'string') return { ok: false, error: 'E_PEER_UNKNOWN' }
  if (typeof networkOf(rt)?.post !== 'function') return { ok: false, error: 'cross-machine work is not available on this machine' }
  const id = randomUUID()
  const body = String(text ?? '').slice(0, TEXT_MAX)
  // The asker's conversation, for peers that still route deliveries by part.
  const part = `${fromRef.nodeId}:${rt.partKeyOf?.(fromPart) ?? fromPart ?? 'main'}`
  const chain = chainFor(rt, parent, sender)
  const coordParent = parent && rt.state.works?.[parent] === undefined ? rt.coordDb?.getWork(parent) : undefined
  if (coordParent && (coordParent.botId !== sender.id || TERMINAL_WORK_STATUSES.has(coordParent.status))) {
    return { ok: false, error: 'The calling work is no longer active.' }
  }
  const returnFiles = fromRef.nodeId === HUB && machine !== HUB && (rt.state.works?.[parent] !== undefined || coordParent !== undefined)
  const remote = { nodeId: machine, ...(returnFiles ? { returnFiles: true } : {}),
    ...(coordParent ? { coordParentId: coordParent.workId, ...(foregroundReport ? { foregroundReport } : {}) } : {}),
    pendingHandoff: { rid: id, frame: { id, from: fromRef, to: toRef, part, text: body, chain,
      when: when === 'interject' ? 'interject' : when === 'queue' ? 'queue' : 'now', ...(returnFiles ? { returnFiles: true } : {}) } } }
  const work = rt.openWork(id, { from: sender.id, to: target.id, parent, fromPart, remote, imOrigin }) ?? rt.state.works[id]
  try {
    await rt.save({ required: true })
  } catch (error) {
    rt.dropWork(id)
    return { ok: false, error: String(error?.message ?? error) }
  }
  const sent = await sendPendingHandoff(rt, id, work).catch(error => {
    rt.warn?.('ds-bot: work handoff %s is waiting for the link: %s', id, error?.message ?? error)
    return false
  })
  const away = !sent || target.worker?.online === false
  return { ok: true, id, away }
}

// The transport record is saved first. Every send or retry then registers the
// same remote child in the SQLite parent's wait graph before posting the frame.
function registerCoordinatedChild(rt, id, work) {
  const parentId = work.remote.coordParentId
  if (parentId === undefined) return true
  const db = rt.coordDb
  if (!db || db.readonly) throw new Error('The work scheduler is unavailable')
  return db.transaction(() => {
    const parent = db.getWork(parentId)
    if (!parent || parent.botId !== work.from || TERMINAL_WORK_STATUSES.has(parent.status)) return false
    const existing = db.getWork(id)
    if (existing) return !TERMINAL_WORK_STATUSES.has(existing.status)
    db.createWork({
      workId: id, botId: work.to, parentWorkId: parentId, status: 'waiting', originKind: 'remote_handoff',
      imOrigin: work.imOrigin, privacyScoped: parent.privacyScoped || rt.botOf(work.to)?.private === true,
      meta: { nodeId: work.remote.nodeId },
    })
    db.createCall({
      callId: 'remote:' + id, parentWorkId: parentId, childWorkId: id, callerBotId: work.from, calleeBotId: work.to,
      returnAddress: parent.logicalAddress, meta: {
        imOrigin: work.imOrigin,
        ...(work.remote.foregroundReport ? { foregroundReport: work.remote.foregroundReport } : {}),
      },
    })
    return true
  })
}

async function sendPendingHandoff(rt, id, work) {
  const existing = sendingHandoffs.get(work)
  if (existing !== undefined) return existing
  const { remote } = work
  const pending = remote.pendingHandoff
  if (pending === undefined) return true
  const send = Promise.resolve().then(async () => {
    const wanted = () => rt.state.works?.[id] === work && !rt.isStoppedWork?.(id) && rt.state.pendingWorkCancels?.[id] === undefined
    await rt.save({ required: true })
    if (!wanted()) return false
    if (!registerCoordinatedChild(rt, id, work)) {
      await rt.dropWork(id)
      return false
    }
    const { rid, frame } = pending
    await notePair(rt, { from: work.from, to: work.to, id, role: 'request', text: frame.text })
    if (!wanted()) return false
    if (!await postDurable(rt, remote.nodeId, 'work/handoff', frame, { rid })) return false
    await copyToHub(rt, remote.nodeId, { from: frame.from, to: frame.to, id, role: 'request', text: frame.text })
    delete remote.pendingHandoff
    await rt.save({ required: true })
    return true
  })
  sendingHandoffs.set(work, send)
  try {
    return await send
  } finally {
    sendingHandoffs.delete(work)
  }
}

/** Is work `id` one a Bot of another machine handed here (its answer goes back as `work/result`)? */
export const owes = (rt, id) => typeof id === 'string' && rt.state.works?.[id]?.link !== undefined

/** Retain the answer until Cluster durably accepts it under the same transport id. */
export async function answer(rt, { id, text, outcome = 'done' }) {
  const work = rt.state.works?.[id]
  const link = work?.link
  if (link === undefined) return false
  if (link.pendingResult === undefined) {
    let preparing = preparingResults.get(work)
    if (preparing === undefined) {
      preparing = (async () => {
        const artifacts = outcome === 'done' ? await grantWorkArtifacts(rt, work) : []
        link.pendingResult = {
          rid: randomUUID(), text: String(text ?? '').slice(0, TEXT_MAX),
          outcome: OUTCOMES.has(outcome) ? outcome : 'done', ...(artifacts.length ? { artifacts } : {}),
        }
      })()
      preparingResults.set(work, preparing)
    }
    try { await preparing } finally { preparingResults.delete(work) }
  }
  return sendPendingResult(rt, id, work)
}

async function sendPendingResult(rt, id, work) {
  const link = work.link
  const { rid, outcome, text, artifacts } = link.pendingResult
  if (sendingResults.has(work)) return false
  sendingResults.add(work)
  try {
    await rt.save({ required: true })
    if (rt.state.works?.[id] !== work || rt.isStoppedWork?.(id)) return false
    if (!await postDurable(rt, link.nodeId, 'work/result', { id, outcome, text, ...(artifacts !== undefined ? { artifacts } : {}) }, { rid })) return false
    await notePair(rt, { from: work.to, to: work.from, id: rid, role: 'reply', text, replyTo: id, outcome })
    await rt.markPairDelivered?.(work.to, work.from, rid)
    const me = rt.botOf(work.to)
    if (me !== undefined && link.from !== undefined) await copyToHub(rt, link.nodeId, { from: refOf(rt, me), to: link.from, id: rid, role: 'reply', text, replyTo: id, outcome })
    if (rt.state.works?.[id] === work) rt.closeWork(id, me?.name ?? 'the other Bot', text)
    return true
  } finally {
    sendingResults.delete(work)
  }
}

/** The user gave up waiting for work handed to another machine: it stops there, and answers no more. */
export function cancel(rt, id) {
  const work = rt.state.works?.[id]
  if (work?.remote?.nodeId === undefined) return false
  const pending = (rt.state.pendingWorkCancels ??= {})[id] ??= { nodeId: work.remote.nodeId }
  retryPendingCancel(rt, id, pending)
  return true
}

function retryPendingCancel(rt, id, pending) {
  void sendPendingCancel(rt, id, pending).catch(error => {
    rt.warn?.('ds-bot: cancelling %s was not sent: %s', id, error?.message ?? error)
  })
}

function settleCancelledRemoteWork(rt, id, closed, db) {
  if (closed?.status !== 'cancelled' || !db || db.readonly || db.isClosed()) return undefined
  const child = db.getWork(id)
  if (child?.originKind !== 'remote_handoff' || child.botId !== closed.to || TERMINAL_WORK_STATUSES.has(child.status)) return undefined
  const call = db.getCall('remote:' + id)
  if (!call || call.callerBotId !== closed.from || call.childWorkId !== id) return undefined
  const parent = db.getWork(call.parentWorkId)
  const notifyParent = parent !== undefined && parent.kind !== 'foreground'
  return db.stopWork(id, {
    reason: closed.reason || 'Cancelled', by: closed.by,
    notifyParents: notifyParent, wakeParentsWithUnread: !notifyParent,
    ...(notifyParent ? { resultMeta: { role: 'reply', replyTo: id, senderName: rt.botOf(child.botId)?.name } } : {}),
  })
}

// Older hosts saved the transport cancellation without closing its scheduler edge.
// Only a matching persisted tombstone proves that an otherwise open edge was cancelled.
export function reconcileCancelledRemoteWorks(rt, db) {
  db.transaction(() => {
    for (const [id, closed] of Object.entries(rt.state.closedWorks ?? {})) {
      settleCancelledRemoteWork(rt, id, closed, db)
    }
  })
}

async function sendPendingCancel(rt, id, pending) {
  if (sendingCancels.has(pending)) return
  sendingCancels.add(pending)
  try {
    await rt.save({ required: true })
    if (rt.state.pendingWorkCancels?.[id] !== pending) return
    const closed = rt.state.closedWorks?.[id]
    if (closed?.status === 'cancelled') {
      const db = rt.existingCoordDb?.()
      const settled = settleCancelledRemoteWork(rt, id, closed, db)
      if (settled?.wokenParents.length || settled?.wokenAskers.length) {
        void rt.kickScheduler?.().catch(error => rt.warn?.('ds-bot: resuming after cancelling %s failed: %s', id, error))
      }
    }
    if (!await postDurable(rt, pending.nodeId, 'work/cancel', { id }, { rid: `${id}:cancel` })) return
    delete rt.state.pendingWorkCancels[id]
    await rt.save({ required: true })
  } finally {
    sendingCancels.delete(pending)
  }
}

// ── Frames from the other machines ──

async function onHandoff(rt, msg) {
  const data = msg.data ?? {}
  // The link names the machine the frame came from; a frame that claims another is dropped (acked, not handled).
  if (typeof data.id !== 'string' || data.id === '' || data.from?.nodeId !== msg.from) {
    rt.warn?.('ds-bot: work/handoff from %s claims to be from %s; dropped', msg.from, data.from?.nodeId)
    return
  }
  await rt.load?.()
  if (rt.readOnly?.() !== undefined) throw new Error('read-only Bot team')
  const existing = Object.hasOwn(rt.state.works ?? {}, data.id) ? rt.state.works[data.id] : undefined
  if (existing !== undefined) {
    if (existing.link?.nodeId === msg.from && existing.link.pendingRequest !== undefined) {
      await admitPendingHandoff(rt, data.id, existing, true)
    }
    return
  }
  if (rt.isStoppedWork?.(data.id)) {
    await rt.save({ required: true })
    return
  }
  if (rt.closedWorkOf?.(data.id) !== undefined) return
  const refuse = async text => {
    if (!await postDurable(rt, msg.from, 'work/result', { id: data.id, outcome: 'failed', text }, { rid: `${data.id}:failed` })) {
      throw new Error('could not queue failed work result')
    }
  }
  // Its stop came first (the two took different ways, AC 0.4.40 direct links): it is not taken, and the asker hears so.
  if (wasCancelledAhead(rt, data.id, msg.from)) {
    await rt.save({ required: true })
    if (!await postDurable(rt, msg.from, 'work/result', { id: data.id, outcome: 'stopped', text: 'Stopped before it started.' }, { rid: `${data.id}:stopped` })) {
      throw new Error('could not queue stopped work result')
    }
    ;(rt.state.stoppedWorks ??= {})[data.id] = Date.now()
    delete rt.state.cancelledAhead[data.id]
    await rt.save({ required: true })
    return
  }
  const to = botOfRef(rt, data.to)
  if (to === undefined || isRemoteBot(to)) {
    await refuse(`${data.to?.name ?? 'That Bot'} is not on ${ownNodeId(rt) ?? 'this machine'} any more.`)
    return
  }
  if (to.private === true) {
    await refuse('This Bot is private. Ask the user to pass the message on.')
    return
  }
  // Its stand-in may not be here yet (the team directory comes after the link): not handled, so not acked; the
  // link sends it again.
  const asker = botOfRef(rt, data.from)
  if (asker === undefined || !isRemoteBot(asker)) throw new Error(`no stand-in here yet for ${data.from?.name ?? data.from?.id} on ${msg.from}`)
  // The Bots waiting above it (fork.125): work that would come back round to one of them, or pass through more hands
  // than the team allows, is refused here too, whatever the other machine checked.
  const chain = (Array.isArray(data.chain) ? data.chain : []).filter(ref => ref && typeof ref.id === 'string' && typeof ref.nodeId === 'string').slice(-CHAIN_MAX).map(ref => ({ id: ref.id, nodeId: ref.nodeId }))
  const own = refOf(rt, to)
  if (own !== undefined && chain.some(ref => sameRef(ref, own))) {
    await refuse(`Not taken: ${to.name} is already waiting for the result of this work, further up. It gets that answer by itself once the work is done; do not send the work back round.`)
    return
  }
  if (chain.length > WORK_DEPTH_MAX) {
    await refuse(`Not taken: this work has already passed through ${chain.length} Bots, more than the ${WORK_DEPTH_MAX} the team allows. Do it yourself, or give the user what you have.`)
    return
  }
  const pendingRequest = {
    text: String(data.text ?? '').slice(0, TEXT_MAX),
    sessionId: rt.chatOf?.(to.id) ?? to.id,
    // Older senders did not opt into next-step delivery.
    when: data.when === 'interject' ? 'interject' : data.when === 'now' ? 'now' : 'queue',
  }
  const link = { nodeId: msg.from, from: data.from, foreground: true, pendingRequest,
    ...(msg.from === HUB && data.returnFiles === true ? { returnFiles: true } : {}) }
  const work = rt.openWork(data.id, { from: asker.id, to: to.id, link, chain }) ?? rt.state.works?.[data.id]
  if (work !== undefined) await admitPendingHandoff(rt, data.id, work, false)
}

async function admitPendingHandoff(rt, id, work, recovering) {
  const active = admittingHandoffs.get(work)
  if (active !== undefined) return active
  const pending = work.link.pendingRequest
  if (pending === undefined) return
  const wanted = () => rt.state.works?.[id] === work && !rt.isStoppedWork?.(id)
  const admit = (async () => {
    await rt.save({ required: true })
    if (!wanted()) return
    const args = { fromId: work.from, toId: work.to, text: pending.text, role: 'request', exchangeId: id, address: { foreground: true }, steer: pending.when === 'now' || pending.when === 'interject', interject: pending.when === 'interject', requireDurable: true, untilSent: true, stillWanted: wanted }
    const known = recovering && await rt.hasRecoverableDelivery?.(pending.sessionId, args, { requireAdmission: true })
    if (!wanted()) return
    if (!known) {
      const result = await rt.deliver(args)
      if (result?.ok === false) throw new Error(result.error ?? 'Bot did not accept work')
    }
    if (!wanted()) return
    if (!await postDurable(rt, work.link.nodeId, 'work/status', { id, status: 'queued' }, { rid: `${id}:queued` })) throw new Error('could not queue work status')
    delete work.link.pendingRequest
    try { await rt.save({ required: true }) } catch (error) {
      work.link.pendingRequest = pending
      throw error
    }
  })()
  admittingHandoffs.set(work, admit)
  try { await admit } finally { admittingHandoffs.delete(work) }
}

async function onStatus(rt, msg) {
  const data = msg.data ?? {}
  const work = rt.state.works?.[data.id]
  if (work?.remote?.nodeId !== msg.from) return
  if (data.status === 'queued') await rt.markPairDelivered?.(work.from, work.to, data.id)
  work.remoteStatus = String(data.status ?? '').slice(0, 20)
  await rt.save?.()
}

export function validateClarification({ id, kind, sequence, text }) {
  if (typeof text !== 'string' || text.trim() === '' || text.length > TEXT_MAX) {
    throw Object.assign(new Error(`A remote clarification must contain 1–${TEXT_MAX} characters`), { delivered: false })
  }
  if (JSON.stringify({ id, kind, sequence, text }).length > CLARIFICATION_DATA_MAX) {
    throw Object.assign(new Error('The remote clarification is too large to send'), { delivered: false })
  }
}

async function clarify(rt, id, kind, text) {
  const work = rt.state.works?.[id]
  const nodeId = kind === 'question' ? work?.link?.nodeId : work?.remote?.nodeId
  if (nodeId === undefined) throw Object.assign(new Error('No remote clarification route'), { delivered: false })
  const previous = work.clarification
  const sequence = (previous?.sequence ?? 0) + (kind === 'question' ? 1 : 0)
  validateClarification({ id, kind, sequence, text })
  if (sequence < 1) throw Object.assign(new Error('No remote question to answer'), { delivered: false })
  const pending = { rid: randomUUID(), nodeId, kind, sequence, text }
  work.clarification = { ...previous, sequence, pending }
  try {
    await rt.save({ required: true })
  } catch (error) {
    if (previous === undefined) delete work.clarification
    else work.clarification = previous
    throw Object.assign(new Error('Could not save remote clarification', { cause: error }), { delivered: false })
  }
  await sendPendingClarification(rt, id, work, pending).catch(error => {
    rt.warn?.('ds-bot: work clarification %s is waiting for the link: %s', id, error?.message ?? error)
  })
}

async function sendPendingClarification(rt, id, work, pending) {
  if (sendingClarifications.has(pending)) return
  sendingClarifications.add(pending)
  try {
    await rt.save({ required: true })
    if (rt.state.works?.[id] !== work || rt.isStoppedWork?.(id) || work.clarification?.pending !== pending) return
    const { nodeId, rid, kind, sequence, text } = pending
    if (!await postDurable(rt, nodeId, 'work/clarification', { id, kind, sequence, text }, { rid })) return
    if (work.clarification?.pending !== pending) return
    delete work.clarification.pending
    try { await rt.save({ required: true }) } catch (error) {
      if (work.clarification?.sequence === sequence && work.clarification.pending === undefined) work.clarification.pending = pending
      throw error
    }
  } finally {
    sendingClarifications.delete(pending)
  }
}

async function onClarification(rt, msg) {
  const { id, kind, sequence, text } = msg.data ?? {}
  if (typeof id !== 'string' || typeof msg.rid !== 'string' || !Number.isSafeInteger(sequence) || sequence < 1
    || typeof text !== 'string' || text.trim() === '' || text.length > TEXT_MAX || !['question', 'answer'].includes(kind)) return
  await rt.load?.()
  if (rt.readOnly?.() !== undefined) throw new Error('read-only Bot team')
  const work = rt.state.works?.[id]
  const question = kind === 'question'
  const expectedNode = question ? work?.remote?.nodeId : work?.link?.nodeId
  if (expectedNode === undefined || expectedNode !== msg.from || rt.isStoppedWork?.(id)) return
  const fromId = question ? work.to : work.from
  const toId = question ? work.from : work.to
  const bot = rt.botOf(toId)
  if (bot === undefined || isRemoteBot(bot)) throw new Error('The local Bot for this work clarification is unavailable')
  const part = question ? work.fromPart : work.toSession
  const room = question ? work.fromRoom : undefined
  const address = !question && work.toTaskId ? { taskId: work.toTaskId } : legacyReturnAddress(bot, part, room)
  const callerTaskEnded = () => question && (address.retired === true
    || (address.taskId !== undefined && addressedSession(rt, toId, address) === undefined))
  const cancelForEndedCaller = async () => {
    if (rt.state.works?.[id] !== work) return
    const reason = 'The task that delegated this work has ended.'
    const snapshot = rt.cancelWork(id, { reason })
    if (snapshot !== undefined) await rt.abortLegacyWorkExecution?.(snapshot, { reason })
  }
  if (callerTaskEnded()) {
    await cancelForEndedCaller()
    return
  }
  const sessionId = rt.roomOf?.(room)?.sessions?.[toId] ?? threadCurrentOfPart(bot, part) ?? rt.chatOf(toId)
  const last = work.clarification?.sequence ?? 0
  let receipt = work.clarification?.received
  if (receipt?.rid === msg.rid) {
    if (receipt.admitted) {
      await rt.save({ required: true })
      return
    }
  } else {
    if (question ? sequence !== last + 1 || (work.state ?? 'open') !== 'open' : sequence !== last || work.state !== 'need_input') return
    if (question) {
      work.state = 'need_input'
      work.question = text.slice(0, 400)
      work.rounds = (work.rounds ?? 0) + 1
    } else if (rt.answerWork?.(id, { persist: false })?.status !== 'answered') return
    receipt = { rid: msg.rid, sessionId, admitted: false }
    work.clarification = { ...work.clarification, sequence, received: receipt }
  }
  const wanted = () => rt.state.works?.[id] === work && !rt.isStoppedWork?.(id)
  const args = {
    fromId, toId, sessionId, address, text, exchangeId: msg.rid,
    role: question ? 'ask_back' : 'answer',
    ...(question ? { askWork: id, ...(work.parent ? { work: work.parent } : {}) } : { work: id }),
    ...(work.ref ? { workRef: work.ref } : {}),
    requireDurable: true, untilSent: true, stillWanted: wanted,
  }
  await rt.save({ required: true })
  const known = await rt.hasRecoverableDelivery?.(receipt.sessionId ?? sessionId, args, { requireAdmission: true })
  if (!wanted()) return
  if (!known) {
    let result
    try {
      result = await rt.deliver(args)
    } catch (error) {
      if (error?.code !== 'bot/unresolved-return' || !callerTaskEnded()) throw error
      await cancelForEndedCaller()
      return
    }
    if (result?.ok === false) throw new Error(result.error ?? 'Bot did not accept the work clarification')
  }
  if (!wanted()) return
  receipt.admitted = true
  await rt.save({ required: true })
}

async function onResult(rt, msg) {
  const data = msg.data ?? {}
  const text = String(data.text ?? '')
  await rt.load?.()
  const closing = closingResults.get(rt)?.get(data.id)
  if (closing !== undefined && closing.nodeId === msg.from) {
    await saveClosedResult(rt, data.id, closing)
    return
  }
  const work = rt.state.works?.[data.id]
  const pendingCancel = () => rt.state.pendingWorkCancels?.[data.id]?.nodeId === msg.from
  if (work === undefined) {
    if (pendingCancel()) {
      await rt.save({ required: true })
      if (rt.state.closedWorks?.[data.id]?.status === 'cancelled' || rt.isStoppedWork?.(data.id)) return
    }
    // The wait was given up: the answer still reaches the Bot that waited, marked late, and settles nothing.
    const late = rt.abandonedWork?.(data.id)
    const waiting = late?.waiting ?? late?.from
    if (late === undefined || waiting === undefined || rt.botOf(waiting) === undefined || text === '') return
    await rt.deliver({ fromName: late.name ?? 'the other Bot', toId: waiting, text: LATE_ANSWER + text, role: 'reply', exchangeId: randomUUID(), recordExchange: false })
    return
  }
  if (work.remote?.nodeId !== msg.from) {
    rt.warn?.('ds-bot: work/result for %s came from %s, not from where it was handed; dropped', data.id, msg.from)
    return
  }
  const wanted = () => rt.state.works?.[data.id] === work && !rt.isStoppedWork?.(data.id)
  const name = rt.botOf(work.to)?.name ?? 'the other Bot'
  const replyId = `work-result:${data.id}`
  await notePair(rt, { from: work.to, to: work.from, id: replyId, role: 'reply', text, replyTo: data.id, outcome: data.outcome })
  await rt.markPairDelivered?.(work.to, work.from, replyId)
  if (!wanted()) {
    if (pendingCancel()) await rt.save({ required: true })
    return
  }
  const failed = data.outcome === 'failed' || data.outcome === 'stopped'
  const imOrigin = rt.workImOrigin?.(data.id)
  if (imOrigin !== undefined) rt.rememberImReplyOrigin?.(data.id, imOrigin)
  if (work.remote.coordParentId !== undefined) {
    const db = rt.coordDb
    if (!db || db.readonly) throw new Error('The work scheduler is unavailable')
    const child = db.getWork(data.id)
    if (child && !TERMINAL_WORK_STATUSES.has(child.status)) {
      const long = text.length > MESSAGE_INLINE_MAX ? await rt.attachLong?.(text, 'Work from ' + name + '.txt') : undefined
      if (!wanted()) {
        if (pendingCancel()) await rt.save({ required: true })
        return
      }
      const artifacts = failed || !work.remote.returnFiles ? []
        : checkedWorkArtifacts(data.artifacts).map(file => ({ ...file, nodeId: msg.from }))
      const summary = long?.text ?? text
      const result = db.settleWork({
        workId: data.id, outcome: failed ? data.outcome : 'done', force: true, archiveLate: false, summary,
        pairReplyRecorded: true,
        resultMeta: {
          role: 'reply', replyTo: data.id, senderName: name, text: summary,
          pairExchange: { id: replyId, from: work.to, to: work.from },
          ...(long?.files?.length ? { files: long.files, length: long.length } : {}),
          ...(artifacts.length ? { workArtifacts: artifacts } : {}),
        },
      })
      if (result.settled) rt.emitWorkSettled?.({ outcome: failed ? data.outcome : 'done', summary, ...result, pairReplyRecorded: true })
    }
    rt.closeWork(data.id, name, text)
    await saveClosedResult(rt, data.id, { nodeId: msg.from, coordParentId: work.remote.coordParentId })
    return
  }
  const parent = work.parent !== undefined && rt.state.works[work.parent] !== undefined ? work.parent : undefined
  if (parent !== undefined) {
    // Let the parent decide whether this result can wake the asker (W1).
    const artifacts = failed || !work.remote.returnFiles ? []
      : checkedWorkArtifacts(data.artifacts).map(file => ({ ...file, nodeId: msg.from }))
    rt.closeWork(data.id, name, text, { resume: true, ...(failed ? { outcome: data.outcome } : {}),
      ...(artifacts.length ? { artifacts } : {}) })
    await saveClosedResult(rt, data.id, { nodeId: msg.from, parent })
    return
  }
  // Nothing waits under a work for it (the asker was not in a turn of its own): it reaches the asker once.
  const asker = rt.botOf(work.from)
  if (asker !== undefined) {
    const sessionId = work.fromPart === undefined ? undefined : threadCurrentOfPart(asker, work.fromPart) ?? (rt.chatOwners?.has(work.fromPart) ? work.fromPart : undefined)
    const args = { fromId: work.to, toId: asker.id, ...(sessionId ? { sessionId } : {}), text, role: 'reply', replyTo: data.id, exchangeId: replyId, recordExchange: false, requireDurable: true, untilSent: true, stillWanted: wanted }
    const known = await rt.hasRecoverableDelivery?.(sessionId ?? rt.chatOf(asker.id), args, { requireAdmission: true })
    if (!wanted()) return
    if (!known) {
      const result = await rt.deliver(args)
      if (result?.ok === false) throw new Error(result.error ?? 'Bot did not accept work result')
    }
    if (!wanted()) return
  }
  rt.closeWork(data.id, name, text)
  await saveClosedResult(rt, data.id, { nodeId: msg.from })
}

async function saveClosedResult(rt, id, closing) {
  if (!closingResults.has(rt)) closingResults.set(rt, new Map())
  const pending = closingResults.get(rt)
  pending.set(id, closing)
  await rt.save({ required: true })
  if (pending.get(id) !== closing) return
  if (closing.coordParentId !== undefined) await rt.kickScheduler?.({ workId: closing.coordParentId })
  if (pending.get(id) !== closing) return
  pending.delete(id)
  if (closing.parent !== undefined) rt.resumeWork(closing.parent)
}

// A stop for work that has not arrived yet, kept a day by the machine that sent it: its work/handoff may still be on the
// other way (direct links and the hub's store-and-forward do not keep one order between them).
const CANCEL_AHEAD_MS = 24 * 60 * 60 * 1000
function noteCancelAhead(rt, id, nodeId) {
  const now = Date.now()
  const ahead = Object.fromEntries(Object.entries(rt.state.cancelledAhead ?? {}).filter(([, mark]) => now - (mark?.at ?? 0) < CANCEL_AHEAD_MS))
  ahead[id] = { nodeId, at: now }
  rt.state.cancelledAhead = ahead
}
function wasCancelledAhead(rt, id, nodeId) {
  const mark = rt.state.cancelledAhead?.[id]
  return mark?.nodeId === nodeId && Date.now() - (mark.at ?? 0) < CANCEL_AHEAD_MS
}

async function onCancel(rt, msg) {
  const id = msg.data?.id
  await rt.load?.()
  if (rt.readOnly?.() !== undefined) throw new Error('read-only Bot team')
  const work = rt.state.works?.[id]
  if (work === undefined && typeof id === 'string' && id !== '') {
    if (!rt.isStoppedWork?.(id)) noteCancelAhead(rt, id, msg.from)
    await rt.save({ required: true })
    return
  }
  if (work?.link?.nodeId !== msg.from) return
  // Answers nothing any more; what it handed on stops too (fork.125), and a turn doing it right now is stopped.
  rt.stopHandedOn?.(id)
  ;(rt.state.stoppedWorks ??= {})[id] = Date.now()
  if (await rt.stopWorkTurns?.(id, work) === false) throw new Error('could not withdraw the work from its Session')
  rt.dropWork(id)
  await rt.save({ required: true })
}

// On the hub: a copy of what two Bots of two nodes said to each other, for their pair's book here.
async function onPair(rt, msg) {
  if (ownNodeId(rt) !== HUB) return
  const data = msg.data ?? {}
  if (data.from?.nodeId !== msg.from) return
  const from = botOfRef(rt, data.from)
  const to = botOfRef(rt, data.to)
  if (from === undefined || to === undefined || typeof data.id !== 'string') return
  await rt.recordPairMessage?.({ from: from.id, to: to.id, id: data.id, role: data.role === 'reply' ? 'reply' : 'request', text: String(data.text ?? ''), ...(typeof data.replyTo === 'string' ? { replyTo: data.replyTo } : {}), outcome: data.outcome })
  await rt.markPairDelivered?.(from.id, to.id, data.id)
}

const HANDLERS = { 'work/handoff': onHandoff, 'work/status': onStatus, 'work/clarification': onClarification, 'work/result': onResult, 'work/cancel': onCancel, 'team/pair': onPair }

export function install(rt) {
  const { ctx } = rt
  ctx?.provide?.('remote-agent:bot-work-artifact', input => readGrantedWorkArtifact(rt, input))
  let stopped = false
  let attached
  let off = []
  // AC may load after ds-bot: attach whenever its bot-network shows up (or changes). Until a handler is here AC
  // keeps the frames (unacked) and sends them again.
  const attach = () => {
    const network = networkOf(rt)
    if (network === attached) return
    for (const undo of off) undo?.()
    off = []
    attached = network
    if (typeof network?.onReliable !== 'function') return
    for (const [type, handler] of Object.entries(HANDLERS)) {
      off.push(network.onReliable(type, async (msg) => {
        if (stopped) throw new Error('ds-bot is unloading')
        await handler(rt, msg)
      }))
    }
  }
  const tick = () => {
    attach()
    if (typeof attached?.post !== 'function') return
    for (const [id, pending] of Object.entries(rt.state.pendingWorkCancels ?? {})) {
      retryPendingCancel(rt, id, pending)
    }
    for (const [id, work] of Object.entries(rt.state.works ?? {})) {
      if (work?.clarification?.pending !== undefined) {
        void sendPendingClarification(rt, id, work, work.clarification.pending)
          .catch(error => rt.warn?.('ds-bot: retrying work clarification %s: %s', id, error?.message ?? error))
      } else if (work?.state === 'need_input' && work.clarification === undefined
        && typeof work.link?.nodeId === 'string' && work.link.nodeId !== ''
        && work.link.pendingResult === undefined && typeof work.question === 'string' && work.question.trim() !== ''
        && rt.readOnly?.() === undefined && !rt.isStoppedWork?.(id)) {
        // Older workers saved the question before the cross-machine clarification protocol existed.
        void clarify(rt, id, 'question', work.question)
          .catch(error => rt.warn?.('ds-bot: recovering work clarification %s: %s', id, error?.message ?? error))
      }
      if (work?.remote?.pendingHandoff !== undefined) {
        void sendPendingHandoff(rt, id, work).catch(error => rt.warn?.('ds-bot: retrying work handoff %s: %s', id, error?.message ?? error))
      }
      if (work?.link?.pendingResult === undefined) continue
      void sendPendingResult(rt, id, work).catch(error => rt.warn?.('ds-bot: retrying work result %s: %s', id, error?.message ?? error))
    }
  }
  tick()
  watchServices(rt, ['remote-agent:bot-network'], () => { if (networkOf(rt) !== attached) tick() })
  const timer = setInterval(tick, ATTACH_MS)
  timer.unref?.()
  rt.link = {
    handoff: args => handoff(rt, args),
    owes: id => owes(rt, id),
    answer: args => answer(rt, args),
    clarify: (id, kind, text) => clarify(rt, id, kind, text),
    cancel: id => cancel(rt, id),
    botOfRef: ref => botOfRef(rt, ref),
    available: () => typeof networkOf(rt)?.post === 'function',
  }
  ctx?.effect?.(() => () => {
    stopped = true
    clearInterval(timer)
    for (const undo of off) undo?.()
    off = []
    rt.link = undefined
  }, 'ds-bot: work across machines')
}
