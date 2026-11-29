import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export { historyItems } from './src/client/context-menu.js'",
    resolveDir: dirname(dirname(fileURLToPath(import.meta.url))),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: () => ({ createContext: () => ({}) }),
})
const { historyItems } = module.exports

const slot = { status: 'ready', threads: [
  { id: 'later', title: 'History', sessionId: 'session-3', createdAt: 3 },
  { id: 'main', title: 'Main', sessionId: 'writer-chat', isMain: true },
  { id: 'empty', title: 'Empty', sessionId: null },
  { id: 'archived', title: 'Archived', sessionId: 'session-4', archived: true },
  { id: 'earlier', title: 'History', sessionId: 'session-2', createdAt: 2 },
] }

test('the Bot menu preserves non-Main history in order, even for duplicate titles', () => {
  const calls = []
  const items = historyItems({ id: 'writer' }, slot, { openThread: (...args) => calls.push(args) })
  assert.deepEqual(Array.from(items, item => [item[0], item[6]]), [['History', 'thread:earlier'], ['History', 'thread:later']])
  items[0][2]()
  assert.deepEqual(calls, [['writer', 'earlier']])
})

test('the joined Bot menu preserves viewable legacy work without opening a local thread', async () => {
  const calls = []
  const bot = { id: 'joined', sessionId: 'mirror-1', origin: 'joined', worker: { home: 'remote' }, tasks: [
    { id: 'work', title: 'Legacy work', origin: 'bot-work', remote: true, viewable: true },
    { id: 'missing', title: 'No mirror', origin: 'bot-work', remote: true },
  ] }
  const items = historyItems(bot, slot, {
    openJoinedHome: async id => { await Promise.resolve(); calls.push(['home', id]) },
    openTask: (...args) => calls.push(['task', ...args]),
  })
  assert.deepEqual(Array.from(items, item => item[0]), ['Legacy work'])
  await items[0][2]()
  assert.deepEqual(calls, [['home', 'joined'], ['task', 'mirror-1', 'joined', 'work']])
  assert.equal(historyItems({ ...bot, origin: 'peer' }, slot, {}).length, 0)
})

test('legacy work does not open a reader when the mirror cannot open', async () => {
  const bot = { id: 'joined', sessionId: 'missing', origin: 'joined', worker: { home: 'remote' }, tasks: [
    { id: 'work', title: 'Legacy work', origin: 'bot-work', remote: true, viewable: true },
  ] }
  const [work] = historyItems(bot, slot, {
    openJoinedHome: async () => false,
    openTask: () => assert.fail('the missing mirror has no page for the reader'),
  })
  await work[2]()
})
