// After the hub restarts, shadow rows loaded from disk still say `online: true`. Until their node
// reports again that is a memory, not a fact: the page must not offer to send work to it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install, shadowId } from '../src/host/roster-join.js'

const shadow = (nodeId) => { const id = shadowId(nodeId, 'r'); return { id, origin: 'joined', worker: { home: 'remote', nodeId, remoteBotId: 'r', online: true, lastSeen: 1 } } }

function runtime(bots, { reported } = {}) {
  const handlers = {}
  const registry = { on: (name, fn) => { handlers[name] = fn }, off() {} }
  const effects = []
  let saves = 0
  const rt = {
    state: { bots },
    ctx: {
      get: (name) => (name === 'remote-agent:registry' ? registry : name === 'remote-agent:roster-report' ? () => {} : undefined),
      effect: (fn) => effects.push(fn),
    },
    load: async () => {}, loadSecrets: async () => {}, save: async () => { saves += 1 },
    botOf: id => bots[id], warn() {},
  }
  return { rt, handlers, effects, saves: () => saves, reported }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 20))

test('a shadow whose node has not reported since the restart is offline, one that has reported stays online', async () => {
  const a = shadow('n1'); const b = shadow('n2')
  const bots = { [a.id]: a, [b.id]: b }
  const w = runtime(bots)
  install(w.rt)
  // n2 reported before the first sweep ran.
  w.handlers.roster({ nodeId: 'n2', bots: [{ id: 'r', name: 'B'}] })
  await tick()
  assert.equal(a.worker.online, false, 'n1 is silent: offline')
  assert.notEqual(bots[b.id].worker.online, false, 'n2 reported: still online')
  assert.ok(w.saves() >= 1)
  for (const stop of w.effects) stop()
})

test('a node that reports after the sweep comes back online', async () => {
  const a = shadow('n1')
  const bots = { [a.id]: a }
  const w = runtime(bots)
  install(w.rt)
  await tick()
  assert.equal(a.worker.online, false)
  w.handlers.roster({ nodeId: 'n1', bots: [{ id: 'r', name: 'A' }] })
  assert.notEqual(bots[a.id].worker.online, false)
  for (const stop of w.effects) stop()
})


test('hub-only Desktop adopts current rosters and retires the old registry on AC reload', async t => {
  const { EventEmitter } = await import('node:events')
  const a = shadow('n1'); const b = shadow('n2')
  const bots = { [a.id]: a, [b.id]: b }
  const w = runtime(bots)
  let registry, bind
  w.rt.ctx.get = name => name === 'remote-agent:registry' ? registry : undefined
  w.rt.ctx.inject = (names, fn) => { if (names.includes('remote-agent:registry')) bind = fn }
  const wakes = []
  w.rt.joinedQueue = { resume: id => wakes.push(id) }
  install(w.rt)
  t.after(() => { for (const fn of w.effects) fn() })
  await tick()
  assert.equal(bots[a.id].worker.online, false, 'no worker publisher is needed for the initial sweep')
  const first = registry = new EventEmitter()
  const report = { nodeId: 'n1', online: true, bots: [{ id: 'r', name: 'Fresh' }] }
  first.liveRosterReports = () => [report]
  bind(w.rt.ctx); await tick()
  assert.equal(bots[a.id].name, 'Fresh')
  assert.equal(bots[b.id].worker.online, false)
  first.emit('roster', report)
  assert.deepEqual(wakes, [a.id], 'a duplicate heartbeat must not reset a retry')
  registry = new EventEmitter()
  bind(w.rt.ctx); await tick()
  assert.equal(first.listenerCount('roster'), 0)
  assert.equal(bots[a.id].worker.online, false)
  registry.emit('roster', report)
  assert.deepEqual(wakes, [a.id, a.id])
})


test('a connected node can receive work, but only confirmed Bots resume saved turns', async t => {
  const a = shadow('n1')
  const bots = { [a.id]: a }
  const w = runtime(bots)
  const registry = w.rt.ctx.get('remote-agent:registry')
  registry.getNode = id => id === 'n1' ? { online: true } : undefined
  registry.liveRosterReports = () => []
  w.rt.hasExistingTeamData = () => true
  const wakes = []
  w.rt.joinedQueue = { resume: id => wakes.push(id) }
  install(w.rt)
  t.after(() => { for (const fn of w.effects) fn() })
  await tick()
  assert.equal(a.worker.online, true, 'live AC transport can still accept reliable assignments')
  assert.equal(w.rt.joinedRosterReady(a), false)
  w.handlers.roster({ nodeId: 'n1', partial: true, bots: [{ id: 'other' }] })
  assert.equal(w.rt.joinedRosterReady(a), false, 'another Bot cannot release this queue')
  const report = { nodeId: 'n1', bots: [{ id: 'r' }] }
  w.handlers.roster(report)
  w.handlers.roster(report)
  assert.equal(w.rt.joinedRosterReady(bots[a.id]), true)
  w.handlers.roster({ nodeId: 'n1', bots: [] })
  assert.equal(w.rt.joinedRosterReady(bots[a.id]), false)
  w.handlers.roster(report)
  assert.deepEqual(wakes, [shadowId('n1', 'other'), a.id, a.id])
  w.handlers.nodeOffline({ nodeId: 'n1' })
  assert.equal(w.rt.joinedRosterReady(bots[a.id]), false)
})
