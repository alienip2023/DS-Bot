import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { downloadWorkArtifact } from '../src/host/work-artifacts.js'

const bytes = Buffer.from('persisted result')
const file = {
  nodeId: 'worker',
  artifactId: 'a'.repeat(48),
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
}
const chunk = { bytes: bytes.toString('base64'), size: file.size, nextOffset: file.size, done: true }
const transportError = code => Object.assign(new Error(code), { code })
const runtime = fsRequest => ({ ctx: { get: () => ({ fsRequest }) } })

test('a persisted result waits for its worker and encrypted session after a hub restart', async () => {
  const attempts = []
  const rt = runtime(async (nodeId, op, input) => {
    attempts.push({ nodeId, op, ...input })
    if (attempts.length === 1) throw transportError('task-unknown')
    if (attempts.length === 2) throw transportError('e2e-required')
    return chunk
  })

  assert.deepEqual(await downloadWorkArtifact(rt, file), bytes)
  assert.deepEqual(attempts, Array.from({ length: 3 }, () => ({
    nodeId: 'worker', op: 'botWorkArtifactRead', artifactId: file.artifactId, offset: 0,
  })))
})

test('a missing file is not retried even when its receipt is still visible', async () => {
  let calls = 0
  const rt = runtime(async () => {
    calls++
    throw transportError('file/not-found')
  })

  await assert.rejects(downloadWorkArtifact(rt, file), { code: 'file/not-found' })
  assert.equal(calls, 1)
})

test('a download whose authorization is revoked cannot retry after reconnect', async () => {
  let calls = 0
  let isCurrent = true
  const rt = runtime(async () => {
    calls++
    isCurrent = false
    throw transportError('e2e-required')
  })

  await assert.rejects(downloadWorkArtifact(rt, file, () => isCurrent), { code: 'file/not-found' })
  assert.equal(calls, 1)
})
