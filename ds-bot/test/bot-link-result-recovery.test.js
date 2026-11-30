import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { answer, cancel, handoff, install } from '../src/host/bot-link.js'
import { WORK_DEPTH_MAX } from '../src/host/constants.js'

test('W3 a refused handoff is only acknowledged after its failure result is queued', async t => {
  const from = { id: 'chief', nodeId: 'hub' }
  const to = { id: 'joined:node-b:worker', nodeId: 'node-b' }
  for (const [reason, target, chain, expected] of [
    ['missing', { ...to, id: 'joined:node-b:missing' }, [], /is not on/],
    ['cycle', to, [to], /already waiting/],
    ['depth', to, Array.from({ length: WORK_DEPTH_MAX + 1 }, () => from), /more than/],
  ]) {
    await t.test(reason, async () => {
      const handlers = new Map()
      const sent = []
      let rejectPost = true
      const network = {
        nodeId: 'node-b',
        onReliable(type, fn) { handlers.set(type, fn); return () => {} },
        post(type, data, opts) {
          sent.push({ type, data, rid: opts?.rid })
          return !rejectPost
        },
      }
      const state = {
        bots: {
          worker: { id: 'worker', name: 'Worker' },
          asker: { id: 'asker', origin: 'peer', homeNodeId: 'hub', remoteBotId: 'chief' },
        },
        works: {},
      }
      let dispose
      install({
        state,
        ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
        openWork() { assert.fail('A refused handoff must not open work') },
      })
      const id = `refused-${reason}`
      const receive = () => handlers.get('work/handoff')({ from: 'hub', data: { id, from, to: target, chain } })
      try {
        await assert.rejects(receive(), /could not queue failed work result/)
        rejectPost = false
        await receive()
        assert.equal(sent.length, 2)
        assert.deepEqual(sent[0], sent[1])
        assert.equal(sent[1].rid, `${id}:failed`)
        assert.equal(sent[1].type, 'work/result')
        assert.equal(sent[1].data.outcome, 'failed')
        assert.match(sent[1].data.text, expected)
        assert.deepEqual(state.works, {})
      } finally {
        dispose()
      }
    })
  }
})

test('W3 cancellation before arrival is saved and survives a failed stopped reply', async () => {
  const state = { works: {} }
  const handlers = new Map()
  let failSave = true
  let failPost = true
  let dispose
  const sent = []
  const network = {
    nodeId: 'node-b',
    onReliable(type, fn) { handlers.set(type, fn); return () => {} },
    post(type, data, opts) {
      if (failPost) return false
      sent.push({ type, data, rid: opts?.rid })
      return true
    },
  }
  const rt = {
    state,
    ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
    async save(opts) { if (failSave && opts?.required) throw new Error('Cancel not saved') },
    isStoppedWork: id => state.stoppedWorks?.[id] !== undefined,
  }
  install(rt)
  const data = { id: 'cancelled-work', from: { nodeId: 'hub' } }
  const receive = type => handlers.get(type)({ from: 'hub', data })
  try {
    await assert.rejects(receive('work/cancel'), /Cancel not saved/)
    failSave = false
    await receive('work/cancel')
    await assert.rejects(receive('work/handoff'), /could not queue stopped work result/)
    failPost = false
    await receive('work/handoff')
    await receive('work/handoff')
    assert.deepEqual(sent.map(frame => [frame.type, frame.data.outcome, frame.rid]), [['work/result', 'stopped', 'cancelled-work:stopped']])
    assert.deepEqual(state.works, {})
    assert.equal(state.cancelledAhead[data.id], undefined)
    assert.equal(rt.isStoppedWork(data.id), true)
  } finally {
    dispose()
  }
})

test('W3 retries cancellation when the receiver could not flush the inbox withdrawal', async () => {
  const work = { to: 'worker', link: { nodeId: 'hub' } }
  const state = { works: { child: work } }
  const handlers = new Map()
  const network = { nodeId: 'node-b', onReliable(type, fn) { handlers.set(type, fn); return () => {} } }
  let withdrawAttempts = 0
  let dispose
  install({
    state,
    ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
    isStoppedWork: id => state.stoppedWorks?.[id] !== undefined,
    dropWork: id => { delete state.works[id] },
    save: async () => {},
    async stopWorkTurns(id, snapshot) {
      assert.equal(snapshot, work)
      assert.ok(state.stoppedWorks[id])
      return ++withdrawAttempts > 1
    },
  })
  const receive = () => handlers.get('work/cancel')({ from: 'hub', data: { id: 'child' } })
  try {
    await assert.rejects(receive(), /could not withdraw/)
    assert.equal(state.works.child, work)
    await receive()
    await receive()
    assert.equal(withdrawAttempts, 2)
    assert.equal(state.works.child, undefined)
  } finally {
    dispose()
  }
})

test('W3 a replay cannot acknowledge a result closed in memory until its parent state is saved', async () => {
  const state = { works: { parent: { results: [] }, child: { parent: 'parent', remote: { nodeId: 'node-b' } } } }
  const handlers = new Map()
  const network = { nodeId: 'hub', onReliable(type, fn) { handlers.set(type, fn); return () => {} } }
  let fail = true
  let saved
  let dispose
  const resumed = []
  const rt = {
    state,
    ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
    botOf: () => undefined,
    closeWork(id, name, text) {
      state.works.parent.results.push({ id, name, text })
      delete state.works[id]
    },
    async save() {
      if (fail) throw new Error('Result not saved')
      saved = structuredClone(state)
    },
    resumeWork: id => resumed.push(id),
  }
  install(rt)
  const receive = () => handlers.get('work/result')({ from: 'node-b', data: { id: 'child', text: 'finished' } })
  try {
    await assert.rejects(receive(), /Result not saved/)
    assert.equal(state.works.child, undefined)
    await assert.rejects(receive(), /Result not saved/)
    assert.deepEqual(resumed, [])
    fail = false
    await receive()
    await receive()
    assert.equal(saved.works.parent.results.length, 1)
    assert.deepEqual(resumed, ['parent'])
  } finally {
    dispose()
  }
})

test('a result already in flight cannot settle a coordinated work cancelled while journalling it', async () => {
  const work = { from: 'chief', to: 'worker', remote: { nodeId: 'node-b', coordParentId: 'parent' } }
  const state = { works: { child: work }, closedWorks: {} }
  const handlers = new Map()
  const network = { nodeId: 'hub', onReliable(type, fn) { handlers.set(type, fn); return () => {} } }
  const atJournal = Promise.withResolvers()
  const resumeJournal = Promise.withResolvers()
  let dispose
  let failSave = true
  const rt = {
    state,
    ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
    botOf: id => ({ id, name: id }),
    async save(options) {
      assert.equal(options?.required, true)
      if (failSave) throw new Error('Cancellation not saved')
    },
    async markPairDelivered() { atJournal.resolve(); await resumeJournal.promise },
    coordDb: {
      getWork: () => ({ status: 'waiting' }),
      settleWork: () => assert.fail('late result settled the cancelled work'),
    },
    kickScheduler: () => assert.fail('late result woke the parent'),
    closeWork: () => assert.fail('late result replaced the cancellation'),
  }
  install(rt)
  try {
    const result = handlers.get('work/result')({ from: 'node-b', data: { id: 'child', text: 'late' } })
    await atJournal.promise
    delete state.works.child
    state.closedWorks.child = { status: 'cancelled', from: work.from, to: work.to }
    state.pendingWorkCancels = { child: { nodeId: 'node-b' } }
    resumeJournal.resolve()
    await assert.rejects(result, /Cancellation not saved/)
    const replay = () => handlers.get('work/result')({ from: 'node-b', data: { id: 'child', text: 'late' } })
    await assert.rejects(replay(), /Cancellation not saved/)
    failSave = false
    await replay()
  } finally {
    dispose()
  }
})

test('W3 retries a parentless result that was journalled but not received', async () => {
  const state = {
    works: { child: { from: 'chief', to: 'worker', remote: { nodeId: 'node-b' } } },
  }
  const handlers = new Map()
  const network = { nodeId: 'hub', onReliable(type, fn) { handlers.set(type, fn); return () => {} } }
  let dispose
  let journalled = false
  let admitted = false
  const receipts = []
  const rt = {
    state,
    ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
    botOf: id => ({ id, name: id }),
    chatOf: id => id,
    closeWork(id) { delete state.works[id] },
    save: async () => {},
    hasRecoverableDelivery: async (_session, _args, options) => options?.requireAdmission ? admitted : journalled,
    async deliver(args) {
      journalled = true
      if (receipts.length === 0) {
        receipts.push(args.exchangeId)
        throw new Error('Temporary delivery failure')
      }
      assert.equal(args.untilSent, true)
      receipts.push(args.exchangeId)
      admitted = true
    },
  }
  install(rt)
  const receive = () => handlers.get('work/result')({ from: 'node-b', data: { id: 'child', text: 'finished' } })
  try {
    await assert.rejects(receive(), /Temporary delivery failure/)
    assert.ok(state.works.child)
    await receive()
    await receive()
    assert.equal(admitted, true)
    assert.deepEqual(receipts, ['work-result:child', 'work-result:child'])
    assert.equal(state.works.child, undefined)
  } finally {
    dispose()
  }
})

async function verifyDispatchRecovery(crashAfterPost) {
  const sender = { id: 'chief', name: 'Chief' }
  const target = { id: 'peer-worker', name: 'Worker', origin: 'peer', homeNodeId: 'node-b', remoteBotId: 'joined:node-b:worker' }
  const posts = []
  let saved = {}
  const host = (beforeRestart = false) => {
    const state = { works: structuredClone(saved) }
    let dispose
    const network = {
      nodeId: 'node-a',
      onReliable: () => () => {},
      post(type, data, opts) {
        posts.push({ type, data, rid: opts?.rid })
        return beforeRestart && !crashAfterPost ? false : opts?.rid
      },
    }
    const rt = {
      state,
      ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
      openWork(id, meta) { return state.works[id] = { ...meta } },
      dropWork(id) { delete state.works[id] },
      botOf: id => id === sender.id ? sender : target,
      save: async () => {
        if (beforeRestart && crashAfterPost && posts.some(post => post.type === 'work/handoff')) throw new Error('Crashed before clearing dispatch')
        saved = structuredClone(state.works)
      },
    }
    return { rt, dispose: () => dispose?.() }
  }
  const before = host(true)
  const { id, ok } = await handoff(before.rt, { sender, target, text: 'Persist this assignment' })
  assert.equal(ok, true)
  assert.equal(saved[id]?.remote.pendingHandoff?.frame.text, 'Persist this assignment')
  const after = host()
  install(after.rt)
  try {
    await setImmediate()
    const handoffs = posts.filter(post => post.type === 'work/handoff')
    assert.equal(handoffs.length, 2)
    assert.equal(typeof handoffs[0].rid, 'string')
    assert.deepEqual(handoffs[0], handoffs[1])
    assert.equal(saved[id]?.remote.pendingHandoff, undefined)
  } finally {
    after.dispose()
  }
}

test('W3 a dispatch rejected by the transport is retried from saved state with the same identity', () => verifyDispatchRecovery(false))
test('W3 a crash after transport enqueue retries the dispatch with the same identity', () => verifyDispatchRecovery(true))

test('W3 the original dispatch awaits the transport enqueue already started by recovery', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const sender = { id: 'source' }
  const target = { id: 'target', origin: 'peer', homeNodeId: 'node-b', remoteBotId: 'worker', worker: { online: true } }
  const state = { works: {} }
  const initialSave = Promise.withResolvers()
  const recoverySave = Promise.withResolvers()
  const posts = []
  const network = {
    nodeId: 'node-a',
    post(type, data, options) { posts.push({ type, data, options }); return true },
  }
  let saves = 0
  const rt = {
    state,
    ctx: { get: () => network, effect: fn => { t.after(fn()) } },
    botOf: id => [sender, target].find(bot => bot.id === id),
    openWork(id, work) { return state.works[id] = work },
    async save() {
      saves += 1
      if (saves === 1) await initialSave.promise
      else if (saves === 2) await recoverySave.promise
    },
  }
  install(rt)
  const submitted = handoff(rt, { sender, target, text: 'Execute once' })
  t.mock.timers.tick(5_000)
  await Promise.resolve()
  assert.equal(saves, 2)
  initialSave.resolve()
  await setImmediate()
  recoverySave.resolve()
  const result = await submitted
  assert.equal(result.away, false)
  assert.equal(result.ok, true)
  assert.equal(posts.filter(post => post.type === 'work/handoff').length, 1)
})

test('W3 a cancel survives sender restart after the work was dropped and transport enqueue failed', async () => {
  const id = 'remote-work'
  let saved = { works: { [id]: { remote: { nodeId: 'node-b' } } } }
  const posts = []
  const host = reject => {
    const state = structuredClone(saved)
    let dispose
    const network = {
      nodeId: 'node-a',
      onReliable: () => () => {},
      post(type, data, opts) {
        posts.push([type, data.id, opts.rid, opts.to])
        return !reject
      },
    }
    const rt = {
      state,
      ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
      save: async () => { saved = structuredClone(state) },
    }
    return { rt, dispose: () => dispose?.() }
  }
  const before = host(true)
  assert.equal(cancel(before.rt, id), true)
  delete before.rt.state.works[id]
  await before.rt.save()
  await setImmediate()
  assert.equal(saved.pendingWorkCancels?.[id]?.nodeId, 'node-b')
  const after = host(false)
  install(after.rt)
  try {
    await setImmediate()
    assert.deepEqual(posts, Array(2).fill(['work/cancel', id, `${id}:cancel`, 'node-b']))
    assert.equal(saved.pendingWorkCancels[id], undefined)
    assert.equal(saved.works[id], undefined)
  } finally {
    after.dispose()
  }
})

async function verifyAdmissionRecovery(crashAfterDelivery) {
  const id = 'request-stable-id'
  const worker = { id: 'worker' }
  const chief = { id: 'peer-chief', origin: 'peer', homeNodeId: 'hub', remoteBotId: 'chief' }
  let saved = { bots: { worker, 'peer-chief': chief }, works: {} }
  const deliveries = []
  const msg = { from: 'hub', data: { id, from: { id: 'chief', nodeId: 'hub' }, to: { id: 'joined:node-a:worker', nodeId: 'node-a' }, text: 'Assignment' } }
  const host = (fail = false) => {
    const state = structuredClone(saved)
    const handlers = new Map()
    let dispose
    const network = {
      nodeId: 'node-a',
      onReliable(type, fn) { handlers.set(type, fn); return () => handlers.delete(type) },
      post(type) { return !(fail && crashAfterDelivery && type === 'work/status') },
    }
    const rt = {
      state,
      ctx: { get: name => name === 'remote-agent:bot-network' ? network : undefined, effect: cb => { dispose = cb() } },
      chatOf: () => 'foreground',
      openWork(workId, meta) { return state.works[workId] = { ...meta } },
      save: async () => { saved = structuredClone(state) },
      async deliver(args) {
        if (fail && !crashAfterDelivery) throw new Error('Stopped before delivery')
        deliveries.push(args)
      },
      hasRecoverableDelivery: async (sessionId, args, options) => {
        assert.equal(options?.requireAdmission, true, 'a journal entry is not evidence of admission')
        return sessionId === 'foreground' && deliveries.some(item => item.exchangeId === args.exchangeId)
      },
    }
    install(rt)
    return { receive: () => handlers.get('work/handoff')(msg), dispose }
  }
  const before = host(true)
  try {
    await assert.rejects(before.receive(), crashAfterDelivery ? /could not queue work status/ : /Stopped before delivery/)
    assert.equal(saved.works[id]?.link?.pendingRequest?.text, 'Assignment')
  } finally {
    before.dispose()
  }
  const after = host()
  try {
    await Promise.all([after.receive(), after.receive()])
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].exchangeId, id)
    assert.deepEqual(deliveries[0].address, { foreground: true })
    assert.equal(deliveries[0].untilSent, true, 'do not acknowledge work waiting in the serial gate')
    assert.equal(saved.works[id]?.link.pendingRequest, undefined)
  } finally {
    after.dispose()
  }
}

test('W3 a receiver recovers admission after a crash before durable delivery', () => verifyAdmissionRecovery(false))
test('W3 a receiver recovers admission after a crash after durable delivery', () => verifyAdmissionRecovery(true))

test('W3 result survives a failed transport enqueue and is retried after restart', async () => {
  const posts = []
  let saved = { works: { 'original-work': { from: 'chief', to: 'worker', link: { nodeId: 'hub' } } } }
  function worker({ offline = false } = {}) {
    const state = structuredClone(saved)
    let dispose
    const rt = {
      state,
      ctx: {
        get: name => name === 'remote-agent:bot-network' ? network : undefined,
        effect: callback => { dispose = callback() },
      },
      botOf: id => ({ name: id }),
      save: async () => { saved = structuredClone(state) },
      closeWork: id => { delete state.works[id]; saved = structuredClone(state) },
    }
    const network = {
      nodeId: 'node-a',
      onReliable: () => () => {},
      post: (type, data, opts) => {
        posts.push({ type, data, rid: opts?.rid })
        if (offline) throw new Error('Cluster could not save')
        return opts?.rid
      },
    }
    return { rt, dispose: () => dispose?.() }
  }
  const before = worker({ offline: true })
  await assert.rejects(answer(before.rt, { id: 'original-work', text: 'finished', outcome: 'done' }), /Cluster could not save/)
  assert.equal(saved.works['original-work']?.link.pendingResult?.text, 'finished')

  const after = worker()
  install(after.rt)
  try {
    await setImmediate()
    assert.equal(saved.works['original-work'], undefined)
    assert.equal(posts.length, 2)
    assert.equal(typeof posts[0].rid, 'string')
    assert.deepEqual(posts[0], posts[1])
    assert.deepEqual(posts[1].data, { id: 'original-work', text: 'finished', outcome: 'done' })
  } finally {
    after.dispose()
  }
})

test('W3 presents only the granted worker file in the retried result', async () => {
  const frames = []
  const bytes = Buffer.from('final file')
  const work = { to: 'worker', link: { nodeId: 'hub', returnFiles: true },
    presented: [{ sessionId: 'part', seq: 7, index: 0 }] }
  const rt = {
    state: { works: { work } },
    ctx: { get: name => name === 'remote-agent:bot-network'
      ? { nodeId: 'worker-node', post: (_type, data) => { frames.push(data); return false } }
      : undefined },
    botOf: () => ({ id: 'worker' }),
    selfOf: () => 'worker',
    mobileEndpoint: async (endpoint, body) => {
      assert.equal(endpoint, 'file-download')
      assert.deepEqual(body, { sessionId: 'part', seq: 7, index: 0 })
      return { bytes: bytes.toString('base64'), name: 'report.txt', mime: 'text/plain', size: bytes.length }
    },
    save: async () => {},
  }
  await answer(rt, { id: 'work', text: 'finished' })
  await answer(rt, { id: 'work', text: 'finished' })
  assert.equal(frames[0].artifacts?.length, 1)
  const file = frames[0].artifacts[0]
  assert.deepEqual(frames[1].artifacts, [file])
  assert.equal(file.name, 'report.txt')
  assert.equal(file.size, bytes.length)
  assert.equal(Object.hasOwn(file, 'sessionId'), false)
  assert.equal(rt.state.workArtifactReceipts[file.artifactId].sessionId, 'part')
})
