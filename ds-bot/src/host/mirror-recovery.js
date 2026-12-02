import { randomUUID } from 'node:crypto'
import { inspectSessionLogFile, isCorruptSessionError } from './session-log-repair.js'
import { serviceOf } from './services.js'

const attempts = new WeakMap()
const RETRY_MS = 60_000

export async function recoverMirror(rt, bot, oldId, error) {
  if (bot.origin !== 'joined' || bot.worker?.home !== 'remote' || rt.readOnly?.() != null
    || !isCorruptSessionError(error)) return undefined
  const persistence = serviceOf(rt.ctx, 'sessionPersistence')
  if (typeof persistence?.create !== 'function' || typeof persistence.stat !== 'function'
    || typeof persistence.open !== 'function') return undefined
  let recent = attempts.get(rt)
  if (!recent) attempts.set(rt, recent = new Map())
  if ((recent.get(bot.id) ?? 0) > Date.now() - RETRY_MS) return undefined
  recent.set(bot.id, Date.now())
  const before = await persistence.stat(oldId)
  const path = before?.location?.path
  if (!path || before.header?.isSeeded || before.header?.delegationDepth > 0 || before.header?.origin === 'subagent') return undefined
  const repair = await inspectSessionLogFile(path, { joinedMirror: true })
  if (repair.status !== 'repairable' || repair.sessionId !== oldId) return undefined

  const newId = `session-${randomUUID()}`
  const handle = await persistence.create({ ...before.header, id: newId })
  try {
    await handle.append(repair.events)
    await handle.flush()
  } finally {
    await handle.close()
  }
  // Read the durable candidate through the host's own format validator before publishing it.
  const reader = await persistence.open(newId, 'read')
  try {
    const { events } = await reader.read()
    if (events.length !== repair.events.length) throw new Error('The repaired mirror did not persist in full')
  } finally {
    await reader.close()
  }
  const session = (await rt.resolveAgent(newId))?.session
  if (!session) throw new Error('The repaired mirror could not be opened')
  const after = await persistence.stat(oldId)
  if (!after || after.revision !== before.revision) throw new Error('The old mirror changed during recovery')
  const change = () => {
    const current = rt.botOf?.(bot.id)
    if (current?.sessionId !== oldId || current.origin !== 'joined' || current.worker?.home !== 'remote') {
      throw new Error('The Bot changed during mirror recovery')
    }
    const previous = current.legacyMirrorSessionId
    current.sessionId = newId
    current.legacyMirrorSessionId = oldId
    rt.updateBySessionId?.(bot.id, oldId, newId)
    return () => {
      current.sessionId = oldId
      if (previous === undefined) delete current.legacyMirrorSessionId
      else current.legacyMirrorSessionId = previous
      rt.updateBySessionId?.(bot.id, newId, oldId)
    }
  }
  await rt.save({ required: true, stage: change, commit: change })
  recent.delete(bot.id)
  rt.warn?.('ds-bot: recovered joined mirror %s into %s; kept the original Session', oldId, newId)
  return session
}
