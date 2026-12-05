import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const plugin = fileURLToPath(new URL('../..', import.meta.url))

test('repeated learning approvals share one header entry and one card per request', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createElement as h, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { HeaderPill } from './src/client/header.js'
        import { GOAL_CSS } from './src/client/goal.js'
        import { LEARNING_CSS, PendingLearning } from './src/client/learning-card.js'
        import { SHELL_CSS, installStyles } from './src/client/styles.js'
        import { ISLAND_CSS } from './src/client/ui/island.js'

        const first = { id: 'first', botId: 'bot', name: 'Review', content: 'Check the result', at: 1 }
        const second = { ...first, id: 'second', at: 2 }
        const bot = { id: 'bot', name: 'Scout', sessionId: 'chat' }
        const hook = value => pick => pick(value)
        const empty = hook({})
        const work = hook({ approvals: [] })
        const idle = hook(new Map())
        const noop = () => {}
        globalThis.answers = []

        function App() {
          const [proposals, setProposals] = useState([first])
          const actions = {
            beginVisit: noop, endVisit: noop, clearLive: noop,
            learningAnswer: (id, approve) => {
              globalThis.answers.push([id, approve])
              setProposals(current => current.filter(proposal => proposal.id !== id))
            },
          }
          const roster = {
            byId: { chat: bot }, roomsById: {}, exchangeTurns: {},
            learning: { bot: proposals },
          }
          return h('main', null,
            h(HeaderPill, {
              sessionId: 'chat', useRoster: hook(roster), useSessions: hook({ byId: {} }),
              useSessionStatus: idle, useSession: empty, useActivity: empty, useTurnClock: empty,
              useUi: empty, useLive: empty, useWork: work, actions, PendingLearning,
            }),
            h('button', { onClick: () => setProposals(current => [...current, { ...first }, { ...first }]) }, 'Repeat reminder'),
            h('button', { onClick: () => setProposals(current => [...current, second]) }, 'Add separate request'),
            h('output', { id: 'received' }, proposals.length))
        }

        installStyles(SHELL_CSS + GOAL_CSS + LEARNING_CSS + ISLAND_CSS, 'learning-approval-fixture')
        createRoot(document.querySelector('#app')).render(h(App))
      `,
      resolveDir: plugin,
    },
    bundle: true, format: 'iife', platform: 'browser', write: false,
    alias: { '@deepseek-ai/dsh-client-ui-primitives': '../app/ui/src/primitives.js' },
    absWorkingDir: plugin,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setContent('<!doctype html><html data-dsb-desktop><body><div id="app"></div></body></html>')
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.locator('.bt-head').waitFor({ state: 'attached' }).catch(error => {
    assert.deepEqual(errors, [])
    throw error
  })

  const bar = page.getByRole('button', { name: /^Awaiting approval/ })
  const cards = page.locator('.bt-learning-island-panel .bt-learning-card')
  const count = bar.locator('.bt-island-pod-count')
  await bar.waitFor()
  await page.getByRole('button', { name: 'Repeat reminder' }).click()
  await page.waitForFunction(() => document.querySelector('#received').textContent === '3')
  assert.equal(await bar.count(), 1)
  assert.equal(await count.textContent(), '1')
  await bar.click()
  assert.equal(await cards.count(), 1)

  await page.getByRole('button', { name: 'Add separate request' }).evaluate(button => button.click())
  await page.waitForFunction(() => document.querySelector('#received').textContent === '4')
  assert.equal(await bar.count(), 1)
  assert.equal(await count.textContent(), '2')
  assert.equal(await cards.count(), 2)
  await cards.first().getByRole('button', { name: 'Approve', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#received').textContent === '1')
  assert.equal(await count.textContent(), '1')
  assert.equal(await cards.count(), 1)
  await cards.getByRole('button', { name: 'Decline', exact: true }).click()
  await bar.waitFor({ state: 'detached' })
  assert.deepEqual(await page.evaluate(() => globalThis.answers), [['first', true], ['second', false]])
  assert.deepEqual(errors, [])
})
