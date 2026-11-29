import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const plugin = fileURLToPath(new URL('../../', import.meta.url))
const registryPath = [process.env.REMOTE_AGENT_REPO, resolve(plugin, '../../dsh-ai-cluster')]
  .filter(dir => typeof dir === 'string' && dir.trim() !== '')
  .map(dir => resolve(dir, 'lib/hub/node-registry.js'))
  .find(file => existsSync(file))

export const skipRegistry = registryPath === undefined ? 'Cluster repo not found (set REMOTE_AGENT_REPO)' : false
export const NodeRegistry = registryPath === undefined ? undefined : (await import(pathToFileURL(registryPath).href)).NodeRegistry
