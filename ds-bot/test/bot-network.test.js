import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { MODULES } from '../index.js'
import { directoryOf, publishDirectory, install } from '../src/host/bot-network.js'
import { install as installTools } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

function world(t, { network, registry = new EventEmitter() } = {}) {
  const local = { id: 'local', name: 'Local', role: 'Writer', sessionId: 'local-chat' }
  const joined = { id: 'joined:n2:b', name: 'Remote', role: 'Research', origin: 'joined', type: 'remote-worker', worker: { home: 'remote', nodeId: 'n2', remoteBotId: 'b' } }
  const peer = { id: 'peer:h:c', name: 'Peer', origin: 'peer', worker: { home: 'hub', hubId: 'h' } }
  const services = { 'remote-agent:registry': registry, 'remote-agent:bot-network': network }
  const ctx = fakeContext({ services })
  ctx.set = (key, value) => {
    if (!Object.hasOwn(services, key)) throw new Error(`cannot set property "${key}" without provide`)
    services[key] = value
  }
  const frames = []
  const joinedTurns = []
  const delivered = []
  const injected = []
  const warnings = []
  const saved = new Set()
  registry.onlineNodes = () => [{ nodeId: 'n1' }, { nodeId: 'n2' }]
  registry.send = (nodeId, type, payload) => { frames.push({ nodeId, type, payload }); return true }
  const rt = {
    ctx, state: { bots: { [local.id]: local, [joined.id]: joined, [peer.id]: peer }, rooms: {} },
    teamTools: [], live: new Map(), groupOwners: new Map(),
    load: async () => {},
    botOf: id => rt.state.bots[id], selfOf: () => local.id,
    findBot: name => Object.values(rt.state.bots).find(bot => bot.name === name),
    chatOf: id => rt.state.bots[id]?.sessionId, roomOf: () => undefined, isMain: () => false,
    statusOf: () => 'idle',
    onSaved: fn => { saved.add(fn); return () => saved.delete(fn) },
    handleJoinedTurn: async args => { joinedTurns.push(args) },
    deliver: async args => { delivered.push(args) },
    sendUser: async args => { injected.push(args) },
    warn: (...args) => warnings.push(args),
  }
  t.after(() => ctx.dispose())
  return { rt, ctx, registry, services, frames, local, joined, peer, joinedTurns, delivered, injected, warnings, saved }
}

test('the plugin assembles the Bot network module', () => {
  assert.ok(MODULES.some(module => module.install === install))
})

test('directory includes local and joined Bots, omits peers, and falls back to id for a name', t => {
  const w = world(t)
  w.local.name = ''
  assert.deepEqual(directoryOf(w.rt), [
    { id: 'local', name: 'local', role: 'Writer', nodeId: 'hub', online: true, state: 'available' },
    { id: 'joined:n2:b', name: 'Remote', role: 'Research', nodeId: 'n2', online: true, state: 'available' },
  ])
})

test('publishDirectory sends the current directory to every online node', async t => {
  const w = world(t)
  await publishDirectory(w.rt)
  assert.deepEqual(w.frames.map(f => [f.nodeId, f.type]), [['n1', 'bot/directory'], ['n2', 'bot/directory']])
  for (const frame of w.frames) {
    assert.deepEqual(frame.payload.bots, directoryOf(w.rt))
    assert.equal(typeof frame.payload.at, 'number')
  }
})

test('private Bots stay outside the network directory and cannot receive network messages', async t => {
  const w = world(t)
  w.local.private = true
  assert.equal(directoryOf(w.rt).some(bot => bot.id === w.local.id), false)
  assert.equal(w.delivered.length, 0)
})

test('install registers the hub receiver and publishes on online, roster changes, and a 60s fallback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const w = world(t)
  install(w.rt)
  await Promise.resolve()
  await Promise.resolve()
  w.frames.length = 0
  // No bot/message receiver any more (W5: node reports are in the node Bot's chat, which the hub page copies).
  assert.equal(w.ctx.get('remote-agent:bot-message'), undefined)
  w.registry.emit('nodeOnline', { nodeId: 'n1' })
  await Promise.resolve()
  assert.ok(w.frames.some(f => f.nodeId === 'n1'))
  w.frames.length = 0
  w.local.name = 'Renamed'
  for (const fn of w.saved) { fn(); fn() }
  w.registry.emit('roster', { nodeId: 'n2' })
  t.mock.timers.tick(999)
  assert.equal(w.frames.length, 0)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(w.frames.length, 2)
  assert.equal(w.frames[0].payload.bots[0].name, 'Renamed')
  w.frames.length = 0
  t.mock.timers.tick(60_000)
  await Promise.resolve()
  assert.equal(w.frames.length, 2)
  await w.ctx.dispose()
  assert.equal(w.registry.listenerCount('nodeOnline'), 0)
  assert.equal(w.registry.listenerCount('roster'), 0)
  assert.equal(w.saved.size, 0)
  assert.equal(w.ctx.get('remote-agent:bot-message'), undefined)
  w.frames.length = 0
  t.mock.timers.tick(60_000)
  await Promise.resolve()
  assert.equal(w.frames.length, 0)
})

// Minimal remote-agent send contract, copied here to avoid a cross-repository import.
function validateNodeMessage(payload, nodeId) {
  if (!payload.from || ['id', 'name', 'nodeId'].some(key => typeof payload.from[key] !== 'string' || payload.from[key].trim() === '') || payload.from.nodeId !== nodeId) {
    throw Object.assign(new Error('bot-message-invalid'), { code: 'bot-message-invalid' })
  }
}

function nodeWorld(t, { sendResult = true } = {}) {
  const sent = []
  const handlers = new Set()
  const target = { id: 'joined:n3:c', name: 'Scout', role: 'Research', nodeId: 'n3' }
  const network = {
    nodeId: 'n1',
    directory: () => [target],
    send: payload => { validateNodeMessage(payload, network.nodeId); sent.push(payload); return sendResult },
    onMessage: handler => { handlers.add(handler); return () => handlers.delete(handler) },
  }
  const w = world(t, { network })
  install(w.rt)
  installTools(w.rt)
  const tool = w.rt.teamTools.find(tool => tool.name === 'message_bot')
  const exec = { agent: { id: 'local-chat' } }
  return { ...w, network, sent, handlers, target, tool, exec }
}

test('install tolerates a network service without onMessage', t => {
  const network = { nodeId: 'n1', directory: () => [], send: () => true }
  const w = world(t, { network })
  assert.doesNotThrow(() => install(w.rt))
  assert.equal(w.rt.botNetwork, network)
})

test('a node subscribes to a late or replaced network and imports its current directory', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const w = world(t)
  const network = (id, name) => Object.assign(new EventEmitter(), {
    nodeId: 'n1',
    send: () => true,
    directory: () => [{ id, name, nodeId: 'hub' }],
  })
  install(w.rt)
  const before = network('chief', 'Chief')
  w.services['remote-agent:bot-network'] = before
  t.mock.timers.tick(5_000)
  assert.equal(w.rt.botNetwork, before)
  assert.equal(w.rt.findBot('Chief')?.origin, 'peer')
  assert.equal(before.listenerCount('directory'), 1)
  const after = network('leader', 'Leader')
  w.services['remote-agent:bot-network'] = after
  t.mock.timers.tick(5_000)
  assert.equal(before.listenerCount('directory'), 0)
  assert.equal(w.rt.findBot('Chief'), undefined)
  assert.equal(w.rt.findBot('Leader')?.origin, 'peer')
  await w.ctx.dispose()
  assert.equal(after.listenerCount('directory'), 0)
})

test('hub-shaped network service does not break list_bots', async t => {
  const network = { sendDirectory: () => {}, sendMessage: () => {}, dispose: () => {} }
  const w = world(t, { network })
  install(w.rt)
  installTools(w.rt)
  const tool = w.rt.teamTools.find(tool => tool.name === 'list_bots')
  let result
  await assert.doesNotReject(async () => { result = await tool.execute({}, { agent: { id: 'local-chat' } }) })
  assert.match(result, /^Bots:\n- Local \(Writer, you\)/)
  assert.match(result, /\n- Remote \(Research\)/)
  assert.match(result, /\n- Peer \(/)
})

test('hub-shaped network service preserves the missing-Bot message_bot result', async t => {
  const network = { sendDirectory: () => {}, sendMessage: () => {}, dispose: () => {} }
  const w = world(t, { network })
  install(w.rt)
  installTools(w.rt)
  const tool = w.rt.teamTools.find(tool => tool.name === 'message_bot')
  let result
  await assert.doesNotReject(async () => { result = await tool.execute({ to: 'Scout', message: 'Hello' }, { agent: { id: 'local-chat' } }) })
  assert.equal(result, 'No Bot named Scout. Team: Local, Remote, Peer')
})

test('list_bots makes directory destinations discoverable without persisting shadows', async t => {
  const w = nodeWorld(t)
  const before = JSON.stringify(w.rt.state)
  const list = w.rt.teamTools.find(tool => tool.name === 'list_bots')
  assert.match(await list.execute({}, w.exec), /Scout.*Research.*n3/)
  assert.equal(JSON.stringify(w.rt.state), before)
})

test('remote lookup is case sensitive and retains the old missing-Bot result', async t => {
  const w = nodeWorld(t)
  assert.match(await w.tool.execute({ to: 'scout', message: 'Hello' }, w.exec), /^No Bot named scout\./)
  assert.equal(w.sent.length, 0)
})

test('local names take precedence over a duplicate name in the remote directory', async t => {
  const w = nodeWorld(t)
  w.local.name = 'Scout'
  assert.equal(await w.tool.execute({ to: 'Scout', message: 'Hello' }, w.exec), 'You cannot message yourself.')
  assert.equal(w.sent.length, 0)
})

test('older remote-agent versions leave network support absent and preserve missing-Bot behavior', async t => {
  const w = world(t)
  install(w.rt)
  installTools(w.rt)
  assert.equal(w.rt.botNetwork, undefined)
  const tool = w.rt.teamTools.find(tool => tool.name === 'message_bot')
  assert.match(await tool.execute({ to: 'Scout', message: 'Hello' }, { agent: { id: 'local-chat' } }), /^No Bot named Scout\./)
})


test('Desktop service replacement immediately restores directory, federation and replica listeners', async t => {
  const { install: installFederation } = await import('../src/host/federation.js')
  const { install: installReplica } = await import('../src/host/conv-replica.js')
  const { install: installLink } = await import('../src/host/bot-link.js')
  const w = world(t)
  const subscriptions = []
  w.ctx.inject = (names, fn) => { subscriptions.push(fn) }
  install(w.rt)
  installFederation(w.rt)
  installReplica(w.rt)
  installLink(w.rt)
  const next = w.services['remote-agent:registry'] = new EventEmitter()
  const network = w.services['remote-agent:bot-network'] = new EventEmitter()
  network.onReliable = (type, callback) => {
    network.on(type, callback)
    return () => network.off(type, callback)
  }
  const publish = async () => {
    for (const fn of subscriptions) fn(w.ctx)
    await new Promise(resolve => setImmediate(resolve))
  }
  await publish(); await publish()
  assert.equal(w.registry.listenerCount('roster'), 0)
  assert.equal(next.listenerCount('roster'), 2)
  assert.equal(next.listenerCount('nodeOnline'), 1)
  assert.equal(network.listenerCount('directory'), 1)
  assert.equal(network.listenerCount('team/conv'), 1)
  assert.equal(network.listenerCount('work/handoff'), 1)
  assert.equal(network.listenerCount('work/result'), 1)
  await w.ctx.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(next.listenerCount('roster'), 0)
  assert.equal(network.listenerCount('directory'), 0)
  assert.equal(network.listenerCount('team/conv'), 0)
  assert.equal(network.listenerCount('work/handoff'), 0)
  assert.equal(network.listenerCount('work/result'), 0)
})

for (const size of [2, 4, 8, 16]) {
  test(`fleet ${size}: coalesce simultaneous joins, saves and roster refreshes`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const w = world(t)
    const nodes = Array.from({ length: size }, (_, i) => ({ nodeId: `n${i}`, online: true }))
    let scans = 0
    let statuses = 0
    w.registry.list = () => { scans++; return nodes }
    w.registry.onlineNodes = () => nodes
    w.rt.statusOf = () => { statuses++; return 'idle' }
    for (const { nodeId } of nodes) w.rt.state.bots[nodeId] = { id: nodeId, origin: 'joined', worker: { nodeId } }
    install(w.rt)
    await Promise.resolve()
    scans = statuses = w.frames.length = 0
    const start = performance.now()
    for (const node of nodes) {
      w.registry.emit('nodeOnline', node)
      w.registry.emit('roster', node)
      for (const save of w.saved) save()
    }
    await Promise.resolve()
    t.mock.timers.tick(1000)
    await Promise.resolve()
    t.diagnostic(`nodes=${size} frames=${w.frames.length} scans=${scans} states=${statuses} workMs=${(performance.now() - start).toFixed(2)}`)
    assert.deepEqual(w.frames.map(f => f.nodeId), nodes.map(n => n.nodeId))
    assert.ok(scans <= 2)
    assert.ok(statuses <= 2 * (size + 2))
  })
}

test('fleet: defer a congested peer only and send its newest directory after drain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const w = world(t)
  let blocked = true
  w.registry.bufferedBytesOf = id => blocked && id === 'n1' ? 4 * 1024 * 1024 : 0
  install(w.rt)
  await Promise.resolve()
  assert.deepEqual(w.frames.map(f => f.nodeId), ['n2'])
  w.local.name = 'Fresh'
  for (const save of w.saved) save()
  t.mock.timers.tick(1000)
  await Promise.resolve()
  blocked = false
  t.mock.timers.tick(5000)
  await Promise.resolve()
  assert.deepEqual(w.frames.map(f => f.nodeId), ['n2', 'n2', 'n1'])
  assert.equal(w.frames.at(-1).payload.bots[0].name, 'Fresh')
})

test('fleet: staggered arrivals update existing machines once and ignore heartbeat churn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const w = world(t)
  const nodes = []
  w.registry.directoryMachines = () => nodes
  w.registry.list = () => assert.fail('full registry snapshot')
  w.registry.onlineNodes = () => nodes
  install(w.rt)
  await Promise.resolve()
  for (let i = 0; i < 16; i++) {
    const node = { nodeId: `n${i}`, online: true, lastSeen: i }
    nodes.push(node)
    w.registry.emit('nodeOnline', node)
    await Promise.resolve()
  }
  assert.equal(w.frames.length, 16)
  t.mock.timers.tick(1000)
  await Promise.resolve()
  assert.equal(w.frames.length, 31)
  for (const node of nodes) {
    assert.equal(w.frames.findLast(frame => frame.nodeId === node.nodeId).payload.machines.length, 17)
    node.lastSeen++
    w.registry.emit('roster', node)
  }
  t.mock.timers.tick(1000)
  await Promise.resolve()
  assert.equal(w.frames.length, 31)
  nodes.pop()
  w.registry.emit('nodeOffline', { nodeId: 'n15' })
  t.mock.timers.tick(1000)
  await Promise.resolve()
  assert.equal(w.frames.length, 46)
  assert.equal(w.frames.at(-1).payload.machines.length, 16)
})

test('fleet: disposing while load is pending cancels publication', async t => {
  const w = world(t)
  let resolve
  w.rt.load = () => new Promise(done => { resolve = done })
  install(w.rt)
  await w.ctx.dispose()
  resolve()
  await Promise.resolve()
  assert.deepEqual(w.frames, [])
})

test('fleet: a machine gets its directory once the encrypted session is ready', async t => {
  const w = world(t)
  let ready = false
  w.registry.e2eReady = id => id === 'n2' || ready
  install(w.rt)
  w.registry.emit('nodeOnline', { nodeId: 'n1' })
  await Promise.resolve()
  assert.deepEqual(w.frames.map(frame => frame.nodeId), ['n2'])
  ready = true
  w.registry.emit('e2eEstablished', { nodeId: 'n1' })
  await Promise.resolve()
  assert.deepEqual(w.frames.map(frame => frame.nodeId), ['n2', 'n1'])
  await w.ctx.dispose()
  assert.equal(w.registry.listenerCount('e2eEstablished'), 0)
})

test('32 nodes x 16 Bots page the directory only to eligible peers and keep local status scans bounded', async t => {
  const w = world(t)
  const nodes = Array.from({ length: 32 }, (_, i) => ({ nodeId: `node${i}`, hello: { caps: ['bot-directory-pages/1'] } }))
  w.registry.onlineNodes = () => [...nodes, { nodeId: 'legacy' }]
  w.rt.state.bots = { local: w.local }
  const reads = []
  w.rt.statusOf = id => { reads.push(id); return 'idle' }
  for (const { nodeId } of nodes) for (let i = 0; i < 16; i++) {
    const id = `joined:${nodeId}:bot${i}`
    w.rt.state.bots[id] = { id, name: 'Same', origin: 'joined', worker: { nodeId, home: 'remote', online: i !== 1 },
      nodeCards: i === 2 ? [{ id: 'q' }] : [], nodeTasks: i === 3 ? [{ status: 'running' }] : [] }
  }
  await publishDirectory(w.rt)
  t.diagnostic(`directory status reads=${reads.length}, frames=${w.frames.length}`)
  assert.deepEqual(reads, ['local'])
  assert.equal(w.frames.length, 64)
  assert.equal(w.frames.some(frame => frame.nodeId === 'legacy'), false)
  assert.ok(w.warnings.some(args => args.includes('legacy')))
  for (const { nodeId } of nodes) {
    const parts = w.frames.filter(f => f.nodeId === nodeId).map(f => f.payload)
    assert.deepEqual(parts.map(part => part.bots.length), [500, 13])
    assert.equal(parts[0].page.batch, parts[1].page.batch)
    assert.deepEqual(parts.map(part => part.page.index), [0, 1])
    const all = parts.flatMap(part => part.bots)
    assert.equal(new Set(all.map(bot => bot.id)).size, 513)
    assert.deepEqual(all.slice(1, 5).map(bot => bot.state), ['available', 'offline', 'waiting', 'working'])
  }
})

test('same-name peers retain their node identity and only changed rows are replaced', async t => {
  const { botOfRef } = await import('../src/host/bot-link.js')
  const network = Object.assign(new EventEmitter(), { nodeId: 'local' })
  const w = world(t, { network })
  w.services['remote-agent:registry'] = undefined
  install(w.rt)
  const bots = ['a', 'b', 'local'].map(nodeId => ({ nodeId, id: 'same', name: 'Same', state: 'available' }))
  network.emit('directory', { bots })
  const [a, b] = bots.map(ref => botOfRef(w.rt, ref))
  assert.equal(a.homeNodeId, 'a')
  assert.equal(b.homeNodeId, 'b')
  network.emit('directory', { bots: [bots[0], { ...bots[1], state: 'working' }] })
  assert.equal(botOfRef(w.rt, bots[0]), a)
  assert.equal(botOfRef(w.rt, bots[1]).worker.state, 'working')
  network.emit('directory', { bots: [bots[1]] })
  assert.equal(botOfRef(w.rt, bots[0]), undefined)
})

test('a failed second page retries a fresh snapshot only for the affected node', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const w = world(t)
  w.registry.onlineNodes = () => ['a', 'b'].map(nodeId => ({ nodeId, hello: { caps: ['bot-directory-pages/1'] } }))
  for (let i = 0; i < 501; i++) w.rt.state.bots[`b${i}`] = { id: `b${i}`, origin: 'joined', worker: { nodeId: `n${i >> 4}` } }
  let fail = true
  w.registry.send = (nodeId, type, payload) => {
    w.frames.push({ nodeId, type, payload })
    if (nodeId === 'a' && payload.page.index === 1 && fail) { fail = false; return false }
    return true
  }
  install(w.rt)
  await Promise.resolve()
  assert.deepEqual(w.frames.map(f => f.nodeId), ['a', 'a', 'b', 'b'])
  t.mock.timers.tick(5000)
  await Promise.resolve()
  assert.deepEqual(w.frames.slice(4).map(f => [f.nodeId, f.payload.page.index]), [['a', 0], ['a', 1]])
  assert.notEqual(w.frames[0].payload.page.batch, w.frames[4].payload.page.batch)
})
