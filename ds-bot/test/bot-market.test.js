import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_TEMPLATES, marketEntry } from '../src/host/bot-templates.js'
import { botMarketRoutes } from '../src/host/bot-market.js'
import { createChannelRegistry } from '../src/host/channel-registry.js'

function runtime(overrides = {}) {
  const calls = { load: 0, create: [] }
  const rt = {
    dshHome: 'test-home',
    async load() { calls.load++ },
    findBot(name) { return name === 'Existing' ? { name } : null },
    async createBot(bot) { calls.create.push(bot); return { id: 'new-bot', ...bot } },
    ...overrides,
  }
  return { rt, calls, routes: botMarketRoutes(rt) }
}

test('market browse returns built-in templates and applies query/category filters', async () => {
  const { routes } = runtime()
  const all = await routes['market-browse'].handler({ body: {} })
  assert.equal(all.templates.length, BUILTIN_TEMPLATES.length)
  assert.ok(all.templates.every(item => item.id && item.name && ['builtin', 'user'].includes(item.source)))
  const query = await routes['market-browse'].handler({ body: { query: 'review' } })
  assert.ok(query.templates.length > 0)
  assert.ok(query.templates.every(item => `${item.id} ${item.name} ${item.role} ${item.description} ${item.tags.join(' ')}`.toLowerCase().includes('review')))
  const category = await routes['market-browse'].handler({ body: { category: '工程' } })
  assert.ok(category.templates.length > 0)
  assert.ok(category.templates.every(item => item.category === '工程'))
})

test('market browse is safe in read-only mode and returns market card fields', async () => {
  const { routes } = runtime()
  assert.equal(routes['market-browse'].readOnly, true)
  const first = (await routes['market-browse'].handler({ body: {} })).templates[0]
  assert.deepEqual(Object.keys(first), Object.keys(marketEntry(BUILTIN_TEMPLATES[0])))
})

test('market install uses the server template and permits a custom name', async () => {
  const { routes, calls } = runtime()
  const result = await routes['market-install'].handler({ body: { id: 'team-planner', name: 'Planning Bot', model: 'attacker/model' } })
  assert.equal(result.bot.name, 'Planning Bot')
  assert.equal(calls.create.length, 1)
  assert.equal(calls.create[0].instructions, BUILTIN_TEMPLATES.find(item => item.id === 'team-planner').instructions.trim())
  assert.notEqual(calls.create[0].model, 'attacker/model')
})

test('market install rejects missing/unknown ids and duplicate names', async () => {
  const { routes } = runtime()
  await assert.rejects(routes['market-install'].handler({ body: {} }), { code: 'bot/invalid' })
  await assert.rejects(routes['market-install'].handler({ body: { id: 'not-a-template' } }), /No template/)
  await assert.rejects(routes['market-install'].handler({ body: { id: 'team-planner', name: 'Existing' } }), { code: 'bot/conflict' })
})

test('market endpoints register in the channel registry with browse read-only and install writable', () => {
  const { routes } = runtime()
  const registry = createChannelRegistry()
  registry.register('bot-market', routes)
  assert.equal(registry.get('market-browse').readOnly, true)
  assert.equal(registry.get('market-install').readOnly, false)
  assert.deepEqual(registry.registeredNames(), ['market-browse', 'market-install'])
})
