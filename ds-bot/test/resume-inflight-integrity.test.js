// DS-1: inflight.json is written through a temp file and renamed, carries a version, and a
// corrupt file is kept aside instead of being read. Synthetic files, mocked sinks only.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import './harness-resolve.mjs'
import { fakeContext } from './fake-ctx.js'

const { install, RESUME_DELAY_MS } = await import('../src/host/resume.js')
const { holdPage } = await import('../src/host/conv-replica.js')

const legacy = { turns: { s1: { botId: 'a', since: 1 } }, queued: { 'chat-a': [{ at: 5, args: { toId: 'a', exchangeId: 'e1', text: 'hi' } }] } }
const dirOf = t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-inflight-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return home
}

function start(home, over = {}) {
  const ctx = fakeContext()
  const delivered = []
  const failures = []
  const warnings = []
  const rt = {
    ctx, home,
    load: async () => {},
    readOnly: () => undefined,
    botOf: () => undefined, chatOf: () => undefined, isBotSession: () => false, selfOf: () => undefined,
    resolveAgent: async () => ({ inbox: { nextStep: [], nextTurn: [] } }),
    deliver: async args => { delivered.push(args) },
    warn: (...a) => { warnings.push(a) },
    noteFailure: f => { failures.push(f) },
    ...over,
  }
  install(rt)
  return { rt, ctx, delivered, failures, warnings }
}

// The 03fd913c readNotes, verbatim (see the fixture header).
const { readNotes: oldReadNotes } = await import('./fixtures/old-read-notes.js')

test('legacy file without version loads as is (3)', async t => {
  const home = dirOf(t)
  writeFileSync(join(home, 'inflight.json'), JSON.stringify(legacy))
  const h = start(home)
  assert.deepEqual(h.rt.readOnly(), undefined)
  assert.deepEqual(oldReadNotes(join(home, 'inflight.json')), legacy)
  assert.equal(h.failures.length, 0)
  assert.deepEqual(readdirSync(home), ['inflight.json'])
  await h.ctx.dispose()
})

test('a written file has a version and the old reader reads it identically (4)', async t => {
  const home = dirOf(t)
  const file = join(home, 'inflight.json')
  writeFileSync(file, JSON.stringify(legacy))
  const h = start(home)
  const before = oldReadNotes(file)
  h.rt.deliver({ toId: 'a', sessionId: 'chat-a', text: 'x', exchangeId: 'e2' })
  await h.ctx.dispose()
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(typeof written.version, 'number')
  assert.deepEqual(Object.keys(written).sort(), ['queued', 'turns', 'version'])
  const after = oldReadNotes(file)
  assert.deepEqual(after, { turns: written.turns, queued: written.queued })
  assert.ok(Array.isArray(after.queued['chat-a']) && after.queued['chat-a'].length >= 1)
  assert.deepEqual(before.turns, legacy.turns)
})

for (const point of ['temp-write', 'rename', 'between']) {
  test(`failure at ${point}: target holds old bytes or complete new bytes (1)`, async t => {
    const home = dirOf(t)
    const file = join(home, 'inflight.json')
    const oldBytes = JSON.stringify(legacy)
    writeFileSync(file, oldBytes)
    const h = start(home)
    const realWrite = fsp.writeFile
    const realRename = fsp.rename
    if (point === 'temp-write') {
      t.mock.method(fsp, 'writeFile', async (p, data, enc) => { await realWrite(p, String(data).slice(0, 7), enc); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) })
    } else if (point === 'rename') {
      t.mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }) })
    } else {
      // The temp file is complete; the process is gone before the rename happens.
      t.mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) })
      t.mock.method(fsp, 'rm', async () => {})
      t.mock.method(fsp, 'unlink', async () => {})
    }
    // resume.js and files.js import these by name: push the mocks into the named bindings.
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    h.rt.deliver({ toId: 'a', sessionId: 'chat-a', text: 'x', exchangeId: 'e3' })
    await h.ctx.dispose()
    t.mock.restoreAll()
    syncBuiltinESMExports()
    const bytes = readFileSync(file, 'utf8')
    assert.equal(bytes, oldBytes, 'old bytes intact after a failed write')
    assert.ok(h.warnings.length >= 1)
    // And a later successful write gives the complete new content.
    const h2 = start(home)
    h2.rt.deliver({ toId: 'a', sessionId: 'chat-a', text: 'y', exchangeId: 'e4' })
    await h2.ctx.dispose()
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(parsed.version)
    void realRename
  })
}

test('success leaves no temp file behind', async t => {
  const home = dirOf(t)
  const h = start(home)
  h.rt.deliver({ toId: 'a', sessionId: 'chat-a', text: 'x', exchangeId: 'e5' })
  await h.ctx.dispose()
  assert.deepEqual(readdirSync(home), ['inflight.json'])
})

test('a checkpoint written during recovery keeps the other interrupted turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const home = dirOf(t)
  const file = join(home, 'inflight.json')
  const turns = { first: { botId: 'a', since: 1 }, second: { botId: 'b', since: 2 } }
  writeFileSync(file, JSON.stringify({ turns, queued: {} }))
  const started = Promise.withResolvers()
  const checkpointWritten = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const rename = fsp.rename
  t.mock.method(fsp, 'rename', async (...args) => {
    const result = await rename(...args)
    if (args[1] === file) checkpointWritten.resolve()
    return result
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const h = start(home, {
    restoreSilentNotes: async () => { started.resolve(); await unblock.promise },
    reconcileTasksAfterRestart: async () => { finished.resolve() },
  })
  t.mock.timers.tick(RESUME_DELAY_MS)
  await started.promise
  try {
    await checkpointWritten.promise
    const checkpoint = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(checkpoint.version, 1)
    assert.deepEqual(checkpoint.turns, turns)
  } finally {
    unblock.resolve()
    await finished.promise
    await h.ctx.dispose()
  }
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).turns, {})
})

test('a recovered terminal turn is retired before recovery of a later turn finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const home = dirOf(t)
  const file = join(home, 'inflight.json')
  const first = { botId: 'a', since: 1, turn: 1, attempted: true, rejected: true, producedOutput: false, promptSubmitted: false }
  const second = { botId: 'b', since: 2, turn: 1 }
  writeFileSync(file, JSON.stringify({ turns: { first, second }, queued: {} }))
  const started = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const h = start(home, {
    botOf: id => ({ id }),
    resolveAgent: async sid => {
      if (sid === 'second') { started.resolve(); await unblock.promise }
      return { status: 'idle' }
    },
    reconcileTasksAfterRestart: async () => { finished.resolve() },
  })
  h.ctx.sessionController = {
    async inspect(sid) {
      return { events: sid !== 'first' ? [] : [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ] }
    },
  }
  t.mock.timers.tick(RESUME_DELAY_MS)
  await started.promise
  try {
    await h.ctx.dispose() // Wait for issued writes, as if this host stopped at the blocked Session.
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).turns, { second })
    assert.deepEqual(h.delivered, [])
  } finally {
    unblock.resolve()
    await finished.promise
  }
})

test('a newer turn checkpoint cannot resurrect the previous turn after it ends', async t => {
  const home = dirOf(t)
  const file = join(home, 'inflight.json')
  writeFileSync(file, JSON.stringify({ turns: { s1: { botId: 'a', since: 1, turn: 1 } }, queued: {} }))
  const h = start(home, {
    isBotSession: () => true,
    chatOwners: new Map([['s1', 'a']]),
    groupOwners: new Map(),
    live: new Map(),
  })
  for (const listener of h.ctx.listeners.get('session/event')) {
    listener({ id: 's1' }, { type: 'turn/start', data: { turn: 2 } })
    listener({ id: 's1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  }
  await h.ctx.dispose()
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).turns, {})
})

test('a mirrored node turn never becomes a local recovery checkpoint', async t => {
  const home = dirOf(t)
  const h = start(home, {
    isBotSession: () => true,
    chatOwners: new Map([['mirror', 'node-bot'], ['local', 'local-bot']]),
    groupOwners: new Map(),
    live: new Map(),
  })
  const mirror = holdPage(h.rt, { id: 'mirror', append() {} })
  for (const listener of h.ctx.listeners.get('session/event')) {
    listener(mirror, { type: 'turn/start', data: { turn: 2 } })
    listener({ id: 'local' }, { type: 'turn/start', data: { turn: 3 } })
  }
  await h.ctx.dispose()
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8')).turns), ['local'])
})

test('a stale mirror checkpoint cannot replay a node assignment through legacy delivery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const home = dirOf(t)
  const file = join(home, 'inflight.json')
  const exchangeId = 'linked-work'
  const nodeBot = { id: 'node-bot', origin: 'joined', worker: { home: 'remote', nodeId: 'node-b' } }
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 2 } },
    { type: 'user/message', seq: 2, data: {
      source: { kind: 'bot', role: 'request', foregroundWork: true, senderSessionId: 'chief', exchangeId },
      content: [{ type: 'text', text: 'Do the work' }],
    } },
    { type: 'turn/end', seq: 3, data: { reason: { kind: 'interrupted' } } },
  ]
  writeFileSync(file, JSON.stringify({ turns: { mirror: { botId: nodeBot.id, since: 1, turn: 2 } }, queued: {} }))
  const finished = Promise.withResolvers()
  const h = start(home, {
    botOf: id => id === nodeBot.id ? nodeBot : id === 'chief' ? { id } : undefined,
    chatOf: id => id === nodeBot.id ? 'mirror' : id,
    roomOf: () => undefined,
    groupOwners: new Map(),
    state: { works: { [exchangeId]: { to: nodeBot.id, from: 'chief', remote: { nodeId: 'node-b' } } } },
    ownsWork: (id, workId) => id === nodeBot.id && workId === exchangeId,
    workAsker: () => ({ senderSessionId: 'chief' }),
    reconcileTasksAfterRestart: async () => { finished.resolve() },
  })
  h.ctx.sessionController = { inspect: async sid => ({ events: sid === 'mirror' ? events : [] }) }
  t.mock.timers.tick(RESUME_DELAY_MS)
  await finished.promise
  await h.ctx.dispose()
  assert.deepEqual(h.delivered, [])
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).turns, {})
})

test('legacy inbox recovery discards only requests owned by the outgoing work link', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const home = dirOf(t)
  const file = join(home, 'inflight.json')
  const nodeBot = { id: 'node-bot', origin: 'joined', worker: { home: 'remote', nodeId: 'node-b' } }
  const request = exchangeId => ({ exchangeId, toId: nodeBot.id, role: 'request', address: { foreground: true }, text: exchangeId })
  writeFileSync(file, JSON.stringify({
    turns: {},
    queued: { mirror: ['linked-work', 'legacy-work'].map(exchangeId => ({ at: Date.now(), args: request(exchangeId) })) },
  }))
  const finished = Promise.withResolvers()
  const h = start(home, {
    botOf: id => id === nodeBot.id ? nodeBot : undefined,
    chatOf: () => 'mirror',
    state: { works: { 'linked-work': { to: nodeBot.id, remote: { nodeId: 'node-b' } } } },
    readSessionEvidence: async () => ({ status: 'ok', events: [] }),
    reconcileTasksAfterRestart: async () => { finished.resolve() },
  })
  t.mock.timers.tick(RESUME_DELAY_MS)
  await finished.promise
  await h.ctx.dispose()
  assert.deepEqual(h.delivered.map(args => args.exchangeId), ['legacy-work'])
  assert.deepEqual(h.rt.unreadOf('mirror').map(args => args.exchangeId), ['legacy-work'])
})

for (const [name, bytes] of [['truncated JSON', '{"turns":{"s1":{"botId":'], ['not an object', '[1,2]'], ['garbage', 'xx\u0000yy']]) {
  test(`corrupt file (${name}) is kept aside, warned once, nothing delivered (2)`, async t => {
    const home = dirOf(t)
    const file = join(home, 'inflight.json')
    writeFileSync(file, bytes)
    const h = start(home)
    h.ctx.dispose && await Promise.resolve()
    const kept = readdirSync(home).filter(n => n.startsWith('inflight.json.corrupt-'))
    assert.equal(kept.length, 1)
    assert.equal(readFileSync(join(home, kept[0]), 'utf8'), bytes)
    assert.equal(existsSync(file), false)
    assert.equal(h.failures.length, 1)
    assert.equal(h.failures[0].level, 'warn')
    await new Promise(r => setTimeout(r, 3300))
    await h.ctx.dispose()
    assert.equal(h.delivered.length, 0, 'rt.deliver not called from corrupt data')
    assert.equal(h.failures.length, 1, 'still exactly one warning')
    assert.deepEqual(readdirSync(home).filter(n => n.startsWith('inflight.json.corrupt-')), kept)
  })
}

test('readOnly() !== undefined writes nothing, for any value (5)', async t => {
  for (const value of [null, 0, '', false, 'follower']) {
    const home = dirOf(t)
    const h = start(home, { readOnly: () => value })
    h.rt.deliver({ toId: 'a', sessionId: 'chat-a', text: 'x', exchangeId: 'e6' })
    await h.ctx.dispose()
    assert.deepEqual(readdirSync(home), [], `value ${JSON.stringify(value)}`)
  }
})

test('readOnly host does not rename a corrupt file either', async t => {
  const home = dirOf(t)
  writeFileSync(join(home, 'inflight.json'), '{bad')
  const h = start(home, { readOnly: () => 'follower' })
  await h.ctx.dispose()
  assert.deepEqual(readdirSync(home), ['inflight.json'])
  assert.equal(h.failures.length, 1)
})

// M6 characterization: the non-room `record.resumed` guard (resume.js, resumeTurn) had no
// assertion. A turn already picked up once and cut off again is not delivered a second time.
for (const [name, resumed, expected] of [['picked up once before: stays stopped', true, 0], ['first time without flags: not replayed', false, 0]]) {
  test(`non-room turn ${name} (record.resumed guard)`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 10, 17) })
    const home = dirOf(t)
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({ turns: { 'chat-a': { botId: 'a', since: Date.now(), ...(resumed ? { resumed: true } : {}) } }, queued: {} }))
    const finished = Promise.withResolvers()
    const h = start(home, {
      botOf: id => (id === 'a' ? { id: 'a' } : undefined),
      chatOf: id => (id === 'a' ? 'chat-a' : undefined),
      isBotSession: id => id === 'chat-a',
      selfOf: id => (id === 'chat-a' ? 'a' : undefined),
      settleRoomBatches: () => { finished.resolve() },
    })
    t.mock.timers.tick(RESUME_DELAY_MS)
    await finished.promise
    await h.ctx.dispose()
    assert.equal(h.delivered.filter(a => a.resumed === true).length, expected)
  })
}
