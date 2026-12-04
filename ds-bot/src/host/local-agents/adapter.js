// The LlmAdapter that serves every local-agent route. A DS Bot Bot whose model
// is one of these routes answers through a local agent CLI instead of a model
// API: the loop, Sessions, tools and approvals are the ordinary ones; this
// adapter turns each request into a prompt for the CLI session the Session is
// mapped to, and the CLI's output back into stream chunks.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { LlmAdapter, LlmError, isContextWindowExceededError, isQuotaExceededError, resolveImageAttachmentAccess, resolveRetryPolicy, textOnlyImageText } from '@deepseek-ai/dsh-llm'
import { assistantAnsweredMessages, formatOffloadedImageBlock } from '../images.js'
import { isClockSource, isContextOnlyMessage, isSnapshotContextSource } from '../context-messages.js'
import { truncateUtf8Bytes, utf8Bytes } from '../handoff-budget.js'
import { GROUP_MEMORY_SOURCE, MEMORY_RECALL_SOURCE, MEMORY_UPDATE_SOURCE, OWN_HEADING, OWN_MEMORY_SOURCE } from '../memory-copy.js'
import { textOf } from '../text.js'
import { httpStatusOfError, isOutputConfigLimitMessage, isOverloadFailure, normalizeFailureCode } from '../overload.js'
import { engineOf, cliMode, localTeamCall, signInFor, sortEfforts } from './engines.js'
import { PROBE_FORCE_KILL_AFTER_MS } from './discover.js'
import { LoopbackMcp } from './mcp.js'
import { mayReplay } from './resume-safety.js'

async function cleanupProbeDir(dir) {
  if (typeof dir !== 'string' || dir === '') return
  const resolved = resolve(dir)
  if (dirname(resolved) !== resolve(tmpdir()) || !basename(resolved).startsWith('dsb-probe-')) return
  await rm(resolved, { recursive: true, force: true }).catch(() => {})
}

export const DEFAULT_CONTEXT_WINDOW = 200_000
const BACKGROUND_IMAGE_WINDOW = 12
const HANDOFF_HISTORY_BYTES = 24 * 1024
// A window belongs to the model, not to the Session that reported it, and the model
// card reads it from resolveModel rather than from the Session's own figures.
const windowKey = (route, model) => `${route}\u0000${model}`
// Incremental memory updates a rebuild carries when the current memory is not known.
const MEMORY_UPDATE_REPLAY_MAX = 4
const MEMORY_UPDATE_REPLAY_BYTES = 8 * 1024
// Events that prove the CLI actually accepted and began working on the dispatched turn.
// Housekeeping notices (effort, status, context, compaction, models) can fire before
// `session/prompt` is sent or trail a finished turn and must not suppress unread rollback.
const TURN_CONFIRMING_EVENTS = new Set(['text', 'thought', 'activity', 'call', 'permission', 'usage', 'done'])

const IDLE_CLOSE_MS = 10 * 60_000
// A turn whose CLI reports a tool call still running (a long build or test run)
// is not idle; only one silent this long is treated as stalled.
const ACTIVE_TOOL_CLOSE_MS = 60 * 60_000
// Brief coalescing window to batch parallel MCP tools/call requests from one CLI step.
const CALL_BATCH_WINDOW_MS = 8
const MEMORY_CONTEXT_KINDS = new Set([OWN_MEMORY_SOURCE, GROUP_MEMORY_SOURCE, MEMORY_UPDATE_SOURCE, MEMORY_RECALL_SOURCE])
const isDshOnlyContext = kind => kind === 'skill-catalog' || kind === 'runtime-context'
const keepCliMessage = message => !isDshOnlyContext(message?.source?.kind)
const toolSignature = tools => (tools ?? []).map(tool => tool.name).sort().join('\0')
// A local CLI may have already performed actions before its request fails.
const LOCAL_RETRY_POLICY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'local-agent')
const APPROVE_TOOL = 'approve_agent_action'
// Interactive user-card tools wait on human input; if a CLI's loopback MCP
// transport reconnects and retries the exact same call before the card is
// answered (even while the old SSE is still half-open), coalesce onto the
// already-pending card instead of emitting a duplicate card (#2279).
const DEDUP_OPEN_TOOLS = new Set(['ask_user'])

function stableCallArgs(value) {
  const canonical = (node, seen) => {
    if (node === null || typeof node !== 'object') return node
    if (seen.has(node)) throw new Error('circular')
    seen.add(node)
    try {
      if (Array.isArray(node)) return node.map(item => canonical(item, seen))
      const out = {}
      for (const key of Object.keys(node).sort()) {
        if (node[key] !== undefined) out[key] = canonical(node[key], seen)
      }
      return out
    } finally {
      seen.delete(node)
    }
  }
  try {
    return JSON.stringify(canonical(value ?? {}, new Set()))
  } catch {
    return undefined
  }
}
// A CLI that answers its compaction command first and condenses after (Devin) says
// that it started within this long, or it is taken to have condensed without a word.
const COMPACT_START_MS = 15_000
const HANDOFF_INTERRUPT_MS = 15_000
// What a request DS Bot makes of the CLI for itself answers to a tool call it tries.
const NO_TOOLS = 'Tools are not available for this request. Answer with text only.'

// Bridge rules appended to the team instructions a CLI session is opened with.
// Two facts the CLI's own prompt cannot know: the team's tools arrive over the
// loopback MCP server (a runtime that defers them must search/activate first),
// and scheduled tasks belong to that server alone — the CLI's native scheduler,
// cron or reminder tools act outside the user's team and invisibly to it.
// Scope: ACP prompt assembly only (`withScope` applies it only to ACP). ACP has
// no dedicated system channel, so the rules ride inside its first prompt with the
// team instructions. Codex and Claude never carry LOCAL_BRIDGE_RULES: their
// native channels pass the team's words through verbatim, and their schedule_*
// access comes only through LoopbackMcp.
const LOCAL_BRIDGE_RULES = [
  '',
  '## Working inside DS Bot',
  '- The tools of the user\'s team reach you through the MCP server named "dsbot". If they are not listed up front, discover and activate them with your tool-search facilities (such as search_tool/use_tool) before assuming they are missing.',
  '- Scheduled tasks, reminders and recurring automation for the user are created ONLY with the dsbot tools schedule_create / schedule_list / schedule_view / schedule_edit. Never use your own built-in scheduler, cron, reminder, tasks or automation tools for them: those run outside the user\'s team, and the user can neither see nor manage what they create.',
].join('\n')
const withBridgeRules = text => (typeof text !== 'string' || text === '' ? text : `${text}${LOCAL_BRIDGE_RULES}`)

// A title request never reaches the CLI.
const TITLE_ARRAY_PREFIX = 'Generate the session title from this JSON array of human messages:'
const TITLE_OBJECT_PREFIX = 'Update the session title from this JSON object:'

function firstNonEmptyLine(text) {
  return (String(text ?? '').split('\n').find(line => line.trim() !== '') ?? '').trim()
}

// DSH's session-title-llm wraps human messages in a fixed instruction line followed by
// JSON; unwrap that payload so the fallback title uses the user's message instead of
// the instruction prefix.
function extractSessionTitle(raw) {
  const trimmed = String(raw ?? '').trim()
  let jsonText
  if (trimmed.startsWith(TITLE_ARRAY_PREFIX)) jsonText = trimmed.slice(TITLE_ARRAY_PREFIX.length).trim()
  else if (trimmed.startsWith(TITLE_OBJECT_PREFIX)) jsonText = trimmed.slice(TITLE_OBJECT_PREFIX.length).trim()
  if (jsonText !== undefined) {
    try {
      const parsed = JSON.parse(jsonText)
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.messages) ? parsed.messages : undefined
      if (items !== undefined) {
        for (const item of items) {
          const line = firstNonEmptyLine(typeof item === 'string' ? item : item?.text)
          if (line !== '') return line
        }
      }
      if (typeof parsed?.currentTitle === 'string') {
        const line = firstNonEmptyLine(parsed.currentTitle)
        if (line !== '') return line
      }
    } catch { /* fall through to default */ }
    return 'Chat'
  }
  const line = firstNonEmptyLine(trimmed)
  return line === '' ? 'Chat' : line
}

function titleChunk(text) {
  const title = text.slice(0, 60)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: title },
    { type: 'block-end', index: 0, block: { type: 'text', text: title } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function digestLine(message) {
  const flat = textOf(message.content).replace(/\s+/g, ' ').trim()
  return flat === '' ? '' : `${message.role}: ${flat.slice(0, 300)}`
}

// A compaction request neither: a deterministic digest of the newest messages.
export function digestChunks(messages, finalLine = '') {
  const lines = []
  let used = 0
  for (const message of [...(messages ?? [])].reverse()) {
    if (message?.role === 'system' || !keepCliMessage(message)) continue
    const line = digestLine(message)
    if (line === '') continue
    if (lines.length > 0 && used + line.length > 8 * 1024) break
    lines.push(line)
    used += line.length
  }
  lines.reverse()
  if (finalLine !== '') lines.push(finalLine)
  const text = `[Earlier conversation, condensed]\n${lines.join('\n')}`
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// The bounded compaction digest (DS-P2-W2-1). UTF-8 byte budget for header, the omitted
// marker reserve, folded lines and protected text; the final synthetic prompt is outside it.
export const COMPACTION_FOLD_BUDGET = 8192
const DIGEST_HEADER = '[Earlier conversation, condensed]'
const DIGEST_MARKER_RESERVE = 64
const DIGEST_OVERSIZE_MARKER = '[digest: protected text exceeds budget; earlier history omitted]'
const CITATION = /\[\d+\]|\bsrc:[^\s\]]+|https?:\/\/[^\s)\]]+|[\w./-]+:\d+(?:-\d+)?/g
const byteLength = text => Buffer.byteLength(text, 'utf8')

// One older message, normalized and cut like digestChunks does, except that a cut never
// lands inside a citation token: that token is kept whole.
function foldLine(role, text) {
  const flat = text.replace(/\s+/g, ' ').trim()
  let cut = 300
  for (const match of flat.matchAll(CITATION)) {
    const end = match.index + match[0].length
    if (match.index < cut && end > cut) cut = end
  }
  return `${role}: ${flat.slice(0, cut)}`
}

// `genuine` is the history without the final synthetic prompt. Returns the digest text.
function foldDigest(genuine) {
  const rows = genuine.map(message => ({ role: message.role, text: textOf(message.content) }))
  const last = rows.length - 1
  const pendingIdx = last >= 0 && rows[last].role === 'user' ? last : -1
  const starts = []
  rows.forEach((row, index) => { if (row.role === 'user') starts.push(index) })
  const exchanges = starts.map((start, k) => ({ start, end: k + 1 < starts.length ? starts[k + 1] : rows.length }))
  const completed = exchanges.filter(exchange => exchange.start !== pendingIdx)
  const kept = new Set()
  if (completed.length < 2) rows.forEach((_, index) => kept.add(index))
  else for (const exchange of completed.slice(-2)) for (let i = exchange.start; i < exchange.end; i++) kept.add(i)
  if (pendingIdx >= 0) kept.add(pendingIdx)

  const folded = []
  const protectedLines = []
  rows.forEach((row, index) => {
    if (row.text === '') return
    if (kept.has(index)) protectedLines.push(`${row.role}: ${row.text}`)
    else folded.push(foldLine(row.role, row.text))
  })
  const protectedText = protectedLines.join('\n')
  const fixed = byteLength(DIGEST_HEADER) + 1 + DIGEST_MARKER_RESERVE
  const protectedBytes = protectedLines.reduce((sum, line) => sum + byteLength(line) + 1, 0)
  if (fixed + protectedBytes > COMPACTION_FOLD_BUDGET) {
    return [DIGEST_HEADER, DIGEST_OVERSIZE_MARKER, protectedText].join('\n')
  }
  const entries = folded.slice()
  let total = fixed + protectedBytes + entries.reduce((sum, line) => sum + byteLength(line) + 1, 0)
  let dropped = 0
  while (total > COMPACTION_FOLD_BUDGET && entries.length > 0) {
    total -= byteLength(entries.shift()) + 1
    dropped++
  }
  const marker = dropped > 0 ? [`[digest: ${dropped} earlier lines omitted]`] : []
  return [DIGEST_HEADER, ...marker, ...entries, ...(protectedText === '' ? [] : [protectedText])].join('\n')
}

// The compaction answer: the bounded digest, or the plain digestChunks one when the
// bounded helper throws. The signal carries a code only, never message text.
export function compactionChunks(messages) {
  const all = messages ?? []
  const finalLine = () => all.length === 0 ? '' : digestLine(all.at(-1))
  try {
    const folded = foldDigest(all.slice(0, -1))
    const final = finalLine()
    const text = final === '' ? folded : `${folded}\n${final}`
    return [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
  } catch {
    process.emitWarning('omb-w2-1 digest fallback', { code: 'DS_DIGEST_FALLBACK' })
    return digestChunks(all.slice(0, -1), finalLine())
  }
}

// Events a driver (or this adapter) puts on a live Session's queue. Anything else is
// discarded by screenEvent: warned about, counted, never taken for `done`.
// @typedef {{type:'text'|'thought'|'activity', text:string}} TextEvent
// @typedef {{type:'status', text:string}|{type:'idle'}} ActivityStateEvent
// @typedef {{type:'usage', usage:object}} UsageEvent
// @typedef {{type:'call', name:string, args?:any, dshCallId:string}} CallEvent
// @typedef {{type:'permission', id:string, reply:(optionId:string|null)=>void, action?:string, detail?:string, options?:object[], changes?:boolean}} PermissionEvent
// @typedef {{type:'done', reason?:string, usage?:object, turnId?:string}} DoneEvent
// @typedef {{type:'error', error:any, turnId?:string}} ErrorEvent
// @typedef {{type:'compaction', status:'started'|'completed'|'failed'}} CompactionEvent
// @typedef {{type:'context', used?:number, size?:number}|{type:'effort', effort?:string, defaultEffort?:string}} StateEvent
// Local only, never from a driver: {type:'abort', error} (the stream's own stop) and {type:'quiet'} (a compaction that said nothing).
const isText = value => typeof value === 'string'
const EVENT_CHECKS = new Map([
  ['text', event => isText(event.text)],
  ['thought', event => isText(event.text)],
  ['activity', event => isText(event.text)],
  ['status', event => isText(event.text)],
  ['idle', () => true],
  ['usage', event => event.usage !== null && typeof event.usage === 'object'],
  ['call', event => isText(event.name) && isText(event.dshCallId)],
  ['permission', event => isText(event.id) && event.id !== '' && typeof event.reply === 'function'
    && (event.options === undefined || Array.isArray(event.options))],
  ['done', () => true],
  ['error', event => event.error !== undefined && event.error !== null],
  ['compaction', event => event.status === 'started' || event.status === 'completed' || event.status === 'failed'],
  ['context', () => true],
  ['effort', () => true],
  ['abort', () => true],
  ['quiet', () => true],
])
// Why an event cannot be used, or undefined when it can. Never includes payload text.
export function eventProblem(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return { kind: 'non-object', label: event === null ? 'null' : Array.isArray(event) ? 'array' : typeof event }
  if (typeof event.type !== 'string') return { kind: 'bad-type', label: typeof event.type }
  const check = EVENT_CHECKS.get(event.type)
  if (check === undefined) return { kind: 'unknown-type', label: event.type.slice(0, 32) }
  if (!check(event)) return { kind: 'malformed', label: event.type.slice(0, 32) }
  return undefined
}
// Repeats within this window are counted, not warned.
const EVENT_WARN_EVERY_MS = 60_000

// Marks the one retry of a turn whose saved Claude conversation was gone.
const RESUME_RETRIED = Symbol('resume retried')
const CLAUDE_FLAG_RETRIES = Symbol('Claude startup flag retries')
const MAX_CLAUDE_FLAG_RETRIES = 3
const claudeFlagsRejected = session => mayReplay(session?.resumeClass)
  && (session.promptFileUnsupported === true || session.cliFlagUnsupported === true)
// Marks the one reconnect of a warm ACP worker that died before confirming a turn.
const EXIT_RETRIED = Symbol('exit retried')
const EXIT_ORPHANED = Symbol('exit orphaned')
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)
const nonNegativeInt = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined)

export class LocalAgentAdapter extends LlmAdapter {
  // deps: {rt, findExecutable, spawnEngine(kind,route,engine), record(sessionId),
  //        saveRecord, dropRecord, presetFor(sessionId), forceAskFor?(sessionId), requiredPresetFor?(sessionId),
  //        toolsFor(options), signInHint(route),
  //        usedModels(route), savedWindow(route,model), saveWindow(route,model,size),
  //        setTimeout, clearTimeout}
  // setTimeout/clearTimeout are an optional clock for the idle watchdog alone,
  // defaulting to the globals; tests inject a fake one so the watchdog's state
  // machine is stepped deterministically instead of by wall clock (#2716). The
  // pair is read at each use, so t.mock.timers keeps working for callers that
  // mock the globals after construction.
  constructor(deps) {
    super()
    this.deps = deps
    this.engines = new Map()   // route -> engine driver
    this.live = new Map()      // sessionId -> live session
    this.modelCache = new Map()
    this.modelCatalogCwds = new Map()
    this.workspaceModelProbes = new Map()
    this.workspaceModelScope = new AsyncLocalStorage()
    this.nextModelEpoch = 0
    this.globalModelEpoch = 0
    this.modelEpochs = new Map() // route -> monotonic epoch for modelCache writes
    this.closingRoutes = new Map() // route -> in-flight closeRoute promise
    this.closingSessions = new Map() // sessionId -> in-flight closeLive promise
    this.windows = new Map()   // route\0model -> the window the CLI reported for it
    this.probes = new Map()    // route -> { epoch, promise }
    this.activeProbes = new Set() // active askModels runs, so superseding probes stay protected
    this.sideRequests = new Set()
    this.approvalDecisions = new Map() // sessionId -> Map(callId -> structured approval decision)
    this.forkUnsupportedRoutes = new Set()
    this.syncingSecrets = false
    this.disposed = false
  }

  specOf(route) {
    return engineOf(route, this.deps.customAgents?.() ?? [], this.deps.profiles?.() ?? [], { home: this.deps.home ?? this.deps.rt?.home })
  }

  providerInfo(route) {
    const engine = this.specOf(route)
    return { id: route, name: engine?.name ?? route }
  }
  providerRetryPolicy() { return LOCAL_RETRY_POLICY }
  imageRequestPricing() { return undefined }

  engine(route) {
    let driver = this.engines.get(route)
    if (driver === undefined) {
      const spec = this.specOf(route)
      if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'NO_ADAPTER')
      driver = this.deps.spawnEngine(spec.kind, route, spec)
      this.engines.set(route, driver)
    }
    return driver
  }

  // What DS Bot knows of a route without starting its CLI: the CLI's default, what a
  // probe found, and what a Bot runs on. DSH and the catalog ask this for every route.
  async listModels(route) {
    const spec = this.specOf(route)
    if (spec === undefined) return []
    const supportsImage = spec.kind !== 'acp' || this.engines.get(route)?.supportsImages?.() !== false
    const inputModalities = supportsImage ? ['text', 'image'] : ['text']
    const scoped = this.workspaceModelScope.getStore()
    if (scoped?.route === route) return (await scoped.models).map(entry => ({ ...entry, provider: route, inputModalities }))
    const listed = [{ provider: route, id: 'default', name: 'CLI default' }, ...(this.modelCache.get(route) ?? [])]
    const used = (this.deps.usedModels?.(route) ?? []).filter(id => !listed.some(model => model.id === id))
    return [...listed, ...used.map(id => ({ provider: route, id, name: id }))]
      .map(entry => ({ ...entry, inputModalities }))
  }

  modelEpochOf(route) {
    return Math.max(this.globalModelEpoch, this.modelEpochs.get(route) ?? 0)
  }

  bumpModelEpoch(route) {
    const next = ++this.nextModelEpoch
    this.modelEpochs.set(route, next)
    return next
  }

  recordDiscoveredModels(route, models, { epoch, cwd, liveModel } = {}) {
    const current = this.modelEpochOf(route)
    if (epoch !== undefined && epoch !== current) return false
    const scoped = this.specOf(route)?.modelScopedThoughtLevels
    const sameWorkspace = cwd === undefined || cwd === this.modelCatalogCwds.get(route)
    if (scoped && cwd !== undefined) this.modelCatalogCwds.set(route, cwd)
    // An OpenCode session only knows its own levels; its update cannot replace a catalog probe.
    if (epoch === undefined && !(scoped && sameWorkspace && this.probes.has(route))) {
      this.bumpModelEpoch(route)
      this.probes.delete(route)
    }
    const listed = (models ?? []).filter(model => model.id !== 'default')
      .map(model => ({
        provider: route,
        id: model.id,
        name: model.name ?? model.id,
        // Every consumer of `reasoning.efforts` — the client's left-to-right
        // effort bar and this adapter's cheapest-level pick in ask() — assumes a
        // weak-to-strong list, while CLIs report their own order (Grok lists
        // xhigh first). The list is normalized here, once, at the intake.
        ...(model.reasoning ? { reasoning: { ...model.reasoning, efforts: sortEfforts(model.reasoning.efforts ?? []) } } : {}),
      }))
    this.modelCache.set(route, listed)
    if (scoped && cwd !== undefined && epoch === undefined) this.workspaceModelProbes.get(route)?.delete(`${cwd}\u0000default`)
    // Only the selected model's live options are authoritative; other entries
    // may still be filled in from a probe.
    if (scoped && cwd !== undefined && liveModel !== undefined && listed.some(entry => entry.id === liveModel)) {
      this.workspaceProbesFor(route).set(`${cwd}\u0000${liveModel}`, Promise.resolve(listed))
    }
    return true
  }

  // Asks one CLI what it serves. Failed probes can be retried; the process
  // leaves unless a Session runs on it.
  async probeModels(route, model) {
    const spec = this.specOf(route)
    if (spec === undefined) return []
    const target = spec.modelScopedThoughtLevels ? model : undefined
    for (;;) {
      const workspace = this.modelCatalogCwds.get(route)
      const cache = this.modelCache.get(route)
      const epoch = this.modelEpochOf(route)
      let entry = this.probes.get(route)
      if (cache !== undefined && entry?.epoch !== epoch) {
        if (!spec.modelScopedThoughtLevels) return this.listModels(route)
        const wanted = target === undefined ? cache.map(entry => entry.id) : cache.some(entry => entry.id === target) ? [target] : []
        if (this.engines.get(route)?.hasProbedThoughtOptions?.(workspace, wanted)) return this.listModels(route)
      }
      if (entry === undefined || entry.epoch !== epoch) {
        entry = { epoch, target, promise: undefined }
        entry.promise = this.askModels(route, epoch, workspace, target).finally(() => {
          if (this.probes.get(route) === entry) this.probes.delete(route)
        })
        this.probes.set(route, entry)
      }
      await entry.promise
      const attempted = entry.target === target
      while (this.probes.get(route) !== undefined && this.probes.get(route) !== entry) {
        entry = this.probes.get(route)
        await entry.promise
      }
      // A catalog probe may have stopped before it reached this model.
      if (target === undefined || ((attempted || entry.target === target) && this.modelCatalogCwds.get(route) === workspace)) return this.listModels(route)
    }
  }

  workspaceProbesFor(route) {
    let probes = this.workspaceModelProbes.get(route)
    if (probes === undefined) this.workspaceModelProbes.set(route, probes = new Map())
    return probes
  }

  modelsInWorkspace(route, model, cwd, { discoverDefault = false } = {}) {
    if (!this.specOf(route)?.modelScopedThoughtLevels) return undefined
    if (model === 'default' && !discoverDefault) return Promise.resolve([{ id: 'default' }])
    const probes = this.workspaceProbesFor(route)
    const key = `${cwd}\u0000${model}`
    if (probes.has(key)) return probes.get(key)
    if (cwd === this.modelCatalogCwds.get(route) && this.engines.get(route)?.hasProbedThoughtOptions?.(cwd, [model])) {
      const cached = this.modelCache.get(route)
      if (cached?.some(entry => entry.id === model)) return Promise.resolve(cached)
    }
    let complete = false
    const pending = this.askModels(route, this.modelEpochOf(route), cwd, model, {
      publishWorkspaceModels: options => { complete = model === 'default' ? options?.size > 0 : options?.has(model) === true },
    }).then(models => {
      const latest = probes.get(key)
      return latest !== undefined && latest !== pending ? latest : models
    }).finally(() => {
      if (!complete && probes.get(key) === pending) probes.delete(key)
    })
    probes.set(key, pending)
    return pending
  }

  withWorkspaceModels(route, models, run) {
    return this.workspaceModelScope.run({ route, models }, run)
  }

  async askModels(route, epoch = this.modelEpochOf(route), workspace, target, { publishWorkspaceModels } = {}) {
    const engine = this.engine(route)
    const token = { route, engine, epoch }
    const cwd = workspace ?? this.deps.probeCwd()
    this.activeProbes.add(token)
    try {
      const publishModels = models => this.recordDiscoveredModels(route, models, { epoch })
      const scoped = this.specOf(route)?.modelScopedThoughtLevels
      const models = await engine.listModels({ cwd, mcp: undefined, workspace, target, publishModels: scoped ? publishModels : undefined, publishWorkspaceModels })
      if (!scoped) publishModels(models)
      return models
    } catch {
      return []
    } finally {
      this.activeProbes.delete(token)
      if (!this.engineInUse(engine, token)) await engine.close?.({ forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS }).catch(() => {})
      if (workspace === undefined) await cleanupProbeDir(cwd)
    }
  }

  dropModelCache(route) {
    if (route === undefined) {
      this.globalModelEpoch = ++this.nextModelEpoch
      this.modelCache.clear()
      this.modelCatalogCwds.clear()
      this.workspaceModelProbes.clear()
      this.probes.clear()
      for (const engine of this.engines.values()) engine.invalidateListed?.()
    } else {
      this.bumpModelEpoch(route)
      this.modelCache.delete(route)
      this.modelCatalogCwds.delete(route)
      this.workspaceModelProbes.delete(route)
      this.probes.delete(route)
      this.engines.get(route)?.invalidateListed?.()
    }
  }

  dropWindows(route) {
    if (route === undefined) {
      this.windows.clear()
      return
    }
    const prefix = `${route}\u0000`
    for (const key of this.windows.keys()) {
      if (key.startsWith(prefix)) this.windows.delete(key)
    }
  }

  // The window a CLI last reported for this (route, model), hydrated across restarts
  // so model cards and request/context do not fall back to 200K after restart (#1896).
  windowOf(route, model) {
    const key = windowKey(route, model)
    const cached = this.windows.get(key)
    if (cached !== undefined) return cached
    const saved = positiveInt(this.deps.savedWindow?.(route, model))
    if (saved !== undefined) this.windows.set(key, saved)
    return saved
  }

  sessionCwd(sessionId, route) {
    const live = this.live.get(sessionId)
    if (live?.route === route && live?.cwd !== undefined) return live.cwd
    return this.deps.record(sessionId)?.cwd
  }

  async resolveModel(route, model) {
    const spec = this.specOf(route)
    const explicitlyScoped = this.workspaceModelScope.getStore()?.route === route
    const session = !explicitlyScoped && model !== 'default' && spec?.modelScopedThoughtLevels
      ? this.deps.rt?.ctx?.get?.('agents')?.currentInitiator?.()?.session : undefined
    const workspaceModels = session === undefined ? undefined : this.modelsInWorkspace(route, model,
      this.sessionCwd(session.id, route) ?? await this.deps.cwdFor(session.id, session))
    let listed = (await (workspaceModels ?? this.listModels(route)).catch(() => [])).find(entry => entry.id === model)
    // DSH validates the requested reasoning effort on every turn against what this
    // answers, but 'default' and used-but-unprobed entries carry no levels — after a
    // restart, before any probe ran, a Bot's saved effort then reads as unsupported.
    // A named model whose levels are not known yet gets the probe it needs first;
    // 'default' stays lazy (no CLI starts just for a model-card look). A CLI that is
    // not there fails the probe silently and the entry stays level-less, as before.
    if (!explicitlyScoped && workspaceModels === undefined && model !== 'default' && listed?.reasoning === undefined
      && (!this.modelCache.has(route) || spec?.modelScopedThoughtLevels)) {
      await this.probeModels(route, model).catch(() => [])
      listed = (await this.listModels(route).catch(() => [])).find(entry => entry.id === model)
    }
    const supportsImage = spec?.kind !== 'acp' || this.engines.get(route)?.supportsImages?.() !== false
    return {
      provider: route,
      id: model,
      name: listed?.name ?? model,
      inputModalities: supportsImage ? ['text', 'image'] : ['text'],
      context: { contextWindow: positiveInt(spec?.contextWindow) ?? this.windowOf(route, model) ?? DEFAULT_CONTEXT_WINDOW },
      // The thinking levels the engine advertises for this model, if any.
      ...(listed?.reasoning ? { reasoning: listed.reasoning } : {}),
    }
  }

  // Tears down a route's engine and live sessions (e.g. after a profile's configDir
  // or env changes, or when a profile is removed) so subsequent turns spawn fresh.
  // Any session with an in-flight turn or waiting reader fails explicitly so an
  // interrupted reply is never reported as completed and unread markers roll back.
  async closeRoute(route, reason = 'the local agent configuration changed', { code = 'LOCAL_AGENT_EXIT' } = {}) {
    const prev = this.closingRoutes.get(route)
    const run = (async () => {
      if (prev !== undefined) await prev.catch(() => {})
      this.dropModelCache(route)
      this.dropWindows(route)
      const matching = [...this.live.values()].filter(live => live.route === route)
      for (const live of matching) {
        const active = !live.started || live.state !== 'idle' || live.waiters.length > 0 || live.pending.size > 0 || live.queue.length > 0
        const error = active
          ? new LlmError(`${live.spec.name} stopped: ${reason}.`, code)
          : undefined
        if (error === undefined) this.stopTurn(live, reason)
        await this.closeLive(live, { idle: true, error }).catch(() => {})
      }
      const engine = this.engines.get(route)
      if (engine !== undefined) {
        this.engines.delete(route)
        await engine.close?.().catch(() => {})
      }
    })()
    this.closingRoutes.set(route, run)
    try {
      await run
    } finally {
      if (this.closingRoutes.get(route) === run) this.closingRoutes.delete(route)
    }
  }

  // ---------------------------------------------------------------------------
  // The live bridge for one DS Bot Session.
  async liveFor(options, preset, { checkTools = false } = {}) {
    const sessionId = String(options.sessionId)
    const route = options.provider
    const resolvePreset = typeof preset === 'function'
      ? preset
      : preset !== undefined
        ? () => preset
        : () => this.deps.presetFor?.(sessionId)
    let spec = this.specOf(route)
    if (spec === undefined) {
      const existing = this.live.get(sessionId)
      if (existing !== undefined) await this.closeLive(existing)
      throw new LlmError(`Unknown local agent ${route}`, 'LOCAL_AGENT_MISSING')
    }
    if (spec.kind === 'codex' && this.deps.prepareSecretEnvForSession !== undefined) {
      await this.deps.prepareSecretEnvForSession(sessionId, options.signal)
      options.signal?.throwIfAborted()
    }
    const closing = this.closingRoutes.get(route)
    if (closing !== undefined) {
      await closing.catch(() => {})
      options.signal?.throwIfAborted()
    }
    const closingSession = this.closingSessions.get(sessionId)
    if (closingSession !== undefined) {
      await closingSession.catch(() => {})
      options.signal?.throwIfAborted()
    }
    spec = this.specOf(route)
    if (spec === undefined) {
      const existing = this.live.get(sessionId)
      if (existing !== undefined) await this.closeLive(existing)
      throw new LlmError(`Unknown local agent ${route}`, 'LOCAL_AGENT_MISSING')
    }
    const resolveSecrets = () => spec.kind === 'codex' ? this.deps.secretEnvForSession?.(sessionId) ?? {} : {}
    let live = this.live.get(sessionId)
    let orphanedPending
    let carriedContext
    if (live !== undefined && !live.dead && live.route === route) {
      // An agent CLI can exit between the spawn and its first message (a failed
      // sign-in, for one): the cached bridge is dead, so the next call starts a
      // new process instead of writing into the one that is gone.
      if (live.engineSession?.dead === true) {
        this.rollbackUnread(live, sessionId)
        live.engineSession = undefined
        live.pumpToken = {}
        // The queue belongs to the process that is gone: the retry starts clean
        // instead of reading its exit as the new turn's failure.
        live.events.length = 0
      }
      // A CLI takes its model and permission mode when its session opens. A
      // changed secret set also requires replacing the Codex process, even mid-turn.
      // When the tool set changed and the CLI has no open GET /mcp SSE stream to
      // receive `notifications/tools/list_changed` (codex app-server opens 0 GET
      // streams, #2565), recycle an idle resumable session so the next turn cold-
      // resumes the saved thread/session and re-fetches `tools/list`.
      const canRecycleForTools = checkTools
        && (live.spec.kind === 'codex' || live.spec.kind === 'claude')
        && live.state === 'idle'
        && live.pending.size === 0
        && live.engineSession !== undefined
        && live.cliSessionId !== undefined
        && live.mcp !== undefined
        && (live.mcp.streams?.size ?? 0) === 0
        && live.servedToolSig !== undefined
      const needsToolRefresh = canRecycleForTools
        && toolSignature(this.deps.toolsFor?.(options, sessionId)) !== live.servedToolSig
      const currentPreset = resolvePreset()
      if (isDeepStrictEqual(live.secrets, resolveSecrets()) && isDeepStrictEqual(live.spec?.env ?? {}, spec.env ?? {})) {
        if ((live.model === options.model && live.preset === currentPreset && !needsToolRefresh) || live.state !== 'idle') return live
        if (Array.isArray(live.pendingContext) && live.pendingContext.length > 0) {
          carriedContext = live.pendingContext.map(entry => ({ ...entry }))
        }
      } else {
        if (live.pending.size > 0 || live.orphanedPending?.size > 0) {
          orphanedPending = new Map([
            ...(live.orphanedPending?.entries() ?? []),
            ...[...live.pending.entries()].map(([id, entry]) => [id, { name: entry.name }]),
          ])
        }
        if (Array.isArray(live.pendingContext) && live.pendingContext.length > 0) {
          carriedContext = live.pendingContext.map(entry => ({ ...entry }))
        }
        if (live.state !== 'idle') {
          await Promise.resolve(this.stopTurn(live, 'secret access changed for this conversation')).catch(() => {})
        }
      }
      await this.closeLive(live, { idle: true })
    } else if (live !== undefined) await this.closeLive(live)
    const closingBeforeSpawn = this.closingRoutes.get(route)
    if (closingBeforeSpawn !== undefined) {
      await closingBeforeSpawn.catch(() => {})
      options.signal?.throwIfAborted()
    }
    const closingSessionBeforeSpawn = this.closingSessions.get(sessionId)
    if (closingSessionBeforeSpawn !== undefined) {
      await closingSessionBeforeSpawn.catch(() => {})
      options.signal?.throwIfAborted()
    }
    spec = this.specOf(route)
    if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'LOCAL_AGENT_MISSING')
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    const record = this.deps.record(sessionId)
    const secrets = resolveSecrets()
    const effectivePreset = resolvePreset()
    // Codex warm-resumes a loaded thread with its old MCP address (#2110), and all
    // threads in one app-server share its process environment. Each live Session
    // gets its own app-server, with its authorized secrets merged into spec.env.
    const engine = spec.kind === 'codex'
      ? this.deps.spawnEngine(spec.kind, route, Object.keys(secrets).length === 0 ? spec : { ...spec, env: { ...spec.env, ...secrets } })
      : this.engine(route)
    const pendingContext = Array.isArray(record?.pendingContext)
      ? record.pendingContext.filter(entry => !isDshOnlyContext(entry.kind ?? entry.key)).map(entry => ({ ...entry }))
      : []
    if (carriedContext !== undefined) {
      const seenIds = new Set(pendingContext.map(entry => entry.id).filter(Boolean))
      for (const entry of carriedContext) {
        if (entry.id !== undefined && seenIds.has(entry.id)) continue
        pendingContext.push(entry)
      }
    }
    live = {
      sessionId, route, spec, engine, secrets, dead: false,
      record,
      cliSessionId: record?.cliSessionId,
      handed: record?.handedId,
      handedCliSessionId: record?.handedCliSessionId,
      unresolvedMessageIds: record?.unresolvedMessageIds ?? [],
      unresolvedCallIds: record?.unresolvedCallIds ?? [],
      promptHash: record?.promptHash,
      defaultEffort: record?.model === options.model ? record?.defaultEffort : undefined,
      effort: record?.effort,
      engineSession: undefined,
      mcp: undefined,
      events: [],
      waiters: [],
      pending: new Map(),   // dshCallId -> {name, mcpCallId?, reply?}
      ...(orphanedPending !== undefined ? { orphanedPending } : {}),
      started: false,
      // 'idle': no CLI turn. 'running': a prompt is in flight. 'suspended': the
      // turn waits on a bridged tool call or a permission answer.
      state: 'idle',
      // Prompts queued while a turn runs (ACP speaks one prompt at a time);
      // the drain sends the next one when the turn ends.
      queue: [],
      // Context-only messages (clock snapshots, silent notices, memory updates)
      // held until the next real prompt or settled continuation goes out.
      pendingContext,
      flushedContext: undefined,
      turnConfirmed: true,
      handedRolledBack: false,
      idle: undefined,
      cwd: record?.cwd,
      model: options.model,
      preset: effectivePreset,
      forkFrom: record?.forkFrom === true,
      forkFallbackContext: typeof record?.forkFallbackContext === 'string' && record.forkFallbackContext !== '' ? record.forkFallbackContext : undefined,
      // What the CLI reported of its own context ({used, size, stale}) and how often
      // it condensed in this Session; the parts module decides with them.
      context: record?.context,
      contextDirty: false,
      compactions: record?.compactions ?? 0,
      // Output of a request DS Bot made for itself may trail its end (Devin's
      // "Context compacted"); until the next prompt, text, thoughts and activity drop.
      mute: false,
    }
    const idleCloseMs = this.deps.idleCloseMs ?? IDLE_CLOSE_MS
    const activeToolCloseMs = Math.max(idleCloseMs, this.deps.activeToolCloseMs ?? ACTIVE_TOOL_CLOSE_MS)
    let quietMs = 0
    let toolWasRunning = false
    const arm = (ms) => {
      const setClockTimeout = this.deps.setTimeout ?? setTimeout
      live.idle = setClockTimeout(() => {
        if (live.dead) return
        quietMs += ms
        if (live.state === 'suspended') {
          live.scheduleIdle()
          return
        }
        const running = live.state === 'running'
        const toolRunning = running && live.engine.toolRunning?.(live.engineSession) === true
        if (toolRunning && quietMs < activeToolCloseMs) {
          toolWasRunning = true
          arm(Math.min(idleCloseMs, activeToolCloseMs - quietMs))
          return
        }
        if (running && !toolRunning && toolWasRunning) {
          live.scheduleIdle()
          return
        }
        const error = running
          ? new LlmError(`${live.spec.name} stalled: no activity before the local-agent idle timeout.`, 'LOCAL_AGENT_EXIT')
          : undefined
        void this.closeLive(live, { idle: true, error })
      }, ms)
      live.idle.unref?.()
    }
    live.scheduleIdle = () => {
      const clearClockTimeout = this.deps.clearTimeout ?? clearTimeout
      clearClockTimeout(live.idle)
      quietMs = 0
      toolWasRunning = false
      if (live.dead || !(idleCloseMs > 0)) return
      arm(idleCloseMs)
    }
    live.push = (event) => {
      if (live.dead) return
      if (TURN_CONFIRMING_EVENTS.has(event?.type)) {
        const hadFlushed = live.flushedContext !== undefined
        live.turnConfirmed = true
        live.flushedContext = undefined
        if (hadFlushed) {
          live.contextDirty = false
          this.deps.saveRecord(live.sessionId, this.recordOf(live))
        }
      }
      this.observe(live, event)
      if (event?.type === 'models') return
      if (live.mute && live.state === 'idle' && (event?.type === 'text' || event?.type === 'thought' || event?.type === 'activity' || event?.type === 'status')) return
      live.scheduleIdle()
      const waiter = live.waiters.shift()
      if (waiter !== undefined) waiter(event)
      else live.events.push(event)
    }
    live.next = () => (live.events.length > 0 ? Promise.resolve(live.events.shift()) : new Promise(resolve => live.waiters.push(resolve)))
    this.live.set(sessionId, live)
    return live
  }

  // Every event a loop reads passes here first. false: the event was discarded and the
  // loop goes on with the next one. Rollback (deps.eventValidation === 'warn-only'):
  // warn, but keep what the loops could always handle; a permission is never kept.
  screenEvent(live, event) {
    const problem = eventProblem(event)
    if (problem === undefined) return true
    this.eventDiscards = (this.eventDiscards ?? 0) + 1
    const now = this.deps.now?.() ?? Date.now()
    if (this.eventWarnedAt === undefined || now - this.eventWarnedAt >= EVENT_WARN_EVERY_MS) {
      this.eventWarnedAt = now
      this.deps.rt?.warn?.(`local agent event discarded (${problem.kind}: ${problem.label}); ${this.eventDiscards} discarded so far`)
    }
    if (event?.type === 'permission' && typeof event.reply === 'function') {
      try { event.reply(null) } catch { /* the CLI is gone */ }
    }
    // Rollback: an unknown type is kept, as it always was (`default: break`).
    if (this.deps.eventValidation === 'warn-only' && problem.kind === 'unknown-type') return true
    return false
  }

  // A Session's record: its CLI session, what was handed to it, and what the CLI said
  // about its context.
  recordOf(live, extra = {}) {
    return {
      route: live.route,
      cliSessionId: live.cliSessionId,
      cwd: live.cwd,
      handedId: live.handed,
      ...(live.handedCliSessionId === undefined ? {} : { handedCliSessionId: live.handedCliSessionId }),
      ...(live.unresolvedCallIds?.length > 0 ? { unresolvedCallIds: live.unresolvedCallIds } : {}),
      ...(live.unresolvedMessageIds?.length > 0 ? { unresolvedMessageIds: live.unresolvedMessageIds } : {}),
      promptHash: live.promptHash,
      model: live.model,
      ...(live.defaultEffort === undefined ? {} : { defaultEffort: live.defaultEffort }),
      ...(live.effort === undefined ? {} : { effort: live.effort }),
      ...(live.forkFrom === true ? { forkFrom: true } : {}),
      ...(typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== '' ? { forkFallbackContext: live.forkFallbackContext } : {}),
      ...(live.context === undefined ? {} : { context: live.context }),
      ...(live.compactions > 0 ? { compactions: live.compactions } : {}),
      ...(Array.isArray(live.pendingContext) && live.pendingContext.length > 0 ? { pendingContext: live.pendingContext.map(entry => ({ ...entry })) } : {}),
      ...extra,
    }
  }

  // The CLI's own word on its context. A size it reports replaces the default
  // window; a compaction makes the last figure stale until the CLI reports again,
  // except where it reported during the compaction itself (Codex).
  observe(live, event) {
    if (event?.type === 'models') {
      if (Array.isArray(event.models) && event.models.length > 0) this.recordDiscoveredModels(live.route, event.models, { cwd: live.cwd, liveModel: event.liveModel })
      return
    }
    if (event?.type === 'effort') {
      if (event.defaultEffort !== undefined) live.defaultEffort = event.defaultEffort
      live.effort = event.effort
      live.contextDirty = false
      this.deps.saveRecord(live.sessionId, this.recordOf(live))
      return
    }
    if (event?.type === 'context') {
      // A size the CLI reports now, as against one carried by the Session from its
      // record: only the former is this model's window.
      const reported = positiveInt(event.size)
      const size = reported ?? live.context?.size
      const used = nonNegativeInt(event.used)
      live.context = used !== undefined
        ? { used, ...(size === undefined ? {} : { size }) }
        : { ...live.context, ...(size === undefined ? {} : { size }) }
      // The same figure is the model's window: the model card and the percentage it
      // renders read it from resolveModel, so it is kept for the route and model this
      // Session runs, not for this Session alone (#1823). A usage-only report carries
      // no size, and the Session may still hold the size of the model it ran before:
      // publishing that one under this model's key would give the new model a window
      // nothing has reported for it.
      if (reported !== undefined && this.windowOf(live.route, live.model) !== reported) {
        this.windows.set(windowKey(live.route, live.model), reported)
        this.deps.saveWindow?.(live.route, live.model, reported)
      }
      live.contextDirty = true
      this.deps.patchRecord?.(live.sessionId, { context: live.context })
      return
    }
    if (event?.type !== 'compaction') return
    if (event.status === 'started') {
      live.compacting = { before: live.context }
      live.context = { ...live.context, stale: true }
      return
    }
    const during = live.compacting
    live.compacting = undefined
    if (event.status !== 'completed') {
      if (during !== undefined && live.context?.stale === true) live.context = during.before
      return
    }
    live.compactions += 1
    if (during === undefined) live.context = { ...live.context, stale: true }
    // An ACP agent read the team instructions as a prompt, which a compaction may
    // have condensed away: the next prompt carries them again.
    if (live.spec.kind === 'acp') live.promptHash = undefined
    // Drop pre-compaction memory updates/snapshots from pendingContext; the next
    // step in the new epoch injects fresh full own+group memory snapshots.
    if (Array.isArray(live.pendingContext) && live.pendingContext.length > 0) {
      live.pendingContext = live.pendingContext.filter(entry => !MEMORY_CONTEXT_KINDS.has(entry.kind ?? entry.key))
    }
    live.contextDirty = false
    this.deps.saveRecord(live.sessionId, this.recordOf(live))
    this.deps.onCompaction?.(live.sessionId, { compactions: live.compactions, kind: live.spec.kind, reason: 'cli-self-compact' })
  }

  // Persist the latest CLI context sample once a turn settles, suspends for bridged
  // work/approval, or before closing the bridge so patchRecord-only updates survive
  // a restart without saving state on every stream delta.
  flushContext(live) {
    if (!live?.contextDirty || live.context === undefined || live.sessionId === undefined) return
    live.contextDirty = false
    if (this.deps.record(live.sessionId) !== undefined) this.deps.saveRecord(live.sessionId, this.recordOf(live))
  }

  // {used, size, compactions} of a Session's CLI session; `used` is undefined while
  // the CLI has not said how full it is since it last condensed.
  contextOf(sessionId) {
    const live = this.live.get(sessionId)
    const record = live === undefined ? this.deps.record(sessionId) : undefined
    const context = live?.context ?? record?.context
    const compactions = live?.compactions ?? record?.compactions ?? 0
    if (context === undefined && compactions === 0) return undefined
    return {
      ...(context?.stale === true || context?.used === undefined ? {} : { used: context.used }),
      ...(context?.size === undefined ? {} : { size: context.size }),
      compactions,
    }
  }

  engineInUse(engine, except) {
    return [...this.live.values()].some(other => other.engine === engine && !other.dead)
      || [...this.sideRequests].some(request => request !== except && request.engine === engine)
      || [...this.activeProbes].some(probe => probe !== except && probe.engine === engine)
  }

  async closeLive(live, { idle = false, error } = {}) {
    if (live.dead) return
    this.flushContext(live)
    live.dead = true
    const clearClockTimeout = this.deps.clearTimeout ?? clearTimeout
    clearClockTimeout(live.idle)
    if (error !== undefined) {
      live.closeFailure = { type: 'error', error }
      void this.stopTurn(live, error.message)
    }
    if (this.live.get(live.sessionId) === live) this.live.delete(live.sessionId)
    this.approvalDecisions.delete(String(live.sessionId))
    live.engine.forget?.(live.sessionId)
    if (error !== undefined && Object.hasOwn(live, 'handedBefore')) this.rollbackUnread(live, live.sessionId)
    live.mcp?.close()
    if (idle) {
      // The CLI session survives on the agent side; the process leaves and the
      // next prompt resumes it.
      live.engineSession = undefined
      live.started = false
    }
    for (const waiter of live.waiters.splice(0)) waiter(live.closeFailure ?? { type: 'done', reason: 'stop' })
    const stillUsed = this.engineInUse(live.engine)
    if (!stillUsed) {
      const prev = this.closingSessions.get(live.sessionId)
      const closing = (async () => {
        await live.engine.close?.().catch(() => {})
        if (prev !== undefined) await prev.catch(() => {})
      })()
      this.closingSessions.set(live.sessionId, closing)
      try {
        await closing
      } finally {
        if (this.closingSessions.get(live.sessionId) === closing) this.closingSessions.delete(live.sessionId)
      }
    }
  }

  // Only driver permission callbacks populate this evidence; MCP/model arguments cannot.
  approvalEvidence(sessionId, callId) {
    const live = this.live.get(String(sessionId))
    if (!live || live.dead || !live.engineSession || live.engineSession.dead) return undefined
    return live.pending.get(callId)?.approvalEvidence
  }

  // The approval tool reports its outcome through this in-process channel too:
  // under PTC the model-facing run_code text is a rendering (and may carry
  // sandbox hints), never the structured value the decision belongs to.
  recordApprovalDecision(sessionId, callId, decision) {
    if (sessionId === undefined || callId === undefined || decision !== 'allow') return
    const sid = String(sessionId)
    let byCall = this.approvalDecisions.get(sid)
    if (byCall === undefined) this.approvalDecisions.set(sid, byCall = new Map())
    byCall.set(String(callId), decision)
  }

  consumeApprovalDecision(sessionId, callId) {
    const byCall = this.approvalDecisions.get(String(sessionId))
    const decision = byCall?.get(String(callId))
    if (decision !== undefined) byCall.delete(String(callId))
    if (byCall?.size === 0) this.approvalDecisions.delete(String(sessionId))
    return decision
  }

  // The turn under way ends: the CLI stops, and a call it waits on gets an answer.
  stopTurn(live, reason) {
    live.state = 'idle'
    live.stopped = true
    // A stopped turn may hold the longer running-tool deadline; idle again starts the idle one.
    live.scheduleIdle?.()
    live.queue.length = 0
    const stopped = live.engineSession === undefined ? undefined : live.engine.cancel?.(live.engineSession)
    live.mcp?.failAll(new Error(reason))
    for (const pending of live.pending.values()) pending.resolve({ text: reason, isError: true })
    live.pending.clear()
    // Approval decisions of the stopped turn have no resolve left to consume
    // them; keeping them would only ever leak memory.
    if (live.sessionId !== undefined) this.approvalDecisions.delete(String(live.sessionId))
    return stopped
  }

  // Close idle Codex app-servers whose secret environment changed so revoked or
  // rotated values do not linger in a live process for the idle window. Active
  // or suspended turns replace their process on the next step in liveFor().
  async secretsChanged() {
    if (this.disposed || this.syncingSecrets) return
    this.syncingSecrets = true
    try {
      const closing = []
      for (const live of Array.from(this.live.values())) {
        if (live.dead || live.spec.kind !== 'codex') continue
        if (live.state !== 'idle' || live.pending.size > 0) continue
        const next = this.deps.secretEnvForSession?.(live.sessionId) ?? {}
        if (!isDeepStrictEqual(live.secrets, next)) {
          closing.push(this.closeLive(live, { idle: true }).catch(() => {}))
        }
      }
      if (closing.length > 0) await Promise.all(closing)
    } finally {
      this.syncingSecrets = false
    }
  }

  // The Session left this CLI: its part moved on. Its process leaves; the CLI session
  // and its record stay, so opening that part again resumes it.
  async closeSession(sessionId, reason = 'the conversation moved on') {
    const key = String(sessionId)
    const live = this.live.get(key)
    if (live !== undefined) {
      this.stopTurn(live, reason)
      await this.closeLive(live, { idle: true })
      return
    }
    const closing = this.closingSessions.get(key)
    if (closing !== undefined) await closing.catch(() => {})
  }

  isForkUnsupported(route) {
    return this.forkUnsupportedRoutes.has(route) || this.engines.get(route)?.forkSupported === false
  }

  // Forks a local CLI session natively when the engine supports it (Codex `thread/fork`
  // or Claude `--resume <id> --fork-session`) so a background task inherits parent context.
  // Returns `{ cliSessionId }` on success, or `undefined` to fall back to a fresh Session.
  async forkSession(fromSessionId, toSessionId, { cwd, model, fallbackContext } = {}) {
    const fromId = String(fromSessionId ?? '')
    const toId = String(toSessionId ?? '')
    if (fromId === '' || toId === '') return undefined
    const sourceLive = this.live.get(fromId)
    const sourceRecord = this.deps.record(fromId)
    const route = sourceLive?.route ?? sourceRecord?.route
    const sourceCliId = sourceLive?.cliSessionId ?? sourceRecord?.cliSessionId
    if (!route || !sourceCliId) return undefined
    const spec = this.specOf(route)
    if (spec === undefined) return undefined
    if (this.isForkUnsupported(route) || sourceLive?.engine?.forkSupported === false) {
      this.forkUnsupportedRoutes.add(route)
      return undefined
    }
    const resolvedCwd = cwd ?? sourceLive?.cwd ?? sourceRecord?.cwd ?? await this.deps.cwdFor(toId)
    const resolvedModel = model ?? sourceLive?.model ?? sourceRecord?.model
    if (spec.kind === 'codex') {
      // Prefer the live parent session's existing Codex app-server so we neither spawn
      // an extra persistent child process nor miss un-flushed in-memory thread state.
      const engine = sourceLive?.engine ?? this.engine(route)
      if (engine.forkSupported === false || typeof engine.fork !== 'function') {
        if (engine.forkSupported === false) this.forkUnsupportedRoutes.add(route)
        return undefined
      }
      const preset = this.deps.presetFor(toId)
      const mode = cliMode('codex', preset)
      const forked = await engine.fork(sourceCliId, toId, {
        cwd: resolvedCwd,
        mode,
        model: resolvedModel,
        review: this.deps.reviewFor?.(toId) === true || this.deps.forceAskFor?.(toId) === true,
      })
      if (engine.forkSupported === false) this.forkUnsupportedRoutes.add(route)
      if (!forked?.cliSessionId) return undefined
      this.deps.saveRecord(toId, {
        route,
        cliSessionId: forked.cliSessionId,
        cwd: resolvedCwd,
        model: resolvedModel,
        compactions: 0,
      })
      return forked
    }
    if (spec.kind === 'claude') {
      // Claude forks lazily on first spawn via `--resume <sourceCliId> --fork-session`,
      // receiving a fresh `cliSessionId` on `system/init`. Retain optional `fallbackContext`
      // only until init succeeds so if `--fork-session` is rejected, we fall back to a
      // fresh CLI session with parent context instead of failing or resuming the parent.
      const trimmedFallback = typeof fallbackContext === 'string' ? fallbackContext.trim() : ''
      this.deps.saveRecord(toId, {
        route,
        cliSessionId: sourceCliId,
        forkFrom: true,
        ...(trimmedFallback !== '' ? { forkFallbackContext: trimmedFallback } : {}),
        cwd: resolvedCwd,
        model: resolvedModel,
        compactions: 0,
      })
      return { cliSessionId: sourceCliId, deferred: true }
    }
    return undefined
  }

  // Restore staged context only when the CLI has not accepted the input.
  rollbackUnread(live, sessionId, failed = false) {
    const restoreContext = () => {
      const existing = live.pendingContext ?? []
      const seenIds = new Set(existing.map(entry => entry.id).filter(Boolean))
      const snapshotKeys = new Set(existing.map(entry => entry.key).filter(Boolean))
      const restored = (live.flushedContext ?? []).filter(entry =>
        (entry.id === undefined || !seenIds.has(entry.id)) && (entry.key === undefined || !snapshotKeys.has(entry.key)))
      live.pendingContext = [...restored, ...existing]
      live.flushedContext = undefined
    }
    if (live.spec.kind !== 'claude') {
      if (live.turnConfirmed === false && Object.hasOwn(live, 'handedBefore') && live.handedRolledBack !== true) {
        live.handedRolledBack = true
        live.handed = live.handedBefore
        live.handedCliSessionId = live.handedCliSessionBefore
        live.promptHash = live.promptHashBefore
        restoreContext()
        live.contextDirty = false
        this.deps.saveRecord(sessionId, this.recordOf(live))
      }
      return
    }
    const session = live.engineSession
    if (session?.rolledBack === true) return
    if (!failed && (session?.dead !== true || (session.cliSessionId !== undefined && live.state === 'idle'))) return
    if (session !== undefined) session.rolledBack = true
    live.resumeClass = session?.resumeClass ?? 'unknown'
    const safeToReplay = mayReplay(live.resumeClass)
    const retryWithSameSession = session?.forkUnsupported !== true && claudeFlagsRejected(session)
    live.retryClaudeFlags = retryWithSameSession
    if (safeToReplay) {
      restoreContext()
      if (session?.forkUnsupported === true) this.forkUnsupportedRoutes.add(live.route)
      if (live.forkFrom === true && !retryWithSameSession) {
        live.forkFrom = false
        live.applyForkFallback = true
      }
      live.promptHash = live.promptHashBefore
    } else {
      live.flushedContext = undefined
      live.forkFrom = false
      live.forkFallbackContext = undefined
      live.applyForkFallback = false
      live.unresolvedMessageIds = [...new Set([...live.unresolvedMessageIds, ...(live.turnMessageIds ?? [])])]
    }
    if (!retryWithSameSession) {
      live.cliSessionId = undefined
      live.context = live.context?.size === undefined ? undefined : { size: live.context.size }
      live.compactions = 0
    }
    live.handedSessionAwaitingId = undefined
    live.handed = safeToReplay && !retryWithSameSession ? undefined : live.handedBefore
    live.handedCliSessionId = safeToReplay && !retryWithSameSession ? undefined : live.handedCliSessionBefore
    live.unresolvedCallIds = [...new Set([...live.unresolvedCallIds, ...live.pending.keys()])]
    live.pending.clear()
    live.queue.length = 0
    live.continuation = undefined
    live.turnTag = undefined
    live.state = 'idle'
    live.pumpToken = undefined
    live.events.length = 0
    live.engine.forget?.(String(sessionId))
    live.engineSession = undefined
    live.started = false
    live.contextDirty = false
    this.deps.saveRecord(sessionId, this.recordOf(live))
  }

  notifyToolsChanged(sessionId) {
    const targets = sessionId !== undefined
      ? [this.live.get(String(sessionId))].filter(Boolean)
      : [...this.live.values()]
    for (const live of targets) {
      if (live.mcp === undefined) continue
      const sig = toolSignature(live.tools?.())
      if (live.servedToolSig === sig) continue
      if ((live.mcp.streams?.size ?? 0) > 0 && live.notifiedToolSig === sig) continue
      // Track SSE notifications separately from `servedToolSig` (which updates only
      // when `tools/list` actually runs): if an SSE client disconnects before
      // fetching `tools/list`, the next idle non-SSE turn still detects
      // `servedToolSig !== currentSig` and recycles cleanly (#2565).
      if (live.mcp.notifyToolsChanged() > 0) live.notifiedToolSig = sig
    }
  }

  // The loopback MCP server for one live session; tools/call lands in its event queue.
  // `tools` lists the current turn's tools; the server outlives the turn that
  // started it, so tools/list reads the latest one.
  async ensureMcp(live, tools) {
    live.tools = tools
    const sig = toolSignature(tools?.())
    if (live.mcp !== undefined) {
      if (live.servedToolSig !== undefined && live.servedToolSig !== sig) {
        if (!((live.mcp.streams?.size ?? 0) > 0 && live.notifiedToolSig === sig)) {
          if (live.mcp.notifyToolsChanged() > 0) live.notifiedToolSig = sig
        }
      } else if (live.servedToolSig === undefined) {
        live.servedToolSig = sig
      }
      return live.mcp
    }
    live.servedToolSig = sig
    live.notifiedToolSig = undefined
    const mcp = new LoopbackMcp(() => live.tools(), ({ name, arguments: args, callId }) => {
      const argsKey = stableCallArgs(args)
      if (argsKey !== undefined) {
        for (const entry of live.pending.values()) {
          if (entry.name !== name || entry.argsKey !== argsKey) continue
          if (entry.detached !== true && !DEDUP_OPEN_TOOLS.has(name)) continue
          return new Promise((resolve) => {
            entry.waiters.set(callId, resolve)
            entry.detached = false
            entry.mcpCallId = callId
          })
        }
      }
      const dshCallId = `dsbot-${callId}`
      return new Promise((resolve) => {
        const waiters = new Map([[callId, resolve]])
        let resolved = false
        live.pending.set(dshCallId, {
          name,
          argsKey,
          mcpCallId: callId,
          waiters,
          detached: false,
          resolve: (result) => {
            if (resolved) return
            resolved = true
            const pendingWaiters = [...waiters.values()]
            waiters.clear()
            for (const waiter of pendingWaiters) waiter(result)
          },
        })
        live.push({ type: 'call', name, args, dshCallId })
      })
    }, {
      schemaBudget: live.spec?.mcpSchemaBudget,
      onToolsListed: (listed) => {
        const listedSig = toolSignature(listed)
        live.servedToolSig = listedSig
        live.notifiedToolSig = listedSig
      },
      onStreamsEmpty: () => {
        live.notifiedToolSig = undefined
      },
      onCallClosed: (closedCallId) => {
        for (const entry of live.pending.values()) {
          if (!entry.waiters?.delete(closedCallId)) continue
          if (entry.waiters.size === 0) entry.detached = true
          break
        }
      },
    })
    await mcp.listen()
    live.mcp = mcp
    return mcp
  }

  // ---------------------------------------------------------------------------
  async *stream(options) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (options.purpose === 'session-title') {
      const first = (options.messages ?? []).find(message => message.role === 'user')
      yield* titleChunk(extractSessionTitle(textOf(first?.content)))
      return
    }
    if (options.purpose === 'compaction') {
      yield* compactionChunks(options.messages?.filter(keepCliMessage))
      return
    }
    // A part-switch handoff note degrades to the same one-shot digest rather than ever
    // opening a turn on the live CLI session it would freeze behind.
    if (options.purpose === 'handoff') {
      yield* digestChunks(options.messages)
      return
    }
    // The steward needs a JSON decision a digest can never be; local parts ask their
    // CLI through a one-off session instead, so a steward request reaching the live
    // adapter is a routing bug worth failing loudly.
    if (options.purpose === 'steward') {
      throw new LlmError('steward decisions must not run on a live local-agent session', 'INVALID_REQUEST')
    }
    if (options.purpose === 'aside') {
      throw new LlmError('aside requests must not run on a live local-agent session', 'INVALID_REQUEST')
    }
    // Auto review asks the Session's route to judge an action its live CLI is
    // waiting on; that request would queue behind the very turn it reviews.
    if (options.purpose === 'auto-review') {
      throw new LlmError('Auto review needs a model API; a local agent cannot review its own actions', 'INVALID_REQUEST')
    }
    const sessionId = options.sessionId
    if (sessionId === undefined) throw new LlmError('a local agent request needs a session', 'INVALID_REQUEST')
    const live = await this.liveFor(options, undefined, { checkTools: true })
    const hadWarmEngineSession = live.engineSession !== undefined

    // The unresolved ids cover both accepted actions and actions with unknown outcomes.
    const excluded = new Set(live.unresolvedMessageIds)
    const excludedCalls = new Set(live.unresolvedCallIds)
    let unresolved = false
    const messages = (options.messages ?? []).filter(message => {
      if (message.role === 'tool' && excludedCalls.has(message.toolCallId)) return false
      if (excluded.size > 0 && excluded.has(message.id)) { unresolved = true; return false }
      if (message.role === 'user') unresolved = false
      return !unresolved || message.role === 'system'
    })
    const latestUser = (options.messages ?? []).findLast(message => keepCliMessage(message) && message.role === 'user' && !isContextOnlyMessage(message))
    if (latestUser !== undefined && !messages.includes(latestUser)) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    // What the request carries past the last handed message: an ACP input still in
    // the queue counts as handed once drain sends it. When the marker is gone, or it
    // was handed to another CLI session, the CLI session is stale or new: it gets a
    // rebuild instead of a delta.
    const handedId = () => live.queue.at(-1)?.delivery?.id ?? live.handed
    let at = -1
    let lookupFailed = false
    try {
      const handed = handedId()
      if (handed !== undefined) at = messages.findIndex(message => message.id === handed)
    } catch {
      lookupFailed = true
      this.deps.rt?.warn?.('LOCAL_AGENT_CONTEXT_REBUILD')
    }
    const needsRebuild = () => handedId() === undefined || live.handedCliSessionId === undefined
      || live.handedCliSessionId !== live.cliSessionId || at === -1
    let fresh = needsRebuild()
    const currentAt = messages.findLastIndex(message => keepCliMessage(message) && message.role === 'user' && (!isContextOnlyMessage(message) || message.source?.handoff === true))
    const hasCurrentInput = currentAt > at
    if ((fresh && (!hasCurrentInput || lookupFailed)) || (!fresh && live.state === 'idle' && at === messages.length - 1)) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const inputAt = () => fresh && at === -1 ? currentAt : at + 1
    if (live.state === 'idle') {
      live.handedBefore = live.handed
      live.handedCliSessionBefore = live.handedCliSessionId
      live.promptHashBefore = live.promptHash
      live.handedRolledBack = false
      live.turnMessageIds = []
    }
    const rememberInput = () => {
      const input = messages.slice(inputAt())
      live.turnMessageIds = [...new Set([...(live.turnMessageIds ?? []), ...input.map(message => message.id).filter(id => id !== undefined)])]
    }
    rememberInput()

    if (!fresh && live.state === 'idle' && live.queue.length === 0) {
      const onlyContext = messages.slice(at + 1)
      const cliContext = onlyContext.filter(keepCliMessage)
      if (cliContext.every(message => (isContextOnlyMessage(message) && message.source?.handoff !== true) || message.role === 'system')) {
        stagePendingContext(live, cliContext.filter(isContextOnlyMessage))
        const last = onlyContext.at(-1)
        if (last?.id !== undefined && live.closeFailure === undefined) this.markHanded(live, last.id, live.promptHash)
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }

    const rawSystem = messages.filter(message => message.role === 'system' && keepCliMessage(message)).map(message => textOf(message.content)).join('\n').trim()
    const hasMemoryDelta = messages.some(message => message.source?.kind === OWN_MEMORY_SOURCE || message.source?.kind === MEMORY_UPDATE_SOURCE || message.source?.kind === GROUP_MEMORY_SOURCE)
    const mcp = await this.ensureMcp(live, () => this.deps.toolsFor(options, sessionId))
    const cwd = live.cwd ?? await this.deps.cwdFor(sessionId)
    live.cwd = cwd
    const extraDirs = this.deps.extraDirsFor?.(sessionId) ?? []
    const extraDirsSig = JSON.stringify(extraDirs)
    // Claude Code takes extra workspace roots as `--add-dir` spawn flags, so when a
    // user changes them between turns, recycle an idle process so the next resume
    // picks up the new directories.
    if (live.engineSession !== undefined && live.spec.kind === 'claude' && live.state === 'idle' && live.extraDirsSig !== extraDirsSig) {
      const stale = live.engineSession
      live.engineSession = undefined
      live.pumpToken = undefined
      live.events.length = 0
      await live.engine.closeSession?.(stale).catch(() => {})
      live.engine.forget?.(sessionId)
    }

    if (live.engineSession === undefined && live.forkFrom === true && (live.engine.forkSupported === false || this.isForkUnsupported(live.route))) {
      // Another task already discovered this CLI rejects `--fork-session`:
      // convert this staged deferred fork directly to a fresh session with its
      // retained fallbackContext instead of throwing in engine.open().
      live.forkFrom = false
      live.cliSessionId = undefined
      live.handed = undefined
      live.promptHash = undefined
      if (typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== '') {
        live.applyForkFallback = true
      }
      live.contextDirty = false
      this.deps.saveRecord(sessionId, this.recordOf(live))
    }
    const priorCliId = live.cliSessionId
    const freshCli = priorCliId === undefined
    let freshMemory
    let memoryRefreshed = false
    let appliedMemory = { system: rawSystem, note: '' }
    // The bridge rules join only the instructions an ACP session will read inside
    // its own prompt: every other kind passes the team's words verbatim through
    // its native channel, and the hash below always describes what that channel sent.
    const withScope = text => (live.spec.kind === 'acp' ? withBridgeRules(text) : text)
    let system = withScope(rawSystem)
    let promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    let instructions = system === '' ? undefined : system
    const refreshMemory = () => {
      if (memoryRefreshed) return
      memoryRefreshed = true
      freshMemory = this.deps.freshMemoryView?.(sessionId)
      if (freshMemory === undefined) return
      appliedMemory = applyFreshMemory(rawSystem, freshMemory)
      system = withScope(appliedMemory.system)
      instructions = system === '' ? undefined : system
      promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    }
    // When starting a fresh CLI session that rebuilds history with memory changes
    // (including Claude's retry after a resume it may replay), refresh the authorized
    // memory snapshot before open() so deleted entries never resurrect from an old prompt.
    if ((fresh || options[RESUME_RETRIED] === true) && (options[RESUME_RETRIED] === true || hasMemoryDelta)) {
      refreshMemory()
    }
    const switchOnResumeLost = this.deps.switchOnResumeLost?.(sessionId) === true
    const forkFallback = live.applyForkFallback === true && typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== ''
      ? live.forkFallbackContext
      : undefined
    let resumeDropped = false
    let nativeOpenInstructions
    if (live.engineSession === undefined) {
      const isForkOpen = live.forkFrom === true && priorCliId !== undefined
      if (live.spec.kind === 'claude') nativeOpenInstructions = instructions
      await this.openEngineSession(live, sessionId, permissionArgs => ({
        cwd,
        extraDirs,
        mcp,
        resumeId: priorCliId,
        forkSession: isForkOpen,
        resumeOnly: switchOnResumeLost && priorCliId !== undefined && !isForkOpen,
        ...permissionArgs,
        model: options.model,
        defaultEffort: live.defaultEffort,
        effort: live.effort,
        // Codex carries the team instructions as developer config on a new
        // thread (including when thread/resume falls back to thread/start, where
        // the callback refreshes memory before thread/start sends startup config;
        // thread/resume itself ignores `instructions`); Claude gets them
        // appended at spawn; ACP reads them in the first prompt below.
        instructions: live.spec.kind === 'codex'
          ? () => {
              if (!freshCli) refreshMemory()
              nativeOpenInstructions = instructions
              return instructions
            }
          : undefined,
        system: live.spec.kind === 'claude' ? instructions : undefined,
      }), {
        onOpenError: async (error) => {
          this.rollbackUnread(live, sessionId, true)
          if (live.spec.kind === 'codex' || error?.code === 'LOCAL_AGENT_SESSION_LOST') await this.closeLive(live)
          if (live.spec.kind === 'claude') throw unknownOutcome(toLlmError(error, live))
        },
      })
      live.extraDirsSig = extraDirsSig
      if (live.dead || live.engineSession === undefined) {
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
      }
      // A resumed CLI reports its id only with `system/init`: keep the saved one
      // in the meantime, or a resume that fails would erase it. When DS Bot owns
      // the Bot part, a lost CLI session escalates to a formal `runtime-lost` part
      // switch instead of silently replaying inside the same part.
      const reportedId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
      if (!freshCli && !isForkOpen && (live.engineSession.resumed === false || (reportedId !== undefined && reportedId !== priorCliId))) {
        if (switchOnResumeLost) {
          const opened = live.engineSession
          live.engineSession = undefined
          await live.engine.closeSession?.(opened).catch(() => {})
          live.engine.forget?.(sessionId)
          await this.closeLive(live)
          throw new LlmError('the saved local agent session could not be resumed', 'LOCAL_AGENT_SESSION_LOST')
        }
        resumeDropped = true
        live.context = live.context?.size === undefined ? undefined : { size: live.context.size }
        live.compactions = 0
        live.promptHash = undefined
        refreshMemory()
        this.deps.onCompaction?.(sessionId, { compactions: 0, kind: live.spec.kind, reason: 'resume-dropped' })
        this.deps.rt?.warn?.('local-agents: %s did not resume session %s for %s (opened %s); replaying conversation history', live.spec.kind, priorCliId, sessionId, reportedId ?? 'new')
      }
      if (reportedId !== undefined) {
        live.cliSessionId = reportedId
        if (isForkOpen) live.forkFrom = false
      }
      if (live.spec.kind === 'acp') {
        if (live.engineSession.defaultEffort !== undefined) live.defaultEffort = live.engineSession.defaultEffort
        live.effort = live.engineSession.effort
      }
      const discovered = live.engine.discoveredModels?.(live.engineSession)
      if (Array.isArray(discovered) && discovered.length > 0) this.recordDiscoveredModels(live.route, discovered, {
        cwd: live.cwd, liveModel: live.engineSession.liveModel,
      })
      live.started = true
      // The session's events feed this Session's queue: a call from any engine
      // kind reaches drain() through live.next().
      const session = live.engineSession
      const token = live.pumpToken = {}
      void (async () => {
        while (live.pumpToken === token && !live.dead) {
          const event = await session.next()
          if (live.pumpToken === token && !live.dead) live.push(event)
        }
      })()
      if (live.spec.kind === 'claude' && instructions !== undefined) live.promptHash = promptHash
      else if (live.spec.kind === 'codex' && (freshCli || resumeDropped) && instructions !== undefined) live.promptHash = promptHash
      live.contextDirty = false
      this.deps.saveRecord(sessionId, this.recordOf(live, { cwd, model: options.model }))
      // Claude reports its session id with `system/init`, after start() resolved:
      // the record above has no id yet, so persist it when it lands or the next
      // host has nothing to resume and the conversation starts over.
      const pendingId = session.whenSessionId?.()
      if (pendingId !== undefined) {
        void pendingId.then((id) => {
          if (id === undefined || live.dead || session.rolledBack === true) return
          live.cliSessionId = id
          if (live.handedSessionAwaitingId === session) {
            live.handedCliSessionId = id
            live.handedSessionAwaitingId = undefined
          }
          live.turnConfirmed = true
          live.flushedContext = undefined
          live.forkFrom = false
          if (live.applyForkFallback !== true) live.forkFallbackContext = undefined
          live.contextDirty = false
          this.deps.saveRecord(sessionId, this.recordOf(live, { cliSessionId: id, cwd, model: options.model }))
        })
      }
    }

    // Opening a CLI may replace the saved session with a different one.
    if (!fresh && (resumeDropped || needsRebuild())) {
      fresh = true
      if (!hasCurrentInput) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      rememberInput()
    }
    const contextSessionId = live.cliSessionId
    const delta = messages.slice(inputAt()).filter(keepCliMessage)
    // Results of the calls the last step emitted answer the suspended CLI calls.
    // A user message never resolves an approve_agent_action pending: only that
    // tool's own result may. User text may answer a pending bridged MCP call
    // whose DSH tool concluded the turn (a question-type card).
    const settled = []
    const consumedPending = new Map()
    const extraOrphaned = options[EXIT_ORPHANED]
    for (const message of fresh ? [] : delta) {
      if (message.role !== 'tool') continue
      const pending = live.pending.get(message.toolCallId)
      const orphaned = live.orphanedPending?.get(message.toolCallId) ?? extraOrphaned?.get(message.toolCallId)
      if (pending === undefined && orphaned === undefined) continue
      live.pending.delete(message.toolCallId)
      live.orphanedPending?.delete(message.toolCallId)
      consumedPending.set(message.toolCallId, { name: (pending ?? orphaned).name })
      const text = textOf(message.content) || (message.isError ? 'the call failed' : '')
      pending?.resolve({ text, isError: message.isError === true })
      settled.push({ name: (pending ?? orphaned).name, text, isError: message.isError === true })
    }
    const contextMessages = delta.filter(message => isContextOnlyMessage(message) && message.source?.handoff !== true)
    stagePendingContext(live, contextMessages)
    const users = delta.filter(message => message.role === 'user' && (!isContextOnlyMessage(message) || message.source?.handoff === true))
    // The first open bridged call that is not an approval may take the user's
    // next message as its answer; the rest of the input is new.
    const openCall = [...live.pending.entries()].find(([, entry]) => entry.name !== APPROVE_TOOL)
    const remaining = []
    let answered = openCall === undefined
    for (const message of users) {
      if (message.source?.kind === 'bot') {
        remaining.push(message)
      } else if (!answered && openCall !== undefined && !fresh) {
        const [id, pending] = openCall
        live.pending.delete(id)
        const answer = textOf(message.content)
        pending.resolve({ text: answer })
        // The CLI may have finished while this call waited; the answer is then a
        // settled result the turn below has to carry, like a tool result (#1513).
        settled.push({ name: openCall[1].name, text: answer, isError: false })
        answered = true
      } else {
        remaining.push(message)
      }
    }

    const startedFreshCli = freshCli || resumeDropped
    const needsReplay = fresh
    const canSteer = live.engine.canSteer?.(live.engineSession) !== false
    const willDispatchNow = needsReplay || remaining.length > 0 || (settled.length > 0 && !canSteer)
    let flushedContext
    let replayContext = []
    if (willDispatchNow) {
      const messagesInReplay = needsReplay ? new Set(messages.slice(0, inputAt()).map(message => message.id).filter(Boolean)) : undefined
      flushedContext = live.pendingContext.splice(0)
      replayContext = flushedContext.filter(entry => entry.id === undefined || messagesInReplay?.has(entry.id) !== true)
    }
    const supportsImages = live.spec.kind !== 'acp' || live.engine.supportsImages?.(live.engineSession) !== false
    const repliedMessages = assistantAnsweredMessages(messages)
    const resolveImage = (block, message) => this.resolveImageBlock(block, {
      supportsImages, signal: options.signal, deliveredEarlier: repliedMessages.get(message) === true,
    })
    const history = fresh ? messages.filter((message, index) => keepCliMessage(message) && (index < inputAt() || message.role !== 'user')) : []
    // The explicit handoff is already the context package of a deliberately new part.
    const openingPart = freshCli && live.record === undefined && live.handed === undefined && excluded.size === 0
      && history.some(message => message.source?.handoff === true)
    const replaySystem = nativeOpenInstructions === instructions ? '' : system
    const freshOwn = system.includes(OWN_HEADING) ? undefined : freshMemory?.own
    let promptBlocks = fresh
      ? await renderRebuild(history, replaySystem, resolveImage, { stagedContext: replayContext, remaining, currentCount: delta.length, openingPart, freshMemory, freshOwn, memoryNote: appliedMemory.note })
      : await renderDelta(replayContext.map(entry => entry.text).join('\n'), remaining, resolveImage)
    if (forkFallback !== undefined) {
      promptBlocks = mergeTextBlocks([{ type: 'text', text: forkFallback }, ...promptBlocks])
      live.applyForkFallback = false
      live.forkFallbackContext = undefined
    }
    let sentInstructions = live.spec.kind !== 'acp' && startedFreshCli && instructions !== undefined
    let nextPromptHash = live.promptHash
    const expectedPromptHash = live.queue.findLast(entry => entry.delivery?.promptHash !== undefined)?.delivery.promptHash ?? live.promptHash
    // A new CLI session gets its instructions in the open args or the replay;
    // the "updated" line is only for a session that saw older ones.
    if (instructions !== undefined && !startedFreshCli && expectedPromptHash !== promptHash) {
      const updated = `Updated team instructions (replace earlier ones):\n\n${instructions}`
      if (live.spec.kind === 'codex') {
        const result = await live.engine.instruct?.(live.engineSession, updated)
        if (result?.ok === true) {
          sentInstructions = true
        } else if (result?.unsupported === true && promptBlocks.length > 0) {
          promptBlocks = mergeTextBlocks([{ type: 'text', text: updated }, ...promptBlocks])
          sentInstructions = true
        } else {
          this.deps.rt?.warn?.('local-agents: codex thread/inject_items failed for %s; will retry instructions on next turn', sessionId)
        }
      } else if (promptBlocks.length > 0 || live.spec.kind === 'acp' || live.spec.kind === 'claude') {
        promptBlocks = mergeTextBlocks([{ type: 'text', text: updated }, ...promptBlocks])
        sentInstructions = true
      }
    }
    if (live.spec.kind === 'codex' && live.dead) {
      throw live.closeFailure?.error ?? new LlmError('the Codex session closed before its prompt was sent', 'LOCAL_AGENT_EXIT')
    }
    // A card can outlive the CLI's turn: the CLI finished — often by timing out on the
    // call it bridged out — while the user was still deciding. The answer then has to
    // start a turn of its own, or the user's decision never reaches the agent and the
    // stream ends by reading the finished turn's old reply (#1513).
    let settledText = ''
    if (settled.length > 0) {
      const answer = settled.map(entry => `${entry.name} → ${entry.text === '' ? (entry.isError ? 'failed' : 'no result') : entry.text}`).join('\n')
      settledText = `The calls that were waiting on the user are settled:\n\n${answer}\n\nContinue from where the turn stopped.`
    }
    if (settledText !== '' && live.spec.kind === 'acp' && live.state === 'suspended') {
      // If the worker exits before acknowledging this continuation, keep its original prompt handed.
      live.handedBefore = live.handed
      live.handedCliSessionBefore = live.handedCliSessionId
      live.promptHashBefore = live.promptHash
      live.handedRolledBack = false
    }
    if (settledText !== '' && !canSteer) {
      // The turn this answer belongs to is over: it needs a turn of its own, in the same
      // prompt as whatever else this call brought — runtime context, a further user
      // message — because context alone would carry the turn without the decision.
      const blocks = mergeTextBlocks([{ type: 'text', text: settledText }, ...promptBlocks])
      this.discardTurnOutput(live)
      if (sentInstructions) nextPromptHash = promptHash
      promptBlocks = []
      if (flushedContext !== undefined && flushedContext.length > 0) live.flushedContext = flushedContext
      await this.startTurn(live, blocks, options.signal, options.reasoningEffort, { preserveReadOnlyRetry: live.readOnlyContinued === true })
    } else if (settledText !== '') {
      // The turn still looks alive; keep any staged context in `live.pendingContext`
      // until either the fallback continuation actually starts in drain() or a later
      // prompt/steer carries it, so normal tool-continuation replies never drop it.
      live.continuation = settledText
      if (remaining.length === 0) {
        promptBlocks = []
        if (live.spec.kind === 'acp' && live.events.length === 0) live.turnConfirmed = false
      }
    }
    if (promptBlocks.length > 0) {
      await this.sendInput(live, promptBlocks, options.signal, options.reasoningEffort, settledText, flushedContext)
      if (sentInstructions) nextPromptHash = promptHash
      // ACP only counts instructions once they reach the agent with a prompt.
      if (live.spec.kind === 'acp' && (startedFreshCli || sentInstructions)) nextPromptHash = promptHash
    }
    if (live.spec.kind === 'acp' && startedFreshCli && promptBlocks.length === 0 && instructions !== undefined) {
      await this.sendInput(live, `Follow these instructions from the user's team for everything you do here. They sit on top of your own; when they conflict, these win.\n\n${instructions}`, options.signal, options.reasoningEffort)
      nextPromptHash = promptHash
    }

    // The last DSH message is handed now, to the CLI session that read it; a later
    // call sends only what follows. The marker before the turn is kept: a start that
    // fails before the CLI reads anything must not count that message as delivered.
    // A queued ACP input is not handed until drain sends its prompt.
    const last = messages.at(-1)
    const queued = live.queue.at(-1)
    if (queued !== undefined) {
      if (last?.id !== undefined) queued.delivery = { id: last.id, promptHash: sentInstructions ? nextPromptHash : undefined }
    } else {
      live.promptHash = nextPromptHash
      if (last?.id !== undefined && live.closeFailure === undefined) {
        this.markHanded(live, last.id, nextPromptHash ?? promptHash, fresh ? live.cliSessionId : contextSessionId)
      }
    }

    if (settled.length > 0 || remaining.length > 0 || needsReplay) live.orphanedPending = undefined

    let yieldedFromDrain = false
    try {
      if (settled.length > 0 && live.state === 'suspended' && live.pending.size === 0) {
        live.state = 'running'
        live.scheduleIdle()
      }
      for await (const chunk of this.drain(live, options)) {
        yieldedFromDrain = true
        yield chunk
      }
    } catch (error) {
      this.rollbackUnread(live, sessionId, true)
      if (live.spec.kind === 'acp' && hadWarmEngineSession && !yieldedFromDrain
        && live.pending.size === 0 && live.handedRolledBack === true && live.closeFailure === undefined
        && options[EXIT_RETRIED] !== true && !options.signal?.aborted && toLlmError(error, live).code === 'LOCAL_AGENT_EXIT') {
        this.deps.rt?.warn?.('local-agents: %s exited before confirming turn on %s (%s); reconnecting once', live.spec.name, sessionId, error?.message ?? error)
        await this.closeLive(live, { idle: true })
        yield* this.stream({ ...options, [EXIT_RETRIED]: true, [EXIT_ORPHANED]: consumedPending })
        return
      }
      const flagRetries = options[CLAUDE_FLAG_RETRIES] ?? 0
      if (live.closeFailure === undefined && mayReplay(live.resumeClass)) {
        if (forkFallback !== undefined) {
          live.forkFallbackContext = forkFallback
          live.applyForkFallback = true
        }
        // A startup option rejected by the CLI parser did not run a turn.
        if (live.retryClaudeFlags && flagRetries < MAX_CLAUDE_FLAG_RETRIES) {
          live.resumeClass = undefined
          yield* this.stream({ ...options, [CLAUDE_FLAG_RETRIES]: flagRetries + 1 })
          return
        }
        if (!live.retryClaudeFlags && options[RESUME_RETRIED] !== true) {
          if (switchOnResumeLost && priorCliId !== undefined && live.applyForkFallback !== true) {
            await this.closeLive(live)
            throw new LlmError(`${live.spec.name} no longer has this conversation`, 'LOCAL_AGENT_SESSION_LOST')
          }
          live.resumeClass = undefined
          yield* this.stream({ ...options, [RESUME_RETRIED]: true })
          return
        }
      }
      if (live.spec.kind === 'claude' && !mayReplay(live.resumeClass)) {
        throw unknownOutcome(error)
      }
      throw error
    }
  }

  // The marker of the last DSH message a CLI session read, bound to that session.
  // The marker before the turn (handedBefore) is set when the turn starts.
  markHanded(live, id, promptHash, cliSessionId = live.cliSessionId) {
    live.handed = id
    live.handedCliSessionId = cliSessionId
    live.handedSessionAwaitingId = cliSessionId === undefined ? live.engineSession : undefined
    live.contextDirty = false
    this.deps.saveRecord(live.sessionId, this.recordOf(live, { promptHash }))
  }

  // Input for the CLI: a fresh prompt while it is idle; while a turn runs or
  // waits on a bridged call, steering for Codex and Claude, or a queued prompt
  // for ACP (it speaks one prompt at a time; the drain sends it when the turn
  // ends, inside the same stream). The prompt request itself stays open for
  // the whole turn (ACP session/prompt ends when the agent's turn does), so it
  // is sent but not awaited; a send failure lands in the queue as an error.
  // Resolves once the input is settled: the CLI took the steer, a turn of its own
  // started, or the prompt is away. The caller waits for it before reading the CLI,
  // so a steer that fails after the finished turn's `done` arrived still gets a turn
  // of its own instead of being read as this turn's end (#1513).
  sendInput(live, input, signal, effort, settled, flushedContext) {
    const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    const steerInput = typeof input === 'string' ? input : blocks
    live.mute = false
    // A settled answer rides with the input: if this input cannot land as a steer, the
    // turn that replaces it must still carry what the user decided (#1513).
    const body = settled === undefined || settled === ''
      ? blocks
      : mergeTextBlocks([{ type: 'text', text: settled }, ...blocks])
    if (live.state !== 'idle') {
      if (live.spec.kind === 'acp') {
        live.queue.push({ blocks, ...(flushedContext !== undefined && flushedContext.length > 0 ? { flushedContext } : {}) })
        return Promise.resolve()
      }
      if (flushedContext !== undefined && flushedContext.length > 0) live.flushedContext = flushedContext
      // Steering lands on a turn that is still running. When the CLI finished the
      // turn behind a card — the usual case for an answer that arrives late — the
      // steer has nothing to land on, and dropping it leaves the user's answer
      // without a turn at all. Start a turn of its own instead, without the events
      // the finished turn left behind: they would answer this one with the old reply.
      if (live.engine.canSteer?.(live.engineSession) === false) {
        this.discardTurnOutput(live)
        live.continuation = undefined
        return this.startTurn(live, body, signal, effort)
      }
      // The turn's id has to be known before the stream reads the CLI, or the finished
      // turn's own `done` would be read as this turn's end.
      const recover = () => {
        this.discardTurnOutput(live)
        live.continuation = undefined
        return this.startTurn(live, body, signal, effort)
      }
      try {
        live.turnConfirmed = false
        return Promise.resolve(live.engine.steer?.(live.engineSession, steerInput))
          .then(() => {
            const hadFlushed = live.flushedContext !== undefined
            live.turnConfirmed = true
            live.flushedContext = undefined
            if (hadFlushed) {
          live.contextDirty = false
          this.deps.saveRecord(live.sessionId, this.recordOf(live))
        }
          }, recover)
      } catch {
        return recover()
      }
    }
    if (flushedContext !== undefined && flushedContext.length > 0) live.flushedContext = flushedContext
    this.startTurn(live, blocks, signal, effort)
    return Promise.resolve()
  }

  discardTurnOutput(live) {
    // Requests retain their reply callbacks until surfaced and answered.
    live.events = live.events.filter(event => event?.type === 'permission' || event?.type === 'call')
  }

  // Codex resolves on acceptance; ACP resolves only when the entire turn ends.
  startTurn(live, input, signal, effort, { preserveReadOnlyRetry = false } = {}) {
    if (live.dead) return Promise.resolve()
    if (live.stopped) {
      this.discardTurnOutput(live)
      live.stopped = false
    }
    const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    live.state = 'running'
    live.turnConfirmed = false
    if (!preserveReadOnlyRetry) {
      live.autoRefused = []
      live.textAfterAutoRefusal = false
      live.readOnlyContinued = false
    }
    live.scheduleIdle()
    // The turn an engine names is the one this stream reads: a finished turn's late
    // events carry another id and are dropped instead of answering this one (#1513).
    live.turnTag = undefined
    try {
      const started = Promise.resolve(live.engine.prompt(live.engineSession, blocks, { signal, effort, onProgress: live.scheduleIdle }))
        .then((turnId) => {
          if (live.spec.kind === 'codex') {
            const hadFlushed = live.flushedContext !== undefined
            live.turnConfirmed = true
            live.flushedContext = undefined
            if (turnId !== undefined) live.turnTag = turnId
            if (hadFlushed) {
          live.contextDirty = false
          this.deps.saveRecord(live.sessionId, this.recordOf(live))
        }
          }
        })
        .catch(error => { if (!signal?.aborted) live.push({ type: 'error', error }) })
      return live.spec.kind === 'acp' ? Promise.resolve() : started
    } catch (error) {
      live.push({ type: 'error', error })
      return Promise.resolve()
    }
  }

  async resolveImageBlock(block, { supportsImages, signal, deliveredEarlier = false }) {
    const ref = block?.attachment
    if (ref === undefined) return { type: 'text', text: '[image unavailable]' }
    const attachments = this.deps.attachments ?? this.deps.rt?.ctx?.get?.('attachments')
    const fsService = this.deps.fs ?? this.deps.rt?.ctx?.get?.('fs')
    let access
    if (attachments !== undefined) {
      try {
        const mapHostPath = path => (fsService?.processPathFromHostPath ? fsService.processPathFromHostPath(path) : path)
        access = resolveImageAttachmentAccess(attachments, mapHostPath, ref)
      } catch {}
    }
    // Same wording Bot sessions get (#2976), with the inspection hint a local
    // agent can act on: its own file/image tools, not the team's read_image.
    if (block.offloaded === true) {
      return formatOffloadedImageBlock(block, { deliveredEarlier, readonlyPath: access?.readonlyPath, inspectTool: 'your file or image reading tools' })
    }
    if (!supportsImages) {
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
    if (attachments === undefined || typeof attachments.readImage !== 'function') {
      this.deps.rt?.warn?.('local-agents: attachments service unavailable; cannot forward image')
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
    try {
      const got = await attachments.readImage(ref, signal)
      return {
        type: 'image',
        mediaType: got.ref?.mediaType ?? ref.mediaType ?? 'image/png',
        data: Buffer.from(got.data).toString('base64'),
      }
    } catch (error) {
      if (signal?.aborted) throw error
      this.deps.rt?.warn?.(`local-agents: failed to read image ${ref.attachmentId ?? ''}: ${error?.message ?? error}`)
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
  }

  // Consume the CLI's events until the turn ends or a bridged call suspends it.
  async *drain(live, options) {
    let index = 0
    let textBuf = ''
    let textIndex = -1
    let thinkBuf = ''
    let thinkIndex = -1
    // DSH keeps the last usage chunk of a request, and a CLI may report each of its
    // model calls (Codex) or queue prompts in one drain (ACP): carry both the running
    // billed token sum and the accumulated internal call count.
    let usage
    const addUsage = (more) => {
      usage = mergeUsage(usage, more)
      return { type: 'usage', usage }
    }
    // Open text and reasoning stay open in parallel; each closes when it has to.
    const closeBlocks = function* () {
      if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
      if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
    }
    const declaredTools = new Set((options.tools ?? []).map(tool => tool?.name).filter(Boolean))
    // Under a PTC root (`PtcExecutor` or code-only code mode), `options.tools`
    // exposes only `run_code` and direct calls to any other tool are rejected with
    // ToolNotFoundError: wrap bridged calls inside a minimal `run_code` program
    // targeting `tools[name](args)` matching the active PTC runtime flavor (#2553).
    const wrapCall = (call) => {
      if (!declaredTools.has('run_code') || declaredTools.has(call.name)) {
        return { name: call.name, argsJson: JSON.stringify(call.args ?? {}) }
      }
      const ptcRuntime = this.deps.ptcRuntime?.()
      const language = ptcRuntime?.language ?? 'typescript'
      const format = ptcRuntime?.programFormat ?? 'function-body'
      const encodedArgs = JSON.stringify(call.args ?? {}).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
      // The output contract is the active PTC root's, not the runtime's alone:
      // the older PtcExecutor renders a program's completion value, while the
      // DSH 0.2.3 PTC registry runs every program with `discardCompletion: true`
      // and renders only captured output — an `inspect(...)` call or console
      // text — so the completion alone never reaches the CLI there (#2624 P1).
      // Emitting both covers both contracts: on the old contract `inspect` is
      // not a runtime global and the completion carries the result as before;
      // on the new one the discarded completion is free and `inspect` captures
      // it, so exactly one channel renders in either case.
      const name = JSON.stringify(call.name)
      const callExpr = `await tools[${name}](${encodedArgs})`
      const tsBody = `const __dsbResult = ${callExpr};\n`
        + 'if (typeof inspect === \'function\') inspect(__dsbResult);\n'
        + 'return __dsbResult;'
      const code = language === 'python'
        ? (format === 'function-body'
          ? `import json\nreturn await tools[${name}](json.loads(${JSON.stringify(encodedArgs)}))`
          : `import json\nawait tools[${name}](json.loads(${JSON.stringify(encodedArgs)}))`)
        : (format === 'function-body'
          ? tsBody
          // REPL/scoped-repl programs reject a top-level `return` and complete
          // with their final expression: an IIFE is one expression that carries
          // the result, valid whether or not the completion is rendered.
          : `await (async () => {\n${tsBody}\n})()`)
      return {
        name: 'run_code',
        argsJson: JSON.stringify({
          description: `Run bridged tool ${call.name}`,
          code,
        }),
      }
    }
    const emitCalls = (calls) => {
      const chunks = []
      calls.forEach((call, offset) => {
        const at = index + offset
        const { name, argsJson } = wrapCall(call)
        chunks.push(
          { type: 'block-start', index: at, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: at, id: call.dshCallId, name, argumentsDelta: argsJson },
          { type: 'block-end', index: at, block: { type: 'tool-call', id: call.dshCallId, name, arguments: argsJson } },
        )
      })
      index += calls.length
      return chunks
    }
    // One abort promise for the whole drain: the earlier version added a
    // listener per event and never removed it.
    let abortReject
    const abortPromise = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => abortReject(options.signal?.reason ?? new Error('aborted'))
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort)
    const report = payload => this.deps.rt?.noteLocalAgentEvent?.(live.sessionId, payload)
    try {
    for (;;) {
      const next = this.take(live)
      const event = await Promise.race([next.event, abortPromise])
        .catch(error => ({ type: 'abort', error }))
        .finally(() => next.drop())
      // Screened before the stale-turn filter, so a stale malformed event is warned once too.
      if (!this.screenEvent(live, event)) continue
      if (event.type === 'abort') {
        live.autoRefused = []
        live.textAfterAutoRefusal = false
        live.readOnlyContinued = false
        this.stopTurn(live, 'the turn was stopped')
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
        return
      }
      // A finished turn's leftovers must not answer the turn this stream reads.
      if (event.type !== 'permission' && event.type !== 'call' && event.turnId !== undefined && live.turnTag !== undefined && event.turnId !== live.turnTag) continue
      switch (event.type) {
        case 'text': {
          report(event)
          if (event.text.trim() !== '' && live.autoRefused?.length > 0) live.textAfterAutoRefusal = true
          if (textIndex === -1) {
            if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
            yield { type: 'block-start', index: index++, blockType: 'text' }
            textIndex = index - 1
          }
          textBuf += event.text
          yield { type: 'text-delta', index: textIndex, text: event.text }
          break
        }
        case 'thought':
        case 'activity': {
          report(event)
          // A team tool the CLI runs through DS Bot's own server already lands in
          // the stream as a real tool call (the loopback 'call' event); writing its
          // activity line into the reasoning too shows it twice, once raw. The name
          // fallback covers a CLI that reports the call without the team marker.
          const isTeam = event.type === 'activity' && (event.team === true || (event.team !== false && localTeamCall(String(event.text ?? '').replace(/^\s*▸\s*/, ''))))
          if (!isTeam) {
            // An activity line stands on its own line of the reasoning, which is
            // how the chat tells it from the thought around it.
            let text = event.text
            if (event.type === 'activity') {
              if (text.includes('— failed') && !text.startsWith('FAILED_CALL ')) text = `FAILED_CALL ${text}`
              text = `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${text}\n`
            }
            if (thinkIndex === -1) {
              if (textIndex !== -1) {
                report({ type: 'text-block', index: textIndex, text: textBuf, cwd: live.cwd })
                yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }
                textIndex = -1
                textBuf = ''
              }
              yield { type: 'block-start', index: index++, blockType: 'reasoning' }
              thinkIndex = index - 1
            }
            thinkBuf += text
            yield { type: 'reasoning-delta', index: thinkIndex, text }
          }
          break
        }
        case 'status':
        case 'idle':
          report(event)
          break
        case 'usage': yield addUsage(event.usage); break
        case 'call': {
          const batch = [{ name: event.name, args: event.args, dshCallId: event.dshCallId }]
          const drainQueuedCalls = () => {
            let i = 0
            while (i < live.events.length) {
              if (live.events[i]?.type === 'call') {
                const [extra] = live.events.splice(i, 1)
                batch.push({ name: extra.name, args: extra.args, dshCallId: extra.dshCallId })
              } else {
                i += 1
              }
            }
          }
          drainQueuedCalls()
          if (!live.dead && !options.signal?.aborted) {
            await new Promise((resolve) => {
              const onEarlyAbort = () => {
                clearTimeout(timer)
                resolve()
              }
              const timer = setTimeout(() => {
                options.signal?.removeEventListener('abort', onEarlyAbort)
                resolve()
              }, CALL_BATCH_WINDOW_MS)
              options.signal?.addEventListener('abort', onEarlyAbort, { once: true })
            })
            if (options.signal?.aborted) {
              this.stopTurn(live, 'the turn was stopped')
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
              return
            }
            drainQueuedCalls()
          }
          yield* closeBlocks()
          live.state = 'suspended'
          this.flushContext(live)
          // Team tools the CLI invoked over the loopback MCP server (coalesced into
          // one DSH tool-calls step when parallel requests arrive together).
          for (const chunk of emitCalls(batch)) yield chunk
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'permission': {
          // Read-only refuses changes. A CLI prompt on other presets needs approval.
          const preset = this.deps.presetFor(live.sessionId)
          const answer = this.deps.reviewFor?.(live.sessionId) && preset !== 'read-only'
            ? undefined
            : presetAnswer(preset, event, this.deps.forceAskFor?.(live.sessionId))
          if (answer !== undefined) {
            if (preset === 'read-only' && event.changes === true) {
              const action = String(event.action || event.detail || 'action').trim()
              const note = `▸ Blocked in read-only mode: ${action}`
              report({ type: 'activity', text: note, failed: true })
              const line = `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${note}\n`
              if (thinkIndex === -1) {
                if (textIndex !== -1) {
                  report({ type: 'text-block', index: textIndex, text: textBuf, cwd: live.cwd })
                  yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }
                  textIndex = -1
                  textBuf = ''
                }
                yield { type: 'block-start', index: index++, blockType: 'reasoning' }
                thinkIndex = index - 1
              }
              thinkBuf += line
              yield { type: 'reasoning-delta', index: thinkIndex, text: line }
              live.autoRefused ??= []
              if (!live.autoRefused.includes(action)) live.autoRefused.push(action)
              live.textAfterAutoRefusal = false
            }
            event.reply(answer)
            break
          }
          // Without a single-use grant, Allow once would be reported to the user but
          // cancelled at the CLI. Fail closed instead of converting it to a saved grant.
          if (!event.options?.some(option => option.kind === 'allow_once')) {
            event.reply(optionOf(event.options, 'reject') ?? null)
            break
          }
          yield* closeBlocks()
          live.state = 'suspended'
          this.flushContext(live)
          // The CLI's own permission prompt, bridged as an approval tool call.
          const call = { name: APPROVE_TOOL, args: { action: event.action, ...(event.detail ? { detail: event.detail } : {}), ...(event.evidence ? { evidence: event.evidence } : {}) }, dshCallId: event.id }
          live.pending.set(event.id, {
            name: APPROVE_TOOL,
            approvalEvidence: { kind: 'external-agent', cwd: event.cwd, action: call.args },
            // The Session may have turned read-only while this waited: a change it no longer allows is refused.
            // A refusal is null when the CLI lists no reject option; only undefined defers to the answer.
            resolve: (result) => {
              const refusal = presetAnswer(this.deps.presetFor(live.sessionId) === 'read-only' ? 'read-only' : undefined, event)
              const decision = this.consumeApprovalDecision(live.sessionId, event.id)
              event.reply(refusal !== undefined ? refusal : pickAllowOption(event.options, result, decision))
            },
          })
          for (const chunk of emitCalls([call])) yield chunk
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'done': {
          // The answer resolved a call this turn never read — it ended while the user
          // was still deciding. Nothing was said after that answer, so start the turn
          // that carries it instead of ending on the finished turn's old reply (#1513).
          if (live.continuation !== undefined && index === 0) {
            const continuation = live.continuation
            live.continuation = undefined
            const staged = live.pendingContext.splice(0)
            const stagedText = staged.map(entry => entry.text).join('\n')
            const body = stagedText !== '' ? `${stagedText}\n\n${continuation}` : continuation
            if (staged.length > 0) live.flushedContext = staged
            this.discardTurnOutput(live)
            await this.startTurn(live, body, options.signal, options.reasoningEffort, { preserveReadOnlyRetry: live.readOnlyContinued === true })
            break
          }
          live.continuation = undefined
          const refused = live.autoRefused ?? []
          const silentAfterRefusal = refused.length > 0 && !live.textAfterAutoRefusal
          if (silentAfterRefusal && !live.readOnlyContinued && live.queue.length === 0 && !live.dead && !options.signal?.aborted) {
            yield* closeBlocks()
            if (event.usage !== undefined) yield addUsage(event.usage)
            this.flushContext(live)
            const staged = live.pendingContext.splice(0)
            const stagedText = staged.map(entry => entry.text).join('\n')
            const actions = refused.slice(0, 3).join('; ')
            const more = refused.length > 3 ? ` (+${refused.length - 3} more)` : ''
            const continuation = `Read-only mode blocked these actions: ${actions}${more}. Do not run commands or modify files. Continue the user's request using information already read or read-only tools within the working directory, and give a direct answer explaining any limitations.`
            const body = stagedText !== '' ? `${stagedText}\n\n${continuation}` : continuation
            if (staged.length > 0) live.flushedContext = staged
            this.discardTurnOutput(live)
            live.readOnlyContinued = true
            live.textAfterAutoRefusal = false
            await this.startTurn(live, body, options.signal, options.reasoningEffort, { preserveReadOnlyRetry: true })
            break
          }
          live.autoRefused = []
          live.textAfterAutoRefusal = false
          live.readOnlyContinued = false
          if (silentAfterRefusal && live.queue.length === 0) {
            const shown = refused.slice(0, 3).join('; ')
            const more = refused.length > 3 ? ` (+${refused.length - 3} more)` : ''
            const fallback = `Blocked in read-only mode (${shown}${more}); the local agent ended the turn without replying.`
            if (thinkIndex !== -1) {
              yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }
              thinkIndex = -1
              thinkBuf = ''
            }
            if (textIndex === -1) {
              yield { type: 'block-start', index: index++, blockType: 'text' }
              textIndex = index - 1
            }
            textBuf += fallback
            yield { type: 'text-delta', index: textIndex, text: fallback }
            report({ type: 'text', text: fallback })
            report({ type: 'text-block', index: textIndex, text: textBuf, cwd: live.cwd })
          }
          yield* closeBlocks()
          if (event.usage !== undefined) yield addUsage(event.usage)
          live.state = 'idle'
          this.flushContext(live)
          // Input queued while this turn ran goes out as the next prompt
          // inside the same drain (ACP takes one prompt at a time).
          const next = live.queue.shift()
          if (next !== undefined) {
            live.handedBefore = live.handed
            live.handedCliSessionBefore = live.handedCliSessionId
            live.promptHashBefore = live.promptHash
            live.handedRolledBack = false
            await this.sendInput(live, next.blocks, options.signal, options.reasoningEffort, undefined, next.flushedContext)
            if (next.delivery !== undefined) {
              live.promptHash = next.delivery.promptHash ?? live.promptHash
              this.markHanded(live, next.delivery.id, live.promptHash)
            }
            break
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        case 'error': {
          live.state = 'idle'
          live.autoRefused = []
          live.textAfterAutoRefusal = false
          live.readOnlyContinued = false
          throw toLlmError(event.error, live)
        }
        default: break
      }
    }
    } finally {
      report({ type: 'idle' })
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  // ---------------------------------------------------------------------------
  // Requests DS Bot makes of a CLI for itself. None of them reaches the conversation.

  // The CLI's own compaction of a Session's CLI session: 'done', or 'unsupported'
  // when the CLI offers no way to ask for one (it then condenses only on its own).
  async compact(sessionId, signal) {
    return this.maintain(sessionId, signal, async (live) => {
      live.state = 'running'
      // Devin says "Context compacted" after the compaction ends, when no prompt runs.
      live.mute = true
      const sent = live.engine.compact?.(live.engineSession) === true
      if (!sent) {
        live.state = 'idle'
        return 'unsupported'
      }
      live.scheduleIdle()
      this.meter(live, await this.collect(live, () => this.take(live), signal, { compaction: true }))
      return 'done'
    })
  }

  // One prompt in a Session's own CLI session, which has the whole conversation in
  // context, answered with text and no tools: the handoff note.
  async note(sessionId, text, signal, { interruptSuspended = false } = {}) {
    let promptDispatched = false
    try {
      const live = interruptSuspended ? this.live.get(sessionId) : undefined
      if (live?.spec.kind === 'codex' && live.state === 'suspended') {
        signal?.throwIfAborted()
        const turnId = live.turnTag
        // The host rejected the step that would have answered the bridged call.
        // Interrupt that turn; the RPC acknowledgement can precede its completion.
        void this.stopTurn(live, 'the conversation is moving to a new folder')
        if (turnId !== undefined) {
          const timeout = AbortSignal.timeout(HANDOFF_INTERRUPT_MS)
          await this.collect(live, () => this.take(live), signal ? AbortSignal.any([signal, timeout]) : timeout, { turnId })
        }
      }
      return await this.maintain(sessionId, signal, async (live) => {
        await this.sendInput(live, text, signal)
        promptDispatched = true
        return this.meter(live, await this.collect(live, () => this.take(live), signal)).text
      })
    } catch (error) {
      if (error && typeof error === 'object') error.reachedCli = promptDispatched
      throw error
    }
  }

  // Runs `work` on a Session's CLI session while no turn uses it. A CLI session the
  // Session has no process for is opened for it and let go of after, so the next turn
  // opens it again with its own tools and instructions.
  async maintain(sessionId, signal, work, { retryCliFlags = MAX_CLAUDE_FLAG_RETRIES } = {}) {
    let live = this.live.get(sessionId)
    const record = live === undefined ? this.deps.record(sessionId) : undefined
    if (live === undefined && record?.cliSessionId === undefined) throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
    if (live?.spec.kind === 'codex' && live.state === 'idle' && live.pending.size === 0) {
      live = await this.liveFor({ sessionId, provider: live.route, model: live.model, signal })
    }
    let opened = false
    if (live === undefined || live.engineSession === undefined || live.engineSession.dead === true) {
      live ??= await this.liveFor({ sessionId, provider: record.route, model: record.model, signal })
      opened = true
      try {
        await this.openFor(live, sessionId)
      } catch (error) {
        await this.closeLive(live, { idle: true }).catch(() => {})
        throw error
      }
    }
    if (live.state !== 'idle' || live.pending.size > 0) {
      if (opened) await this.closeLive(live, { idle: true }).catch(() => {})
      throw new LlmError('the local agent is in the middle of a turn', 'LOCAL_AGENT_BUSY')
    }
    // What a finished turn left behind is not this request's answer.
    live.events.length = 0
    let retry = false
    try {
      signal?.throwIfAborted()
      return await work(live)
    } catch (error) {
      if (retryCliFlags > 0 && claudeFlagsRejected(live.engineSession)) {
        retry = true
      } else {
        throw error
      }
    } finally {
      if (live.state !== 'idle') await this.stopTurn(live, 'the request was stopped')
      live.events.length = 0
      live.mute = true
      if (opened || retry) await this.closeLive(live, { idle: true })
    }
    return await this.maintain(sessionId, signal, work, { retryCliFlags: retryCliFlags - 1 })
  }

  // Opens `live.engineSession` with the latest effective permissions and re-checks
  // both `live.dead` and preset/review after `engine.open()` returns so a mid-open
  // downgrade never launches or runs with stale policy.
  async openEngineSession(live, sessionId, buildOpenArgs, { onOpenError } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      if (live.dead) {
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed before opening.`, 'LOCAL_AGENT_EXIT'), live)
      }
      // Re-read effective permissions right before opening so a downgrade
      // during recycle, ensureMcp, or cwdFor never launches with stale policy.
      const effectivePreset = this.deps.presetFor(sessionId)
      const effectiveReview = this.deps.reviewFor?.(sessionId) === true || this.deps.forceAskFor?.(sessionId) === true
      live.preset = effectivePreset
      const openArgs = buildOpenArgs({
        mode: cliMode(live.spec.kind, effectivePreset),
        preset: effectivePreset,
        requiredPreset: () => this.deps.requiredPresetFor?.(sessionId),
        review: effectiveReview,
      })
      live.engineSession = await live.engine.open(sessionId, openArgs)
        .catch(async (error) => {
          if (onOpenError !== undefined) await onOpenError(error)
          throw toLlmError(error, live)
        })
      if (live.dead) {
        const openedSession = live.engineSession
        live.engineSession = undefined
        await live.engine.closeSession?.(openedSession).catch(() => {})
        live.engine.forget?.(sessionId)
        if (live.spec.kind === 'codex') await live.engine.close?.().catch(() => {})
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
      }
      const latestPreset = this.deps.presetFor(sessionId)
      const latestReview = this.deps.reviewFor?.(sessionId) === true || this.deps.forceAskFor?.(sessionId) === true
      if (latestPreset === effectivePreset && latestReview === effectiveReview) return live.engineSession
      const openedSession = live.engineSession
      live.engineSession = undefined
      await live.engine.closeSession?.(openedSession).catch(() => {})
      live.engine.forget?.(sessionId)
      if (live.spec.kind === 'codex') await live.engine.close?.().catch(() => {})
      if (attempt >= 2) {
        await this.closeLive(live, { idle: true }).catch(() => {})
        throw new LlmError(`${live.spec.name} permission mode changed repeatedly while opening.`, 'LOCAL_AGENT_EXIT')
      }
    }
  }

  async openFor(live, sessionId) {
    const cwd = live.cwd ?? await this.deps.cwdFor(sessionId)
    live.cwd = cwd
    const extraDirs = this.deps.extraDirsFor?.(sessionId) ?? []
    const extraDirsSig = JSON.stringify(extraDirs)
    const priorCliId = live.cliSessionId
    await this.openEngineSession(live, sessionId, permissionArgs => ({
      cwd,
      extraDirs,
      mcp: undefined,
      resumeId: priorCliId,
      resumeOnly: priorCliId !== undefined,
      ...permissionArgs,
      model: live.model,
      defaultEffort: live.record === undefined || live.record.model === live.model ? live.defaultEffort : undefined,
      effort: live.effort,
    }))
    live.extraDirsSig = extraDirsSig
    if (live.dead || live.engineSession === undefined) {
      throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
    }
    const reportedId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
    if (priorCliId !== undefined && (live.engineSession.resumed === false || (reportedId !== undefined && reportedId !== priorCliId))) {
      const opened = live.engineSession
      live.engineSession = undefined
      await live.engine.closeSession?.(opened).catch(() => {})
      live.engine.forget?.(sessionId)
      throw new LlmError('the saved local agent session could not be resumed for maintenance', 'LOCAL_AGENT_SESSION_LOST')
    }
    if (live.spec.kind === 'acp') {
      if (live.engineSession.defaultEffort !== undefined) live.defaultEffort = live.engineSession.defaultEffort
      live.effort = live.engineSession.effort
    }
    const session = live.engineSession
    const token = live.pumpToken = {}
    void (async () => {
      while (live.pumpToken === token && !live.dead) {
        const event = await session.next()
        if (live.pumpToken === token && !live.dead) live.push(event)
      }
    })()
  }

  // The next event of a live session, as a wait that can be given up: a wait left
  // behind would take the first event of the next turn.
  take(live) {
    if (live.closeFailure !== undefined) return { event: Promise.resolve(live.closeFailure), drop: () => {} }
    if (live.events.length > 0) return { event: Promise.resolve(live.events.shift()), drop: () => {} }
    let resolver
    const event = new Promise((resolve) => { resolver = resolve; live.waiters.push(resolve) })
    return { event, drop: () => { const at = live.waiters.indexOf(resolver); if (at !== -1) live.waiters.splice(at, 1) } }
  }

  // Reads a request's events to its end. Text is the answer; a tool call the CLI
  // tries is refused and a permission it asks for denied. A compaction ends when the
  // CLI says it condensed, which may come after the prompt itself ended.
  async collect(live, take, signal, { compaction = false, turnId } = {}) {
    let text = ''
    let usage
    const add = (more) => {
      if (more === undefined) return
      usage = mergeUsage(usage, more)
    }
    let ended = false
    let started = false
    let condensed = false
    let abortReject
    const aborted = new Promise((_, reject) => { abortReject = reject })
    aborted.catch(() => {})
    const onAbort = () => abortReject(signal?.reason ?? new Error('aborted'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort)
    try {
      for (;;) {
        signal?.throwIfAborted()
        if (ended && (!compaction || condensed)) {
          live.state = 'idle'
          this.flushContext(live)
          return { text, usage }
        }
        const next = take()
        const waits = [next.event, aborted]
        // Nothing said it started: the CLI condensed without a word, or not at all.
        let timer
        if (ended && !started) waits.push(new Promise((resolve) => { timer = setTimeout(() => resolve({ type: 'quiet' }), COMPACT_START_MS) }))
        let event
        try {
          event = await Promise.race(waits)
        } finally {
          clearTimeout(timer)
          next.drop()
        }
        if (!this.screenEvent(live, event)) continue
        if (turnId !== undefined && event.turnId !== undefined && event.turnId !== turnId) continue
        switch (event.type) {
          case 'text': text += event.text; break
          case 'call': {
            const pending = live.pending.get(event.dshCallId)
            live.pending.delete(event.dshCallId)
            pending?.resolve({ text: NO_TOOLS, isError: true })
            break
          }
          case 'permission': event.reply(null); break
          case 'compaction':
            if (event.status === 'started') started = true
            else if (event.status === 'completed') condensed = true
            else throw new LlmError('the local agent did not condense its context', 'LOCAL_AGENT_ERROR')
            break
          case 'quiet':
            live.state = 'idle'
            this.flushContext(live)
            return { text, usage }
          case 'usage': add(event.usage); break
          case 'done':
            add(event.usage)
            ended = true
            if (!compaction) live.state = 'idle'
            break
          case 'error':
            live.state = 'idle'
            throw toLlmError(event.error, live)
          default: break
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  // What a request DS Bot made for itself spent, on the Session it served.
  meter(live, result, kind = 'compaction') {
    if (result.usage !== undefined) this.deps.recordUsage?.({ sessionId: live.sessionId, kind, provider: live.route, model: live.model, usage: result.usage })
    return result
  }

  // A one-off request on the CLI a Session runs on, in a session of its own with no
  // team tools and read-only access, which is let go of after: the context steward's
  // call, and the memory review's. `route` and `model` name the CLI when the
  // request serves a Bot rather than one of its conversations.
  async ask(sessionId, { system, prompt, signal, route: named, model: namedModel, kind, retryCliFlags = MAX_CLAUDE_FLAG_RETRIES }) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    const record = named !== undefined ? { route: named, model: namedModel } : this.live.get(sessionId) ?? this.deps.record(sessionId)
    const route = record?.route
    const spec = route === undefined ? undefined : this.specOf(route)
    if (spec === undefined) throw new LlmError('this conversation has no local agent', 'LOCAL_AGENT_MISSING')
    const isolated = spec.kind === 'codex'
    const engine = isolated ? this.deps.spawnEngine(spec.kind, route, spec) : this.engine(route)
    const request = { controller: new AbortController(), done: Promise.withResolvers(), engine, isolated }
    this.sideRequests.add(request)
    const effectiveSignal = AbortSignal.any([request.controller.signal, ...(signal === undefined ? [] : [signal])])
    const sideId = `dsbot-side-${randomUUID()}`
    let session
    let probeDir
    let retry = false
    try {
      effectiveSignal.throwIfAborted()
      probeDir = this.deps.probeCwd()
      session = await engine.open(sideId, {
        cwd: probeDir, mcp: undefined, mode: cliMode(spec.kind, 'read-only'), preset: 'read-only', model: record.model, ephemeral: true,
        instructions: spec.kind === 'codex' ? system : undefined,
        system: spec.kind === 'claude' ? system : undefined,
      }).catch(error => { throw toLlmError(error, { spec }) })
      effectiveSignal.throwIfAborted()
      const side = { state: 'running', pending: new Map(), spec }
      // A decision needs no long thinking: the least the model offers, when it lists any.
      const efforts = (this.modelCache.get(route) ?? []).find(model => model.id === record.model)?.reasoning?.efforts ?? []
      const effort = efforts.some(entry => entry.id === 'off') ? 'off' : efforts[0]?.id
      // An ACP prompt resolves only when its turn ends, and its events wait in the
      // queue; a prompt the CLI refuses ends the request at once.
      const refused = Promise.resolve(engine.prompt(session, [{ type: 'text', text: spec.kind === 'acp' ? `${system}\n\n${prompt}` : prompt }], { signal: effectiveSignal, effort }))
        .then(() => new Promise(() => {}), error => ({ type: 'error', error }))
      const result = await this.collect(side, () => ({ event: Promise.race([session.next(), refused]), drop: () => {} }), effectiveSignal)
      return this.meter({ sessionId, route, model: record.model }, result, kind).text
    } catch (error) {
      if (retryCliFlags > 0 && claudeFlagsRejected(session)) {
        retry = true
      } else {
        throw error
      }
    } finally {
      try {
        if (session !== undefined) {
          if (effectiveSignal.aborted) await engine.cancel?.(session)
          await engine.closeSession?.(session)
        }
      } finally {
        engine.forget?.(sideId)
        if (isolated || !this.engineInUse(engine, request)) await engine.close?.().catch(() => {})
        await cleanupProbeDir(probeDir)
        this.sideRequests.delete(request)
        request.done.resolve()
      }
    }
    if (retry) return await this.ask(sessionId, { system, prompt, signal, route: named, model: namedModel, kind, retryCliFlags: retryCliFlags - 1 })
  }

  async dispose() {
    this.disposed = true
    const requests = [...this.sideRequests]
    for (const request of requests) request.controller.abort(new LlmError('the local agents adapter is disposed', 'NO_ADAPTER'))
    await Promise.all([...new Set(requests.map(request => request.engine))].map(engine => engine.close?.().catch(() => {})))
    await Promise.all(requests.map(request => request.done.promise))
    for (const live of Array.from(this.live.values())) await this.closeLive(live)
    for (const engine of Array.from(this.engines.values())) await engine.close?.().catch(() => {})
    this.engines.clear()
  }
}

// The result DSH gives approve_agent_action decides the agent's option.
// INVARIANT: only a structured {"decision":"allow"} allows. Free text ("allow", "同意",
// "approved"), a parse failure, an error, and the non-answers `unavailable`,
// `cancelled` and `expired` (a bare string or an object carrying them as `decision`,
// `status` or `outcome`) all reject the action.
const DENY_WORDS = new Set(['unavailable', 'cancelled', 'canceled', 'expired', 'reject', 'rejected', 'deny', 'denied'])
export const isDenyWord = value => typeof value === 'string' && DENY_WORDS.has(value.trim().toLowerCase())
export function pickAllowOption(options, result, structuredDecision) {
  if (result?.isError === true) return null
  let parsed
  try { parsed = JSON.parse(result?.text ?? '') } catch { parsed = undefined }
  // An explicit non-answer is a denial, whatever else the payload says.
  if (isDenyWord(parsed) || isDenyWord(result?.text) || [parsed?.decision, parsed?.status, parsed?.outcome].some(isDenyWord)) return null
  if ((structuredDecision ?? parsed?.decision) !== 'allow') return null
  // Only the agent's one-time grant: never turn an approval into a saved one.
  return (options ?? []).find(entry => entry.kind === 'allow_once')?.optionId ?? null
}

// The agent's one-time option of a kind ('allow' or 'reject'), else any of it.
// A one-time allow leaves the agent's own saved rules as they were.
const optionOf = (options, kind) => ((options ?? []).find(entry => entry.kind === `${kind}_once`)
  ?? (options ?? []).find(entry => (entry.kind ?? '').startsWith(kind)))?.optionId

// What the preset answers without asking: an option id, null to refuse, or
// undefined to ask the user.
export function presetAnswer(preset, event, forceAsk = false) {
  if (forceAsk) return undefined
  if (preset === 'read-only' && event.changes === true) return optionOf(event.options, 'reject') ?? null
  return undefined
}

// Collapse consecutive text blocks with paragraph breaks while keeping non-text blocks in place.
function mergeTextBlocks(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text === '') continue
      const prev = out.at(-1)
      if (prev?.type === 'text') prev.text = `${prev.text}\n\n${block.text}`
      else out.push({ type: 'text', text: block.text })
    } else {
      out.push(block)
    }
  }
  return out
}

const REPLAY_ARG_KEYS = ['path', 'file_path', 'file', 'command', 'cmd', 'query', 'pattern', 'url', 'to', 'task', 'topic']

function briefToolCall(block) {
  const name = typeof block?.name === 'string' ? block.name : 'tool'
  let args = block?.arguments ?? block?.input
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = undefined }
  }
  if (args !== null && typeof args === 'object') {
    for (const key of REPLAY_ARG_KEYS) {
      const value = args[key]
      if (typeof value === 'string' && value.trim() !== '') {
        const clean = value.replace(/\s+/g, ' ').trim()
        return `[tool: ${name}(${clean.length > 100 ? `${clean.slice(0, 100)}…` : clean})]`
      }
    }
  }
  return `[tool: ${name}]`
}

async function blocksOfMessage(message, { maxBytes, maxText, resolveImage, includeToolCalls = false }) {
  const raw = Array.isArray(message.content) ? message.content : []
  const out = []
  let textParts = []
  const byteCap = maxBytes ?? maxText ?? Infinity
  let bytesLeft = byteCap
  const flushText = () => {
    const text = textParts.join('\n').trim()
    textParts = []
    if (text !== '') out.push({ type: 'text', text })
  }
  for (const block of raw) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const piece = bytesLeft === Infinity ? block.text : truncateUtf8Bytes(block.text, bytesLeft, '')
      if (bytesLeft !== Infinity) bytesLeft = Math.max(0, bytesLeft - utf8Bytes(piece))
      textParts.push(piece)
    } else if (includeToolCalls && block?.type === 'tool-call') {
      const note = briefToolCall(block)
      const piece = bytesLeft === Infinity ? note : truncateUtf8Bytes(note, bytesLeft, '')
      if (bytesLeft !== Infinity) bytesLeft = Math.max(0, bytesLeft - utf8Bytes(piece))
      if (piece !== '') textParts.push(piece)
    } else if (block?.type === 'image') {
      flushText()
      out.push(await resolveImage(block, message))
    }
  }
  flushText()
  return out
}

// Stages context-only delta messages on `live.pendingContext`: snapshot-style
// context (clock updates, group memory snapshots) keeps only the latest entry per
// source kind, while notices and incremental updates stay ordered.
function stagePendingContext(live, messages) {
  live.pendingContext ??= []
  for (const message of messages) {
    const text = textOf(message.content)
    if (text === '') continue
    const id = message.id
    const kind = message.source?.kind
    if (isSnapshotContextSource(message.source)) {
      const key = kind ?? 'snapshot'
      live.pendingContext = live.pendingContext.filter(entry => entry.key !== key && (id === undefined || entry.id !== id))
      live.pendingContext.push({ ...(id === undefined ? {} : { id }), key, ...(kind === undefined ? {} : { kind }), text })
    } else {
      if (id !== undefined && live.pendingContext.some(entry => entry.id === id)) continue
      live.pendingContext.push({ ...(id === undefined ? {} : { id }), ...(kind === undefined ? {} : { kind }), text })
    }
  }
}

async function renderDelta(contextText, remaining, resolveImage) {
  const parts = []
  if (contextText !== '') parts.push({ type: 'text', text: contextText })
  for (const message of remaining) {
    parts.push(...await blocksOfMessage(message, { resolveImage }))
  }
  return mergeTextBlocks(parts)
}

async function renderTranscriptMessage(message, resolveImage, maxText) {
  const prefix = `${message.role === 'assistant' ? 'You' : message.role === 'tool' ? `Tool result (${message.toolCallId ?? 'call'})` : 'User'}:`
  const blocks = await blocksOfMessage(message, { resolveImage, maxText, includeToolCalls: true })
  if (blocks[0]?.type === 'text') blocks[0].text = `${prefix} ${blocks[0].text}`
  else blocks.unshift({ type: 'text', text: prefix })
  return blocks
}

function applyFreshMemory(system, freshMemory) {
  if (freshMemory === undefined) return { system, note: '' }
  if (freshMemory.previous !== undefined && system.includes(freshMemory.previous)) {
    const updated = system.replace(freshMemory.previous, () => freshMemory.own)
    return {
      system: updated,
      note: updated === system ? '' : 'Note: The "# Your memory" section above reflects current memory and supersedes any earlier memory snapshot or updates.',
    }
  }
  if (!system.includes(OWN_HEADING)) {
    // Dynamic resident memory lives in part-opening snapshot messages rather than
    // the system prompt; renderRebuild places freshMemory.own directly in the replay.
    return { system, note: '' }
  }
  if (system.includes(freshMemory.own)) return { system, note: '' }
  return {
    system,
    note: `Current memory (supersedes any earlier memory section or updates):\n${freshMemory.own}`,
  }
}

// What a new or replaced CLI session stands up on: the team instructions (with the
// current memory), the earlier conversation as read-only background, then the current
// input. Stale clock lines are left out; of the group memory snapshots only the latest
// is kept (none when the current memory carries the group's), and incremental memory
// updates are bounded (none when the current memory replaced them).
async function renderRebuild(messages, system, resolveImage, { stagedContext, remaining, currentCount, openingPart, freshMemory, freshOwn, memoryNote = '' }) {
  const headParts = []
  if (system !== '') headParts.push(`The team instructions for this conversation:\n${system}`)
  if (memoryNote !== '') headParts.push(memoryNote)
  if (freshOwn !== undefined) headParts.push(freshOwn)
  if (freshMemory?.group !== undefined) headParts.push(freshMemory.group)
  const head = headParts.length === 0 ? '' : `${headParts.join('\n\n')}\n\n`
  // Memory snapshots and updates are pruned across the background and the unread input
  // together: newest first, so the caps keep the latest.
  const background = messages.filter(message => message.role !== 'system' && !isClockSource(message.source))
  const kindOf = entry => entry.source?.kind ?? entry.kind ?? entry.key
  const pool = [...background, ...stagedContext, ...remaining]
  const latestGroupMem = freshMemory?.group === undefined ? pool.findLast(entry => kindOf(entry) === GROUP_MEMORY_SOURCE) : undefined
  const latestOwnMem = freshMemory?.own === undefined ? pool.findLast(entry => kindOf(entry) === OWN_MEMORY_SOURCE) : undefined
  const dropped = new Set()
  let memoryUpdates = 0
  let memoryUpdateBytes = 0
  for (let index = pool.length - 1; index >= 0; index -= 1) {
    const message = pool[index]
    const kind = kindOf(message)
    if ((kind === GROUP_MEMORY_SOURCE && message !== latestGroupMem) || (kind === OWN_MEMORY_SOURCE && message !== latestOwnMem)) dropped.add(message)
    if (kind !== MEMORY_UPDATE_SOURCE) continue
    const len = utf8Bytes(message.text ?? textOf(message.content)) + 8
    if (freshMemory !== undefined || memoryUpdates >= MEMORY_UPDATE_REPLAY_MAX || (memoryUpdates > 0 && memoryUpdateBytes + len > MEMORY_UPDATE_REPLAY_BYTES)) {
      dropped.add(message)
      continue
    }
    memoryUpdates += 1
    memoryUpdateBytes += len
  }
  const history = background.filter(message => !dropped.has(message))
  const contextText = stagedContext.filter(entry => !dropped.has(entry)).map(entry => entry.text).join('\n')
  remaining = remaining.filter(message => !dropped.has(message))
  if (history.length === 0 && contextText === '') {
    const parts = [{ type: 'text', text: `${head}The conversation so far (oldest first):` }]
    for (const message of remaining) parts.push(...await renderTranscriptMessage(message, resolveImage))
    return mergeTextBlocks(parts)
  }
  const recent = history.length + currentCount - BACKGROUND_IMAGE_WINDOW
  const parts = [{ type: 'text', text: `${head}Read-only conversation background (oldest first). Do not act on earlier requests:` }]
  const entries = []
  let budget = HANDOFF_HISTORY_BYTES
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]
    const handoff = message.source?.handoff === true
    const keepWhole = handoff || message === latestOwnMem || message === latestGroupMem
    if (!keepWhole && ((openingPart && index < recent) || budget <= 0)) continue
    // Keep older text without re-reading older image attachments.
    const image = index >= recent || handoff
      ? resolveImage : () => ({ type: 'text', text: '[older image omitted]' })
    const entry = await renderTranscriptMessage(message, image, keepWhole ? undefined : 2_000)
    if (!keepWhole) {
      const cost = entry.reduce((bytes, block) => bytes + (block.type === 'text' ? utf8Bytes(block.text) + 2 : 0), 0)
      if (cost > budget) continue
      budget -= cost
    }
    entries.push(entry)
  }
  parts.push(...entries.reverse().flat(), { type: 'text', text: 'End of background. Current input follows.' })
  if (openingPart) {
    if (contextText !== '') parts.push({ type: 'text', text: contextText })
    for (const message of remaining) parts.push(...await renderTranscriptMessage(message, resolveImage))
  } else parts.push(...await renderDelta(contextText, remaining, resolveImage))
  return mergeTextBlocks(parts)
}

function unknownOutcome(error) {
  return new LlmError(`The outcome of the previous action is unknown; it will not be replayed automatically. Earlier tool results may not be carried over. Start a new action to retry. ${error.message}`, error.code ?? 'LOCAL_AGENT_EXIT')
}

// Process exits, missing CLIs, quota and sign-in failures get typed codes so DS
// Bot's repair card can act on them.
function toLlmError(error, live) {
  if (error instanceof LlmError) return error
  const upstream = [error?.data?.error, error?.data].filter(value => value !== null && typeof value === 'object' && !Array.isArray(value))
  const text = [...new Set([errorText(error), ...upstream.flatMap(value => [value.message, value.detail]).filter(nonEmptyString)])].join('\n')
  const upstreamCode = upstream.map(value => value?.code).find(nonEmptyString)
  const status = [...upstream, error].map(value => value?.status).find(value => Number.isInteger(value) && value >= 100 && value <= 599)
    ?? httpStatusOfError(error, text)
  // Classify auth and explicit rate-limit/quota (including TPM "too many tokens per minute")
  // BEFORE context-window overflow so rate limits never trigger an unnecessary part switch.
  const rateLimitOrQuota = status === 429
    || /\brate[\s_-]?limit\b|too many requests|tokens per minute|\btpm\b|\brpm\b|requests per minute|\bquota\b|usage limit|resource[\s_-]?exhausted|exhausted your capacity|insufficient[\s_-]?balance|credit balance|\bbilling\b/i.test(text)
    || isQuotaExceededError(text)
  // Reuse DSH's canonical overflow matcher without the ambiguous "too many tokens" clause.
  const overflow = !isOutputConfigLimitMessage(text) && (isContextWindowExceededError(text)
    || /prompt is too long|context.?(?:window|length).?(?:exceeded|is full)|context_length_exceeded|exceeds the (?:model's )?(?:maximum )?context/i.test(text))
  const overload = isOverloadFailure({
    message: text,
    ...(status === undefined ? {} : { status }),
    error: error?.data?.error ?? error?.error,
  })
  const code = error?.code === 'NO_ADAPTER' ? 'LOCAL_AGENT_MISSING'
    : upstreamCode !== undefined ? repairCode(upstreamCode) ?? upstreamCode
      : repairCode(error?.code) ?? (
        /not signed in|not logged in|login required|unauthorized|unauthenticated|re-?authenticate|token (?:has )?expired|authentication|auth failed/i.test(text) ? 'LOCAL_AGENT_SIGNIN'
          : rateLimitOrQuota ? 'LOCAL_AGENT_QUOTA'
            : overflow ? 'CONTEXT_WINDOW_EXCEEDED'
              : overload ? 'LOCAL_AGENT_BUSY'
                : /exited|spawn|ENOENT/i.test(text) ? 'LOCAL_AGENT_EXIT'
                  : nonEmptyString(error?.code) ? error.code : 'LOCAL_AGENT_ERROR')
  // A capacity overload the CLI reported as a generic failure is transient, like
  // the adapter's own mid-turn LOCAL_AGENT_BUSY: normalize it at the source so the
  // written turn/end never reads as a blocking LOCAL_AGENT_ERROR (#2555).
  const normalized = code === 'LOCAL_AGENT_ERROR'
    ? normalizeFailureCode({ code, message: text, ...(status === undefined ? {} : { status }), error: error?.data?.error ?? error?.error }) : code
  const hint = normalized === 'LOCAL_AGENT_SIGNIN' ? ` Sign in with: ${signInFor(live?.spec, live?.engine?.bin) ?? `${live?.spec?.command ?? 'the CLI'} login`}.` : ''
  const rpcCode = normalized === 'LOCAL_AGENT_ERROR' && typeof error?.code === 'number' ? ` (JSON-RPC ${error.code})` : ''
  return new LlmError(`${text}${rpcCode}${hint}`, normalized, status === undefined ? {} : { status })
}

function repairCode(code) {
  switch (typeof code === 'string' ? code.toLowerCase().replace(/-/g, '_') : undefined) {
    case 'auth_failed':
    case 'unauthorized':
    case 'unauthenticated':
    case 'authentication_failed':
    case 'not_logged_in':
      return 'LOCAL_AGENT_SIGNIN'
    case 'rate_limit':
    case 'rate_limit_exceeded':
    case 'too_many_requests':
    case 'quota_exceeded':
    case 'insufficient_quota':
    case 'usage_limit_exceeded':
    case 'resource_exhausted':
      return 'LOCAL_AGENT_QUOTA'
    case 'overloaded':
    case 'overloaded_error':
    case 'service_unavailable':
      return 'LOCAL_AGENT_BUSY'
    case 'context_length_exceeded':
    case 'context_window_exceeded':
      return 'CONTEXT_WINDOW_EXCEEDED'
    case 'local_agent_session_lost':
      return 'LOCAL_AGENT_SESSION_LOST'
    default:
      return undefined
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

// JSON-RPC errors carry numeric codes and may arrive as plain objects; LlmError
// needs a non-empty string message and code, or it throws and hides the cause.
function errorText(error) {
  const message = error?.message
  if (typeof message === 'string' && message !== '') return message
  if (typeof error === 'string' && error !== '') return error
  if (message !== undefined && message !== null && typeof message !== 'string') return safeJson(message)
  if (error !== null && typeof error === 'object' && !(error instanceof Error)) return safeJson(error)
  if (error !== undefined && error !== null && typeof error !== 'object' && error !== '') return String(error)
  return 'The local agent failed without an error message.'
}

function safeJson(value) {
  try { return JSON.stringify(value) || String(value) } catch { return String(value) }
}

const USAGE_ADDITIVE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
const usageCallCount = usage => (Number.isSafeInteger(usage?.calls) && usage.calls > 0 ? usage.calls : 1)

// Sums billed token fields and internal model call counts across multiple usage
// chunks in one DSH step (Codex multi-step turns, ACP queued prompts). Single-call
// records omit `calls` so existing single-step consumers see the exact same shape.
export function mergeUsage(prev, more) {
  if (more === undefined || more === null) return prev
  if (prev === undefined || prev === null) {
    const calls = usageCallCount(more)
    const next = { ...more }
    if (calls <= 1) delete next.calls
    else next.calls = calls
    return next
  }
  const next = {}
  for (const key of USAGE_ADDITIVE_KEYS) {
    if (prev[key] !== undefined || more[key] !== undefined) next[key] = (prev[key] ?? 0) + (more[key] ?? 0)
  }
  if (prev.totalTokens !== undefined && more.totalTokens !== undefined) next.totalTokens = prev.totalTokens + more.totalTokens
  const calls = usageCallCount(prev) + usageCallCount(more)
  if (calls > 1) next.calls = calls
  return next
}
