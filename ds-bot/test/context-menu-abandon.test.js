// The Bot menu's way out of a wait: only a Bot that is waiting on a hand-off offers to
// give one up, one item per open wait, and the item asks the host to give it up.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: "export { ContextMenu } from './src/client/context-menu.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value, useMemo: make => make(), useCallback: fn => fn, useId: () => 'id',
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  useState: initial => [initial, () => {}],
  useEffect: () => {}, useLayoutEffect: () => {},
  useRef: initial => ({ current: initial }),
}
const sandbox = {
  module, exports: module.exports,
  require: name => (name === 'react' ? react : {}),
  document: { activeElement: null, addEventListener() {}, removeEventListener() {} },
  window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
}
runInNewContext(bundle.outputFiles[0].text, sandbox)
const { ContextMenu } = module.exports

const bot = { id: 'b', name: 'Writer', createdAt: 1 }
const room = { id: 'r', name: 'Team', members: [], createdAt: 2 }
const roster = { bots: [bot], rooms: [room], byId: { b: bot }, roomsById: { r: room }, mainBotIds: [], sections: [] }
const nodes = (tree, match, found = []) => {
  if (Array.isArray(tree)) { for (const item of tree) nodes(item, match, found); return found }
  if (tree === null || typeof tree !== 'object') return found
  if (match(tree)) found.push(tree)
  for (const child of tree.children ?? []) nodes(child, match, found)
  return found
}
const menuitems = tree => nodes(tree, node => node.type === 'button')
const menuFor = (waiting, extra = {}) => {
  const calls = []
  const actions = { closeMenu() {}, reportError() {}, setFlags() {}, markUnread() {}, abandonWork: id => calls.push(id), openExchange: (...pair) => calls.push(pair) }
  const useWork = selector => selector({ waiting })
  const tree = ContextMenu({ menu: { kind: 'bot', id: 'b', x: 10, y: 10 }, roster: { ...roster, byId: { ...roster.byId, ...extra } }, actions, useWork })
  return { calls, buttons: menuitems(tree) }
}
const labelOf = button => button.children.find(child => child?.props?.className === 'bt-menu-label')?.children?.[0]

test('a waiting Bot offers one way out per open wait', () => {
  const { buttons, calls } = menuFor({
    b: { bots: ['c', 'd'], rooms: [], for: ['a'], waits: [{ id: 'w1', to: 'c', name: 'Tester' }, { id: 'w2', to: 'd', name: 'Editor' }] },
  })
  const giveUps = buttons.filter(button => String(labelOf(button)).startsWith('Give up waiting for'))
  assert.deepEqual(giveUps.map(labelOf), ['Give up waiting for Tester', 'Give up waiting for Editor'])
  giveUps[1].props.onClick()
  assert.deepEqual(calls, ['w2'])
})

test('a Bot that is not waiting has no such item', () => {
  for (const waiting of [undefined, {}, { b: { bots: [], rooms: [], for: [], waits: [] } }]) {
    const { buttons } = menuFor(waiting)
    assert.equal(buttons.some(button => String(labelOf(button)).startsWith('Give up waiting for')), false)
  }
})

test('an already returned result opens the exchange, without offering to abandon it', () => {
  const { buttons, calls } = menuFor({
    b: {
      waits: [{ id: 'w2', name: 'Editor' }],
      batches: [{ returned: [{ id: 'w1', from: 'c', outcome: 'done' }] }],
    },
  }, { c: { id: 'c', name: 'Tester' } })
  assert.equal(buttons.some(button => labelOf(button) === 'Give up waiting for Tester'), false)
  const read = buttons.find(button => labelOf(button) === 'View returned work from Tester')
  assert.ok(read)
  read.props.onClick()
  assert.deepEqual(calls, [['b', 'c']])
})

test('a node Bot has no Duplicate item (a hub copy would carry the node\'s model and folder); a hub Bot keeps it', () => {
  const joined = { id: 'j', name: 'Remote', createdAt: 3, origin: 'joined', type: 'remote-worker', worker: { nodeId: 'n1', remoteBotId: 'rb1', home: 'remote' } }
  const both = { ...roster, bots: [bot, joined], byId: { b: bot, j: joined } }
  const actions = { closeMenu() {}, reportError() {}, setFlags() {}, markUnread() {} }
  const labels = id => menuitems(ContextMenu({ menu: { kind: 'bot', id, x: 10, y: 10 }, roster: both, actions, useWork: select => select({ waiting: {} }) })).map(labelOf)
  assert.ok(labels('b').includes('Duplicate'))
  assert.ok(!labels('j').includes('Duplicate'))
  assert.ok(labels('j').includes('Edit Bot'))
})

test('ContextMenu copies conversation transcript as Markdown without overwriting clipboard when empty', () => {
  const copied = []
  sandbox.navigator = { clipboard: { writeText: text => { copied.push(text); return Promise.resolve() } } }
  const actions = { closeMenu() {}, reportError() {}, setFlags() {}, markUnread() {} }
  const useWork = selector => selector({ waiting: {} })

  const emptyTree = ContextMenu({
    menu: { kind: 'bot', id: 'b', x: 10, y: 10 },
    roster, actions, useWork,
    useSessions: selector => selector({ byId: {}, projectionsBySession: {} }),
  })
  const emptyBtn = menuitems(emptyTree).find(btn => labelOf(btn) === 'Copy conversation as Markdown')
  assert.ok(emptyBtn, 'Copy conversation as Markdown item exists')
  emptyBtn.props.onClick()
  assert.deepEqual(copied, [], 'empty transcript does not clobber clipboard')

  const populatedTree = ContextMenu({
    menu: { kind: 'bot', id: 'b', x: 10, y: 10 },
    roster: { ...roster, exchangeTurns: { b: [2] } },
    actions, useWork,
    useSessions: selector => selector({
      byId: {
        b: {
          projectionValues: {
            turnOutline: [
              { turn: 1, prompt: 'Hello', response: 'Hi there' },
              { turn: 2, prompt: 'Hidden', response: 'Skipped' },
            ],
          },
        },
      },
      projectionsBySession: {},
    }),
  })
  const copyBtn = menuitems(populatedTree).find(btn => labelOf(btn) === 'Copy conversation as Markdown')
  copyBtn.props.onClick()
  assert.deepEqual(copied, ['**You:** Hello\n\n**Writer:** Hi there'])
})

const labelsFor = (entry) => {
  const privateRoster = { ...roster, bots: [entry], byId: { b: entry } }
  const actions = { closeMenu() {}, reportError() {}, setFlags() {}, markUnread() {} }
  const useWork = selector => selector({ waiting: {} })
  return menuitems(ContextMenu({ menu: { kind: 'bot', id: 'b', x: 10, y: 10 }, roster: privateRoster, actions, useWork })).map(labelOf)
}

test('a private Bot cannot be duplicated or made Main from its menu', () => {
  const labels = labelsFor({ ...bot, private: true })
  assert.equal(labels.includes('Duplicate'), false)
  assert.equal(labels.includes('Make Main Bot'), false)
  assert.ok(labels.includes('Rename Bot'))
  assert.ok(labels.includes('Edit Bot'))
})

test('a Bot that is not private can be duplicated and made Main', () => {
  const labels = labelsFor(bot)
  assert.ok(labels.includes('Duplicate'))
  assert.ok(labels.includes('Make Main Bot'))
})
