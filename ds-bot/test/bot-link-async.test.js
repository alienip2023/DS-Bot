import assert from 'node:assert/strict'
import { test } from 'node:test'
import { postFrameAsync } from '../src/host/bot-link.js'

for (const hub of [true, false]) {
  for (const destination of ['hub', 'node010']) {
    test(`durable Bot admission ${hub ? 'Hub' : 'Node'} to ${destination} waits for the AC checkpoint`, async () => {
      const calls = []
      let finish
      const network = { nodeId: 'node011', post() { assert.fail('used synchronous path') },
        postAsync(...args) { calls.push(args); return new Promise(resolve => { finish = resolve }) } }
      const rt = { ctx: { get: name => name === 'remote-agent:registry' ? (hub ? { send() {} } : undefined) : network } }
      let finished = false
      const result = postFrameAsync(rt, destination, 'work/handoff', { id: 'request' }).then(value => { finished = true; return value })
      await Promise.resolve()
      assert.equal(finished, false)
      assert.deepEqual(calls, hub
        ? [[destination, 'work/handoff', { id: 'request' }, undefined]]
        : [['work/handoff', { id: 'request' }, destination === 'hub' ? {} : { to: destination }]])
      finish('rid')
      assert.equal(await result, true)
    })
  }
}

test('older AC keeps the synchronous compatibility path', async () => {
  const network = { nodeId: 'node011', post: (...args) => { assert.deepEqual(args, ['work/result', {}, { to: 'node010' }]); return 'rid' } }
  const rt = { ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined } }
  assert.equal(await postFrameAsync(rt, 'node010', 'work/result', {}), true)
})

test('failed durable checkpoint is reported without retrying the synchronous API', async () => {
  const network = { nodeId: 'node011', post() { assert.fail('unsafe fallback') }, postAsync: () => Promise.reject(new Error('disk failure')) }
  const rt = { ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined } }
  assert.equal(await postFrameAsync(rt, 'node010', 'work/result', {}), false)
  assert.equal(await postFrameAsync(rt, '', 'work/result', {}), false)
})
