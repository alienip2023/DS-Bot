import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

// `@deepseek-ai/dsh-typert-protocol` 0.1.2-alpha.2 is the first release that exports `RemoteError`
// (0.1.1-rc.2 and earlier ship no `lib/types/remote-error.js`). Below it a plugin that imports the
// class resolves a copy without it and fails to activate (#3246).
const FIRST_WITH_REMOTE_ERROR = '0.1.2-alpha.2'

const here = dirname(fileURLToPath(import.meta.url))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const peerRange = () => readJson(join(here, '..', 'package.json')).peerDependencies['@deepseek-ai/dsh-typert-protocol']
const harnessDshVersion = () => readJson(join(here, '..', 'dev', 'harness', 'package.json')).dependencies['@deepseek-ai/dsh']

// Each prerelease train needs its own comparator. npm excludes prereleases
// on a different major.minor.patch even when they sort above a lower bound.
test('the typert-protocol peer uses only explicit lower bounds', () => {
  for (const branch of peerRange().split('||')) {
    assert.match(branch.trim(), /^>=\s*\S+$/u)
    assert.ok(semver.valid(branch.trim().slice(2).trim()))
  }
})

test('every lower bound ships RemoteError', async () => {
  assert.equal(typeof (await import('@deepseek-ai/dsh-typert-protocol')).RemoteError, 'function')
  assert.ok(semver.gte(semver.minVersion(peerRange()), FIRST_WITH_REMOTE_ERROR))
})

test('the typert-protocol peer covers the legacy and pinned DSH prereleases', () => {
  assert.ok(peerRange().split('||').some(branch => branch.trim() === `>=${harnessDshVersion()}`))
  for (const version of ['0.2.2-rc.5', harnessDshVersion(), '0.3.0-rc.2']) {
    assert.ok(semver.satisfies(version, peerRange()), `${version} is outside ${peerRange()}`)
  }
})
