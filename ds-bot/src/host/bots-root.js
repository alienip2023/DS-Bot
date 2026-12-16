// Keep DS Bot and AI Cluster on the same portable state directory. An explicit
// shared root wins. Otherwise follow the current DSH home, including after reload.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function botsRoot() {
  const override = process.env.DSH_BOTS_DIR
  if (override?.trim()) return override
  const home = process.env.DSH_HOME
  if (!home?.trim()) return join(homedir(), '.dsh', 'bots')
  const expanded = home === '~' ? homedir() : /^~[\\/]/.test(home) ? join(homedir(), home.slice(2)) : home
  return resolve(expanded, 'bots')
}
