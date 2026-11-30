import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const LIMIT = 16
const MAX_FILES_PER_RUN = 64
const MAX_BYTES = 16 * 1024 * 1024
const CHUNK_BYTES = 512 * 1024
const RECONNECT_WAIT_MS = 12_000
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_RECEIPTS = 4096
const ID = /^[a-f0-9]{48}$/
const MIME = /^[\w.+-]+\/[\w.+-]+$/
const hashOf = bytes => createHash('sha256').update(bytes).digest('hex')
const unavailable = () => Object.assign(new Error('Delegated file is unavailable'), { code: 'file/not-found' })

export function presentationLocators(sessionId, event) {
  if (!Number.isSafeInteger(event?.seq) || event.seq < 0 || !Array.isArray(event.data?.files)) return []
  return event.data.files.slice(0, LIMIT).flatMap((file, index) =>
    typeof file?.path === 'string' ? [{ sessionId, seq: event.seq, index }] : [])
}

export function rememberWorkPresentations(rt, workId, files) {
  const work = workId === undefined ? undefined : rt.state?.works?.[workId]
  if (work?.link?.returnFiles !== true || !files?.length) return
  const known = work.presented ??= []
  for (const file of files) {
    if (known.length >= LIMIT) break
    if (!known.some(item => item.sessionId === file.sessionId && item.seq === file.seq && item.index === file.index)) known.push(file)
  }
}

export function checkedWorkArtifacts(value, max = LIMIT) {
  if (!Array.isArray(value)) return []
  const files = new Map()
  for (const file of value.slice(0, max)) {
    if (typeof file?.artifactId !== 'string' || !ID.test(file.artifactId)
      || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_BYTES
      || typeof file.name !== 'string' || file.name.length === 0 || file.name.length > 255
      || /[/\\\u0000-\u001f\u007f]/u.test(file.name)) continue
    const mime = typeof file.mime === 'string' && file.mime.length <= 100 && MIME.test(file.mime)
      ? file.mime : 'application/octet-stream'
    files.set(file.artifactId, { artifactId: file.artifactId, sha256: file.sha256, size: file.size, name: file.name, mime })
  }
  return [...files.values()]
}

// The node grants an opaque ID only after the existing presented-file endpoint
// can resolve this Bot's exact card and approve its canonical path.
export async function grantWorkArtifacts(rt, work) {
  if (work?.link?.returnFiles !== true || work.link.nodeId !== 'hub' || rt.isPrivate?.(work.to)
    || !work.presented?.length) return []
  const receipts = rt.state.workArtifactReceipts ??= {}
  const now = Date.now()
  for (const [key, value] of Object.entries(receipts)) {
    if (now - value.at > RETENTION_MS) delete receipts[key]
  }
  const granted = []
  for (const locator of work.presented.slice(0, LIMIT)) {
    if (rt.selfOf?.(locator.sessionId) !== work.to) continue
    try {
      const result = await rt.mobileEndpoint('file-download', locator)
      if (typeof result?.bytes !== 'string' || result.bytes.length > 4 * Math.ceil(MAX_BYTES / 3)) continue
      const bytes = Buffer.from(result.bytes, 'base64')
      const id = randomBytes(24).toString('hex')
      const [file] = checkedWorkArtifacts([{ artifactId: id, sha256: hashOf(bytes), size: bytes.length, name: result.name, mime: result.mime }])
      if (file === undefined) continue
      receipts[id] = { ...locator, botId: work.to, at: now, size: file.size }
      granted.push(file)
    } catch (error) {
      rt.warn?.('ds-bot: delegated file could not be granted: %s', error?.code ?? 'unavailable')
    }
  }
  const keys = Object.keys(receipts)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_RECEIPTS))) delete receipts[key]
  return granted
}

export async function readGrantedWorkArtifact(rt, { artifactId, offset } = {}) {
  if (typeof artifactId !== 'string' || !ID.test(artifactId) || !Number.isSafeInteger(offset) || offset < 0) throw unavailable()
  await rt.load?.()
  const receipt = rt.state.workArtifactReceipts?.[artifactId]
  if (receipt === undefined || Date.now() - receipt.at > RETENTION_MS || offset > receipt.size
    || rt.selfOf?.(receipt.sessionId) !== receipt.botId || rt.botOf?.(receipt.botId) === undefined
    || rt.isPrivate?.(receipt.botId)) throw unavailable()
  const { sessionId, seq, index } = receipt
  const result = await rt.mobileEndpoint('file-download', { sessionId, seq, index, offset })
  if (result.size !== receipt.size) throw unavailable()
  return { bytes: result.bytes, size: result.size, nextOffset: result.nextOffset, done: result.done }
}

export function mergeWorkArtifacts(...lists) {
  const found = new Map()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const row of list.slice(0, MAX_FILES_PER_RUN)) {
      if (typeof row?.nodeId !== 'string' || row.nodeId.length === 0 || row.nodeId.length > 240 || row.nodeId === 'hub') continue
      const [file] = checkedWorkArtifacts([row])
      if (file !== undefined) found.set(row.nodeId + '|' + file.artifactId, { ...file, nodeId: row.nodeId })
      if (found.size === MAX_FILES_PER_RUN) return [...found.values()]
    }
  }
  return [...found.values()]
}

export async function downloadWorkArtifact(rt, file, isCurrent) {
  const registry = rt.ctx?.get?.('remote-agent:registry')
  if (typeof registry?.fsRequest !== 'function') throw unavailable()
  const chunks = []
  let offset = 0
  const digest = createHash('sha256')
  const reconnectDeadline = performance.now() + RECONNECT_WAIT_MS
  let retryDelay = 100
  do {
    let chunk
    for (;;) {
      if (isCurrent?.() === false) throw unavailable()
      try {
        chunk = await registry.fsRequest(file.nodeId, 'botWorkArtifactRead', { artifactId: file.artifactId, offset })
        break
      } catch (error) {
        // The recorded file can be visible before its node finishes reconnecting.
        const remaining = reconnectDeadline - performance.now()
        if ((error?.code !== 'task-unknown' && error?.code !== 'e2e-required') || remaining <= 0) throw unavailable()
        await delay(Math.min(retryDelay, remaining))
        retryDelay = Math.min(retryDelay * 2, 1000)
      }
    }
    if (typeof chunk?.bytes !== 'string' || chunk.bytes.length > 4 * Math.ceil(CHUNK_BYTES / 3)) throw unavailable()
    const bytes = Buffer.from(chunk.bytes, 'base64')
    if (bytes.length > CHUNK_BYTES || chunk.size !== file.size || bytes.length === 0 && offset !== file.size
      || chunk.nextOffset !== offset + bytes.length || chunk.nextOffset > file.size
      || chunk.done !== (chunk.nextOffset === file.size)) throw unavailable()
    chunks.push(bytes)
    digest.update(bytes)
    offset = chunk.nextOffset
  } while (offset < file.size)
  if (digest.digest('hex') !== file.sha256) throw unavailable()
  return Buffer.concat(chunks, file.size)
}
