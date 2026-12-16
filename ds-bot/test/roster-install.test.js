import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as rosterJoin from '../src/host/roster-join.js'
// Pre-load mirror.js so dynamic import('./mirror.js') inside migrateLegacyJoined resolves from cache (microtask)
import '../src/host/mirror.js'

describe('S23: auto-migration on first roster event', () => {
  it('S23-migrate-on-roster: migrateLegacyJoined triggered once on first roster, not again on second', async () => {
    // Knife: delete `if (!_migrated)` guard → second roster calls joinedChatPage again → RED
    const bot = {
      id: 'joined:n1:rb1', origin: 'joined',
      worker: { nodeId: 'n1', remoteBotId: 'rb1', home: 'remote' },
      sessionId: null, mirrorWatermark: 0,
    }
    const emitter = new EventEmitter()
    const registry = {
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
      __rosterJoin: false,
    }

    let joinedChatPageCalls = 0
    const sessions = new Map()
    const rt = {
      // Automatic rebuild is off since work model W4; these cover it behind its explicit switch.
      autoMigrateJoined: true,
      ctx: {
        get: (key) => key === 'remote-agent:registry' ? registry : undefined,
        on: () => {}, off: () => {},
      },
      state: { bots: { 'joined:n1:rb1': bot } },
      warn: () => {},
      save: async () => {},
      botOf: (id) => rt.state.bots[id],
      updateBySessionId: () => {},
      // joinedChatPage spy: each migrateLegacyJoined call fetches at least 1 page
      joinedChatPage: async () => { joinedChatPageCalls++; return { items: [], cursor: null } },
      createSession: async () => {
        const sid = 'auto-sid-1'
        bot.sessionId = sid
        sessions.set(sid, { sessionId: sid, log: [], append: () => {} })
        return sid
      },
      resolveAgent: async (sid) => ({ session: sessions.get(sid) ?? { sessionId: sid, log: [], append: () => {} } }),
    }

    rosterJoin.install(rt)

    // First roster event → triggers migrateLegacyJoined → joinedChatPage called
    emitter.emit('roster', { nodeId: bot.worker.nodeId, bots: [{ id: bot.worker.remoteBotId }] })
    await new Promise(r => setTimeout(r, 50))

    const callsAfterFirst = joinedChatPageCalls
    assert.ok(callsAfterFirst >= 1, `migrateLegacyJoined must fetch pages on first roster (calls=${callsAfterFirst})`)

    // Second roster event → must NOT trigger migrateLegacyJoined again
    emitter.emit('roster', { nodeId: bot.worker.nodeId, bots: [{ id: bot.worker.remoteBotId }] })
    await new Promise(r => setTimeout(r, 50))

    assert.equal(joinedChatPageCalls, callsAfterFirst,
      `second roster must NOT re-trigger migration (before=${callsAfterFirst}, after=${joinedChatPageCalls})`)
  })

  it('S23-migrate-deferred: migration deferred via setTimeout(0) — not direct call', async () => {
    // Knife: change setTimeout(...,0) back to direct call → setTimeout spy not called → RED
    const bot = {
      id: 'joined:n2:rb2', origin: 'joined',
      worker: { nodeId: 'n2', remoteBotId: 'rb2', home: 'remote' },
      sessionId: null, mirrorWatermark: 0,
    }
    const emitter = new EventEmitter()
    const registry = {
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
      __rosterJoin: false,
    }

    let joinedChatPageCalls = 0
    const sessions = new Map()
    const rt = {
      // Automatic rebuild is off since work model W4; these cover it behind its explicit switch.
      autoMigrateJoined: true,
      ctx: {
        get: (key) => key === 'remote-agent:registry' ? registry : undefined,
        on: () => {}, off: () => {},
      },
      state: { bots: { 'joined:n2:rb2': bot } },
      warn: () => {},
      save: async () => {},
      botOf: (id) => rt.state.bots[id],
      updateBySessionId: () => {},
      joinedChatPage: async () => { joinedChatPageCalls++; return { items: [], cursor: null } },
      createSession: async () => {
        const sid = 'def-sid-1'
        bot.sessionId = sid
        sessions.set(sid, { sessionId: sid, log: [], append: () => {} })
        return sid
      },
      resolveAgent: async (sid) => ({ session: sessions.get(sid) ?? { sessionId: sid, log: [], append: () => {} } }),
    }

    // Spy on setTimeout to verify deferral mechanism
    const origSetTimeout = global.setTimeout
    let setTimeoutCalls = 0
    global.setTimeout = function(fn, delay, ...args) {
      if (delay === 0) setTimeoutCalls++
      return origSetTimeout(fn, delay, ...args)
    }

    try {
      rosterJoin.install(rt)

      // Emit roster — synchronously, setTimeout should be called for deferral
      emitter.emit('roster', { nodeId: bot.worker.nodeId, bots: [{ id: bot.worker.remoteBotId }] })
      assert.ok(setTimeoutCalls >= 1, 'migrate must be deferred via setTimeout (not direct call)')

      // Wait for deferred migrate to complete
      await new Promise(r => setTimeout(r, 200))
      assert.ok(joinedChatPageCalls >= 1, `migrateLegacyJoined must run after setTimeout deferral (calls=${joinedChatPageCalls})`)
    } finally {
      global.setTimeout = origSetTimeout
    }
  })
  it('S23-migrate-botof-arg: joinedChatPage receives bot.id string, not rt object', async () => {
    // Knife: change joinedChatPage(bot.id, cursor) → joinedChatPage(rt, bot.id, cursor) → botId = rt object → RED
    const bot = {
      id: 'joined:n3:rb3', origin: 'joined',
      worker: { nodeId: 'n3', remoteBotId: 'rb3', home: 'remote' },
      sessionId: null, mirrorWatermark: 0,
    }
    const emitter = new EventEmitter()
    const registry = {
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
      __rosterJoin: false,
    }

    const receivedBotIds = []
    const sessions = new Map()
    const rt = {
      // Automatic rebuild is off since work model W4; these cover it behind its explicit switch.
      autoMigrateJoined: true,
      ctx: {
        get: (key) => key === 'remote-agent:registry' ? registry : undefined,
        on: () => {}, off: () => {},
      },
      state: { bots: { 'joined:n3:rb3': bot } },
      warn: () => {},
      save: async () => {},
      botOf: (id) => rt.state.bots[id],
      updateBySessionId: () => {},
      joinedChatPage: async botId => {
        receivedBotIds.push(botId)
        return { items: [], cursor: null }
      },
      createSession: async () => {
        const sid = 'arg-sid-1'
        bot.sessionId = sid
        sessions.set(sid, { sessionId: sid, log: [], append: () => {} })
        return sid
      },
      resolveAgent: async (sid) => ({ session: sessions.get(sid) ?? { sessionId: sid, log: [], append: () => {} } }),
    }

    rosterJoin.install(rt)
    emitter.emit('roster', { nodeId: bot.worker.nodeId, bots: [{ id: bot.worker.remoteBotId }] })
    await new Promise(r => setTimeout(r, 100))

    assert.ok(receivedBotIds.length >= 1, 'joinedChatPage must be called at least once')
    // botId must be a string (bot.id), not the rt object
    assert.equal(typeof receivedBotIds[0], 'string', `botId must be a string, got ${typeof receivedBotIds[0]}`)
    assert.equal(receivedBotIds[0], 'joined:n3:rb3', `botId must be bot.id='joined:n3:rb3', got '${receivedBotIds[0]}'`)
  })

})
describe('W4: a node Bot page is the copy of its chat', () => {
  it('a roster report does not rebuild the page from the node history (no automatic migration)', async () => {
    const emitter = new EventEmitter()
    const registry = { on: (e, f) => emitter.on(e, f), off: (e, f) => emitter.off(e, f) }
    const bot = { id: 'joined:n1:rb1', origin: 'joined', sessionId: 'page-1', worker: { home: 'remote', nodeId: 'n1', remoteBotId: 'rb1', online: true } }
    let fetched = 0
    let created = 0
    const rt = {
      ctx: { get: key => (key === 'remote-agent:registry' ? registry : undefined), on: () => {}, off: () => {} },
      state: { bots: { 'joined:n1:rb1': bot } },
      warn: () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      joinedChatPage: async () => { fetched++; return { items: [], cursor: null } },
      createSession: async () => { created++; return 'new-page' },
      resolveAgent: async sid => ({ session: { sessionId: sid, log: [], append: () => {} } }),
    }
    rosterJoin.install(rt)
    emitter.emit('roster', { nodeId: bot.worker.nodeId, bots: [{ id: bot.worker.remoteBotId }] })
    emitter.emit('roster', { nodeId: bot.worker.nodeId, bots: [{ id: bot.worker.remoteBotId }] })
    await new Promise(r => setTimeout(r, 60))
    assert.equal(fetched, 0)
    assert.equal(created, 0)
    assert.equal(bot.sessionId, 'page-1')
  })
})
