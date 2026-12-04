// s50 / merge plan I4 (R6) — a STRUCTURAL test, by design a source scan (the plan prescribes it; it is not a
// behaviour test and says so): every place the plugin calls ctx.sessionController.<method>( directly, and every
// place it wraps one with wrapControllerMethod. The behaviour of the wraps is covered by controller-restore-real /
// joined-prompt / joined-stop-real; what no behaviour test can see is a NEW call that bypasses the wrap
// (a prompt that skips the joined takeover) or a wrap that silently disappeared in a merge. Upstream v0.3.2 adds
// no call site (measured), so after the merge this table must still hold; a deliberate change updates it here.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function sources(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'client' ? [] : sources(path)
    return name.endsWith('.js') ? [path] : []
  })
}
// Code only: line comments and block comments are not call sites.
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/.*$/gm, '$1')

function scan() {
  const direct = {}
  const wraps = {}
  for (const path of [join(ROOT, 'index.js'), ...sources(join(ROOT, 'src'))]) {
    const text = code(readFileSync(path, 'utf8'))
    const file = relative(ROOT, path).split(sep).join('/')
    for (const match of text.matchAll(/sessionController\??\.([A-Za-z]+)\(/g)) (direct[`${file} ${match[1]}`] ??= []).push(match.index)
    // historySeedTurn takes the Session Controller itself to share the read across chat paths.
    if (file === 'src/host/parts.js') {
      for (const match of text.matchAll(/\bcontroller\.page\(/g)) (direct[`${file} page (history seed)`] ??= []).push(match.index)
    }
    for (const match of text.matchAll(/wrapControllerMethod\(\s*[^,]+,\s*[^,]+,\s*'([A-Za-z]+)'/g)) (wraps[`${file} ${match[1]}`] ??= []).push(match.index)
  }
  const count = table => Object.fromEntries(Object.entries(table).map(([key, hits]) => [key, hits.length]).sort(([a], [b]) => a.localeCompare(b)))
  return { direct: count(direct), wraps: count(wraps) }
}

// Measured on fa93fd30 (fork.76): page 4, create 2, selectModel 1, resolveAgent 1, prompt 1, projections 1, list 1 (the wrapped cancel is no direct call).
// P1-T2 adds one direct page read: channel.js serves a non-Main Thread's own Session history.
// v0.3.9 adds two parts.js fork calls (fresh member part) and a groups.js page read (upstream).
// v0.3.5 adds mobile.js page reads and one more parts.js page read for the phone and group views.
// A linked work artifact adds one exact receipt read in mobile.js before download.
// Upstream dev (merged at fork.128) adds a second changes.js page read (the announced turn of a
// given turn number, on a cache miss, has its own read beside the latest-turn one) and channel.js's second prompt: a steer the
// Session cannot take is sent again as a queued turn, through the same wrapped prompt.
// v0.4.6 centralizes session creation and live-agent resolution in the pool. The channel
// also shares one wrapped prompt helper across direct sends and queued fallback.
// Delivery falls back to the controller only for runtimes without the pool resolver.
const DIRECT = {
  'src/host/agents.js fork': 1,
  'src/host/changes.js page': 2,
  'src/host/channel.js page': 1,
  'src/host/channel.js prompt': 1,
  'src/host/chat-index.js page': 3,
  'src/host/delivery.js resolveAgent': 1,
  'src/host/dsh-adapter.js deliveryStatus': 1,
  'src/host/dsh-adapter.js page': 1,
  'src/host/engine-settings.js list': 1,
  'src/host/groups.js page': 1,
  'src/host/models.js selectModel': 1,
  'src/host/mobile.js page': 7,
  'src/host/parts.js fork': 2,
  'src/host/parts.js page': 3,
  'src/host/parts.js page (history seed)': 1,
  'src/host/parts.js projections': 1,
  'src/host/session-controls.js list': 1,
  'src/host/session-pool.js create': 2,
  'src/host/session-pool.js fork': 1,
  'src/host/session-pool.js resolveAgent': 1,
  'src/host/usage.js list': 2,
  'src/host/usage.js page': 1,
  'src/host/usage.js projections': 1,
}
// The takeovers of this fork: the joined page's prompt/cancel/list, the Bot-turn prompt
// wrapper, and P1-T3a's Thread prompt gate (which also owns cancel so Stop clears the queue).
const WRAPS = {
  'src/host/joined-prompt.js cancel': 1,
  'src/host/joined-prompt.js prompt': 1,
  'src/host/joined-running.js list': 1,
  'src/host/thread-prompt.js cancel': 1,
  'src/host/thread-prompt.js prompt': 1,
  'src/host/turns.js prompt': 1,
}

test('M-callsites-direct: every direct ctx.sessionController.<method>( call of the plugin is a known one', () => {
  assert.deepEqual(scan().direct, DIRECT)
})

test('M-callsites-wraps: the prompt/cancel/list takeovers are all still installed, once each', () => {
  assert.deepEqual(scan().wraps, WRAPS)
})

test('M-callsites-prompt-covered: a direct prompt( call exists only where a wrapper of the same Session path is installed (channel.js sends Bot turns through the wrapped turns.js path)', () => {
  const { direct, wraps } = scan()
  const prompts = Object.keys(direct).filter(key => key.endsWith(' prompt'))
  assert.deepEqual(prompts, ['src/host/channel.js prompt'])
  assert.ok(Object.keys(wraps).some(key => key.endsWith(' prompt')), 'and a prompt wrap is installed')
})
