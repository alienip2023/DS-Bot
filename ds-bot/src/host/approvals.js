// Approvals. A member's group Session is hidden, so DSH's approval card never shows
// there and the turn would wait forever: DS Bot answers those requests itself, from
// the group chat. A Bot's own chat keeps DSH's card, but DS Bot can answer those too
// (IM chats, the phone app): the request is raced — whichever side answers first wins,
// and the other card withdraws. A Bot or group set to `review` has a model look at the
// request first (approval-review.js) and falls back to the card.
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, sep } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { cleanText } from './diagnostics.js'
import { REFERENCE_KIND, REPLY_KIND, VAULT_SHELL_TOOL } from './constants.js'
import { ReviewError, copyFor, reviewApproval, reviewContext, reviewError, reviewSessionIds, reverifyInspections, REVIEW_TIMEOUT_MS } from './approval-review.js'
import { AUDIT_DIR, createAuditWriter } from './approval-audit.js'
import { isFileTool, resolveFileTargets } from './native-targets.js'
import { ESCALATION } from './extra-folders.js'

const OUTCOMES = Object.freeze({ allow: 'allowed-once', reject: 'rejected' })
const TERMINAL_WORK_STATUSES = new Set(['done', 'failed', 'stopped'])
const FILE_ESCALATION_TOOLS = new Set(['write', 'edit', 'apply_patch'])
// The three outcome values an approval can settle with; `unavailable` and `expired` are not among them.
export const APPROVAL_OUTCOME_VALUES = Object.freeze({ allow: 'allowed-once', reject: 'rejected', cancel: 'cancelled' })

// The request fingerprint binds an answer to the one request it was shown for:
//   sha256(sessionId \0 toolName \0 callId \0 at)
// all taken from the DSH `approval/request` event (`request.agent.session.id ?? request.agent.id`,
// `request.toolName`, `request.callId`) plus the entry's open time. A missing callId is ''.
export const approvalFingerprint = (sessionId, tool, callId, at) => createHash('sha256')
  .update([String(sessionId), String(tool), String(callId ?? ''), String(at)].join('\u0000')).digest('hex')

const stale = (message) => Object.assign(new Error(message), { code: 'bot/stale' })

// Persisted approval results kept in state.json, by fingerprint; the oldest go first.
export const APPROVAL_RESULTS_MAX = 200
const table = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
const sessionOf = agent => agent?.session?.id ?? agent?.id
const keyOf = (agent, callId) => JSON.stringify([sessionOf(agent), callId])

function cleanDisplayReason(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const [lang, text] of Object.entries(raw)) {
    if (typeof lang === 'string' && lang.length <= 16 && typeof text === 'string' && text.trim() !== '') {
      out[lang] = text.slice(0, 500)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

async function nativeEvidence(ctx, exec) {
  const evidence = { kind: 'tool', tool: exec.name, arguments: JSON.parse(JSON.stringify(exec.arguments ?? {})) }
  if (!exec.agent?.session) return evidence
  if (isFileTool(exec.name)) {
    // File tools escalate when they reach outside the writable roots: the review
    // needs the real target paths and their workspace ownership, not the raw
    // argument the model typed. Targets that cannot be bound stay absent, which
    // the review treats as unknown instead of guessing.
    const targets = await resolveFileTargets(ctx, { name: exec.name, args: evidence.arguments, agent: exec.agent, signal: exec.signal }).catch(() => undefined)
    let sessionCwd
    try { sessionCwd = await ctx.get?.('workingDirectory')?.ensure?.(exec.agent, exec.signal) } catch { sessionCwd = undefined }
    const cwd = typeof sessionCwd === 'string' && isAbsolute(sessionCwd) ? sessionCwd : undefined
    return { ...evidence, ...(targets === undefined ? {} : { targets }), ...(cwd === undefined ? {} : { sessionCwd: cwd, cwd }) }
  }
  if (!['bash', 'pwsh', VAULT_SHELL_TOOL].includes(exec.name)) return evidence
  const directories = ctx.get?.('workingDirectory')
  const shell = ctx.get?.('shell')
  const fs = ctx.get?.('fs')
  if (!directories?.ensure || !shell?.resolve || !fs?.resolve || !fs?.processPath || !fs?.stat) return evidence
  const sessionCwd = await directories.ensure(exec.agent, exec.signal)
  if (typeof sessionCwd !== 'string' || !isAbsolute(sessionCwd)) return evidence
  const args = evidence.arguments
  if (args.workdir !== undefined && typeof args.workdir !== 'string') return evidence
  // Match the native tools' relative override, then let the execution backend resolve it.
  const workdir = args.workdir === undefined ? sessionCwd : isAbsolute(args.workdir) ? args.workdir : `${sessionCwd}${sep}${args.workdir}`
  const spec = shell.resolve({ command: args.command, workdir })
  if (typeof spec.workdir !== 'string' || !isAbsolute(spec.workdir)) return evidence
  const target = await fs.resolve(spec.workdir, { signal: exec.signal })
  if ((await fs.stat(target, exec.signal))?.type !== 'directory') return evidence
  const cwd = fs.processPath(target)
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return evidence
  const enriched = { ...evidence, sessionCwd, workdir: spec.workdir, cwd }
  // The admission shape carries its operand: bind the diagnostic target through
  // the host's own filesystem service, resolved exactly as the shell would from
  // the execution directory. The review never trusts the typed path — a
  // missing target or anything but a plain file or directory stays unbound,
  // and the shape of the result is what the drift re-check compares.
  try {
    const operand = extractDiagnosticOperand(args.command)
    if (operand !== undefined) {
      const resolved = await fs.resolve(isAbsolute(operand) ? operand : `${cwd}${sep}${operand}`, { signal: exec.signal })
      const info = await fs.stat(resolved, exec.signal)
      const processPath = fs.processPath(resolved)
      if (typeof processPath === 'string' && typeof info?.type === 'string') {
        enriched.diagnosticTarget = { path: processPath, type: info.type }
      }
    }
  } catch (error) {
    void error // unbound target: the review treats it as unknown
  }
  return enriched
}

// The single operand of an admitted read-only diagnostic, quoted the way the
// scanner strips it. Returns undefined when the command is not one of those
// forms — the target then simply stays unbound.
function extractDiagnosticOperand(command) {
  if (typeof command !== 'string') return undefined
  const match = command.match(/^\s*(?:get-item|test-path|get-content|resolve-path)(?:\s+-(?:literalpath|lit|l))?\s+(.+?)\s*$/i)
  if (!match) return undefined
  let operand = match[1]
  if ((operand.startsWith('"') && operand.endsWith('"')) || (operand.startsWith("'") && operand.endsWith("'"))) {
    operand = operand.slice(1, -1)
  }
  if (operand === '' || /[*?]/.test(operand)) return undefined
  return operand
}

export function install(rt) {
  const { ctx } = rt
  // Only the host that saves the team writes the audit and the critical state; a host
  // without a store (unit harnesses) or a read-only one writes neither.
  const canPersist = () => rt.state !== undefined && typeof rt.save === 'function' && rt.readOnly?.() === undefined
  const audit = createAuditWriter({
    dir: typeof rt.home === 'string' && rt.home !== '' ? join(rt.home, AUDIT_DIR) : '',
    writable: canPersist,
    warn: (...args) => rt.warn?.(...args),
  })
  rt.approvalAudit = audit
  // The result and the Session's resume position are written with save({required:true}),
  // which resolves only once state.json holds them (temp file, then rename).
  const recordResult = (entry, result) => {
    const state = rt.state
    const results = { ...table(state.approvalResults) }
    delete results[entry.fingerprint]
    results[entry.fingerprint] = { result, at: Date.now(), sessionId: entry.sessionId }
    const keys = Object.keys(results)
    for (const key of keys.slice(0, Math.max(0, keys.length - APPROVAL_RESULTS_MAX))) delete results[key]
    state.approvalResults = results
    const cursors = { ...table(state.resumeCursor) }
    const since = rt.turnSince?.(entry.sessionId)
    cursors[entry.sessionId] = { ...(since !== undefined ? { since } : {}), approval: 'settled', fp: entry.fingerprint }
    state.resumeCursor = cursors
  }
  const persistResult = (entry, result) => {
    recordResult(entry, result)
    return rt.save({ required: true })
  }
  /** @type {Map<string, {id:string, sessionId:string, botId:string, roomId?:string, tool:string, reason:string, detail:{text?:string, code?:string}, at:number, fingerprint:string, answer?:(outcome:string, marker?:string, actor?:string)=>void}>} */
  const pending = new Map()
  // Bounded in-process record of privacy approval IDs so post-settlement lookups
  // (e.g. scrubbing legacy IM `a:` cards on settle) stay fail-closed even without coordDb.
  const recentPrivacyIds = new Set()
  const rememberPrivacyId = (id) => {
    if (recentPrivacyIds.size >= 256) {
      const oldest = recentPrivacyIds.values().next().value
      if (oldest !== undefined) recentPrivacyIds.delete(oldest)
    }
    recentPrivacyIds.add(id)
  }
  const executions = new Map()
  const actionScope = new AsyncLocalStorage()
  const approvalListeners = new Set()
  const clean = text => cleanText(text, { redact: rt.redactSecrets }).slice(0, 1000)
  const writableCoordDb = () => (rt.coordDb && !rt.coordDb.readonly && !rt.coordDb.isClosed?.() ? rt.coordDb : null)
  const readableCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))

  const emit = (kind, data) => {
    for (const listener of approvalListeners) {
      try { listener(kind, data) } catch (error) { rt.warn('ds-bot: approval listener failed: %s', error) }
    }
  }
  const view = ({ answer, cancelReview, toManual, cancel, ownerSessionId, lineageSessionIds, prepareAlways, settling, coordWait: _coordWait, given, audited, privacy: _, ...entry }) => {
    const taskSessionId = rt.taskOwners?.has(entry.sessionId) ? entry.sessionId : ownerSessionId ?? entry.sessionId
    const liveTask = entry.taskId === undefined ? rt.taskOwners?.get(taskSessionId) : undefined
    const liveEntry = liveTask === undefined ? undefined : rt.taskBySession?.(taskSessionId)?.task
    const liveTitle = entry.taskTitle ?? liveEntry?.title
    const liveRoomId = entry.roomId === undefined ? (liveTask?.roomId ?? liveEntry?.roomId) : undefined
    return {
      ...entry,
      ...(ownerSessionId !== undefined && ownerSessionId !== entry.sessionId ? { ownerSessionId } : {}),
      ...(liveRoomId !== undefined ? { roomId: liveRoomId } : {}),
      ...(liveTask ? { taskId: liveTask.taskId, ...(liveTitle ? { taskTitle: liveTitle } : {}) } : {}),
      answerable: answer !== undefined,
    }
  }
  const changed = entry => emit('updated', view(entry))

  // Resolve the active coordination-db work that owns this approval request.
  const coordWorkOf = (owner) => {
    const db = writableCoordDb()
    if (!db) return undefined
    try {
      if (owner.taskId !== undefined) {
        const byTask = db.getWork(`task:${owner.taskId}`) ?? db.getWork(owner.taskId)
        if (byTask && !TERMINAL_WORK_STATUSES.has(byTask.status)) return byTask
      }
      for (const sid of [owner.sessionId, owner.ownerSessionId, ...(owner.lineageSessionIds ?? [])]) {
        if (!sid) continue
        const bySid = db.getWorkBySessionId(sid)
        if (bySid && !TERMINAL_WORK_STATUSES.has(bySid.status)) return bySid
      }
      if (owner.roomId !== undefined && owner.botId !== undefined) {
        const byAddr = db.getWorkByLogicalAddress(`room:${owner.roomId}:${owner.botId}`)
        if (byAddr && !TERMINAL_WORK_STATUSES.has(byAddr.status)) return byAddr
      }
      if (owner.botId !== undefined && owner.roomId === undefined && owner.taskId === undefined) {
        const fg = db.getForegroundWork(owner.botId)
          ?? db.ensureForegroundWork({ botId: owner.botId, sessionId: owner.ownerSessionId ?? owner.sessionId }).work
        if (fg && !TERMINAL_WORK_STATUSES.has(fg.status)) return fg
      }
    } catch { /* best-effort */ }
    return undefined
  }

  const openCoordWait = (entry, owner) => {
    const db = writableCoordDb()
    if (!db) return undefined
    const work = coordWorkOf(owner)
    if (!work) return undefined
    const waitId = `wt_appr_${entry.id}`
    try {
      db.addWait({
        waitId,
        workId: work.workId,
        kind: 'approval',
        targetId: `approval:${entry.id}`,
        required: true,
        meta: {
          approvalId: entry.id,
          tool: entry.tool,
          reason: entry.reason,
          sessionId: entry.sessionId,
          fingerprint: entry.fingerprint,
          ownerSessionId: entry.ownerSessionId,
          ...(entry.botId !== undefined ? { botId: entry.botId } : {}),
          ...(entry.roomId !== undefined ? { roomId: entry.roomId } : {}),
          ...(entry.taskId !== undefined ? { taskId: entry.taskId, ...(entry.taskTitle ? { taskTitle: entry.taskTitle } : {}) } : {}),
          ...(entry.privacy === true ? { privacy: true } : {}),
          at: entry.at,
        },
      })
      return { waitId, workId: work.workId, botId: work.botId }
    } catch (error) {
      rt.warn?.('ds-bot: failed to record approval wait %s: %s', entry.id, error?.message ?? error)
      return undefined
    }
  }

  const settleCoordWait = (coordWait, entry, outcome, reviewed) => {
    const db = writableCoordDb()
    if (!db || !coordWait) return
    try {
      db.transaction(() => {
        const summary = `[Approval ${outcome}] ${entry.tool || 'tool'}${entry.reason ? `: ${entry.reason}` : ''}`
        const inboxMessage = outcome === 'cancelled'
          ? undefined
          : {
              kind: 'answer',
              senderAddress: reviewed ? 'approval-review' : 'user',
              dedupKey: `approval:${entry.id}`,
              bodyPreview: summary,
              payload: {
                approvalId: entry.id,
                tool: entry.tool,
                outcome,
                reviewed,
                role: 'approval',
                text: summary,
              },
            }
        // A live in-process approval (`pending.has(id)`) resumes the executing DSH tool
        // directly when its Promise resolves. Pass `wake: false` and mark ONLY this
        // single audit inbox row read (`ackInboxSeq`) so it never fires a duplicate
        // `kickScheduler` followup into the live session or touches concurrent unread rows.
        const res = db.resolveWait({
          waitId: coordWait.waitId,
          status: outcome === 'cancelled' ? 'cancelled' : 'resolved',
          resolution: { approvalId: entry.id, outcome, reviewed },
          inboxMessage,
          wake: false,
        })
        if (res?.message?.seq !== undefined) {
          db.ackInboxSeq(coordWait.workId, res.message.seq)
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: failed to settle approval wait %s: %s', entry.id, error?.message ?? error)
    }
  }

  // Queued user input is not a user/message until the pending tool yields.
  ctx.on('session/event', (session, event) => {
    const input = event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(message => ['user', REFERENCE_KIND, REPLY_KIND].includes(message.source?.kind))
    if (!input && event.type !== 'working-directory/change') return
    for (const entry of pending.values()) {
      if (reviewSessionIds(rt, entry).includes(session.id)) entry.cancelReview()
    }
  })

  // Capture immutable tool arguments before any pre-execute policy asks. Result
  // events release both successful and rejected calls, including PTC sub-calls.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const owner = await ownerOf(exec.agent)
    if (!owner) return next()
    if (enabled(owner)) {
      if (exec.callId !== undefined) {
        const key = keyOf(exec.agent, exec.callId)
        const readEvidence = () => nativeEvidence(ctx, exec)
        const evidence = await readEvidence().catch(() => ({ kind: 'tool', tool: exec.name }))
        executions.set(key, { evidence, readEvidence })
        if (executions.size > 1000) executions.delete(executions.keys().next().value)
      }
    } else if (FILE_ESCALATION_TOOLS.has(exec.name) && exec.arguments?.sandbox_permissions !== undefined && exec.callId !== undefined) {
      // Capture only the file-tool arguments needed to evaluate "Always allow" extra-folder eligibility,
      // never touching workingDirectory.ensure when automatic review is off.
      const key = keyOf(exec.agent, exec.callId)
      const evidence = { kind: 'tool', tool: exec.name, arguments: JSON.parse(JSON.stringify(exec.arguments ?? {})) }
      executions.set(key, { evidence })
      if (executions.size > 1000) executions.delete(executions.keys().next().value)
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/result', exec => {
    executions.delete(keyOf(exec.agent, exec.callId))
    if (exec.name === 'ask_user_question') {
      for (const entry of pending.values()) if (reviewSessionIds(rt, entry).includes(sessionOf(exec.agent))) entry.cancelReview()
    }
  })

  // Async-local evidence belongs to one request, even when a script makes several
  // concurrent requests with the same outer call id. The host API stays unchanged.
  const requestActionApproval = (request, evidence) => actionScope.run(evidence,
    () => ctx.get('approval').request(request))

  const ownerAt = (sessionId, id, seen) => {
    const group = rt.groupOwners.get(id)
    const taskOwner = rt.taskOwners?.get(id)
    const botId = group?.botId ?? taskOwner?.botId ?? rt.chatOwners.get(id)
    if (botId === undefined) {
      const agentOwner = rt.agentOf?.(id)
      if (agentOwner === undefined) return undefined
      return { sessionId, ownerSessionId: id, lineageSessionIds: [...seen] }
    }
    const task = taskOwner === undefined ? undefined : rt.taskBySession?.(id)?.task
    const taskTitle = task?.title
    const roomId = group ? group.roomId : (taskOwner?.roomId ?? task?.roomId)
    return {
      sessionId, ownerSessionId: id, lineageSessionIds: [...seen], botId,
      ...(roomId !== undefined ? { roomId } : {}),
      ...(taskOwner ? { taskId: taskOwner.taskId, ...(taskTitle ? { taskTitle } : {}) } : {}),
    }
  }

  async function ownerOf(agent) {
    const sessionId = sessionOf(agent)
    let current = agent
    const seen = new Set()
    while (current && seen.size < 16) {
      const id = sessionOf(current)
      if (id === undefined || seen.has(id)) break
      seen.add(id)
      const owner = ownerAt(sessionId, id, seen)
      if (owner) return owner
      const parent = current.session?.header?.parentSession
      if (!parent || current.session.header.origin !== 'subagent') break
      current = await rt.resolveAgent(parent).catch(() => undefined)
      if (sessionOf(current) !== parent) break
    }
    return undefined
  }

  // ownerOf only awaits while it walks a subagent's parent chain; a directly owned
  // Session resolves here, so the request's card exists before the listener returns.
  const followParent = {}
  const ownerNow = (agent) => {
    const id = sessionOf(agent)
    if (id === undefined) return undefined
    const owner = ownerAt(id, id, new Set([id]))
    if (owner) return owner
    const parent = agent.session?.header?.parentSession
    if (parent && agent.session.header.origin === 'subagent') return followParent
    return undefined
  }
  const enabled = owner => owner.botId !== undefined && (rt.roomOf(owner.roomId)?.permission ?? rt.botOf(owner.botId)?.permission) === 'review'

  // Audit truth is single-writer: the in-memory decision settles first and the
  // record of it is written after. Once an outcome is final — a completed
  // automatic verdict, a manual fallback, a withdrawal — no later event may
  // rewrite it. Cancellation, a human answering first, or a late model reply
  // therefore cannot overwrite the terminal state the audit shows.
  async function record(entry, decision) {
    const vaultShell = entry.roomId !== undefined && entry.tool === VAULT_SHELL_TOOL
    const item = {
      id: entry.id, botId: entry.botId, ...(entry.roomId ? { roomId: entry.roomId } : {}),
      tool: entry.tool, at: Date.now(), outcome: decision.decision, reason: clean((vaultShell ? undefined : rt.redactGroupVault?.(entry.ownerSessionId, decision.reason) ?? decision.reason) ?? copyFor(decision.reasonCode)),
      ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
      ...(decision.riskLevel ? { riskLevel: decision.riskLevel } : {}),
      ...(decision.authorization ? { authorization: decision.authorization } : {}),
      ...(entry.review?.model ? { model: entry.review.model } : {}),
    }
    rt.state.approvalReviews = [...(rt.state.approvalReviews ?? []).filter(previous => previous.id !== item.id), item].slice(-100)
    await rt.save()
  }

  // Ahead of DSH's own answerer, which would hold a hidden Session's request unseen.
  ctx.on('approval/request', (request, next) => {
    const explicit = actionScope.getStore()
    const owner = ownerNow(request.agent)
    if (owner === followParent) return ownerOf(request.agent).then(resolved => handleRequest(request, next, resolved, explicit))
    return handleRequest(request, next, owner, explicit)
  }, { prepend: true })

  function handleRequest(request, next, owner, explicit) {
    if (!owner) return next()
    if (request.signal?.aborted) return 'cancelled'
    const captured = executions.get(keyOf(request.agent, request.callId))
    const execution = captured?.evidence.tool === request.toolName ? captured.evidence : undefined
    const nativeShell = ['bash', 'pwsh', VAULT_SHELL_TOOL].includes(request.toolName)
    // Privacy guards can ask before the shell itself; their payload still needs its execution scope.
    const evidence = explicit && nativeShell ? { ...explicit, execution } : explicit ?? execution
    // The drift re-check exists only where the capture kept its producer: the
    // "Always allow" capture carries bare arguments for eligibility evaluation
    // and is not review evidence.
    const validateEvidence = execution && typeof captured?.readEvidence === 'function' ? async () => {
      if (JSON.stringify(await captured.readEvidence()) !== JSON.stringify(execution)) throw reviewError('stale-evidence', 'The native execution directory or arguments changed')
    } : undefined
    const id = randomUUID()
    const original = request.signal
    const linked = new AbortController()
    const reviewer = new AbortController()
    const at = Date.now()
    const toolName = String(request.toolName ?? '')
    const vaultShell = owner.roomId !== undefined && toolName === VAULT_SHELL_TOOL
    const sanitize = value => rt.redactGroupVault?.(owner.ownerSessionId, value) ?? value
    const displayReason = vaultShell ? undefined : cleanDisplayReason(sanitize(request.displayReason))
    const privacy = request.privacy === true || explicit?.kind === 'privacy'
    if (privacy) rememberPrivacyId(id)
    const entry = {
      id, sessionId: owner.sessionId, ownerSessionId: owner.ownerSessionId, lineageSessionIds: owner.lineageSessionIds,
      ...(owner.botId !== undefined ? { botId: owner.botId } : {}),
      ...(owner.roomId ? { roomId: owner.roomId } : {}),
      ...(owner.taskId ? { taskId: owner.taskId, ...(owner.taskTitle ? { taskTitle: owner.taskTitle } : {}) } : {}),
      tool: toolName, reason: vaultShell ? 'Run a vault command with approval.' : sanitize(String(request.reason ?? '')).slice(0, 500),
      ...(displayReason ? { displayReason } : {}),
      ...(privacy ? { privacy: true } : {}),
      detail: vaultShell ? {} : sanitize(rt.callDetail?.(owner.sessionId, request.callId, owner.ownerSessionId)) ?? {}, at,
      fingerprint: approvalFingerprint(owner.sessionId, toolName, request.callId, at),
    }
    const automatic = enabled(owner)
    if (automatic) entry.review = { status: 'reviewing' }
    return new Promise((resolve, reject) => {
      let manualStarted = false
      let timer
      // The terminal audit record for the automatic path. Decided in memory
      // exactly once, then persisted; the write cannot resurrect or rewrite
      // what a later cancellation or answer has already closed. Card and audit
      // share this one terminal state: whichever branch ends the automatic
      // review first owns both, and every later branch — a late model reply,
      // the abort the timer itself triggered, a cancellation — writes nothing.
      // Cancellation and invalidation are terminal states of the automatic
      // review itself, so they record exactly once like every other outcome;
      // a request that never entered automatic review records nothing.
      let auditWritten = false
      const auditFinal = decision => {
        if (!automatic || auditWritten) return
        auditWritten = true
        void record(entry, decision).catch(error => rt.warn('ds-bot: approval audit not saved: %s', error))
      }
      // Returns the outcome actually given, or undefined when the entry was already
      // settled. If the audit record cannot be cleared the outcome can only be a denial.
      // `marker` is set by the answer path, which has already persisted the result and
      // written the audit line; any other settlement (abort, DSH's card, the review
      // model, cancel) publishes first and appends its audit line right after.
      const settle = (outcome, { reviewed = false, marker, actor = 'host' } = {}) => {
        if (!pending.has(id)) return undefined
        pending.delete(id)
        clearTimeout(timer)
        original?.removeEventListener('abort', abort)
        reviewer.abort()
        linked.abort()
        if (request.signal === linked.signal) request.signal = original
        let given = outcome
        try {
          rt.noteApproval?.(owner.ownerSessionId, undefined)
        } catch (error) {
          rt.warn('ds-bot: approval audit clear failed, denying: %s', error)
          given = outcome === OUTCOMES.allow ? 'cancelled' : outcome
        }
        if (marker === undefined && !audit.enabled()) marker = 'unaudited'
        entry.given = given
        settleCoordWait(entry.coordWait, entry, given, reviewed)
        const settledTaskId = entry.taskId ?? rt.taskOwners?.get(owner.sessionId)?.taskId ?? rt.taskOwners?.get(owner.ownerSessionId)?.taskId
        emit('settled', { id, outcome: given, ...(settledTaskId ? { taskId: settledTaskId } : {}), ...(marker !== undefined ? { audit: marker } : {}) })
        if (entry.audited === undefined) void audit.append({ ts: Date.now(), actor, entry, result: given, phase: 'settled' })
        return given
      }
      const complete = (outcome, options) => {
        const given = settle(outcome, options)
        if (given !== undefined) resolve(given)
        return given
      }
      // The original request itself ended — a shell kill, a session teardown or
      // the user cancelling. That lifecycle terminal state is audited as
      // `cancelled` exactly once, before the in-memory settlement closes.
      const finalizeReview = (decision) => {
        const given = complete(OUTCOMES[decision.decision], { reviewed: true, actor: 'review' })
        if (given === undefined) return
        auditFinal(given === OUTCOMES[decision.decision] ? decision : { decision: 'cancelled', reasonCode: 'cancelled' })
      }
      const cancelEntry = () => {
        if (!pending.has(id)) return
        auditFinal({ decision: 'cancelled', reasonCode: 'cancelled' })
        complete('cancelled')
      }
      const abort = cancelEntry
      const manual = reasonCode => {
        if (!pending.has(id) || manualStarted || entry.settling) return
        manualStarted = true
        clearTimeout(timer)
        // Card copy is host-controlled: keyed by the reason code, never the
        // model's rationale or internal error text.
        if (automatic) entry.review = { ...entry.review, status: 'manual', reason: copyFor(reasonCode), ...(typeof reasonCode === 'string' ? { reasonCode } : {}) }
        changed(entry)
        // Group sessions and background tasks run in hidden Sessions owned by DS Bot's
        // cards (group member card or task deck), so they never race DSH's own card.
        // Own-chat children still need the host path, since their Bot may have no group
        // approval controls.
        const yieldSession = owner.taskId === undefined || owner.roomId === undefined
          ? owner.ownerSessionId
          : rt.roomOf(owner.roomId)?.sessions?.[owner.botId] ?? owner.ownerSessionId
        rt.yieldRoomTurn?.(yieldSession)
        if (owner.roomId !== undefined || owner.taskId !== undefined) return
        request.signal = linked.signal
        // DSH's card is asked a microtask later. An answer that got there first is being
        // saved before it takes effect (answerApproval): it has won, so the card is not
        // asked, and a card that answers meanwhile does not override it (an abort still does).
        const SKIPPED = Symbol('answered first')
        Promise.resolve().then(() => (entry.settling ? SKIPPED : next())).then(outcome => {
          if (outcome === SKIPPED || entry.settling) return
          if (outcome !== 'unavailable' || owner.ownerSessionId !== owner.sessionId) complete(outcome, { actor: 'card' })
        }, error => {
          if (entry.settling) return
          if (settle('cancelled') !== undefined) reject(error)
        })
      }
      entry.answer = (outcome, marker, actor) => complete(outcome, { marker, actor })
      entry.cancel = cancelEntry
      // Invalidation — fresh user input or a mode change — supersedes the
      // review rather than cancelling the request: audited as superseded once,
      // and the in-flight review's failure still opens the manual card.
      entry.cancelReview = () => {
        if (!pending.has(id)) return
        auditFinal({ decision: 'superseded', reasonCode: 'superseded' })
        reviewer.abort()
      }
      entry.toManual = () => {
        if (automatic && pending.has(id) && entry.review?.status === 'reviewing') {
          manual('superseded')
        }
      }
      // The audit note is part of the approval path: if it cannot be written the request
      // is not shown or answerable, and the caller gets a denial, never an allow.
      try {
        rt.noteApproval?.(owner.ownerSessionId, { tool: entry.tool, reason: entry.reason.slice(0, 200), ...(entry.privacy ? { privacy: true } : {}) })
      } catch (error) {
        rt.warn('ds-bot: approval audit write failed, denying: %s', error)
        return resolve('cancelled')
      }
      entry.coordWait = openCoordWait(entry, owner)
      pending.set(id, entry)
      void audit.append({ ts: at, actor: owner.botId, entry, phase: 'open' })
      // The open position stays in inflight.json (noteApproval above); state.json takes the
      // settled one, so opening an approval does not change the team's revision.
      rt.approvalWaiting?.(entry)
      original?.addEventListener('abort', abort, { once: true })
      emit('open', view(entry))
      // "Always allow" is offered only for direct (non-subagent) Bot/group file-tool sandbox
      // escalations (`extraDirs`), where DS Bot has a visible, revocable folder-grant store and
      // matching auto-allow escalation handler. Browser write prompts stay one-time (preauthorization
      // lives in Browser settings); shell commands, privacy gates, private Bots, local agents,
      // classic sessions, and subagent child sessions stay strictly one-time.
      if (canPersist() && owner.botId !== undefined
        && owner.sessionId === owner.ownerSessionId
        && !privacy
        && !explicit
        && !entry.alwaysAllow
        && FILE_ESCALATION_TOOLS.has(entry.tool)
        && entry.reason.startsWith(ESCALATION)
        && execution?.arguments
        && typeof rt.resolvableExtraDirs === 'function'
        && typeof rt.prepareGrantExtraDirs === 'function') {
        void rt.resolvableExtraDirs({
          session: request.agent?.session,
          botId: owner.botId,
          roomId: owner.roomId,
          name: entry.tool,
          args: execution.arguments,
        }).then((dirs) => {
          if (!pending.has(id) || entry.settling || !Array.isArray(dirs) || dirs.length === 0) return
          const scopeRoom = owner.roomId ? rt.roomOf(owner.roomId) : undefined
          const groupScoped = scopeRoom?.workDir !== undefined
          const scope = groupScoped ? 'group' : 'bot'
          entry.alwaysAllow = {
            kind: 'extra-dir',
            dirs,
            scope,
            ...(groupScoped && scopeRoom?.name ? { scopeName: scopeRoom.name } : {}),
          }
          entry.prepareAlways = () => rt.prepareGrantExtraDirs({ botId: owner.botId, roomId: owner.roomId, dirs, scope })
          changed(entry)
        }).catch(() => {})
      }
      if (original?.aborted) { cancelEntry(); return }
      if (!automatic) return manual('policy-manual')
      const timeout = new Promise((_, fail) => {
        const interrupted = () => fail(reviewError('superseded', 'Automatic review was withdrawn'))
        reviewer.signal.addEventListener('abort', interrupted, { once: true })
        // Once the model wins the race, a stalled save no longer rejects it.
        // Open the card from the timer itself so persistence cannot block it.
        timer = setTimeout(() => {
          reviewer.abort()
          if (pending.has(id) && !manualStarted) {
            manual('timeout')
            auditFinal({ decision: 'manual', reasonCode: 'timeout' })
          }
        }, REVIEW_TIMEOUT_MS)
      })
      void Promise.race([reviewApproval(rt, {
        request, owner, evidence, validateEvidence, signal: reviewer.signal,
        onModel: model => { if (pending.has(id)) { entry.review.model = model; changed(entry) } },
      }), timeout]).then(async decision => {
        if (!pending.has(id) || entry.settling) return
        if (reviewer.signal.aborted || !enabled(owner)) throw reviewError('superseded', 'Automatic review was invalidated')
        if (decision.decision === 'manual') {
          manual(decision.reasonCode)
          auditFinal(decision)
          return
        }
        // A deterministic hard-floor refusal is final when it is produced:
        // later context or evidence drift cannot reopen it as a manual card.
        if (decision.hardFloor === true) {
          if (!pending.has(id) || entry.settling) return
          finalizeReview(decision)
          return
        }
        if (JSON.stringify(await reviewContext(rt, owner, reviewer.signal)) !== JSON.stringify(decision.context)) {
          throw reviewError('stale-context', 'The conversation changed while saving the review')
        }
        await validateEvidence?.()
        // The observations the verdict relied on must still hold at settlement;
        // the final re-verify and the settlement share this synchronous chain.
        await reverifyInspections(rt, decision.observations, reviewer.signal)
        if (!pending.has(id) || entry.settling) return
        if (reviewer.signal.aborted || !enabled(owner)) throw reviewError('superseded', 'Automatic review was invalidated')
        // The verdict settles in memory before its record is written: even a
        // save that hangs forever cannot un-decide it, and nothing written
        // later can overwrite this terminal outcome.
        finalizeReview(decision)
      }).catch(error => {
        if (!pending.has(id) || entry.settling) return
        // Every automatic failure opens the human card with its own reason: a
        // review that could not conclude is not a verdict on the action. The
        // card and the audit are idempotent on their own — a superseded audit
        // written by the invalidation itself must not suppress the manual card.
        const reasonCode = error instanceof ReviewError ? error.code : 'model-failed'
        manual(reasonCode)
        auditFinal({ decision: 'manual', reasonCode })
      }).finally(() => clearTimeout(timer))
    })
  }

  // Earlier coordination waits have no fingerprint. Bind a refreshed card to
  // the immutable wait id without accepting a fingerprint from an older card.
  const coordFingerprint = (wait, meta, id) => {
    if (typeof meta.sessionId !== 'string' || meta.sessionId === '') return undefined
    if (typeof meta.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(meta.fingerprint)) return meta.fingerprint
    if (typeof meta.botId !== 'string' || !meta.botId || typeof meta.tool !== 'string' || !meta.tool) return undefined
    return approvalFingerprint(meta.sessionId, meta.tool, 'recovered:' + id, meta.at ?? wait.createdAt)
  }
  const coordApprovals = () => {
    const readOnly = rt.readOnly?.() !== undefined
    const db = readableCoordDb()
    if (!db) return []
    try {
      return db.listWaits({ kind: 'approval', status: 'open', limit: 200 }).map((wait) => {
        const meta = wait.meta ?? {}
        const id = meta.approvalId ?? (wait.targetId.startsWith('approval:') ? wait.targetId.slice(9) : wait.waitId)
        const fingerprint = coordFingerprint(wait, meta, id)
        return {
          id,
          sessionId: meta.sessionId ?? '',
          ...(meta.botId !== undefined ? { botId: meta.botId } : {}),
          ...(meta.roomId !== undefined ? { roomId: meta.roomId } : {}),
          ...(meta.taskId !== undefined ? { taskId: meta.taskId, ...(meta.taskTitle ? { taskTitle: meta.taskTitle } : {}) } : {}),
          tool: String(meta.tool ?? ''),
          reason: String(meta.reason ?? ''),
          detail: {},
          at: meta.at ?? wait.createdAt,
          ...(typeof fingerprint === 'string' ? { fingerprint } : {}),
          answerable: !readOnly && !db.readonly && typeof fingerprint === 'string' && !recovering.has(id),
        }
      })
    } catch {
      return []
    }
  }

  const approvalsView = () => {
    const live = [...pending.values()].map(view)
    const seen = new Set(live.map(item => item.id))
    for (const item of coordApprovals()) {
      if (!seen.has(item.id)) live.push(item)
    }
    return live
  }
  const approvalById = id => pending.get(String(id ?? ''))
  const approvalReviewsView = () => rt.state.approvalReviews ?? []
  const waitsForApproval = (sessionId) => {
    if ([...pending.values()].some(entry => entry.sessionId === sessionId || entry.lineageSessionIds?.includes(sessionId))) return true
    return coordApprovals().some(entry => entry.sessionId === sessionId || entry.lineageSessionIds?.includes(sessionId))
  }
  const hasPendingApproval = sessionId => [...pending.values()].some(
    entry => entry.sessionId === sessionId
      || entry.ownerSessionId === sessionId
      || entry.lineageSessionIds?.includes(sessionId),
  )
  const checkBinding = (entry, binding, sessionId) => {
    if (binding !== undefined && binding !== null
      && (typeof binding.sessionId !== 'string' || typeof binding.fingerprint !== 'string'
        || binding.sessionId !== entry.sessionId || binding.fingerprint !== entry.fingerprint)) {
      throw stale('This approval no longer matches the request it was shown for')
    }
    if (sessionId !== entry.sessionId) {
      throw Object.assign(new Error('Only the owning session can answer this approval'), { code: 'bot/forbidden' })
    }
  }
  const recovering = new Set()
  function answerRecoveredApproval(id, choice, binding, sessionId) {
    const key = String(id ?? '')
    const db = writableCoordDb()
    if (!db || !canPersist() || recovering.has(key) || typeof choice !== 'string' || !Object.hasOwn(OUTCOMES, choice)) {
      throw stale('This approval is no longer open')
    }
    const wait = db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${key}`, limit: 1 })[0]
    const meta = wait?.meta ?? {}
    const fingerprint = wait && coordFingerprint(wait, meta, key)
    if (typeof fingerprint !== 'string' || !binding) {
      throw stale('This approval no longer matches the request it was shown for')
    }
    const entry = { ...meta, id: key, fingerprint, detail: {} }
    checkBinding(entry, binding, sessionId)
    const outcome = OUTCOMES[choice]
    const saved = rt.state.approvalResults?.[fingerprint]
    if (saved?.sessionId === sessionId && saved.result !== outcome) {
      throw stale('A different outcome was already recorded for this approval')
    }
    recovering.add(key)
    const run = (async () => {
      try {
        await persistResult(entry, outcome)
      } catch (error) {
        recordResult(entry, 'cancelled')
        throw error
      }
      const marker = await audit.append({ ts: Date.now(), actor: 'unknown', entry, result: outcome, phase: 'settled' })
      let res
      try {
        const summary = `[Approval ${outcome}] ${meta.tool || 'tool'}${meta.reason ? `: ${meta.reason}` : ''}`
        res = db.resolveWait({
          waitId: wait.waitId,
          status: 'resolved',
          resolution: { approvalId: key, outcome, reviewed: false },
          inboxMessage: {
            kind: 'answer',
            senderAddress: 'user',
            dedupKey: `approval:${key}`,
            bodyPreview: summary,
            payload: { approvalId: key, tool: meta.tool ?? '', outcome, reviewed: false, role: 'approval', text: summary },
          },
        })
        if (res?.resolved !== true) throw stale('This approval is no longer open')
      } catch (error) {
        // A SQLite write error can be retried using the same durable answer.
        // If another terminal result won, retain the authoritative SQLite result.
        const actual = res?.wait?.resolution?.outcome
        if (typeof actual === 'string' && actual !== outcome) await persistResult(entry, actual)
        throw error
      }
      if (res.workWoken === true) {
        void Promise.resolve(rt.kickScheduler?.({ botId: meta.botId, workId: wait.workId })).catch(() => {})
      }
      emit('settled', { id: key, outcome, audit: marker, ...(meta.taskId ? { taskId: meta.taskId } : {}) })
      return outcome
    })().finally(() => recovering.delete(key))
    run.catch(() => {})
    return run
  }

  // A supplied binding must still match the original card. The caller must also name
  // the owning Session, either through that binding or separately.
  //
  // On the host that saves the team the answer is persisted before it is published:
  // the result goes to state.json (save({required:true})), then the audit line, and only
  // then the engine's request resolves and `settled` is emitted; the returned promise
  // resolves after that. If the save fails the approval settles 'cancelled' and the
  // promise rejects with the save error. A read-only host (or one without a store)
  // answers as before, synchronously, and marks the settlement 'unaudited'.
  // The checks below stay synchronous: an id that is closed or already being settled
  // throws bot/stale at once, so the first answer wins.
  function answerApproval(id, choice, binding, sessionId = binding?.sessionId) {
    const entry = pending.get(String(id ?? ''))
    if (entry === undefined) return answerRecoveredApproval(id, choice, binding, sessionId)
    if (entry.answer === undefined || entry.settling) throw stale('This approval is no longer open')
    checkBinding(entry, binding, sessionId)
    const always = choice === 'always'
    const unavailable = () => Object.assign(new Error('Always allow is not available for this request'), { code: 'bot/refused' })
    if (always && (!binding || !canPersist() || typeof entry.prepareAlways !== 'function')) throw unavailable()
    if (!always && (typeof choice !== 'string' || !Object.hasOwn(OUTCOMES, choice))) {
      throw Object.assign(new Error('Choose allow or reject'), { code: 'bot/invalid' })
    }
    const outcome = always ? OUTCOMES.allow : OUTCOMES[choice]
    if (!canPersist()) {
      entry.answer(outcome, 'unaudited', 'unknown')
      return undefined
    }
    entry.settling = true
    // The user's answer stands over the model's: stop a review still under way.
    entry.cancelReview?.()
    const run = (async () => {
      let prepared
      if (always) {
        try {
          prepared = await entry.prepareAlways()
          if (!pending.has(entry.id)) throw stale('This approval is no longer open')
          if (!canPersist() || !prepared?.verifySync?.() || typeof prepared.commit !== 'function') throw unavailable()
        } catch (error) {
          if (pending.has(entry.id)) {
            entry.settling = false
            entry.toManual?.()
          }
          throw error
        }
      }
      try {
        await persistResult(entry, outcome)
      } catch (error) {
        // The answer was not saved: the in-memory copy must not hold it either, or a
        // later save would write an allow that was never published.
        recordResult(entry, 'cancelled')
        entry.settling = false
        entry.answer('cancelled', undefined, 'host')
        throw error
      }
      // Settled meanwhile by another path (an abort): that outcome stands, and the saved
      // result follows it.
      if (!pending.has(entry.id)) {
        if (entry.given !== undefined && entry.given !== outcome) await persistResult(entry, entry.given).catch(() => {})
        throw stale('This approval is no longer open')
      }
      const marker = await audit.append({ ts: Date.now(), actor: 'unknown', entry, result: outcome, phase: 'settled' })
      // An abort during the append settled it (and wrote its own, later audit line).
      if (!pending.has(entry.id)) {
        if (entry.given !== undefined && entry.given !== outcome) await persistResult(entry, entry.given).catch(() => {})
        throw stale('This approval is no longer open')
      }
      // Folder eligibility may have changed while the result and audit were being written.
      // A cancelled or no-longer-eligible request never commits a durable folder grant.
      if (prepared && (!canPersist() || !prepared.verifySync())) {
        entry.answer('cancelled', undefined, 'host')
        await persistResult(entry, 'cancelled')
        throw unavailable()
      }
      entry.audited = true
      const given = entry.answer(outcome, marker, 'unknown')
      if (given !== outcome) {
        if (given !== undefined) await persistResult(entry, given)
        if (always) throw unavailable()
        return given
      }
      if (prepared) return prepared.commit()
      return given
    })()
    // IM answers without awaiting; the rejection is still handled there by its caller's
    // own path, and never left unhandled here.
    run.catch(() => {})
    return run
  }
  // A Session that leaves its group (or a task that ends) has no card left to answer from.
  const cancelApprovals = sessionId => {
    for (const entry of pending.values()) {
      if (entry.lineageSessionIds.includes(sessionId)) entry.cancel()
    }
  }
  const cancelApprovalReviews = ({ botId, roomId } = {}) => {
    for (const entry of pending.values()) {
      if (roomId !== undefined ? entry.roomId === roomId && (botId === undefined || entry.botId === botId) : botId === undefined || (entry.botId === botId && entry.roomId === undefined)) entry.cancelReview()
    }
  }
  ctx.effect?.(() => () => {
    for (const entry of Array.from(pending.values())) entry.cancel?.()
    pending.clear()
    approvalListeners.clear()
    executions.clear()
    actionScope.disable()
  }, 'ds-bot: approval review')
  const onApproval = listener => { approvalListeners.add(listener); return () => approvalListeners.delete(listener) }
  const isPrivacyApproval = (id) => {
    const key = String(id ?? '')
    if (key === '') return false
    if (pending.get(key)?.privacy === true || recentPrivacyIds.has(key)) return true
    const db = readableCoordDb()
    if (!db) return false
    try {
      // Check all wait statuses (open, resolved, cancelled) so legacy IM `a:` cards
      // settled on desktop or before upgrade are still recognized and scrubbed.
      const wait = db.listWaits({ kind: 'approval', targetId: `approval:${key}`, limit: 1 })[0]
      return wait?.meta?.privacy === true
    } catch {
      return false
    }
  }
  // On a node, an approval reaches the hub as a card in the roster report (node-cards.js) and is answered
  // there with bot/action card-answer. The roster goes out every few seconds; publish at once when a card
  // opens or settles so the hub shows it (and drops it) without that wait.
  onApproval(() => { void Promise.resolve(rt.publishSkillRoster?.()).catch(() => {}) })

  Object.assign(rt, { approvalsView, approvalById, approvalReviewsView, waitsForApproval, hasPendingApproval, answerApproval, cancelApprovals, cancelApprovalReviews, onApproval, requestActionApproval, isPrivacyApproval })
}
