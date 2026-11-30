import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('Chromium keeps joined Bot routines visible while DSH Automation tasks are off', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createElement as h } from 'react'
        import { createRoot } from 'react-dom/client'
        import { SchedulesPage, SCHEDULE_CSS } from './src/client/schedules.js'

        const bot = { id: 'joined:n1:remote', name: 'Node writer', origin: 'joined' }
        const roster = { bots: [bot], byId: { [bot.id]: bot }, rooms: [], roomsById: {} }
        const task = { id: 'routine-1', title: 'Existing routine', target: { kind: 'bot', botId: bot.id },
          botId: bot.id, kind: 'every', everySeconds: 1800, status: 'active',
          scheduledAt: new Date(Date.now() + 1800_000).toISOString() }
        const actions = { schedules: async () => ({ available: false, reason: 'disabled', tasks: [task] }) }
        const style = document.createElement('style')
        style.textContent = SCHEDULE_CSS
        document.head.append(style)
        createRoot(document.querySelector('#app')).render(h(SchedulesPage, { roster, actions }))
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    },
    bundle: true, format: 'iife', platform: 'browser', write: false,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.setContent('<!doctype html><div id="app"></div>')
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.getByRole('heading', { name: 'Node writer' }).waitFor()
  const routine = page.getByRole('button', { name: /Existing routine/ })
  await routine.waitFor()
  assert.match(await routine.textContent(), /Every 30 minutes/)
  assert.equal(await page.getByRole('button', { name: 'Delete task' }).isEnabled(), true)
  assert.equal(await page.getByRole('button', { name: 'New task' }).count(), 0)
})
