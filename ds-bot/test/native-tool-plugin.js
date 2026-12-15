// DSH 0.3 replaces the native executor plugin with a native registry plugin.
let registryAvailable = false
try {
  import.meta.resolve('@deepseek-ai/dsh-tool-registry-native')
  registryAvailable = true
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
}
const plugin = registryAvailable
  ? await import('@deepseek-ai/dsh-tool-registry-native')
  : await import('@deepseek-ai/dsh-tool-executor-native')

export const name = plugin.name
export const inject = plugin.inject
export const apply = plugin.apply
