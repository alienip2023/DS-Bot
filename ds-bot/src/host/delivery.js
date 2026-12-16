// Delivery: how one Bot, the user, or DS Bot itself puts a message into a Bot Session,
// plus the pair exchange ledger (`pair-*.jsonl`) and long-message file attachment helpers.
//
// Zero-wake silent notices (`wake: false`) are routed exclusively through `rt.dispatchNote`
// (DSH D1 `appendNote` or SQLite `inbox(kind='note')` on 0.2.2-rc.5 fallback) — never via
// in-memory `pendingSilent` buffers or `agent.inject()` while busy.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { visibleCharCount } from '../shared/text-count.js'
import { HISTORY_TIMEOUT_MS, LONG_HEAD, MESSAGE_INLINE_MAX, READ_LINE_MAX, SOURCE_KIND, TEXT_KEPT, TEXT_SHOW_MAX } from './constants.js'
import { joinedShadow, refuseJoinedDispatch } from './roster-join.js'
import { headOf, textOf } from './text.js'
import { classify } from './msg-classes.js'
import { addressedSession, parseLogicalAddress, roomMemberAddress, sameConversation, threadCurrentOfPart } from './threads.js'
import { workNotes } from './work-notes.js'
import { WORK_FILE_HINT } from '../shared/work-message.js'

// For remote dispatch, control is local, an answer is refused, everything else is work.
// An answer is not new work: never dispatch it to another machine.
const ANSWER_ROLES = new Set(['reply', 'report', 'results'])
const withAdmission = (error, delivered) => Object.assign(new Error(error?.message ?? String(error), { cause: error }), {
  ...(error?.code !== undefined ? { code: error.code } : {}),
  delivered,
})

export function install(rt) {
  const { ctx, state } = rt
  const visibleTurns = new WeakMap()
  // A delivery waiting for its Bot's turn, by Bot and message: the same message sent again meanwhile is not queued twice (D6).
  const queuedDeliveries = new Map()
  const activeDeliveries = new Map()
  let disposed = false
  ctx.effect?.(() => () => { disposed = true }, 'ds-bot: visible delivery turns')

  const resolveAgent = async (sessionId) => {
    try {
      if (typeof rt.resolveAgent === 'function') return await rt.resolveAgent(sessionId)
      if (ctx.fiber?.uid === null || ctx.sessionController === undefined) {
        throw Object.assign(new Error('Plugin context is inactive'), { code: 'plugin/disposed' })
      }
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      if ('error' in resolved) {
        throw Object.assign(new Error(resolved.error?.message ?? 'Session unavailable'), { code: resolved.error?.code })
      }
      rt.clearCorruptSession?.(sessionId)
      rt.hideBotUnusedTools?.(resolved.agent)
      return resolved.agent
    } catch (error) {
      if (rt.isCorruptSessionError?.(error)) {
        throw await rt.decorateCorruptSessionError(sessionId, error)
      }
      throw error
    }
  }

  // Has DSH written the Session's system head? True when that cannot be told (a stand-in Session without a log).
  const hasSystemHead = (session) => {
    const log = session?.log
    return !Array.isArray(log) || log.some(event => event?.type === 'system/message')
  }

  const headerFor = (role, fromName, roomName, audience, note, deferred = false, { resumed = false, retried = false, resent = false, abandoned = false, abandonedReason, asker, workRef, moreResultsPending } = {}) => {
    const label = note ?? 'new message'
    const reportLabel = note ?? 'replies to your post'
    const tag = workRef ? ` #${workRef}` : ''
    const goesOn = asker === undefined ? '' : ` · for the work ${asker} asked you for; your answer goes to ${asker} once everything you handed on is back`
    if (role === 'cancelled') return `[Work${tag} cancelled by ${fromName} · no reply needed]`
    if (role === 'note') return `[Note from ${fromName} · FYI only, no reply needed]`
    if (role === 'stopped') return `[Stopped by ${fromName} · no reply needed]`
    const allBack = moreResultsPending ? ' · more results are pending'
      : asker === undefined ? ' · everything you handed on is back' : ` · everything you handed on for the work ${asker} asked you for is back; your answer goes to ${asker}`
    if (role === 'results' && deferred) return `[Work handed back to you · from ${note} · you read it during your last task; go on with that work now${allBack}]`
    if (role === 'results') return `[Work handed back to you · from ${note}${allBack}]`
    // A wait the user gave up reads as its own thing: the other Bot never answered.
    if (abandoned && abandonedReason === 'restart') return `[${fromName} did not complete the work before DeepSeek Harness restarted${goesOn}]`
    if (abandoned) return `[Waiting given up · ${fromName} did not hand back this work; go on with the work it was for${goesOn}]`
    if (deferred && role === 'reply') return `[Reply from ${fromName} · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role === 'report') return `[Group chat "${roomName}" · ${reportLabel} · you read them during your last task; go on with the work they are for now${goesOn}]`
    if (deferred && role === 'task-report') return `[Background task report · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role !== 'room') return `[Message from ${fromName} · you read it during your last task; answer it now]`
    // DS Bot's own retry after a failed model call says why (fork.129); the user's Retry has no note.
    if (role === 'continue' && note !== undefined) return `[Retry after a failed turn · ${note}]`
    if (retried && role !== 'room') return '[Your last reply wrote a tool call as text, so nothing ran]'
    if (resumed && role === 'resume') return '[DeepSeek Harness restarted while you were working]'
    if (resumed && role !== 'room') return `[Work${tag} from ${fromName} · DeepSeek Harness restarted while you were working on it]`
    if (resent && role === 'reply') return `[Work${tag} completed by ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (resent && role === 'ask_back') return `[Work${tag} · ${fromName} asks before continuing · DeepSeek Harness restarted before it could reach you · call answer_work or cancel_work]`
    if (resent && role === 'answer') return `[Work${tag} · ${fromName} answered your question · DeepSeek Harness restarted before it could reach you · continue and reply when done]`
    if (resent && role !== 'room') return `[Work${tag} from ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (role === 'reply') return `[Work${tag} completed by ${fromName} · closed${goesOn}; reply [PASS] if nothing needs to be told to the user]`
    if (role === 'ask_back') return `[Work${tag} · ${fromName} asks before continuing${goesOn} · call answer_work to unblock or cancel_work to stop]`
    if (role === 'answer') return `[Work${tag} · ${fromName} answered your question · continue and reply when done]`
    if (role === 'room') return `[Group chat "${roomName}" · ${label}]`
    if (role === 'group-note') return `[Group chat "${roomName}" · body @Name woke nobody · no reply needed]`
    if (role === 'report') return `[Group chat "${roomName}" · ${reportLabel}${goesOn}]`
    if (role === 'kickoff') return '[Bot team setup]'
    if (role === 'continue') return '[Retry after a failed turn]'
    if (role === 'update') return '[Your profile was updated — follow the latest version]'
    if (role === 'secret') return '[Secret card]'
    if (role === 'task') return `[Background task · ${label}]`
    if (role === 'task-followup') return `[Follow-up from your own chat · ${label}]`
    if (role === 'task-report') return `[Background task report · ${label}${goesOn}]`
    if (audience === 'user') return `[Message from ${fromName} · the user sees your reply here]`
    return `[Message from ${fromName}]`
  }

  const isBusyAgent = (agent, sessionId) => agent?.status === 'running' || rt.live?.get(sessionId)?.turn !== undefined
  const markLedgerDelivered = (ledger, overrideSessionId) => {
    if (ledger?.book === undefined) return Promise.resolve()
    rt.ledger.append(ledger.book, {
      event: 'delivered',
      id: ledger.id,
      sessionId: overrideSessionId ?? ledger.sessionId,
      time: Date.now(),
      ...(typeof ledger.failureRequestId === 'string' && ledger.failureRequestId !== '' ? { failureRequestId: ledger.failureRequestId } : {}),
      ...(typeof ledger.work === 'string' && ledger.work !== '' ? { work: ledger.work } : {}),
    })
    return rt.ledger.written(ledger.book).catch(() => {})
  }
  const addressedNotes = workNotes(rt, { markLedgerDelivered })
  rt.enqueueWorkNote = addressedNotes.enqueue
  rt.workNotesAtStep = addressedNotes.atStep
  rt.workNoteTaken = addressedNotes.taken
  rt.unreadWorkNotes = addressedNotes.unreadCount
  rt.clearWorkNotes = addressedNotes.clear

  async function deliverNote(target, sessionId, message, renderedText, { idemKey, fromId, role, exchangeId, coordWorkId, persistOnly } = {}) {
    let accepted = false
    try {
      if (typeof rt.dispatchNote === 'function') {
        const admission = await rt.dispatchNote(target, message, {
          idempotencyKey: idemKey, dedupKey: idemKey, sessionId, senderBotId: fromId, persistOnly,
          bodyPreview: renderedText.slice(0, 400), payload: { renderedText, role, exchangeId },
          ...(coordWorkId !== undefined ? { workId: coordWorkId } : {}),
        })
        if (admission?.archived === true) return 'archived'
        return admission === undefined || admission === true || admission?.delivered === true || admission?.queuedInDb === true
      }
      if (persistOnly) return false
      return await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
        await rt.ensureCapabilities?.(sessionId)
        const agent = await resolveAgent(sessionId)
        if (typeof agent.appendNote !== 'function') return false
        agent.appendNote(message, { idempotencyKey: idemKey })
        accepted = true
        await ctx.sessions.flush(agent.session)
        return true
      })
    } catch (error) {
      throw withAdmission(error, error?.delivered ?? accepted)
    }
  }

  async function restoreSilentNotes(saved, { persistOnly = false } = {}) {
    for (const [sessionId, entries] of Object.entries(saved ?? {})) {
      const switching = state.switching?.[sessionId]
      const owner = rt.taskOwners?.get(sessionId)
      const botId = owner?.botId ?? rt.selfOf?.(sessionId) ?? switching?.botId
      const bot = botId !== undefined ? rt.botOf(botId) : undefined
      if (!bot || joinedShadow(bot)) continue
      const roomId = rt.groupOwners?.get(sessionId)?.roomId ?? switching?.roomId
      const targetSessionId = roomId !== undefined
        ? rt.roomOf(roomId)?.sessions?.[botId]
        : (threadCurrentOfPart(bot, sessionId) ?? switching?.next ?? (rt.isBotSession?.(sessionId) ? sessionId : rt.chatOf(botId)))
      if (!targetSessionId || (owner && rt.taskOwners?.get(targetSessionId)?.taskId !== owner.taskId)) continue
      const target = targetSessionId === rt.chatOf(botId) ? "fg:" + botId : targetSessionId
      const failed = []
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.message === undefined) continue
        const { message, ledger } = entry
        const { idempotencyKey, exchangeId, senderSessionId: fromId, role } = message.source ?? {}
        try {
          const admitted = await deliverNote(target, targetSessionId, message, textOf(message.content), {
            idemKey: idempotencyKey ?? exchangeId ?? message.id, fromId, role, exchangeId, persistOnly,
          })
          if (admitted === true) await markLedgerDelivered(ledger, targetSessionId)
          else if (admitted !== 'archived') failed.push(entry)
        } catch (error) {
          failed.push(entry)
          rt.warn('ds-bot: could not restore silent note for %s: %s', sessionId, error)
        }
      }
      rt.noteSilent?.(sessionId, failed)
    }
  }

  // Roles recorded as team exchanges.
  const EXCHANGE_ROLES = new Set(['request', 'reply', 'stopped', 'ask_back', 'answer', 'cancelled', 'note'])
  const TASK_ROLES = new Set(['task', 'task-followup', 'task-report'])
  // Drawn as one line from its `kind: 'bot'` source (who handed back), never as text the user typed.
  const RESULT_ROLES = new Set(['results'])

  // What two Bots say to each other is in the book of the pair (ledger.js), whole, written
  // before the message goes out. A message is shown once a record says it was delivered.
  const pairBook = (a, b) => `pair-${[String(a), String(b)].sort().join('-')}`
  rt.ledger.importer('pair-', book => state.exchanges
    .filter(entry => entry.from !== undefined && entry.to !== undefined && pairBook(entry.from, entry.to) === book)
    .map(entry => ({ ...entry, delivered: true })))

  const pairCache = new Map()
  function pairRecords(a, b) {
    const book = pairBook(a, b)
    const records = rt.ledger.records(book)
    let cache = pairCache.get(book)
    if (cache === undefined || cache.ref !== records || cache.count > records.length) {
      cache = {
        ref: records,
        peers: [String(a), String(b)],
        count: 0,
        written: new Map(),
        shown: new Map(),
        marks: [],
        replies: new Map(),
        failures: new Map(),
      }
      pairCache.set(book, cache)
    }
    const indexShown = (record) => {
      cache.shown.set(record.id, record)
      if (record.role === 'reply' && typeof record.replyTo === 'string' && record.replyTo !== '') {
        cache.replies.set(`${record.from}\u0000${record.to}\u0000${record.replyTo}`, record)
        // A request whose answer came back was delivered, whether or not its own mark was kept: a
        // dispatch to a node leaves no Session on this machine to mark, so older books hold such
        // requests written but never marked.
        if (cache.written.has(record.replyTo) && !cache.shown.has(record.replyTo)) cache.shown.set(record.replyTo, cache.written.get(record.replyTo))
      }
    }
    for (let i = cache.count; i < records.length; i += 1) {
      const record = records[i]
      if (record.event === 'delivered') {
        const message = cache.written.get(record.id)
        if (message !== undefined) indexShown(message)
        cache.marks.push(record)
        if (typeof record.failureRequestId === 'string' && record.failureRequestId !== '') {
          let list = cache.failures.get(record.failureRequestId)
          if (list === undefined) { list = []; cache.failures.set(record.failureRequestId, list) }
          list.push(record)
        }
      } else if (record.event === undefined) {
        cache.written.set(record.id, record)
        if (record.delivered === true) indexShown(record)
      }
    }
    cache.count = records.length
    return cache
  }
  // In the order they were sent; messages of the same millisecond keep the order they were written to the book.
  const pairMessages = (a, b) => {
    const { shown, written } = pairRecords(a, b)
    const at = new Map([...written.keys()].map((id, index) => [id, index]))
    return [...shown.values()].sort((x, y) => ((x.time ?? 0) - (y.time ?? 0)) || ((at.get(x.id) ?? 0) - (at.get(y.id) ?? 0)))
  }

  // A message between two Bots of other machines that this hub carried (bot/assign relay): kept in their
  // pair's book here too, so the hub's exchange view shows node-to-node conversations.
  rt.recordPairMessage = async ({ from, to, id, role, text, replyTo, outcome }) => {
    if (typeof id !== 'string' || id === '' || rt.botOf(from) === undefined || rt.botOf(to) === undefined) return
    const book = pairBook(from, to)
    if (rt.ledger.records(book).some(record => record.event === undefined && record.id === id)) return
    rt.ledger.append(book, { id, from, to, role, text, time: Date.now(), ...(replyTo ? { replyTo } : {}),
      ...(role === 'reply' && (outcome === 'failed' || outcome === 'stopped') ? { outcome } : {}) })
    await rt.ledger.written(book).catch(() => {})
  }

  // A message that left for another machine (bot/assign) is shown in the pair's view once that machine
  // has it: the ack marks it delivered, as a Session marks a local one.
  rt.markPairDelivered = async (a, b, id) => {
    if (typeof id !== 'string' || id === '') return
    const book = pairBook(a, b)
    if (rt.ledger.records(book).some(record => record.event === 'delivered' && record.id === id)) return
    rt.ledger.append(book, { event: 'delivered', id, time: Date.now() })
    await rt.ledger.written(book).catch(() => {})
  }

  function dropBotLedgers(botId) {
    if (typeof botId !== 'string' || botId === '') return
    const booksToDrop = new Set()
    for (const otherId of Object.keys(state.bots ?? {})) {
      if (otherId !== botId) booksToDrop.add(pairBook(botId, otherId))
    }
    for (const [book, cache] of pairCache.entries()) {
      if (cache.peers?.includes(botId)) booksToDrop.add(book)
    }
    for (const book of booksToDrop) {
      pairCache.delete(book)
      rt.ledger.drop(book)
    }
    if (Array.isArray(state.exchanges) && state.exchanges.length > 0) {
      state.exchanges = state.exchanges.filter(entry => entry?.from !== botId && entry?.to !== botId)
    }
  }

  async function migrateLegacyExchanges() {
    if (rt.readOnly?.() !== undefined || !Array.isArray(state.exchanges) || state.exchanges.length === 0) return false
    const snapshot = state.exchanges.slice()
    const byBook = new Map()
    const migratedRefs = new Set()
    for (const entry of snapshot) {
      if (!entry || typeof entry !== 'object') {
        migratedRefs.add(entry)
        continue
      }
      const from = typeof entry.from === 'string' && entry.from !== '' ? entry.from : undefined
      const to = typeof entry.to === 'string' && entry.to !== '' ? entry.to : undefined
      if (from === undefined || to === undefined || rt.botOf(from) === undefined || rt.botOf(to) === undefined) {
        migratedRefs.add(entry)
        continue
      }
      const book = pairBook(from, to)
      let bucket = byBook.get(book)
      if (bucket === undefined) {
        bucket = []
        byBook.set(book, bucket)
      }
      bucket.push(entry)
    }
    for (const [book, entries] of byBook.entries()) {
      const ok = await rt.ledger.mergeRecords(book, entries.map(entry => ({ ...entry, delivered: true })))
      if (ok) {
        for (const entry of entries) migratedRefs.add(entry)
      }
    }
    if (migratedRefs.size === 0) return false
    const before = state.exchanges.length
    state.exchanges = state.exchanges.filter(entry => !migratedRefs.has(entry))
    return state.exchanges.length !== before
  }

  function deliveredReplyOf(fromId, toId, replyTo) {
    if (typeof fromId !== 'string' || fromId === '' || typeof replyTo !== 'string' || replyTo === '') return undefined
    if (typeof toId === 'string' && toId !== '') {
      if (rt.botOf(fromId) !== undefined && rt.botOf(toId) !== undefined) {
        const found = pairRecords(fromId, toId).replies.get(`${fromId}\u0000${toId}\u0000${replyTo}`)
        if (found !== undefined) return found
      }
      return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.to === toId && entry.role === 'reply' && entry.replyTo === replyTo)
    }
    if (rt.botOf(fromId) !== undefined) {
      for (const otherId of Object.keys(state.bots ?? {})) {
        if (otherId === fromId) continue
        const found = pairRecords(fromId, otherId).replies.get(`${fromId}\u0000${otherId}\u0000${replyTo}`)
        if (found !== undefined) return found
      }
    }
    return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.role === 'reply' && entry.replyTo === replyTo)
  }

  const wasReplyDelivered = (fromId, toId, replyTo) => deliveredReplyOf(fromId, toId, replyTo) !== undefined

  // A reply that was WRITTEN but never confirmed delivered. Restart recovery must treat
  // its delegation as real work in flight: the bytes exist in the ledger and only the
  // delivery mark is missing, so the reply still goes out through the late-answer path.
  // `state.exchanges` entries count as delivered the moment they migrate or land there.
  function undeliveredReplyOf(fromId, toId, replyTo) {
    if (typeof fromId !== 'string' || fromId === '' || typeof replyTo !== 'string' || replyTo === '') return undefined
    const undeliveredIn = (a, b) => {
      const { written, shown } = pairRecords(a, b)
      for (const record of written.values()) {
        if (record.from !== a || record.role !== 'reply' || record.replyTo !== replyTo) continue
        if (shown.has(record.id)) continue
        return record
      }
      return undefined
    }
    if (typeof toId === 'string' && toId !== '' && rt.botOf(fromId) !== undefined && rt.botOf(toId) !== undefined) {
      return undeliveredIn(fromId, toId)
    }
    if (rt.botOf(fromId) !== undefined) {
      for (const otherId of Object.keys(state.bots ?? {})) {
        if (otherId === fromId) continue
        const found = undeliveredIn(fromId, otherId)
        if (found !== undefined) return found
      }
    }
    return undefined
  }

  // Confirms an already-written ledger reply as delivered WITHOUT re-sending it: restart
  // recovery replays an undelivered reply by settling the delegation through coordDb
  // (atomic, wakes the caller's inbox), so the ledger only needs its `delivered` mark for
  // bookkeeping consistency — otherwise every later boot would replay the same reply again
  // and `deliveredReplyOf`/`undeliveredReplyOf` would disagree with reality forever.
  async function markReplyDelivered(fromId, toId, replyTo, { sessionId } = {}) {
    const record = undeliveredReplyOf(fromId, toId, replyTo)
    if (record === undefined) return false
    const book = pairBook(record.from, record.to)
    rt.ledger.append(book, {
      event: 'delivered',
      id: record.id,
      sessionId: sessionId ?? record.sessionId,
      time: Date.now(),
    })
    await rt.ledger.written(book).catch(() => {})
    return true
  }

  function deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork) {
    if (typeof fromId !== 'string' || typeof toId !== 'string' || typeof requestId !== 'string' || requestId === '') return []
    if (rt.botOf(fromId) === undefined || rt.botOf(toId) === undefined) return []
    const wantedWork = typeof parentWork === 'string' && parentWork !== '' ? parentWork : undefined
    const { written, failures } = pairRecords(fromId, toId)
    const marks = failures.get(requestId)
    if (marks === undefined) return []
    const matches = []
    for (const mark of marks) {
      const markWork = typeof mark.work === 'string' && mark.work !== '' ? mark.work : undefined
      if (markWork !== wantedWork) continue
      const message = written.get(mark.id)
      if (message?.from === fromId && message?.to === toId && sameConversation(state, toId, mark.sessionId, targetSessionId)) {
        matches.push({ id: mark.id, replyTo: message.replyTo, work: markWork, sessionId: mark.sessionId })
      }
    }
    return matches
  }

  const wasFailureRequestDelivered = (fromId, toId, requestId, targetSessionId, parentWork) =>
    deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork).length > 0

  // `sessionId` defaults to the recipient's own chat; group turns name its group Session.
  // `deferred`: a request the Bot already read mid-turn, handed back to answer in a
  // turn of its own; its exchange was recorded when it first arrived. `resumed` and
  // `retried` carry on a turn that a restart cut off or that wrote its tool call as
  // text (resume.js, turns.js); their exchange is recorded already too. `resent` is
  // a message a shutdown cancelled; its first send may not have been recorded.
  // `askedBy` is the member whose @mention called a group turn (groups.js).
  // `fromRoomId`: the group whose Session the sender wrote from; the reply goes back
  // to that Session (turns.js). `images` and `files` go along as image and file blocks,
  // which DSH projects for the recipient's model and tools. `length`: the whole message's
  // length when it went as a file (attachLong). `work`: the work (handoffs.js) a
  // result that came back goes on with. `merged`: a request that takes in an earlier
  // one its recipient had not read, under that one's exchange. `fromPart`: the Session
  // of the sending Bot, which a reply comes back to when that is a background part.
  async function deliver(args) {
    const toId = args?.toId
    const exchangeId = args?.exchangeId
    if (typeof toId !== 'string' || typeof exchangeId !== 'string' || exchangeId === '') {
      return deliverOnce(args)
    }
    const key = `${toId}\u0000${exchangeId}`
    const pending = activeDeliveries.get(key)
    if (pending !== undefined) return pending

    const delivery = deliverOnce(args)
    activeDeliveries.set(key, delivery)
    try {
      return await delivery
    } finally {
      if (activeDeliveries.get(key) === delivery) activeDeliveries.delete(key)
    }
  }

  const ownerBotOfTaskOrApiAddress = (canonicalAddress, parsed) => {
    if (parsed.kind === 'task' && state?.bots && typeof state.bots === 'object') {
      const stripped = parsed.taskId.startsWith('task:') ? parsed.taskId.slice('task:'.length) : parsed.taskId
      for (const bot of Object.values(state.bots)) {
        if (!bot || typeof bot !== 'object') continue
        const matched = (bot.tasks ?? []).some(item =>
          item?.id === parsed.taskId || item?.id === stripped || item?.workId === parsed.taskId || item?.workId === stripped)
        if (matched && typeof bot.id === 'string' && bot.id !== '') return bot.id
      }
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (coordDb && !coordDb.isClosed?.()) {
      const work = parsed.kind === 'api'
        ? (coordDb.getWorkByApiRunId?.(parsed.apiRunId) ?? coordDb.getWorkByLogicalAddress?.(canonicalAddress))
        : (coordDb.getWorkByLogicalAddress?.(canonicalAddress)
          ?? coordDb.getWork?.(parsed.taskId)
          ?? coordDb.getWork?.(canonicalAddress))
      if (typeof work?.botId === 'string' && work.botId !== '') return work.botId
    }
    return undefined
  }

  const resolveExplicitLogicalAddress = (address, toId) => {
    const isFgAlias = address.startsWith('fg:') && address.length > 3
    const canonicalAddress = isFgAlias ? `foreground:${address.slice(3)}` : address
    const parsed = parseLogicalAddress(canonicalAddress)
    if (parsed === undefined) return undefined
    // Cross-Bot ownership guard: any logical address naming or owned by a different Bot
    // MUST fail closed instead of delivering into Bot A's session while accounting under Bot B.
    if (parsed.botId !== undefined && parsed.botId !== toId) return undefined
    if (parsed.kind === 'task' || parsed.kind === 'api') {
      const ownerBotId = ownerBotOfTaskOrApiAddress(canonicalAddress, parsed)
      if (ownerBotId !== undefined && ownerBotId !== toId) return undefined
    }

    const resolved = rt.resolveLogicalSession?.(address)
      ?? (isFgAlias ? rt.resolveLogicalSession?.(canonicalAddress) : undefined)
    if (typeof resolved === 'string' && resolved !== '') return resolved

    // Minimal-mock fallback only when `rt.resolveLogicalSession` is absent AND the address
    // explicitly targets `toId`'s own foreground chat. Non-foreground addresses (`room:*`,
    // `task:*`, `api:*`, etc.) NEVER fall back to `rt.chatOf(toId)`.
    if (typeof rt.resolveLogicalSession !== 'function' && parsed.kind === 'foreground' && parsed.botId === toId && rt.botOf(toId) !== undefined) {
      const chatId = rt.chatOf(toId)
      return typeof chatId === 'string' && chatId !== '' ? chatId : undefined
    }
    return undefined
  }

  async function deliverOnce(args) {
    const {
    fromId,
    fromName: senderName,
    pairFrom,
    toId,
    sessionId,
    logicalAddress,
    address,
    text,
    role,
    replyTo,
    roomId,
    audience,
    note,
    exchangeId = randomUUID(),
    transferId,
    idempotencyKey,
    untilSent = false,
    requireDurable = false,
    steer = false,
    interject = false,
    wake = true,
    deferred = false,
    resumed = false,
    retried = false,
    resent = false,
    merged = false,
    abandoned = false,
    abandonedReason,
    recordExchange = true,
    askedBy,
    resultRef,
    follows,
    batchKey,
    resumedUpstream = false,
    userOriginated = false,
    fromRoomId,
    fromPart,
    images = [],
    files = [],
    length,
    displayLength,
    work,
    workRef,
    askWork,
    taskId,
    imOrigin,
    failureRequestId,
    coordWorkId,
    coordThroughSeq,
    coordExactSeq,
    joinedTurn = false,
    joinedAsync = false,
    wait = false,
    stopped = false,
    results,
    resultFrom,
    workArtifacts,
    stillWanted,
    coordClaimToken,
    coordDeliveryKey,
    ledgerDispatchSeqs,
    roomMessageIdentities,
    shouldEnqueue,
    } = args
    const from = rt.botOf(fromId)
    const to = rt.botOf(toId)
    if (to === undefined) throw Object.assign(new Error(`Unknown Bot ${toId}`), { delivered: false })
    const resolvedWorkRef = workRef ?? rt.workRefOf?.(role === 'reply' ? replyTo : askWork ?? work ?? exchangeId)
    // Joined members have no local model turn to settle the group's waiter.
    // Route their result through the same collection/late-reply path as local members.
    if (role === 'reply' && roomId && joinedShadow(from) && rt.roomOf?.(roomId)) {
      const waiter = rt.roomWaiters?.get(replyTo)
      if (waiter) waiter.resolve(text)
      else await rt.lateRoomReply?.(rt.roomOf(roomId).sessions?.[fromId], { role: 'room', roomId, exchangeId: replyTo }, text)
      return exchangeId
    }
    // On disk before it goes out: a message the book could not keep is not sent, so none is
    // delivered with no record of it. A resend keeps the record it has; only a merged request
    // replaces it with its added text. A joined turn leaves this machine before it reaches a
    // Session, so it is booked here too (below) — a restart after the send still owes it.
    // `pairFrom`: the Bot whose pair book a message the user sends on its behalf belongs to.
    const bookPeer = fromId !== undefined && from !== undefined
      ? fromId
      : (pairFrom !== undefined && rt.botOf(pairFrom) !== undefined ? pairFrom : undefined)
    const book = bookPeer !== undefined && recordExchange && EXCHANGE_ROLES.has(role) && !deferred && !resumed && !retried ? pairBook(bookPeer, toId) : undefined
    const writeBook = async () => {
      if (book === undefined) return
      if (!merged && pairRecords(bookPeer, toId).written.has(exchangeId)) return
      rt.ledger.append(book, { id: exchangeId, from: fromId ?? 'user', to: toId, role, text, time: Date.now(), ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}), ...(follows ? { follows } : {}), ...(length !== undefined ? { length, files, ...(Number.isFinite(displayLength) ? { displayLength } : {}) } : {}), ...(replyTo ? { replyTo } : {}), ...(audience === 'user' ? { audience } : {}), ...(roomId ? { roomId } : {}) })
      await rt.ledger.written(book)
    }
    // A joined shadow is visible in the sidebar. Step 2 sends the turn to that
    // remote Bot. If the handler is not installed, keep the step-1 refusal and
    // do not fall through to a local session or handleRemoteTurn.
    const refused = refuseJoinedDispatch(to)
    // Work for a Bot of another machine leaves as `work/handoff` (bot-link.js, work model W3), never from here; what
    // still reaches a joined shadow here is a group round, a page turn, or a message the user is meant to read.
    if (refused) {
      if (!ANSWER_ROLES.has(role) && classify(role) !== 'control' && typeof rt.handleJoinedTurn === 'function') {
        await writeBook()
        // joinedAsync remains accepted for older callers; only wait:true opts out of deferral.
        const outcome = await rt.handleJoinedTurn({ fromId, toId, text, role, exchangeId, replyTo, work, ...(roomId ? { roomId, roomName: rt.roomOf?.(roomId)?.name } : {}), defer: wait !== true, ...(joinedAsync ? { joinedAsync: true } : {}), ...(stopped === true ? { stopped: true } : {}) })
        // The node has the request (an offline node or a refused dispatch answers `{ ok: false }` and
        // stays unmarked). The pair's view shows a message once it is marked: with no Session here to
        // take it up, this is the only place the request can be.
        if (book !== undefined && !(outcome !== null && typeof outcome === 'object' && outcome.ok === false)) {
          rt.ledger.append(book, { event: 'delivered', id: exchangeId, sessionId: sessionId ?? rt.chatOf(toId), time: Date.now(), ...(typeof work === 'string' && work !== '' ? { work } : {}) })
          await rt.ledger.written(book).catch(() => {})
        }
        return outcome
      }
      return refused
    }
    // A peer row is another machine's Bot: nothing reaches it from here (work goes over bot-link.js), and it never
    // falls through to a local Session.
    if (to.origin === 'peer') return { ok: false, error: 'E_PEER_READONLY' }
    // Worker Bot routing: dispatch to the remote hub instead of a local Session turn.
    // Phase 1: remote-worker dispatch path is legacy; joined (origin:'joined') uses handleJoinedTurn.
    // Answers and lifecycle controls keep the local delivery path.
    if (to.type === 'remote-worker' && to.origin !== 'joined'
      && rt.handleRemoteTurn !== undefined
      && !ANSWER_ROLES.has(role) && classify(role) !== 'control') {
      return rt.handleRemoteTurn({ fromId, toId, text, role, exchangeId, replyTo, work })
    }
    const explicitSessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
    const explicitLogicalAddress = typeof logicalAddress === 'string' ? logicalAddress.trim() : undefined
    let targetSessionId
    let effectiveLogicalAddress = explicitLogicalAddress
    if (address) {
      targetSessionId = addressedSession(rt, toId, address) ?? (['reply', 'report'].includes(role) ? rt.chatOf(toId) : undefined)
    } else if (explicitSessionId !== undefined) {
      targetSessionId = explicitSessionId
    } else if (logicalAddress !== undefined || role === 'room') {
      if (logicalAddress === undefined) effectiveLogicalAddress = roomMemberAddress(roomId, toId)
      targetSessionId = effectiveLogicalAddress && resolveExplicitLogicalAddress(effectiveLogicalAddress, toId)
      if (!targetSessionId) {
        rt.warn?.('ds-bot: refusing delivery %s to %s (%s): logical address %s has no live session',
          exchangeId, toId, role ?? 'message', effectiveLogicalAddress || '<missing or invalid>')
      }
    } else {
      targetSessionId = rt.chatOf(toId)
    }
    if (!targetSessionId) {
      throw Object.assign(new Error('The delivery recipient is no longer active'), { code: 'bot/unresolved-return', delivered: false })
    }
    const fromName = senderName ?? from?.name ?? 'You'
    const room = rt.roomOf(roomId)
    const asker = work === undefined ? undefined : rt.botOf(rt.resolveWork?.(work)?.work?.from ?? state.works?.[work]?.from)?.name
    const moreResultsPending = role === 'results' && state.works?.[work]?.progressiveReports === true
      && state.works[work].open.some(id => !results?.includes(id))
    const idemKey = idempotencyKey ?? exchangeId
    const resolvedTransferId = transferId ?? (wake === false ? undefined : randomUUID())
    const validLedgerDispatchSeqs = Array.isArray(ledgerDispatchSeqs)
      ? ledgerDispatchSeqs.filter(Number.isInteger)
      : []
    const validRoomMessageIdentities = Array.isArray(roomMessageIdentities)
      ? [...new Set(roomMessageIdentities.filter(key => typeof key === 'string' && key.trim() !== '').map(key => key.trim()))]
      : []
    // Session events reject undefined members, so optional fields are omitted.
    const canJoin = () => {
      const active = rt.live?.get(targetSessionId)
      return interject && steer && role === 'request' && address?.foreground === true && !deferred && !roomId
        && audience !== 'user' && active?.turn !== undefined && active.userInput === true
        && !rt.captureImOrigin?.(targetSessionId) && !rt.hasApiChatTurn?.(targetSessionId)
        && targetSessionId === rt.chatOf(toId)
    }
    const inline = canJoin()
    const source = {
      ...(interject && role === 'request' && address?.foreground === true && !roomId ? { interject: true } : {}),
      kind: SOURCE_KIND,
      form: 'relay',
      role,
      exchangeId,
      ...(role === 'request' && (address?.foreground === true || state.works?.[exchangeId]?.link?.foreground === true) ? { foregroundWork: true } : {}),
      ...(resolvedTransferId ? { transferId: resolvedTransferId } : {}),
      idempotencyKey: idemKey,
      senderName: fromName,
      ...(wake === false ? { silent: true } : {}),
      ...(work ? { work } : {}),
      ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
      ...(askWork ? { askWork } : {}),
      ...(taskId ? { taskId } : {}),
      ...(imOrigin ? { imOrigin } : {}),
      ...(fromId ? { senderSessionId: fromId } : {}),
      ...(fromPart ? { senderPart: fromPart } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(roomId ? { roomId } : {}),
      ...(audience === 'user' ? { audience } : {}),
      ...(deferred ? { deferred: true } : {}),
      ...(resumed ? { resumed: true } : {}),
      ...(retried ? { retried: true } : {}),
      ...(askedBy ? { askedBy } : {}),
      ...(resultRef ? { resultRef } : {}),
      ...(follows ? { follows } : {}),
      ...(batchKey ? { batchKey } : {}),
      ...(resumedUpstream ? { resumedUpstream: true } : {}),
      ...(userOriginated ? { userOriginated: true } : {}),
      ...(fromRoomId ? { senderRoomId: fromRoomId } : {}),
      ...(joinedTurn ? { joinedTurn: true } : {}),
      ...(abandoned ? { abandoned: true } : {}),
      ...(Array.isArray(results) && results.length > 0 ? { results } : {}),
      ...(Array.isArray(resultFrom) && resultFrom.length > 0 ? { resultFrom } : {}),
      ...(role === 'results' && note ? { note } : {}),
      ...(role === 'results' && workArtifacts?.length ? { workArtifacts } : {}),
      ...(coordWorkId ? { coordWorkId } : {}),
      ...(Number.isInteger(coordThroughSeq) ? { coordThroughSeq } : {}),
      ...(Number.isInteger(coordExactSeq) ? { coordExactSeq } : {}),
      ...(typeof coordClaimToken === 'string' && coordClaimToken !== '' ? { coordClaimToken } : {}),
      ...(typeof coordDeliveryKey === 'string' && coordDeliveryKey !== '' ? { coordDeliveryKey } : {}),
      ...(validLedgerDispatchSeqs.length > 0 ? { ledgerDispatchSeqs: validLedgerDispatchSeqs } : {}),
      ...(validRoomMessageIdentities.length > 0 ? { roomMessageIdentities: validRoomMessageIdentities } : {}),
    }
    try {
      await writeBook()
    } catch (error) {
      throw withAdmission(error, false)
    }
    const returningFiles = role === 'request' && state.works?.[exchangeId]?.link?.returnFiles === true
    const foregroundRequest = role === 'request' && !deferred && !roomId && address?.foreground === true
    const mainRequest = foregroundRequest && audience !== 'user'
    const wanted = () => stillWanted?.() !== false && (!mainRequest || (
      rt.isStoppedWork?.(exchangeId) !== true && rt.closedWorkOf?.(exchangeId)?.status !== 'cancelled'
    ))
    const fileHint = returningFiles ? WORK_FILE_HINT : ''
    const hint = source.interject === true ? `If reading this during another turn, reply separately with message_bot(to=${JSON.stringify(fromName)}, reply_to_exchange=${JSON.stringify(exchangeId)}, message=your answer). Do not include unrelated conversation.\n` : ''
    const renderedText = `${hint}${headerFor(role, fromName, room?.name, audience, note, deferred, { resumed, retried, resent, abandoned, abandonedReason, asker, workRef: resolvedWorkRef, moreResultsPending })}\n${text}${fileHint}`
    const message = createUserMessage({
      content: [
        { type: 'text', text: renderedText },
        ...images.map(attachment => ({ type: 'image', attachment })),
        ...files.map(attachment => ({ type: 'file', attachment })),
      ],
      source,
    })
    const ledgerMeta = book !== undefined
      ? {
          book,
          id: exchangeId,
          sessionId: targetSessionId,
          ...(typeof failureRequestId === 'string' && failureRequestId !== '' ? { failureRequestId } : {}),
          ...(typeof work === 'string' && work !== '' ? { work } : {}),
        }
      : undefined
    const markDelivered = () => markLedgerDelivered(ledgerMeta, targetSessionId)
    if (wake === false) {
      const noteTarget = effectiveLogicalAddress || (targetSessionId === rt.chatOf(toId) ? 'fg:' + toId : targetSessionId)
      const admitted = await deliverNote(noteTarget, targetSessionId, message, renderedText, { idemKey, fromId, role, exchangeId, coordWorkId })
      if (admitted === 'archived') return exchangeId
      if (!admitted) {
        throw Object.assign(new Error('The silent notice could not be added to the inbox'), { code: 'bot/note-not-admitted', delivered: false })
      }
      await markDelivered()
      return exchangeId
    }
    const withLease = fn => rt.withSessionLease === undefined ? fn() : rt.withSessionLease(targetSessionId, fn)
    if (requireDurable) {
      if (!wanted()) return exchangeId
      const generation = rt.coordination?.upsertDelivery?.(targetSessionId, { ...args, exchangeId })
      if (!(generation > 0)) {
        throw Object.assign(new Error('The delivery could not be recorded'), { code: 'bot/delivery-not-recorded', delivered: false })
      }
    }
    const clearDurableDelivery = () => {
      if (requireDurable) rt.coordination.removeDelivery(exchangeId)
    }
    const getReadyAgent = async () => {
      try {
        await rt.ensureCapabilities?.(targetSessionId)
        return await resolveAgent(targetSessionId)
      } catch (error) {
        throw withAdmission(error, false)
      }
    }
    const agent = await withLease(getReadyAgent)
    const admitWhileBusy = mainRequest && steer && isBusyAgent(agent, targetSessionId)
    // A message between Bots is an event line ("Reply from X", opened for the whole text), as it is
    // between Bots on one machine: it keeps `kind: 'bot'`, so it is not drawn as something the
    // user typed. Other visible roles (group, report, task) are still written as user text.
    // Background task roles (DS Bot 0.3.10) are drawn by the task bar from their `kind: 'bot'` source, not as text the user typed.
    // Not while the Session has no system head yet: DSH writes it inside the Session's first turn and needs it first on the
    // timeline, so a message written ahead of it leaves a Session that cannot be opened again. Such a message goes in
    // with the first turn instead.
    const visible = shouldEnqueue === undefined && classify(role) === 'visible' && !EXCHANGE_ROLES.has(role) && !TASK_ROLES.has(role) && !RESULT_ROLES.has(role) && typeof agent.session?.append === 'function'
      && hasSystemHead(agent.session)
    if (visible) {
      // The chat projector renders user sources verbatim; relay sources show only an
      // exchange link. Keep the relay metadata on the wake that owns the next turn.
      await withLease(async () => {
        agent.session.append('user/message', { ...message, source: { ...source, kind: 'user' } }, { surfaceOp: 'append' })
        await ctx.sessions.flush(agent.session)
      })
    }
    // A teammate's answer never steers into a running turn (work model, docs/plans/2026-11-24-work-model.md):
    // it waits for that conversation to be idle, behind the serial gate below.
    const send = () => withLease(async () => {
      const currentAgent = visible ? agent : await getReadyAgent()
      if (visible) {
        // The content is already in model history. An empty, deferred relay wakes the
        // agent without rendering or admitting that content a second time. Never wait
        // for the sender's active turn here: it may itself be awaiting this delivery.
        const wake = createUserMessage({ content: [], source: { ...source, deferred: true } })
        const previous = visibleTurns.get(agent) ?? Promise.resolve()
        const pending = previous.catch(() => {}).then(() => withLease(async () => {
          const wakeAgent = await getReadyAgent()
          await wakeAgent.whenIdle()
          if (disposed) return
          wakeAgent.followup(wake, { idempotencyKey: idemKey })
          await wakeAgent.whenIdle()
          await ctx.sessions.flush(wakeAgent.session)
        }))
        visibleTurns.set(agent, pending)
        void pending.catch(error => rt.warn('ds-bot: visible delivery turn failed: %s', error)).finally(() => {
          if (visibleTurns.get(agent) === pending) visibleTurns.delete(agent)
        })
      } else {
        if (shouldEnqueue?.(currentAgent) === false) return
        try {
          // Bot relays do not trigger the user-only interruption path.
          const task = role === 'request' && steer ? rt.taskBySession?.(targetSessionId)?.task : undefined
          const samePair = task?.origin === 'bot-work' && task.workFor?.botId === fromId && task.workFor?.part === rt.partKeyOf?.(fromPart)
          if (inline && canJoin() && typeof currentAgent.steer === 'function') currentAgent.steer(message, { idempotencyKey: idemKey })
          else if (steer && !mainRequest && (role !== 'request' || samePair || !isBusyAgent(currentAgent, targetSessionId))) currentAgent.steer(message, { idempotencyKey: idemKey })
          else currentAgent.followup(message, { idempotencyKey: idemKey })
        } catch (error) {
          throw withAdmission(error, error?.delivered ?? false)
        }
        rt.notePendingDelivery?.(targetSessionId, { exchangeId, transferId: resolvedTransferId, role, work, askWork, replyTo, ...(taskId ? { taskId } : {}) })
      }
      try {
        await ctx.sessions.flush(currentAgent.session)
        if (book !== undefined) await markDelivered()
        clearDurableDelivery()
      } catch (error) {
        // Admission happened; whether it was flushed is for recovery to verify.
        throw withAdmission(error, true)
      }
    })
    // Admit a busy Main's assignment directly into the next-turn inbox. If the body
    // reaches the active model step it can execute before the dedicated work turn.
    if (admitWhileBusy || (steer && !mainRequest)) {
      if (!wanted()) {
        clearDurableDelivery()
        return exchangeId
      }
      await send()
      return exchangeId
    }
    // Visible input is already on the timeline; the serial gate orders its wake
    // behind the Bot's current turn (thread-model §4.5).
    const run = async () => {
      if (!wanted()) {
        clearDurableDelivery()
        return
      }
      await send()
    }
    if (typeof rt.sendThreadTurn === 'function') {
      // The same message waiting for this Bot already (sent again before the first went out) is not queued twice.
      const key = `${toId}\u0000${exchangeId}`
      const pending = queuedDeliveries.get(key)
      if (pending !== undefined) {
        if (untilSent) await pending
        return exchangeId
      }
      // The Session decides the Bot; a group's own Session has no Bot and stays ungated.
      const full = rt.bySessionIdFull?.(targetSessionId)
      const bot = full === undefined ? (targetSessionId === rt.chatOf(toId) ? to : undefined) : undefined
      const threadId = full?.threadId ?? (bot === undefined ? undefined : rt.mainThreadOf?.(bot.id)?.id)
      // With `untilSent`, a delivery that waits for its turn resolves once it went out, and fails if it could not:
      // the caller can send it again (what comes back for a work must not be lost in the queue).
      const { promise: sent, resolve, reject } = Promise.withResolvers()
      queuedDeliveries.set(key, sent)
      void sent.catch(() => {})
      const clearQueued = () => {
        if (queuedDeliveries.get(key) === sent) queuedDeliveries.delete(key)
      }
      let outcome
      try {
        outcome = await rt.sendThreadTurn({
          botId: full?.botId ?? bot?.id, threadId, sessionId: targetSessionId, kind: 'dispatch', preview: text,
          ...(foregroundRequest && !steer ? { waitForActiveTurn: () => isBusyAgent(agent, targetSessionId) } : {}),
          onCancel: () => {
            clearQueued()
            clearDurableDelivery()
            reject(Object.assign(new Error('the delivery was withdrawn before it went out'), { delivered: false }))
          },
          run: async () => {
            try { await run(); resolve() } catch (error) { reject(error); throw error } finally { clearQueued() }
          },
        })
      } catch (error) {
        reject(error)
        throw error
      } finally {
        if (outcome?.queued !== true) clearQueued()
      }
      if (untilSent && outcome?.queued === true) await sent
    } else {
      await run()
    }
    return exchangeId
  }

  async function exchangeText(entry) {
    if (entry.ledger === true && entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: headOf(entry.text, TEXT_SHOW_MAX), whole: false }
    if (entry.ledger === true) return { text: headOf(entry.text, TEXT_SHOW_MAX), whole: entry.text.length <= TEXT_SHOW_MAX }
    if (entry.length === undefined) return { text: entry.text, whole: true }
    if (entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: entry.text, whole: false }
    try {
      for await (const event of rt.eventsBackwards(entry.sessionId ?? rt.chatOf(entry.to), AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        if (event.type !== 'user/message' || event.data?.source?.exchangeId !== entry.id) continue
        const delivered = textOf(event.data.content)
        const text = delivered.slice(delivered.indexOf('\n') + 1)
        return { text: headOf(text, TEXT_SHOW_MAX), whole: text.length <= TEXT_SHOW_MAX }
      }
    } catch (error) {
      rt.warn('ds-bot: message %s not read back: %s', entry.id, error)
    }
    return { text: entry.text, whole: false }
  }

  async function attachLong(text, name) {
    if (text.length <= MESSAGE_INLINE_MAX) return { text, files: [] }
    try {
      const file = await ctx.get?.('attachments')?.saveFile({ data: new TextEncoder().encode(text), name })
      if (file === undefined) return undefined
      const wide = text.split('\n').some(line => line.length > READ_LINE_MAX)
      const note = `[A long message: ${text.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.${wide ? ` Some lines are longer than the ${READ_LINE_MAX} characters the read tool shows of a line; read those with a shell command.` : ''}]`
      return { text: `${note}\n${headOf(text, LONG_HEAD)}…`, files: [file], length: text.length, displayLength: visibleCharCount(text, { markdown: true }) }
    } catch (error) {
      rt.warn('ds-bot: long message not stored as a file: %s', error)
      return undefined
    }
  }

  async function fileText(file, maxLength = TEXT_SHOW_MAX, mask) {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const decoder = new TextDecoder()
    let text = ''
    try {
      for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        text += decoder.decode(chunk, { stream: true })
        if (text.length > maxLength) {
          const prefix = headOf(text, maxLength)
          const end = mask?.pendingAt?.(prefix) ?? prefix.length
          return { text: mask === undefined ? prefix : mask(prefix.slice(0, end)), whole: false }
        }
      }
    } catch (error) {
      rt.warn('ds-bot: file %s not read: %s', file?.name, error)
      return undefined
    }
    text += decoder.decode()
    text = mask?.(text) ?? text
    return { text: headOf(text, maxLength), whole: text.length <= maxLength }
  }

  async function projectRoomOverflow(file, maxBytes = Infinity) {
    await rt.loadSecrets()
    const withheld = { name: 'Post.txt', bytes: Buffer.from('[hidden until vault unlocks]'), withheld: true }
    if (rt.groupVaultUnavailable()) return withheld
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const chunks = []
    let size = 0
    for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
      size += chunk.length
      if (size > maxBytes) return undefined
      chunks.push(Buffer.from(chunk))
    }
    if (rt.groupVaultUnavailable()) return withheld
    const mask = rt.roomFileTextMask()
    const raw = Buffer.concat(chunks)
    const original = raw.toString('utf8')
    const text = mask(original)
    const name = mask(file.name ?? 'Post.txt')
    const changed = text !== original || name !== file.name
    return { name, bytes: changed ? Buffer.from(text) : raw, changed }
  }


  // ── Worker Bot reply helpers (Subtask B) ──────────────────────────────────
  // deliverHandoff: formats a remote_handoff result as a Bot reply and delivers it.
  // deliverProgress: sends a live progress note as an intermediate message.

  rt.deliverHandoff = async function deliverHandoff(sessionId, { exchangeId, fromId, toId, work, handoffResult }) {
    try {
      let text
      if (handoffResult?.isError) {
        text = `[远程任务失败: ${handoffResult.value ?? 'unknown error'}]`
      } else {
        const h = handoffResult?.value
        const status = h?.status ?? '已结束'
        const exit = typeof h?.exit?.code === 'number' ? ` (exit ${h.exit.code})` : ''
        const summary = typeof h?.summary?.text === 'string' && h.summary.text.trim() !== ''
          ? `\n\n${h.summary.text.trim()}`
          : ''
        text = `[任务 ${status}${exit}]${summary}`
      }
      const long = await rt.attachLong?.(text, 'handoff.txt')
      void rt.deliver?.({
        fromId, toId,
        text: long?.text ?? text,
        ...(long?.files?.length ? { files: long.files, length: long.length } : {}),
        role: 'reply',
        replyTo: exchangeId,
        ...(work ? { work } : {}),
      }).catch(err => rt.warn('ds-bot: deliverHandoff failed: %s', err))
    } catch (err) {
      rt.warn('ds-bot: deliverHandoff error: %s', err)
    }
  }

  rt.deliverProgress = async function deliverProgress(sessionId, { fromId, toId, text }) {
    try {
      if (!text || !fromId || !toId) return
      void rt.deliver?.({
        fromId, toId,
        text: `[进度] ${text}`,
        role: 'reply',
      }).catch(err => rt.warn('ds-bot: deliverProgress failed: %s', err))
    } catch (err) {
      rt.warn('ds-bot: deliverProgress error: %s', err)
    }
  }
  const exchangesOf = (a, b) => pairMessages(a, b).map((record) => {
    const kept = headOf(record.text ?? '', TEXT_KEPT)
    const { delivered: _delivered, ...rest } = record
    return {
      ...rest,
      text: kept,
      ...(record.length === undefined && kept.length < (record.text ?? '').length
        ? { length: record.text.length, displayLength: visibleCharCount(record.text, { markdown: true }) }
        : {}),
    }
  })
  const formatExchangeRecord = (record) => {
    if (record === undefined) return undefined
    if (record.sessionId !== undefined || (record.length !== undefined && !(record.files?.length > 0))) return record
    return { ...record, ledger: true }
  }
  const exchangeOf = (id, a, b) => formatExchangeRecord(pairRecords(a, b).shown.get(id))
  const exchangeById = (id) => {
    if (typeof id !== 'string' || id === '') return undefined
    for (const cache of pairCache.values()) {
      if (!Array.isArray(cache.peers) || cache.peers.length < 2) continue
      const hit = pairRecords(cache.peers[0], cache.peers[1]).shown.get(id)
      if (hit !== undefined) return formatExchangeRecord(hit)
    }
    const botIds = Object.keys(state.bots ?? {})
    for (let i = 0; i < botIds.length; i += 1) {
      for (let j = i + 1; j < botIds.length; j += 1) {
        const book = pairBook(botIds[i], botIds[j])
        if (pairCache.has(book)) continue
        if (typeof rt.ledger.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
        const hit = pairRecords(botIds[i], botIds[j]).shown.get(id)
        if (hit !== undefined) return formatExchangeRecord(hit)
      }
    }
    return (state.exchanges ?? []).find(item => item?.id === id)
  }

  Object.assign(rt, {
    deliver,
    restoreSilentNotes,
    dropBotLedgers,
    migrateLegacyExchanges,
    exchangeText,
    attachLong,
    projectRoomOverflow,
    fileText,
    exchangesOf,
    exchangeOf,
    exchangeById,
    deliveredReplyOf,
    undeliveredReplyOf,
    markReplyDelivered,
    wasReplyDelivered,
    deliveredFailuresOf,
    wasFailureRequestDelivered,
  })
}
