import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rosterProjectionWarmup } from '../src/client/roster-projections.js'

function harness() {
  const timers = new Set()
  const started = []
  const complete = new Map()
  const errors = []
  let loading = true
  const queue = rosterProjectionWarmup({
    canRead: () => !loading,
    read: id => {
      started.push(id)
      const { promise, resolve, reject } = Promise.withResolvers()
      complete.set(id, { resolve, reject })
      return promise
    },
    onError: err => errors.push(err.message),
    schedule: callback => { timers.add(callback); return callback },
    clear: callback => timers.delete(callback),
  })
  return {
    queue, timers, started, complete, errors,
    chatting: value => { loading = value },
    tick() {
      for (const callback of [...timers]) {
        timers.delete(callback)
        callback()
      }
    },
  }
}

test('first roster does not read projections while the current conversation opens', () => {
  const h = harness()
  h.queue.update(['a', 'b', 'c', 'd', 'e'])
  h.tick()
  assert.deepEqual(h.started, [])
  h.chatting(false)
  h.tick()
  assert.deepEqual(h.started, ['a', 'b'])
})

test('limits in-flight work, deduplicates refreshes and discards removed sessions', async () => {
  const h = harness()
  h.chatting(false)
  h.queue.update(['a', 'b', 'c', 'd'])
  h.tick()
  h.queue.update(['a', 'b', 'd', 'e', 'e'])
  h.tick()
  assert.deepEqual(h.started, ['a', 'b'])

  h.chatting(true)
  h.complete.get('a').resolve()
  await Promise.resolve()
  h.tick()
  assert.deepEqual(h.started, ['a', 'b'])

  h.chatting(false)
  h.tick()
  assert.deepEqual(h.started, ['a', 'b', 'd'])
  h.complete.get('b').reject(new Error('read failed'))
  await Promise.resolve()
  h.tick()
  assert.deepEqual(h.started, ['a', 'b', 'd', 'e'])
  assert.deepEqual(h.errors, ['read failed'])

  h.queue.dispose()
  h.complete.get('d').resolve()
  await Promise.resolve()
  h.tick()
  assert.equal(h.timers.size, 0)
})
