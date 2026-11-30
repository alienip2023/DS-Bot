import { readFileSync, writeFileSync } from 'node:fs'
import * as zlib from 'node:zlib'
import { sessionFormatCatalog as format } from '@deepseek-ai/dsh-session-format-catalog'

const outsideTurn = 'tool/result is outside an open turn'
const deliveryAccepted = 'session-log-deepseek/delivery-accepted'
const maxDecodedBytes = 512 * 1024 * 1024

function decodeFrames(bytes) {
  const frames = []
  let total = 0
  for (let offset = 0; offset < bytes.length;) {
    if (total >= maxDecodedBytes) throw new Error('Session log exceeds the repair size limit.')
    // Node's Zstandard decoder consumes a single frame even when more follow.
    const { buffer, engine } = zlib.zstdDecompressSync(bytes.subarray(offset), {
      info: true, maxOutputLength: maxDecodedBytes - total,
    })
    const length = engine.bytesWritten
    if (!Number.isSafeInteger(length) || length <= 0 || length > bytes.length - offset) {
      throw new Error('Could not read the next Zstandard frame.')
    }
    offset += length
    total += buffer.length
    frames.push(buffer)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(frames, total))
}

function restore(header, rows, validation) {
  const reader = format.createRestore(header, { recovery: 'strict', validation })
  for (const row of rows) reader.decodeRow(row)
  return reader.finish()
}

// Some installed format catalogs validate the event shape without replaying the
// turn boundary checks enforced by the persistence reader.
function checkToolResultTurns(artifact) {
  let open = false
  for (const event of artifact.events) {
    if (event.type === 'turn/start') open = true
    else if (event.type === 'turn/end') open = false
    else if (event.type === 'tool/result' && !open) {
      throw Object.assign(new Error(outsideTurn), { name: 'SessionFormatError' })
    }
  }
}

function isToolReplacement(event, events) {
  const op = event?.surfaceOp
  if (event?.type !== 'tool/result' || op?.op !== 'replace' || op.startSeq !== op.endSeq) return false
  const prior = events[op.startSeq]
  return prior?.type === 'tool/result'
    && prior.data.message.toolCallId === event.data.message.toolCallId
    && event.sourceEventSeqs?.includes(op.startSeq) === true
}

function isPrunePair(prune, replacement, events) {
  if (!isToolReplacement(replacement, events)) return false
  const target = replacement.surfaceOp.startSeq
  return prune.data.shadowedSeqs?.length === 1 && prune.data.shadowedSeqs[0] === target
    && prune.data.shadowedRange?.start === target && prune.data.shadowedRange.end === target
}

function replacementBlockEnd(events, start) {
  let end = start
  for (let i = start + 1; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'image/offload') continue
    if (event.type === 'compaction/prune' && isPrunePair(event, events[i + 1], events)) {
      end = ++i
    } else if (isToolReplacement(event, events)) {
      end = i
    } else break
  }
  return end
}

function remap(event, seq, mapping, prefixChanges) {
  const reference = old => {
    const mapped = mapping[old]
    if (!Number.isSafeInteger(old) || old >= event.seq || mapped === undefined || mapped >= seq) {
      throw new Error(`Cannot preserve an event reference at sequence ${event.seq}.`)
    }
    return mapped
  }
  const range = event.surfaceOp
  let data = event.data
  switch (event.type) {
    case 'compaction/prune':
    case 'compaction/summary':
      data = {
        ...data,
        shadowedRange: { start: reference(data.shadowedRange.start), end: reference(data.shadowedRange.end) },
        shadowedSeqs: data.shadowedSeqs.map(reference),
      }
      break
    case 'command/done':
      if (data.sourceEventSeq !== undefined) data = { ...data, sourceEventSeq: reference(data.sourceEventSeq) }
      break
    case 'developer/message':
      if (data.headerSeq !== undefined) data = { ...data, headerSeq: reference(data.headerSeq) }
      break
    case 'session/title':
    case 'session/title-llm-request':
      if (data.messageSeqs !== undefined) data = { ...data, messageSeqs: data.messageSeqs.map(reference) }
      break
    case 'image/offload':
      data = { ...data, targets: data.targets.map(target => ({ ...target, seq: reference(target.seq) })) }
      break
    case deliveryAccepted:
      if (data.sessionFormatVersion === 4 && prefixChanges.has(data.throughSeq)) {
        throw new Error('Cannot preserve a session-log delivery watermark inside a repaired block.')
      }
      break
  }
  return {
    ...event,
    seq,
    data,
    ...(range?.op === 'replace' ? { surfaceOp: { ...range, startSeq: reference(range.startSeq), endSeq: reference(range.endSeq) } } : {}),
    ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs.map(reference) }),
  }
}

function moveReplacements({ events, inheritedEventCount }) {
  const ordered = []
  const prefixChanges = new Set()
  let blocks = 0
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    const end = event.type === 'turn/end' ? replacementBlockEnd(events, i) : i
    if (end > i) {
      if (i < inheritedEventCount && inheritedEventCount <= end) {
        throw new Error('Cannot move a tool result across the inherited-history boundary.')
      }
      for (let j = i; j < end; j++) {
        prefixChanges.add(j)
        ordered.push(events[j + 1])
      }
      blocks++
      i = end
    }
    ordered.push(event)
  }
  if (blocks === 0) throw new Error('No recoverable out-of-turn tool-result replacement block found.')
  const mapping = []
  ordered.forEach((event, seq) => { mapping[event.seq] = seq })
  return { events: ordered.map((event, seq) => remap(event, seq, mapping, prefixChanges)), blocks }
}

export function repairSession(input, output) {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const decoded = decodeFrames(readFileSync(input))
  if (!decoded.endsWith('\n')) throw new Error('Session log ends with an incomplete record.')
  const [rawHeader, ...lines] = decoded.slice(0, -1).split('\n')
  const header = JSON.parse(rawHeader)
  if (header?.version !== 4 || format.currentVersion !== 4) throw new Error('Session repair only supports v4 logs.')
  const rows = lines.map(line => JSON.parse(line))
  try {
    checkToolResultTurns(restore(header, rows, 'current'))
  } catch (error) {
    if (error?.name !== 'SessionFormatError' || error.message !== outsideTurn) throw error
    const repaired = moveReplacements(restore(header, rows, 'transformed'))
    const repairedRows = repaired.events.map(event => format.encodeCurrentEvent(event))
    checkToolResultTurns(restore(header, repairedRows, 'current'))
    const frame = text => zlib.zstdCompressSync(Buffer.from(text), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
    const bytes = Buffer.concat([
      frame(rawHeader + '\n'),
      frame(repairedRows.map(row => JSON.stringify(row)).join('\n') + '\n'),
    ])
    writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 })
    return repaired.blocks
  }
  return 0
}
