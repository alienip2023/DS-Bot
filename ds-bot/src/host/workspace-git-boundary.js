// Git launched by the host may discover a repository at the user's home and
// snapshot that entire tree on each tool call. Stop ascent at the Bot data
// directory. Subdirectories with their own repository still resolve normally.
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join, relative, resolve } from 'node:path'

const leases = new WeakMap()
const inspect = async path => {
  try { return await lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

export function installWorkspaceGitBoundary(rt, { env = process.env, userHome = homedir() } = {}) {
  const enabled = rt.config?.features?.workspaceGitBoundary
  if (enabled === false || rt.config?.workspace || env.DS_BOT_WORKSPACE?.trim() || !rt.dshHome || !rt.home) return
  const boundary = resolve(rt.home)
  if (relative(join(rt.dshHome, 'bot'), boundary) || boundary.includes(delimiter)) return
  if (enabled !== true && relative(join(userHome, '.dsh'), resolve(rt.dshHome))) return
  if (env.GIT_DIR || env.GIT_WORK_TREE || typeof rt.ctx?.effect !== 'function') return
  let ready
  rt.ctx.effect(() => {
    let disposed = false
    let lease
    async function acquire() {
      if (enabled !== true && !await inspect(join(userHome, '.git'))) return
      for (const dir of [rt.dshHome, boundary, join(boundary, 'workspace')]) {
        if ((await inspect(dir))?.isSymbolicLink() || await inspect(join(dir, '.git'))) return
      }
      if (disposed) return
      const current = leases.get(env)
      if (current && current.path === boundary && env.GIT_CEILING_DIRECTORIES === boundary) {
        lease = current
        lease.count++
      } else if (!current && env.GIT_CEILING_DIRECTORIES === undefined) {
        env.GIT_CEILING_DIRECTORIES = boundary
        lease = { path: boundary, count: 1 }
        leases.set(env, lease)
      }
    }
    ready = acquire().catch(() => {}) // Inaccessible paths keep the host policy.
    return async () => {
      disposed = true
      await ready
      if (!lease || --lease.count !== 0) return
      leases.delete(env)
      if (env.GIT_CEILING_DIRECTORIES === boundary) delete env.GIT_CEILING_DIRECTORIES
    }
  }, 'ds-bot: limit Git discovery to the Bot workspace')
  return ready
}
