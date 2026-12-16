import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { installWorkspaceGitBoundary } from '../src/host/workspace-git-boundary.js'

function fixture(t, custom = false) {
  const userHome = mkdtempSync(join(tmpdir(), 'dsbot-git-root-'))
  t.after(() => rmSync(userHome, { recursive: true, force: true, maxRetries: 5 }))
  const dshHome = join(userHome, custom ? 'custom' : '.dsh')
  const home = join(dshHome, 'bot')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (/^(GIT_|DS_BOT_WORKSPACE)/i.test(name)) delete env[name]
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim()
  const start = (features = {}) => {
    let dispose = async () => {}
    const ctx = { effect(setup) { dispose = setup() } }
    const acquired = installWorkspaceGitBoundary({ ctx, config: { features }, dshHome, home }, { env, userHome })
    return Object.assign(dispose, { acquired })
  }
  return { env, userHome, home, workspace, git, start }
}

test('home repository cannot capture Bot work and nested projects remain usable', async t => {
  const { env, userHome, home, workspace, git, start } = fixture(t)
  git(userHome, 'init', '-q')
  const root = () => resolve(git(workspace, 'rev-parse', '--show-toplevel'))
  assert.equal(root(), userHome)
  const stop = start()
  await stop.acquired
  assert.equal(env.GIT_CEILING_DIRECTORIES, home)
  assert.throws(root, /not a git repository/i)
  assert.equal(resolve(git(userHome, 'rev-parse', '--show-toplevel')), userHome)
  git(workspace, 'init', '-q')
  assert.equal(root(), workspace)
  await stop()
  assert.equal(env.GIT_CEILING_DIRECTORIES, undefined)
})

test('custom home is opt-in and disposal cannot clobber an external change', async t => {
  const { env, userHome, start } = fixture(t, true)
  {
    const stop = start()
    await stop.acquired
    await stop()
    assert.equal(env.GIT_CEILING_DIRECTORIES, undefined)
  }
  const stop = start({ workspaceGitBoundary: true })
  await stop.acquired
  env.GIT_CEILING_DIRECTORIES = userHome
  await stop()
  assert.equal(env.GIT_CEILING_DIRECTORIES, userHome)
})

test('overlapping hosts retain their boundary until the final disposal', async t => {
  const { env, home, start } = fixture(t)
  const stop = start({ workspaceGitBoundary: true })
  await stop.acquired
  const other = start({ workspaceGitBoundary: true })
  await other.acquired
  await stop()
  assert.equal(env.GIT_CEILING_DIRECTORIES, home)
  await other()
  assert.equal(env.GIT_CEILING_DIRECTORIES, undefined)
})

test('early disposal and explicit opt-out leave Git settings alone', async t => {
  const { env, start } = fixture(t)
  await start({ workspaceGitBoundary: true })()
  await start({ workspaceGitBoundary: false })()
  assert.equal(env.GIT_CEILING_DIRECTORIES, undefined)
})

test('existing repository and explicit user ceilings are respected', async t => {
  const { env, userHome, workspace, git, start } = fixture(t)
  git(userHome, 'init', '-q')
  env.GIT_CEILING_DIRECTORIES = userHome
  const first = start()
  await first.acquired
  assert.equal(env.GIT_CEILING_DIRECTORIES, userHome)
  await first()
  delete env.GIT_CEILING_DIRECTORIES
  git(workspace, 'init', '-q')
  const second = start()
  await second.acquired
  assert.equal(env.GIT_CEILING_DIRECTORIES, undefined)
  await second()
})
