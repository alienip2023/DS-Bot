// conv-replica.js — the hub's page of a node Bot is a copy of that Bot's own chat (work model W4,
// docs/plans/2026-11-24-work-model.md).
//
// NODE: every event of a local Bot's own chat that a page shows (a turn's start and end, its steps, the user's
// message, the answer with its thinking and tool calls, the tool results) goes to the hub as one `team/conv` frame
// over AC's reliable link, in order, exactly once.
//
// HUB: those frames are the ONLY writes to the node Bot's page Session. Its `append` is held: nothing else of this
// plugin (page turns, steer turns, late replies, trace steps, stream previews, task reports, history import) can
// write there any more, so the page can no longer disagree with what happened on the node. Turn numbers are the
// page's own (a node's chat counts its turns per Session from 1); the mapping is kept in state.replicas, and a
// frame already applied (same node Session and seq) is skipped.
import { watchServices } from './services.js'
import { botOfRef, isRemoteBot, ownNodeId, refOf } from './bot-link.js'
import { joinedShadow, shadowId } from './roster-join.js'
import { randomUUID } from 'node:crypto'
import { ensureMirrorSession } from './mirror.js'
import { turnEnd } from './turn-end.js'

const HUB = 'hub'
// What a page shows of a turn; everything else of a Session (requests, inbox splices, catalogs…) stays home.
export const REPLICATED = new Set(['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
const STRING_MAX = 16_000
const FRAME_MAX = 200_000
// DSH's surface events: each is written with a surface marker (and only these may carry one).
const SURFACED = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const STEP_EVENTS = new Set(['step/start', 'step/end', 'assistant/message', 'tool/call', 'tool/result'])
const TITLE_MAX = 120
const COPY_VERSION = 2

function serviceOf(rt, name) {
  try { return rt.ctx?.get?.(name) } catch { return undefined }
}

// A text past `max` keeps its start and says how much was cut.
const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, max)}\n[… ${text.length - max} more characters on the node]`)
const attachmentLabel = (block) => {
  const name = block.attachment?.name ?? block.name
  return `[${block.type === 'image' ? '图片' : '文件'}${name ? ` ${name}` : ''}]`
}

/** What of an event goes over the wire: no attachment of the node, no stream chunks, no text past the caps. */
export function sanitize(data, max = STRING_MAX) {
  const walk = (value, key) => {
    if (typeof value === 'string') return cut(value, max)
    if (Array.isArray(value)) {
      if (key === 'stream') return []
      return value.map(item => {
        if (item && typeof item === 'object' && (item.type === 'image' || item.type === 'file')) {
          return { type: 'text', text: attachmentLabel(item) }
        }
        return walk(item)
      })
    }
    if (value && typeof value === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        if (k === 'attachment') continue
        out[k] = walk(v, k)
      }
      return out
    }
    return value
  }
  const once = walk(data)
  return JSON.stringify(once).length <= FRAME_MAX || max <= 2_000 ? once : sanitize(data, Math.floor(max / 4))
}

// ── NODE ──

function publishFrom(rt) {
  return (session, event) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !REPLICATED.has(event?.type) || !Number.isInteger(event.seq)) return
    // Surface replacements refer to the node's own event offsets, not the Hub's.
    if (event.type === 'tool/result' && event.surfaceOp?.op === 'replace') return
    // The Bot's own chat, and its own background tasks and work threads (read-only on the hub); not its group Sessions.
    if (rt.groupOwners?.has(sessionId)) return
    const owner = rt.taskOwners?.get(sessionId)
    if (owner !== undefined && owner.roomId !== undefined) return
    const botId = owner?.botId ?? rt.chatOwners?.get(sessionId)
    if (botId === undefined) return
    const network = serviceOf(rt, 'remote-agent:bot-network')
    if (typeof network?.post !== 'function') return
    const own = ownNodeId(rt)
    if (own === undefined || own === HUB) return
    const bot = rt.botOf(botId)
    if (bot === undefined || isRemoteBot(bot)) return
    const ref = refOf(rt, bot)
    if (ref === undefined) return
    let task
    if (owner !== undefined) {
      const row = (bot.tasks ?? []).find(item => item?.id === owner.taskId)
      task = { id: String(owner.taskId).slice(0, 64), title: String(row?.title ?? '').slice(0, TITLE_MAX), ...(typeof row?.origin === 'string' ? { origin: row.origin.slice(0, 32) } : {}) }
    }
    const uploadSlots = event.type === 'user/message' && Array.isArray(event.data?.content)
      ? event.data.content.flatMap((block, index) => block?.type === 'file' || block?.type === 'image' ? [index] : []).slice(0, 8)
      : []
    try {
      network.post('team/conv', { bot: ref, sid: sessionId, seq: event.seq, type: event.type, data: sanitize(event.data ?? {}), ...(uploadSlots.length > 0 ? { uploadSlots } : {}), ...(task ? { task } : {}) })
    } catch (error) {
      rt.warn?.('ds-bot: an event of %s did not go to the hub: %s', bot.name, error?.message ?? error)
    }
  }
}

// ── HUB ──

const HELD = Symbol('ds-bot replica page')
const WRITING = Symbol('ds-bot replica writing')
const replicaStates = new WeakMap()
const replicaQueues = new WeakMap()

export const isReplicaPage = session => session?.[HELD] !== undefined

/** Hold a node Bot's page Session: from now on only the replica writes it. Returns the Session. */
export function holdPage(rt, session) {
  if (!session || typeof session.append !== 'function' || session[HELD] !== undefined) return session
  const append = session.append
  session[HELD] = append
  let told = false
  session.append = function (type, data, options) {
    if (session[WRITING] === true) return append.call(this, type, data, options)
    if (!told) { told = true; rt.warn?.('ds-bot: the page of a node Bot is a copy of its chat; a write of %s was not made', type) }
    return undefined
  }
  return session
}
const writeAs = (session, fn) => {
  session[WRITING] = true
  try { return fn() } finally { session[WRITING] = false }
}

function applyReplicaState(state, type, data = {}) {
  if (type === 'turn/start') {
    if (state.openTurn !== undefined && state.openTurn !== data.turn) state.lastSteps.delete(state.openTurn)
    if (Number.isInteger(data.turn)) state.lastTurn = Math.max(state.lastTurn, data.turn)
    state.openTurn = data.turn
    state.openStep = undefined
    return
  }
  if (type === 'step/start') {
    if (!Number.isInteger(data.turn) || !Number.isInteger(data.step)) return
    state.lastSteps.set(data.turn, data.step)
    state.openStep = { turn: data.turn, step: data.step, calls: new Map() }
    return
  }
  const open = state.openStep
  if (type === 'assistant/message' && open !== undefined && open.turn === data.turn && open.step === data.step) {
    for (const block of data.message?.content ?? []) {
      if (block?.type === 'tool-call' && typeof block.id === 'string') {
        open.calls.set(block.id, { name: block.name, arguments: block.arguments, started: false })
      }
    }
    return
  }
  if (type === 'tool/call' && open !== undefined && open.turn === data.turn && open.step === data.step) {
    const call = open.calls.get(data.callId)
    if (call !== undefined) call.started = true
    return
  }
  if (type === 'tool/result' && open !== undefined && open.turn === data.turn && open.step === data.step) {
    open.calls.delete(data.message?.source?.callId ?? data.callId ?? data.message?.toolCallId)
    return
  }
  if (type === 'step/end' && open !== undefined && open.turn === data.turn && open.step === data.step) {
    state.openStep = undefined
    return
  }
  if (type === 'turn/end') {
    if (open !== undefined && open.turn === data.turn) state.openStep = undefined
    if (state.openTurn === data.turn) state.openTurn = undefined
    state.lastSteps.delete(data.turn)
  }
}

function replicaStateOf(session) {
  let state = replicaStates.get(session)
  if (state !== undefined) return state
  state = { lastTurn: 0, openTurn: undefined, lastSteps: new Map(), openStep: undefined, cursor: 0, log: undefined }
  replicaStates.set(session, state)
  return state
}

function resetReplicaState(state) {
  state.lastTurn = 0
  state.openTurn = undefined
  state.lastSteps.clear()
  state.openStep = undefined
  state.cursor = 0
}

async function syncReplicaState(session) {
  const state = replicaStateOf(session)
  const to = session.seq
  const log = typeof session.readEvents !== 'function' && Array.isArray(session.log) ? session.log : undefined
  if (to < state.cursor || (log !== undefined && state.log !== log)) resetReplicaState(state)
  state.log = log
  if (to <= state.cursor) return state
  const events = typeof session.readEvents === 'function'
    ? await session.readEvents(state.cursor, to)
    : eventsOf(session).slice(state.cursor, to)
  if (!Array.isArray(events) || events.length !== to - state.cursor) {
    throw new Error(`the mirror Session history returned an incomplete range from ${state.cursor} to ${to}`)
  }
  for (const event of events) applyReplicaState(state, event?.type, event?.data)
  state.cursor = to
  return state
}

function serializeReplica(session, apply) {
  const previous = replicaQueues.get(session) ?? Promise.resolve()
  const current = previous.then(apply)
  replicaQueues.set(session, current.catch(() => {}))
  return current
}

function appendReplica(session, type, data, options) {
  const state = replicaStateOf(session)
  const event = session.append(type, data, options)
  applyReplicaState(state, type, data)
  state.cursor = session.seq
  return event
}

// The page state is initialized from its history once and updated as frames are written.
const openTurnOf = session => replicaStateOf(session).openTurn
const lastTurnOf = session => replicaStateOf(session).lastTurn

// A Bot the node names by its own id (its local Bot, or its row for a Bot elsewhere, `peer:<hub>:<home>:<id>`),
// by the id the hub knows it under; an id the hub cannot place stays as it is.
function hubIdOf(rt, nodeId, id) {
  if (typeof id !== 'string' || id === '') return id
  const peer = /^peer:[^:]+:[^:]+:(.+)$/.exec(id)
  if (peer !== null) {
    let remote
    try { remote = decodeURIComponent(peer[1]) } catch { return id }
    return rt.botOf?.(remote) !== undefined ? remote : id
  }
  const shadow = shadowId(nodeId, id)
  return rt.botOf?.(shadow) !== undefined ? shadow : id
}
// The Bots a copied message's source names (who sent it, whose results it brings back), as the hub knows them, so
// the page names them and opens their conversation.
function hubSource(rt, nodeId, source) {
  if (!source || typeof source !== 'object' || source.kind !== 'bot') return source
  const out = { ...source }
  // Download locators belong to the machine that recorded the result.
  delete out.workArtifacts
  if (typeof out.senderSessionId === 'string') out.senderSessionId = hubIdOf(rt, nodeId, out.senderSessionId)
  if (Array.isArray(out.resultFrom)) out.resultFrom = out.resultFrom.map(id => hubIdOf(rt, nodeId, id))
  return out
}

const eventsOf = session => (typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : Array.isArray(session.log) ? session.log : [])

function lastStepOf(session, turn) {
  return replicaStateOf(session).lastSteps.get(turn) ?? 0
}

// The page's open step and the tool calls in it that have no result yet (DSH refuses to load a Session whose step
// ends with one: "step/end leaves unresolved tool call").
function openStepOf(session) {
  return replicaStateOf(session).openStep
}

const UNCOPIED = '[The result of this call did not reach the hub; the call itself ran on the node.]'
/**
 * Before the page ends a step (or a turn), every call in it gets a result: a result the copy lost (a frame the page
 * could not take) would otherwise leave the Session unloadable. With `close`, a step still open is ended too.
 */
function settleStep(session, close) {
  const open = openStepOf(session)
  if (open === undefined) return
  for (const [callId, call] of open.calls) {
    if (!call.started) appendReplica(session, 'tool/call', { turn: open.turn, step: open.step, callId, name: call.name, arguments: call.arguments })
    appendReplica(session, 'tool/result', {
      turn: open.turn,
      step: open.step,
      message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: UNCOPIED }], isError: false, id: randomUUID() },
    }, { surfaceOp: 'append' })
  }
  if (close) appendReplica(session, 'step/end', { turn: open.turn, step: open.step })
}
const closeTurn = (session, turn) => {
  settleStep(session, true)
  appendReplica(session, 'turn/end', { turn, reason: turnEnd.interrupted() })
}

async function onConv(rt, msg) {
  const data = msg.data ?? {}
  if (ownNodeId(rt) !== HUB || data.bot?.nodeId !== msg.from || !REPLICATED.has(data.type) || typeof data.sid !== 'string' || !Number.isInteger(data.seq)) return
  await rt.load?.()
  const bot = botOfRef(rt, data.bot)
  // Not known here yet (the node's roster comes after the link): not handled, so the link sends it again.
  if (!joinedShadow(bot)) throw new Error(`no page here yet for ${data.bot?.name ?? data.bot?.id} on ${msg.from}`)
  const replicas = (rt.state.replicas ??= {})
  const mine = (replicas[bot.id] ??= { sessions: {} })
  const task = taskOf(data.task)
  const copy = task === undefined ? undefined : await taskCopyOf(rt, bot, mine, task)
  const session = copy === undefined ? holdPage(rt, await ensureMirrorSession(rt, bot)) : copy.session
  return serializeReplica(session, () => applyConv(rt, msg, data, bot, mine, copy, session))
}

async function applyConv(rt, msg, data, bot, mine, copy, session) {
  await syncReplicaState(session)
  const book = copy === undefined ? mine.sessions : (copy.entry.sessions ??= {})
  const from = (book[data.sid] ??= { seq: -1, turns: {} })
  if (data.seq <= from.seq) return
  from.seq = data.seq
  const running = copy === undefined ? on => noteRunning(rt, bot, on) : (on) => { copy.entry.running = on; copy.entry.at = Date.now() }
  const event = structuredClone(data.data ?? {})
  const nodeTurn = event.turn
  const rpcId = data.type === 'user/message' && copy === undefined && event.source?.kind === 'user' ? event.source.rpcId : undefined
  const upload = typeof rpcId === 'string' && Object.hasOwn(mine.hubUploads ?? {}, rpcId) ? mine.hubUploads[rpcId] : undefined
  let wroteUpload = false
  try {
    writeAs(session, () => {
      if (data.type === 'turn/start') {
        // A turn the page still holds open (a node turn whose end never came) is closed first.
        const open = openTurnOf(session)
        if (open !== undefined) closeTurn(session, open)
        const turn = lastTurnOf(session) + 1
        if (Number.isInteger(nodeTurn)) from.turns[nodeTurn] = turn
        appendReplica(session, 'turn/start', { ...event, turn })
        running(true)
        return
      }
      let turn = Number.isInteger(nodeTurn) ? from.turns[nodeTurn] : openTurnOf(session)
      // The page closed that turn itself: DSH ends a turn it finds open when it loads the Session again ("interrupted",
      // with a result for a call that had none). What the node sends next of that turn cannot go in it, and a step
      // that was half written is not completed: the page goes on in a turn of its own from the node's next step, and
      // numbers its steps from 1 there. The step the page lost stays lost.
      if (turn !== undefined && Number.isInteger(nodeTurn) && openTurnOf(session) !== turn) {
        if (data.type === 'turn/end') {
          delete from.turns[nodeTurn]
          if (from.stepBase !== undefined) delete from.stepBase[nodeTurn]
          running(false)
          return
        }
        if (data.type !== 'step/start' || !Number.isInteger(event.step) || event.step < 1) return
        const open = openTurnOf(session)
        if (open !== undefined) closeTurn(session, open)
        turn = lastTurnOf(session) + 1
        from.turns[nodeTurn] = turn
        ;(from.stepBase ??= {})[nodeTurn] = event.step - 1
        appendReplica(session, 'turn/start', { turn })
        running(true)
      }
      if (turn === undefined && Number.isInteger(nodeTurn)) {
        // Only an observed step boundary or user message can start a missing turn.
        if (data.type !== 'step/start' && data.type !== 'user/message') return
        if (data.type === 'step/start' && (!Number.isInteger(event.step) || event.step < 1)) return
        turn = lastTurnOf(session) + 1
        from.turns[nodeTurn] = turn
        const open = openTurnOf(session)
        if (open !== undefined) closeTurn(session, open)
        appendReplica(session, 'turn/start', { turn })
        running(true)
      }
      const written = turn === undefined ? event : { ...event, turn }
      if (STEP_EVENTS.has(data.type) && (data.type !== 'assistant/message' || nodeTurn !== undefined || event.step !== undefined)) {
        if (!Number.isInteger(nodeTurn) || !Number.isInteger(event.step) || event.step < 1 || turn === undefined) return
        const offset = from.stepBase?.[nodeTurn] ?? 0
        const open = openStepOf(session)
        if (data.type === 'step/start') {
          const last = lastStepOf(session, turn)
          if (event.step - offset <= last) return
          if (open !== undefined) settleStep(session, true)
          written.step = last + 1
          ;(from.stepBase ??= {})[nodeTurn] = event.step - written.step
        } else {
          if (open?.turn !== turn || open.step !== event.step - offset) return
          written.step = open.step
          if (data.type === 'tool/call') {
            const call = open.calls.get(event.callId)
            if (!call || call.started || call.name !== event.name || call.arguments !== event.arguments) return
          }
          if (data.type === 'tool/result' && open.calls.get(event.message?.toolCallId)?.started !== true) return
        }
      }
      if (data.type === 'user/message') written.source = hubSource(rt, msg.from, written.source)
      if (data.type === 'user/message' && copy === undefined) {
        // The page's own message comes back with the id of the page's request, so the composer retires its echo.
        const rpcId = written.source?.rpcId
        const requestId = upload?.requestId ?? (typeof rpcId === 'string' ? rt.joinedRequestOf?.(rpcId) : undefined)
        if (requestId !== undefined) written.source = { ...written.source, rpcId: requestId }
        if (upload !== undefined && Array.isArray(written.content) && Array.isArray(data.uploadSlots)) {
          const local = [...upload.blocks]
          const slots = new Set(data.uploadSlots.slice(0, 8))
          written.content = written.content.map((block, index) => {
            if (block?.type !== 'text' || !slots.has(index)) return block
            const match = local.findIndex(item => block.text === attachmentLabel(item)
              || block.text === attachmentLabel({ type: item.type, name: item.attachment?.name?.trim().slice(0, 200) }))
            return match < 0 ? block : local.splice(match, 1)[0]
          })
        }
      }
      if (data.type === 'step/end') settleStep(session, false)
      else if (data.type === 'turn/end') settleStep(session, true)
      appendReplica(session, data.type, written, SURFACED.has(data.type) ? { surfaceOp: 'append' } : undefined)
      wroteUpload = upload !== undefined
      if (data.type === 'turn/end') {
        if (Number.isInteger(nodeTurn)) {
          delete from.turns[nodeTurn]
          if (from.stepBase !== undefined) delete from.stepBase[nodeTurn]
        }
        running(false)
      }
    })
  } catch (error) {
    // One event the page cannot take does not stop the rest (the order holds; nothing is sent again for it).
    rt.warn?.('ds-bot: the copy of a %s event of %s was not written: %s', data.type, bot.name, error?.message ?? error)
  }
  try {
    await rt.ctx?.sessions?.flush?.(session)
    if (wroteUpload) delete mine.hubUploads[rpcId]
  } catch (error) {
    rt.warn?.('ds-bot: the copy of %s could not be stored: %s', bot.name, error?.message ?? error)
  }
  void rt.save?.().catch(() => {})
}

// The task a frame is from, as the node names it, or undefined for the Bot's own chat.
function taskOf(task) {
  if (!task || typeof task !== 'object' || typeof task.id !== 'string' || task.id === '' || task.id.length > 64) return undefined
  return { id: task.id, title: typeof task.title === 'string' ? task.title.slice(0, TITLE_MAX) : '', ...(typeof task.origin === 'string' ? { origin: task.origin.slice(0, 32) } : {}) }
}

const taskCopies = new WeakMap()
/**
 * The hub's read-only copy of a node Bot's background task or work thread: a Session of its own, written only by the
 * copy, kept in `state.replicas[bot].tasks[taskId]` (the hub's task list shows it, and its reader pages it).
 */
async function taskCopyOf(rt, bot, mine, task) {
  const tasks = (mine.tasks ??= {})
  // v2: a copy fork.119 made carries a head DSH cannot store, so nothing after it was kept; it starts again.
  if (tasks[task.id]?.v !== COPY_VERSION) tasks[task.id] = { v: COPY_VERSION, title: task.title, startedAt: Date.now(), at: Date.now() }
  const entry = tasks[task.id]
  if (task.title !== '') entry.title = task.title
  if (task.origin !== undefined) entry.origin = task.origin
  let pending = taskCopies.get(rt)
  if (!pending) { pending = new Map(); taskCopies.set(rt, pending) }
  const key = `${bot.id}\u0000${task.id}`
  if (!pending.has(key)) pending.set(key, openTaskCopy(rt, bot, entry).finally(() => pending.delete(key)))
  return { entry, session: holdPage(rt, await pending.get(key)) }
}
async function openTaskCopy(rt, bot, entry) {
  if (typeof entry.sessionId === 'string' && entry.sessionId !== '') {
    const agent = await rt.resolveAgent(entry.sessionId).catch(() => undefined)
    if (agent?.session) return agent.session
  }
  // No system/message head: DSH stores one only inside a turn, and a Session it cannot store keeps nothing after it.
  const sessionId = await rt.createSession(`${bot.id} task (copy)`)
  const session = (await rt.resolveAgent(sessionId)).session
  if (!session) throw new Error('the copy of a node task has no Session')
  entry.sessionId = sessionId
  await rt.save?.()
  return session
}

/** The hub's copy of a node Bot's task, if the node has sent any of it. */
export function taskCopyEntry(rt, botId, taskId) {
  const entry = rt.state?.replicas?.[botId]?.tasks?.[taskId]
  return entry?.v === COPY_VERSION && typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry : undefined
}

function noteRunning(rt, bot, running) {
  if (running) (rt.replicaOpen ??= new Set()).add(bot.id)
  else {
    rt.replicaOpen?.delete(bot.id)
    rt.joinedQueue?.flush?.(bot.id)
  }
  rt.joinedRunning?.(bot, running)
}

const ATTACH_MS = 5_000

export function install(rt) {
  const { ctx } = rt
  let stopped = false
  let attached
  let off
  rt.holdReplicaPage = session => holdPage(rt, session)
  const attach = () => {
    const network = serviceOf(rt, 'remote-agent:bot-network')
    if (network === attached) return
    off?.()
    off = undefined
    attached = network
    if (typeof network?.onReliable !== 'function') return
    off = network.onReliable('team/conv', async (msg) => {
      if (stopped) throw new Error('ds-bot is unloading')
      await onConv(rt, msg)
    })
  }
  attach()
  watchServices(rt, ['remote-agent:bot-network'], attach)
  const timer = setInterval(attach, ATTACH_MS)
  timer.unref?.()
  ctx?.on?.('session/event', publishFrom(rt))
  ctx?.effect?.(() => () => {
    stopped = true
    clearInterval(timer)
    off?.()
    rt.holdReplicaPage = undefined
  }, 'ds-bot: node Bot pages as copies')
}
