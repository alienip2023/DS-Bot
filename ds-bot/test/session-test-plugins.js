import hostTools from '@deepseek-ai/dsh-tools/package.json' with { type: 'json' }

export const isDsh03 = hostTools.version.startsWith('0.3.')
export const { default: SessionStore } = await import(isDsh03 ? '@deepseek-ai/dsh-session-store' : '@deepseek-ai/dsh-session')
export const { default: PersistedSessionDataService } = isDsh03 ? await import('@deepseek-ai/dsh-session-data-persisted') : {}

export async function mountPromptDependencies(ctx) {
  if (!isDsh03) return
  const { MemorySessionDataService } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
}

export async function createStoreSession(ctx, id, meta) {
  if (!isDsh03) return ctx.sessions.create(id, { meta })
  const { createLiveSession } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  return createLiveSession(ctx, { id, meta })
}
