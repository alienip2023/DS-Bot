import { createHash } from 'node:crypto'
import { mentionSpans } from '../shared/mentions.js'
import { headOf } from './text.js'

// --- Admission dedup (#2551): goal-level keys and external-reference claim keys.
// The key is the explicit delegation goal, never the display title: titles are labels
// distinct jobs can share, while the goal is the assignment itself.
// Normalization is verbatim-after-whitespace/case by design: deliberately rewording a
// task bypasses goal dedup, because fuzzy matching would produce false positives against
// legitimately distinct tasks. The reworded case is covered by claim keys (#issue refs).
export function normalizeGoalKey(text) {
  if (typeof text !== 'string') return undefined
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase()
  if (normalized === '') return undefined
  // Keys are equality tokens, not the goal itself: long goals hash down so work meta
  // never duplicates a multi-KB delegation body verbatim.
  return normalized.length > 300 ? `sha256:${createHash('sha256').update(normalized).digest('hex')}` : normalized
}

// Well-known external references a delegation names: issue/PR tokens and `org/repo#1234`
// qualified tokens, lowercased. URLs like `github.com/x/y/issues/1234` reduce to the same
// `x/y#1234` key so one task reads as one claim however it is written.
// False positives are refused by construction: `#1`–`#99` list indices never key without an
// explicit issue/PR context word, hex colors (`#123abc`, `#a1b2c3`) never key because a key
// is all digits and never continues into a hex letter, file line anchors (`src/app.js#12`)
// never key because a qualified reference rejects file-extension repo names and the bare
// two-digit anchor is below the bare-token threshold.
const FILE_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'swift', 'kt', 'php', 'css', 'scss', 'html', 'vue', 'svelte', 'json', 'yaml', 'yml', 'toml', 'xml', 'sql', 'sh', 'bash', 'zsh', 'md', 'txt'])
const isQualifiedClaim = (qualifier) => {
  const repo = qualifier.split('/').at(-1) ?? ''
  const dot = repo.lastIndexOf('.')
  if (dot <= 0) return true
  return !FILE_EXTENSIONS.has(repo.slice(dot + 1).toLowerCase())
}
export function extractClaimKeys(text) {
  if (typeof text !== 'string' || text === '') return []
  const keys = new Set()
  for (const match of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)s?\/(\d+)/gi)) {
    keys.add(`${match[1].toLowerCase()}#${match[2]}`)
  }
  // Qualified `org/repo#123` references (any length, never file line anchors).
  for (const match of text.matchAll(/(?<![\w/#])([\w.-]+\/[\w.-]+)#(\d{1,7})(?![\da-fA-F])/g)) {
    if (isQualifiedClaim(match[1])) keys.add(`${match[1].toLowerCase()}#${match[2]}`)
  }
  // Bare `#123` references: three to seven digits starting non-zero, so list indices
  // `#1`–`#99` never claim and hex colors like `#000` / `#000000` never key. Exactly
  // six digits is the classic CSS hex length: without a context word it is ambiguous,
  // so it never keys bare (an explicit `issue #123456` still claims through the
  // context pattern below, and 3/4/5/7-digit issue numbers key normally).
  for (const match of text.matchAll(/(?<![\w/#])#([1-9]\d{2,6})(?![\da-fA-F])/g)) {
    if (match[1].length === 6) continue
    keys.add(`#${match[1]}`)
  }
  // Short or hex-ambiguous references count only with an explicit issue/PR context word
  // or GH- prefix.
  for (const match of text.matchAll(/(?<![\w/#])(?:issues?|pulls?|prs?|gh)\s*-?\s*#(\d{1,7})(?![\da-fA-F])/gi)) {
    keys.add(`#${match[1]}`)
  }
  // GitHub's own `GH-123` cross-reference spelling.
  for (const match of text.matchAll(/(?<![\w/])gh-(\d{1,7})(?![\da-zA-Z])/gi)) {
    keys.add(`#${match[1]}`)
  }
  return [...keys]
}

// Two claim keys name the same reference when they are identical, or when one is the bare
// `#123` form of the other's qualified `org/repo#123`: within one Bot's own scope a bare
// reference almost always names the same issue as its qualified spelling. Two qualified
// references with different qualifiers never equate, however close the numbers look.
export const sameClaimKey = (a, b) => {
  if (a === b) return true
  const pa = /^#(\d+)$/.exec(a)
  const pb = /^#(\d+)$/.exec(b)
  if (pa !== null && pb !== null) return false
  const bare = pa ?? pb
  const other = (pa !== null ? b : a)
  if (bare === null) return false
  return other.endsWith(`#${bare[1]}`)
}

// A leading `@Name` (or several) is an addressing envelope, not part of the assignment:
// the same batch reaching a Bot through a private delegate_work and a group @mention must
// key identically (#2551 incident: same task admitted three times). Mentions resolve through
// the same `mentionSpans` parser the product itself uses, so a multi-word Bot name
// ("@Writer Bot do X") strips its WHOLE name: a naive single-token regex leaves the rest of
// the name in the text, and private vs group delegations of the same task key differently.
// Without a roster the conservative regex strips only names it can fully delimit.
export const stripLeadingMentions = (text, bots) => {
  let body = String(text ?? '')
  const roster = Array.isArray(bots) ? bots.filter(bot => bot?.name) : []
  if (roster.length > 0) {
    while (true) {
      const trimmed = body.trimStart()
      if (!trimmed.startsWith('@')) return trimmed
      const span = mentionSpans(trimmed, roster).find(item => item.start === 0)
      if (span === undefined) return trimmed
      body = trimmed.slice(span.end).replace(/^[,:]?\s+/, '')
    }
  }
  return body.replace(/^(?:@[\p{L}\p{N}_.-]+[,:]?\s+)+/u, '')
}

// Two claim-key sets overlap in scope when one is a subset of (or equal to) the other.
// Disjoint sibling keys (#101 vs #102) never overlap: sub-batches of one epic parallelize,
// while one broad claim (#100 epic) and a narrower one inside it (#100) do collide.
export const claimScopesOverlap = (a, b) => {
  if (a.length === 0 || b.length === 0) return false
  const small = a.length <= b.length ? a : b
  const large = small === a ? b : a
  return small.every(key => large.some(other => sameClaimKey(key, other)))
}

// Statuses in which a revision can honestly merge into a work: anything else either ignores
// inbox input entirely (group `room_work` executions read the room log, not their inbox) or
// is suspended waiting for the user (`paused` / `needs_verification`), where pretending the
// input joined a running execution would be a lie. `stopping` works are already terminating
// and never block a fresh admission at all.
const REVISE_HELD_STATUSES = new Set(['paused', 'needs_verification'])
export const isRoomLogWork = work => work?.kind === 'room_work' && work?.originKind === 'group'

// Whether a caller may merge input into an existing duplicate work: the same delegator
// adding to its own assignment, any member topping up a work inside the same room, or the
// callee's own foreground chat (whose inbox is the Bot's single input surface). A revision
// from an unrelated caller or a different room is never injected into someone else's work.
export const reviseAuthorized = (db, existing, { callerBotId, roomId } = {}) => {
  if (existing === undefined || typeof callerBotId !== 'string' || callerBotId === '') return false
  if (existing.kind === 'foreground') return true
  if (roomId !== undefined && existing.roomId === roomId) return true
  const origCaller = existing.meta?.callerBotId
    ?? db.listCalls({ childWorkId: existing.workId, limit: 1 })[0]?.callerBotId
  return origCaller !== undefined && origCaller === callerBotId
}

// The one merge path shared by private delegations and group fan-outs: writes the repeated
// input as a `revise` inbox message of the existing execution and reports exactly what
// happened. Never throws for expected refusals, never writes into a group `room_work`, never
// pretends a paused work consumed input, and never merges across caller/room boundaries.
export function mergeDuplicateRevision(db, {
  existing,
  callerBotId,
  roomId,
  roomName,
  text,
  dedupKey,
  senderAddress,
  senderBotId,
  senderName,
  extraPayload,
}) {
  if (existing === undefined) return { merged: false, skipped: 'no_work' }
  if (isRoomLogWork(existing)) return { merged: false, skipped: 'room_log' }
  if (REVISE_HELD_STATUSES.has(existing.status)) return { merged: false, skipped: 'held' }
  if (!reviseAuthorized(db, existing, { callerBotId, roomId })) return { merged: false, skipped: 'unauthorized' }
  const body = String(text ?? '').trim()
  if (body === '') return { merged: false, skipped: 'empty' }
  const tag = existing.workRef !== undefined && existing.workRef !== null ? ` #${existing.workRef}` : ''
  const where = typeof roomName === 'string' && roomName !== '' ? ` in "${roomName}"` : ''
  // Preserve a no-wake reservation while a brand-new `task` work is still idle
  // awaiting its background session binding (`tools.js` `willSpawnPeerTask`): appending
  // the revision with `wake: false` keeps it durable without waking the fallback
  // foreground session before binding finishes and enqueues everything together.
  const preserveNoWake = existing.meta?.pendingSessionBind === true
    || (existing.kind === 'task' && existing.status === 'idle')
  let received
  try {
    received = db.receiveMessage({
      workId: existing.workId,
      kind: 'revise',
      dedupKey,
      senderAddress,
      senderBotId: senderBotId ?? callerBotId,
      bodyPreview: headOf(body.replace(/\s+/g, ' '), 400),
      ...(preserveNoWake ? { wake: false } : {}),
      payload: {
        ...(extraPayload ?? {}),
        role: 'revise',
        text: body,
        renderedText: `[Update from ${senderName ?? 'a teammate'}${where} to work${tag} already in progress · added information, not a new task · do not restart; continue your current execution with this in mind]\n${body}`,
        source: {
          senderName: senderName ?? 'teammate',
          ...extraPayload?.source,
          mergedInto: existing.workId,
          ...(existing.workRef !== undefined && existing.workRef !== null ? { workRef: existing.workRef } : {}),
          ...(roomId !== undefined ? { roomId } : {}),
        },
      },
    })
  } catch {
    return { merged: false, skipped: 'error' }
  }
  return {
    merged: received?.accepted === true,
    readyEnqueued: received?.readyEnqueued === true,
    ...(received?.accepted !== true ? { skipped: received?.reason ?? 'rejected' } : {}),
  }
}

export const claimKeyIntersection = (a, b) => a.filter(key => b.some(other => sameClaimKey(key, other)))
