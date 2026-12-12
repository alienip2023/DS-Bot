// DS Bot: a team of long-lived Bots on top of ordinary dsh root Sessions.
// Every Bot is one root Session; the roster, rooms, and the bot-to-bot exchange log live
// in one JSON file under DSH_HOME so they survive restarts without new Session event types.
import { join } from 'node:path'
import { installSocketTosGuard } from './src/host/socket-tos-guard.js'
import * as diagnostics from './src/host/diagnostics.js'
import * as branding from './src/host/branding.js'
import * as telemetry from './src/host/telemetry.js'
import * as store from './src/host/store.js'
import * as sessionRecovery from './src/host/session-recovery.js'
import * as sessionLifecycle from './src/host/session-lifecycle.js'
import * as contextRuntime from './src/host/context-runtime.js'
import * as coordinationDb from './src/host/coordination-db.js'
import * as legacyCoordination from './src/host/coordination.js'
import { coordinationPaths } from './src/host/coordination-paths.js'
import * as dshAdapter from './src/host/dsh-adapter.js'
import * as models from './src/host/models.js'
import * as providers from './src/host/providers.js'
import * as chatgpt from './src/host/chatgpt.js'
import * as xaiPlan from './src/host/xai-plan.js'
import * as permissions from './src/host/permissions.js'
import * as turns from './src/host/turns.js'
import * as steer from './src/host/steer.js'
import * as handoffs from './src/host/handoffs.js'
import * as requests from './src/host/requests.js'
import * as sessionPool from './src/host/session-pool.js'
import * as delivery from './src/host/delivery.js'
import * as roster from './src/host/roster.js'
import * as folders from './src/host/folders.js'
import * as privacy from './src/host/privacy.js'
import * as agents from './src/host/agents.js'
import * as prompt from './src/host/prompt.js'
import * as timeContext from './src/host/time-context.js'
import * as hostContext from './src/host/host-context.js'
import * as tools from './src/host/tools.js'
import * as chatIndex from './src/host/chat-index.js'
import * as groups from './src/host/groups.js'
import * as ledger from './src/host/ledger.js'
import * as goals from './src/host/goals.js'
import * as agentCommands from './src/host/agent-commands.js'
import * as tasks from './src/host/tasks.js'
import * as approvals from './src/host/approvals.js'
import * as extraFolders from './src/host/extra-folders.js'
import * as resume from './src/host/resume.js'
import * as memory from './src/host/memory.js'
import * as memoryFederation from './src/host/memory-federation.js'
import * as parts from './src/host/parts.js'
import * as botTasks from './src/host/bot-tasks.js'
import * as changes from './src/host/changes.js'
import * as images from './src/host/images.js'
import * as avatarLibrary from './src/host/avatar-library.js'
import * as appearance from './src/host/appearance.js'
import * as browser from './src/host/browser.js'
import * as browserPlugins from './src/host/browser-plugins.js'
import * as computer from './src/host/computer/index.js'
import * as inbox from './src/host/inbox.js'
import * as secrets from './src/host/secrets.js'
import * as connectors from './src/host/connectors/index.js'
import * as capabilities from './src/host/capabilities.js'
import * as plugins from './src/host/plugins/index.js'
import * as learning from './src/host/learning.js'
import * as schedules from './src/host/schedules.js'
import * as providerGate from './src/host/provider-gate.js'
import * as usage from './src/host/usage.js'
import * as update from './src/host/update.js'
import * as releaseNotes from './src/host/release-notes.js'
import * as dshUpdate from './src/host/dsh-update.js'
import * as thinking from './src/host/thinking.js'
import * as threadQueue from './src/host/thread-queue.js'
import * as cloudAuth from './src/host/cloud-auth.js'
import * as channel from './src/host/channel.js'
import * as joinedTurn from './src/host/joined-turn.js'
import * as nodeCards from './src/host/node-cards.js'
import * as joinedAttachments from './src/host/joined-attachments.js'
import * as nodeTeam from './src/host/node-team.js'
import * as steerAsk from './src/host/steer-ask.js'
import * as steerLatency from './src/host/steer-latency.js'
import * as joinedPrompt from './src/host/joined-prompt.js'
import * as threadPrompt from './src/host/thread-prompt.js'
import * as mirrorGuard from './src/host/mirror-guard.js'
import { joinedTimeoutFrom } from './src/host/joined-turn.js'
import * as joinedCreate from './src/host/joined-create.js'
import * as configSource from './src/host/config-source.js'
import * as nodeConfig from './src/host/node-config.js'
import * as joinedPage from './src/host/joined-page.js'
import { installJoinedSettings } from './src/host/joined-settings.js'
import * as phone from './src/host/phone.js'
import * as remote from './src/host/remote.js'
import * as mobile from './src/host/mobile.js'
import * as federation from './src/host/federation.js'
import * as feed from './src/host/feed.js'
import * as fonts from './src/host/fonts.js'
import * as deepViewAssets from './src/host/deep-view-assets.js'
import * as sessionFollow from './src/host/session-follow.js'
import * as sessionControls from './src/host/session-controls.js'
import * as jobs from './src/host/jobs.js'
import * as workspacePanel from './src/host/workspace-panel.js'
import * as engineSettings from './src/host/engine-settings.js'
import * as messageFeedback from './src/host/message-feedback.js'
import * as im from './src/host/im/index.js'
import * as externalApi from './src/host/api/index.js'
import * as officeSkills from './src/host/office-skills.js'
import * as workerBridge from './src/host/worker-bridge.js'
import * as remoteTasks from './src/host/remote-tasks.js'
import * as rosterJoin from './src/host/roster-join.js'
import * as goalSkills from './src/host/goal-skills.js'
import * as maintenanceSkills from './src/host/maintenance-skills.js'
import * as issueReport from './src/host/issue-report.js'
import * as manualSkills from './src/host/manual-skills.js'
import * as localAgents from './src/host/local-agents/index.js'
import * as botNetwork from './src/host/bot-network.js'
import * as botLink from './src/host/bot-link.js'
import * as convReplica from './src/host/conv-replica.js'
import * as teamAct from './src/host/team-act.js'
import * as capabilityShare from './src/host/capability-share.js'
import * as waker from './src/host/waker.js'
import { installBotCodeMode } from './src/host/bot-code-mode.js'
import * as deepseekServices from './src/host/deepseek-services.js'
import * as sideApp from './src/host/side-app.js'
import * as mentions from './src/host/mentions.js'

export { COLORS } from './src/host/constants.js'
export { defineBotPlugin, defineBrowserProvider } from './src/host/plugins/sdk.js'

export { name, inject } from './src/host/entry.js'

// Each module's install(rt) registers its listeners, tools, and effects, and puts on `rt`
// the functions other modules call; they call them through `rt` at run time, never during
// install. Listeners run and tools are listed in registration order, so this order holds:
// store → contextRuntime → coordinationDb → ledger → dshAdapter come first so every
// module sees `rt.coordDb` and the unified D1–D4 adapter; usage meters model requests
// after every listener that rewrites them; privacy checks a call before tools do;
// extraFolders answers an approval ahead of approvals, which would show it to the user.
const coordinationStores = {
  install(rt) {
    rt.coordinationPaths = coordinationPaths(rt.home)
    legacyCoordination.install(rt)
    coordinationDb.install(rt)
  },
}

export const MODULES = [
  diagnostics, branding, store, sessionRecovery, sessionLifecycle, contextRuntime, coordinationStores, ledger, mentions, dshAdapter, models, providers,
  permissions, turns, steer, steerLatency, handoffs, requests, sessionPool, delivery, remoteTasks,
  workerBridge, rosterJoin, roster, federation, folders, privacy, agents, prompt, timeContext,
  hostContext, tools, issueReport, deepseekServices, sideApp, chatIndex, groups, goals, agentCommands, xaiPlan,
  tasks, approvals, extraFolders, resume, memory, memoryFederation, parts, botTasks, changes,
  images, avatarLibrary, appearance, secrets, connectors, capabilities, plugins, learning,
  schedules, browser, browserPlugins, computer, inbox, chatgpt, providerGate, usage, update, releaseNotes, dshUpdate,
  telemetry, thinking, threadQueue, mobile, sessionControls, feed, fonts, sessionFollow, jobs,
  workspacePanel, engineSettings, messageFeedback, cloudAuth, phone, im, externalApi, channel, remote, deepViewAssets,
  joinedTurn, nodeCards, joinedAttachments, nodeTeam, steerAsk, joinedPrompt, threadPrompt,
  mirrorGuard, joinedCreate, configSource, nodeConfig, joinedPage, officeSkills, goalSkills,
  maintenanceSkills, manualSkills, localAgents, botNetwork, botLink, convReplica, teamAct,
  capabilityShare, waker,
]

export function apply(ctx, config = {}) {
  ctx.effect(() => installSocketTosGuard(), 'ds-bot: socket type of service')
  return createRuntime(ctx, config)
}

export function createRuntime(ctx, config = {}, codeMode) {
  const dshHome = folders.dshHomeOf(process.env.DSH_HOME)
  const home = config.home ?? join(dshHome, 'bot')
  const rt = {
    ctx,
    config,
    dshHome,
    home,
    statePath: join(home, 'state.json'),
    // The Bot-only tools each module defines; tools.js registers them in each
    // Bot Session's own scope, never globally (see shareBotTools).
    teamTools: [],
    // False while MODULES are still installing so per-agent `tools/execute` hooks
    // (steer.js) defer until host-level privacy/secrets wrappers have registered.
    installed: false,
    defaults: {
      mainName: config.mainName ?? 'Chief',
      mainRole: config.mainRole ?? 'Chief of Staff',
    },
  }
  // On by default; `features.botHome: false` is the kill switch for the takeover of a joined Bot's page input.
  rt.botHomeEnabled = config.features?.botHome !== false
  // How long a joined Bot's turn waits for the node (config.joinedTurnTimeoutMs, default 10 minutes).
  rt.joinedTurnTimeoutMs = joinedTimeoutFrom(config.joinedTurnTimeoutMs)
  for (const module of MODULES) module.install(rt)
  installJoinedSettings(rt)
  if (codeMode !== undefined) installBotCodeMode(rt, codeMode)
  rt.installed = true
  // A live Agent can be scoped before the last module has added its tools (the memory
  // module starts a load during install): complete the scope now that every tool is in.
  rt.syncScopedTools?.()
  // P1 模型同步：把 applyModelSync 注册到 cordis ctx，让 AC node 侧（lib/node/index.js）
  // 能通过 ctx.get('ds-bot:apply-model-sync') 拿到它，从而处理 MODEL_SYNC 帧。
  // provide 是 cordis 的可选 API，在 DSH 旧版本上可能不存在；用 try/catch 保证不影响启动。
  try {
    if (typeof ctx.provide === 'function' && typeof rt.applyModelSync === 'function') {
      ctx.provide('ds-bot:apply-model-sync', rt.applyModelSync)
    }
  } catch {
    // 注册失败不阻断启动；AC 节点收到 MODEL_SYNC 时会回 'model-sync-no-ds-bot'。
  }
  try {
    if (typeof ctx.provide === 'function' && typeof rt.answerApproval === 'function') {
      // An answer names the request it is for (approvals.js refuses a bare one): the AC node
      // forwards only the id, so bind it to the open entry with that id.
      ctx.provide('ds-bot:answer-approval', (approvalId, choice) => {
        const entry = rt.approvalsView?.().find(item => item.id === String(approvalId ?? ''))
        return rt.answerApproval(approvalId, choice, entry === undefined ? undefined : { sessionId: entry.sessionId, fingerprint: entry.fingerprint })
      })
    }
  } catch {
    // 注册失败不阻断启动；AC 节点无法转发审批答复时会回退。
  }
  // dsh can load this plugin again in place, its files replaced while it runs: dsh
  // keeps the turns and child agents it had, while this runtime starts with empty
  // maps. Adopt them now, so Stop, the group view and a late child settle still see
  // the work. A fresh start has nothing to adopt.
  void rt.adoptLiveWork?.({ lazy: true }).catch(error => rt.warn?.('ds-bot: adopting the work still running failed: %s', error))
  return rt
}
