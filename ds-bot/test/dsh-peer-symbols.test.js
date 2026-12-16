import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

// Each entry is a package whose symbols this plugin imports, the first release that ships them, and
// the place the import lives. The plugin needs that release or newer; below it the import resolves
// to a copy without the symbol (#3246's family of failures, not its exact symptom).
const NEEDED_SYMBOLS = [
  {
    pkg: '@deepseek-ai/dsh-llm',
    symbol: 'createSystemMessage',
    first: '0.1.5-alpha.1',
    usedIn: 'src/host/parts.js',
  },
  {
    pkg: '@deepseek-ai/dsh-tools',
    symbol: 'ToolBatchExecutionError',
    first: '0.2.2-alpha.2',
    usedIn: 'code-mode.js',
  },
]

const here = dirname(fileURLToPath(import.meta.url))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const peers = () => readJson(join(here, '..', 'package.json')).peerDependencies
const harnessDshVersion = () => readJson(join(here, '..', 'dev', 'harness', 'package.json')).dependencies['@deepseek-ai/dsh']

for (const { pkg, symbol, first, usedIn } of NEEDED_SYMBOLS) {
  test(`${pkg} carries a lower bound that ships ${symbol}`, async () => {
    const range = peers()[pkg]
    for (const branch of range.split('||')) {
      assert.match(branch.trim(), /^>=\s*\S+$/u)
      const bound = branch.trim().slice(2).trim()
      assert.ok(semver.gte(bound, first), `${bound} predates ${symbol} (imported by ${usedIn})`)
    }
    assert.ok(range.split('||').some(branch => branch.trim() === `>=${harnessDshVersion()}`))
    for (const version of ['0.2.2-rc.5', harnessDshVersion(), '0.3.0-rc.2']) {
      assert.ok(semver.satisfies(version, range), `${pkg} excludes ${version}`)
    }
    assert.equal(typeof (await import(pkg))[symbol], 'function')
  })
}
