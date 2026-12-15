import { Context } from '@deepseek-ai/cordis'
import { isDsh03 } from './session-test-plugins.js'

const sessionApi = await import('@deepseek-ai/dsh-session')

let Session = sessionApi.Session

if (isDsh03) {
  const [{ MemorySessionDataService }, { ArraySessionData }, { Session: DshSession }] = await Promise.all([
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-session-data'),
    import('@deepseek-ai/dsh-session-store'),
  ])
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)

  Session = class SessionFixture {
    constructor(id, events, header) {
      const sessionId = sessionApi.SessionId(id)
      const checkedHeader = header ?? sessionApi.buildSessionHeader(sessionId)
      const log = sessionApi.checkSessionLog(sessionId, checkedHeader, events, undefined, 'snapshot')
      return DshSession.fromData(new ArraySessionData(log, ctx.get('sessionData')), { mode: 'create' })
    }

    static create(id, events, header) {
      return new this(id, events, header)
    }
  }
}

export { Session }
