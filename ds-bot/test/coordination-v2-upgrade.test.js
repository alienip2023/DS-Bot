import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { install, openCoordinationDb, SCHEMA_VERSION } from '../src/host/coordination-db.js'
import { coordinationPaths } from '../src/host/coordination-paths.js'

const tables = ['deliveries', 'active_turns', 'obligations', 'silent_notes', 'terminal_markers']
const forkV2Schema = readFileSync(new URL('./fixtures/coordination-fork-v2.sql', import.meta.url), 'utf8')

function makeV2(t, liveTable) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-v2-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const path = join(dir, 'coordination.sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.exec("INSERT INTO meta VALUES ('coord_gen', '123')")
    for (const table of tables) {
      db.exec(`CREATE TABLE ${table} (row_id TEXT PRIMARY KEY)`)
    }
    if (liveTable) db.prepare(`INSERT INTO ${liveTable} VALUES (?)`).run('original-handoff')
    db.exec('PRAGMA user_version = 2')
  } finally {
    db.close()
  }
  return path
}

test('a blocked upgrade leaves the published schema fully usable for rollback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-fork-v2-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const path = join(dir, 'coordination.sqlite')
  const original = new DatabaseSync(path)
  const trigger = { exchangeId: 'original-handoff', work: 'original-handoff', role: 'work', toId: 'node-bot' }
  const snapshot = { id: 'original-handoff', status: 'done', result: 'saved answer' }
  const durableRows = [
    ['meta', ['coord_gen', '123']],
    ['deliveries', ['original-handoff', 'node-session', null, 'work', 'node-bot', null, null, 'original-handoff', JSON.stringify(trigger), 'queued', null, 11, 12]],
    ['deliveries', ['consumed-receipt', 'node-session', null, 'reply', 'node-bot', null, null, 'original-handoff', '{}', 'consumed', null, 11, 13]],
    ['active_turns', ['node-session', 'node-bot', null, null, 31, 12, JSON.stringify(trigger), null, 0, 1, JSON.stringify({ turn: 31, trigger }), 13]],
    ['obligations', ['ack:original-handoff', 'work_return', 'original-handoff', 'caller', JSON.stringify({ foreground: true }), JSON.stringify({ text: 'saved answer' }), 'dispatched', 'consumed-receipt', 14, 15]],
    ['silent_notes', [1, 'work', 'original-handoff', 'note1', JSON.stringify({ text: 'non-waking note' }), null, 16]],
    ['terminal_markers', ['work', 'original-handoff', JSON.stringify(snapshot), 17]],
  ]
  const takeSnapshot = db => Object.fromEntries(['meta', ...tables].map(table => [
    table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  ]))
  let before
  try {
    original.exec(forkV2Schema)
    for (const [table, values] of durableRows) {
      original.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(', ')})`).run(...values)
    }
    before = takeSnapshot(original)
  } finally {
    original.close()
  }
  assert.throws(() => openCoordinationDb({ path, readonly: true }), { code: 'coordination/schema_uninitialized' })
  assert.throws(() => openCoordinationDb({ path }), { code: 'coordination/legacy_v2_pending' })

  const reopened = new DatabaseSync(path)
  try {
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, 2)
    assert.deepEqual(takeSnapshot(reopened), before)
    assert.equal(reopened.prepare("SELECT 1 FROM sqlite_master WHERE name = 'works'").get(), undefined)
    reopened.prepare("UPDATE deliveries SET status = 'consumed' WHERE exchange_id = ?").run('original-handoff')
    assert.equal(reopened.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE status = ?').get('consumed').count, 2)
  } finally {
    reopened.close()
  }
})

for (const table of tables) {
  test(`schema upgrade preserves durable v2 ${table} until they can be imported`, t => {
    const path = makeV2(t, table)
    assert.throws(() => {
      const db = openCoordinationDb({ path })
      db.close()
    }, { code: 'coordination/legacy_v2_pending' })
    const original = new DatabaseSync(path)
    try {
      assert.equal(original.prepare('PRAGMA user_version').get().user_version, 2)
      assert.equal(original.prepare(`SELECT row_id FROM ${table}`).get().row_id, 'original-handoff')
      assert.equal(original.prepare("SELECT value FROM meta WHERE key = 'coord_gen'").get().value, '123')
    } finally {
      original.close()
    }
  })
}

test('a v2 store with only generation metadata upgrades to v3', t => {
  const path = makeV2(t)
  const db = openCoordinationDb({ path })
  try {
    assert.equal(db.schemaVersion(), SCHEMA_VERSION)
  } finally {
    db.close()
  }
})

test('an occupied v2 store cannot be used through a host write fallback', t => {
  const path = makeV2(t, 'obligations')
  const warnings = []
  const rt = { home: join(path, '..'), warn: (...args) => warnings.push(args) }
  install(rt)
  assert.equal(rt.existingCoordDb(), null)
  assert.equal(rt.coordDbError()?.code, 'coordination/legacy_v2_pending')
  assert.throws(() => rt.coordDb, { code: 'coordination/legacy_v2_pending' })
  assert.throws(() => rt.refreshCoordDb({ throwOnError: true }), { code: 'coordination/legacy_v2_pending' })
  assert.ok(warnings.length >= 1)
})

test('legacy import retains the original remote handoff and pending return across restart', t => {
  const path = makeV2(t)
  const state = {
    bots: { worker: { sessionId: 'worker-main' }, caller: { sessionId: 'caller-main' } },
    works: {
      original: {
        id: 'original',
        from: 'caller',
        to: 'worker',
        state: 'open',
        toSession: 'worker-main',
        link: {
          nodeId: 'hub',
          pendingRequest: { sessionId: 'worker-main', text: 'original request', when: 'now' },
          pendingResult: { rid: 'return-receipt', outcome: 'done', text: 'saved answer' },
        },
      },
      outgoing: {
        from: 'caller',
        to: 'remote-worker',
        state: 'open',
        parent: 'original',
        remote: {
          nodeId: 'node',
          pendingHandoff: { rid: 'outgoing', frame: { id: 'outgoing', text: 'delegated request' } },
        },
      },
    },
  }
  const db = openCoordinationDb({ path })
  try {
    db.importLegacyState({ state })
  } finally {
    db.close()
  }
  const reopened = openCoordinationDb({ path })
  try {
    reopened.importLegacyState({ state })
    const work = reopened.getWork('handoff:original')
    assert.equal(work.sessionId, 'worker-main')
    assert.equal(work.meta.legacyWorkId, 'original')
    assert.deepEqual(work.meta.link, state.works.original.link)
    assert.equal(reopened.getCall('call:original').childWorkId, work.workId)
    assert.equal(reopened.listCalls({ childWorkId: work.workId }).length, 1)
    const outgoing = reopened.getWork('handoff:outgoing')
    assert.deepEqual(outgoing.meta.remote, state.works.outgoing.remote)
    assert.equal(reopened.getCall('call:outgoing').parentWorkId, work.workId)
  } finally {
    reopened.close()
  }
})


test('the v3 scheduler reopens without moving an occupied published v2 journal', t => {
  const originalPath = makeV2(t, 'deliveries')
  const botHome = join(originalPath, '..')
  const paths = coordinationPaths(botHome)
  assert.equal(paths.legacy, originalPath)
  assert.equal(paths.scheduler, join(botHome, 'work-scheduler.sqlite'))
  const scheduler = openCoordinationDb({ path: paths.scheduler })
  scheduler.ensureForegroundWork({ botId: 'owner', sessionId: 'owner-main' })
  scheduler.close()

  const reopened = openCoordinationDb({ path: coordinationPaths(botHome).scheduler, readonly: true })
  try {
    assert.equal(reopened.getForegroundWork('owner').sessionId, 'owner-main')
  } finally {
    reopened.close()
  }
  const original = new DatabaseSync(originalPath, { readOnly: true })
  try {
    assert.equal(original.prepare('PRAGMA user_version').get().user_version, 2)
    assert.equal(original.prepare('SELECT row_id FROM deliveries').get().row_id, 'original-handoff')
  } finally {
    original.close()
  }
})

test('latest upstream v3 works remain in the original primary database', t => {
  const botHome = mkdtempSync(join(tmpdir(), 'dsb-primary-v3-'))
  t.after(() => rmSync(botHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const fresh = coordinationPaths(botHome)
  const seeded = openCoordinationDb({ home: botHome })
  seeded.ensureForegroundWork({ botId: 'upstream', sessionId: 'upstream-main' })
  seeded.close()
  const paths = coordinationPaths(botHome)
  assert.deepEqual(paths, fresh)
  assert.equal(paths.scheduler, join(botHome, 'coordination.sqlite'))
  assert.equal(paths.legacy, join(botHome, 'legacy-coordination.sqlite'))
  const db = openCoordinationDb({ path: paths.scheduler, readonly: true })
  try {
    assert.equal(db.getForegroundWork('upstream').sessionId, 'upstream-main')
  } finally {
    db.close()
  }
})
