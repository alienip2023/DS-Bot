import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installHandoffs } from '../src/host/handoffs-scheduler.js'
import { bookFile, install as installLedger, parseBook } from '../src/host/ledger.js'

test('an unwritten pair receipt can retry in the same host and concurrent retries share the write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-pair-receipt-'))
  const rt = { home: dir, state: {}, botOf: id => ({ id }), chatOf: id => `dm-${id}`, warn() {} }
  installLedger(rt)
  installHandoffs(rt)
  t.after(async () => {
    await rt.ledger.flush()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const book = 'pair-a-b'
  const path = join(dir, 'ledger', bookFile(book))
  const backup = `${path}.backup`
  const receipt = { id: 'request', from: 'a', to: 'b', sessionId: 'dm-b' }
  const marks = rows => rows.filter(row => row.event === 'delivered' && row.id === receipt.id)
  await rt.recordPairExchange({ ...receipt, role: 'request', text: 'Review the draft.', delivered: false })

  // The append first updates the in-memory book, then writes to disk on the next microtask.
  const first = rt.markPairExchangeDelivered(receipt)
  assert.equal(marks(rt.ledger.records(book)).length, 1)
  renameSync(path, backup)
  mkdirSync(path)
  await assert.rejects(first)
  rmdirSync(path)
  renameSync(backup, path)
  assert.equal(marks(rt.ledger.records(book)).length, 0)

  const retry = rt.markPairExchangeDelivered(receipt)
  const concurrent = rt.markPairExchangeDelivered(receipt)
  assert.equal(await retry, receipt.id)
  assert.equal(await concurrent, receipt.id)
  assert.deepEqual(marks(parseBook(readFileSync(path, 'utf8'))).map(row => row.sessionId), ['dm-b'])
  assert.equal(await rt.markPairExchangeDelivered(receipt), receipt.id)
  assert.equal(marks(rt.ledger.records(book)).length, 1)

  const shared = { ...receipt, id: 'other-writer' }
  await rt.recordPairExchange({ ...shared, role: 'reply', text: 'The draft is ready.', delivered: false })
  rt.ledger.append(book, { id: shared.id, event: 'delivered', time: Date.now(), sessionId: shared.sessionId })
  const externalWrite = assert.rejects(rt.ledger.written(book))
  renameSync(path, backup)
  mkdirSync(path)
  const repaired = rt.ledger.flush(book).then(() => {
    rmdirSync(path)
    renameSync(backup, path)
  })
  const recovered = rt.markPairExchangeDelivered(shared)
  await externalWrite
  await repaired
  assert.equal(await recovered, shared.id)
  assert.equal(parseBook(readFileSync(path, 'utf8')).filter(row => row.event === 'delivered' && row.id === shared.id).length, 1)
})
