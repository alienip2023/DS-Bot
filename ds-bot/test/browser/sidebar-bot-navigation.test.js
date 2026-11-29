import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const plugin = fileURLToPath(new URL('../..', import.meta.url))

test('Bot rows in Chromium open Main without drawing a thread tree', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createElement as h, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { TeamSidebar, SIDEBAR_CSS } from './src/client/sidebar.js'
        import { ContextMenu } from './src/client/context-menu.js'
        import { SHELL_CSS, installStyles } from './src/client/styles.js'
        import { threadsStore } from './src/client/threads.js'

        const local = { id: 'desk', name: '飞书通知', sessionId: 'desk-main', createdAt: 1 }
        const joined = { id: 'node', name: '节点 Bot', sessionId: 'node-main', origin: 'joined', createdAt: 2,
          worker: { home: 'remote', hostname: 'node-1', online: true },
          tasks: [{ id: 'work', status: 'running' }] }
        const bots = [local, joined]
        const roster = {
          ready: true, bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
          rooms: [], roomsById: {}, agents: [], sections: [], exchangeTurns: {},
        }
        const work = { waiting: {}, rooms: {}, approvals: [] }
        function App() {
          const [session, setSession] = useState(null)
          const [menu, setMenu] = useState(null)
          const [deck, setDeck] = useState('')
          const [pref, setPref] = useState('open')
          const actions = {
            openSession: id => setSession(id === local.id ? local.sessionId : joined.sessionId),
            openJoinedHome: async () => { setSession(joined.sessionId); return true },
            openMenu: setMenu, closeMenu: () => setMenu(null),
            openThread: () => setSession('desk-history'),
            openTaskDeck: setDeck,
            loadThreads: (id, force) => threadsStore.load(id, { force }),
          }
          const byId = session ? { [session]: { id: session, retainedBy: { mainView: 1 } } } : {}
          return h('div', null,
            h('button', { id: 'rail', style: { position: 'fixed', right: 10, top: 10 }, onClick: () => setPref('rail') }, 'Rail'),
            h('output', { id: 'session' }, session),
            h('output', { id: 'deck' }, deck),
            h(TeamSidebar, {
              actions, useSidebarPref: () => pref, useRoster: pick => pick(roster),
              useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
              useSessions: pick => pick({ ids: Object.keys(byId), byId }), useUpdate: () => ({}),
              useSessionStatus: pick => pick(new Map()), useSessionRetainInfo: (id, pick) => pick(byId[id]),
              useActivity: pick => pick({}), useWork: pick => pick(work), useComputer: pick => pick({ asks: {} }),
            }),
            menu ? h(ContextMenu, { menu, roster, actions }) : null)
        }
        installStyles(SHELL_CSS + SIDEBAR_CSS, 'sidebar-fixture')
        createRoot(document.querySelector('#app')).render(h(App))
      `,
      resolveDir: plugin,
    },
    bundle: true, format: 'iife', platform: 'browser', write: false,
    plugins: [{
      name: 'harness-visual-primitives',
      setup(build) {
        build.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, args => ({ path: args.path, namespace: 'fixture' }))
        build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `export const FishLogo = () => null, MarkdownText = () => null,
            writeClipboard = () => {}, IconAgentPresetOutlineMedium = FishLogo, IconArchiveOutlineMedium = FishLogo,
            IconPersonalizationOutlineMedium = FishLogo, IconSettingsOutlineMedium = FishLogo, IconUserOutlineMedium = FishLogo,
            IconDownloadOutlineRegular = FishLogo, IconLoadingOutlineRegular = FishLogo, RiskConfirmation = FishLogo, Button = FishLogo,
            ConnectionIndicator = FishLogo, Modal = FishLogo, Tooltip = FishLogo, FileTypeIcon = FishLogo, JsonBlock = FishLogo,
            fileExtension = FishLogo, fileSizeText = FishLogo, projectUserText = FishLogo`,
        }))
      },
    }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('http://sidebar.test/', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><div id="app"></div>',
  }))
  let threadRequests = 0
  await page.route('http://sidebar.test/api/bot', async route => {
    assert.deepEqual(route.request().postDataJSON(), { endpoint: 'threads', payload: { botId: 'desk' } })
    threadRequests += 1
    if (threadRequests === 1) {
      await route.fulfill({ json: { ok: false, error: { code: 'bot/refused', message: 'Fixture unavailable' } } })
      return
    }
    await route.fulfill({ json: { ok: true, value: { threads: [
      { id: 'main', isMain: true, title: 'Main', sessionId: 'desk-main' },
      { id: 'history', title: '旧会话', sessionId: 'desk-history' },
    ] } } })
  })
  await page.goto('http://sidebar.test/')
  await page.addScriptTag({ content: outputFiles[0].text })
  const local = page.locator('[data-bot-id="desk"]')
  const node = page.locator('[data-bot-id="node"]')
  const assertOpen = async id => {
    await page.waitForFunction(expected => document.querySelector('#session').textContent === expected, id)
    assert.equal(await page.locator('.bt-thread-toggle, .bt-agent-sub-row').count(), 0)
  }
  await local.click()
  await assertOpen('desk-main')
  await node.click()
  await assertOpen('node-main')
  assert.equal(threadRequests, 0)
  await local.click({ button: 'right' })
  const menu = page.getByRole('menu')
  await menu.getByRole('menuitem', { name: 'Could not load threads. Retry' }).click()
  assert.equal(await menu.getByRole('menuitem', { name: 'Main', exact: true }).count(), 0)
  await menu.getByRole('menuitem', { name: '旧会话' }).click()
  assert.equal(threadRequests, 2)
  await assertOpen('desk-history')
  await node.locator('.bt-task-pill').click()
  await assertOpen('node-main')
  assert.equal(await page.locator('#deck').textContent(), 'node')
  await page.locator('#rail').click()
  await page.locator('.bt-rail').waitFor()
  await local.click()
  await assertOpen('desk-main')
  await node.click()
  await assertOpen('node-main')
  assert.deepEqual(errors, [])
})
