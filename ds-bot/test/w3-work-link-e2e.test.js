// W3 (docs/plans/2026-11-24-work-model.md): work across machines, end to end. Three real ds-bot runtimes (hub,
// node010, node011) joined by AC's real code: the hub's NodeRegistry ingest, the nodes' frame dispatcher, the hub and
// node bot-networks, and the reliable link (lib/reliable-link.js, lib/reliable-wire.js). Every turn is driven by
// session events (turn/start → user/message → assistant/message → turn/end); nothing closes a work by hand.
// Needs the AC repo with the reliable link (REMOTE_AGENT_REPO, or a sibling dsh-ai-cluster).
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { threadWorld } from './thread-t2-world.js'
import { fakeAttachments } from './fake-ctx.js'
import { publishDirectory } from '../src/host/bot-network.js'
import { handlePeerRoster } from '../src/host/federation.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { WORK_FILE_HINT, workMessageText } from '../src/shared/work-message.js'
import { ensureMirrorSession } from '../src/host/mirror.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const repo = [process.env.REMOTE_AGENT_REPO, resolve(PLUGIN, '../../dsh-ai-cluster'), resolve(PLUGIN, '../../../Projects/dsh-ai-cluster')]
  .filter(item => typeof item === 'string' && item.trim() !== '').map(item => resolve(item))
  .find(dir => existsSync(join(dir, 'lib/reliable-wire.js')))
const skip = repo === undefined ? 'AC repo with the reliable link not found (set REMOTE_AGENT_REPO)' : false
const load = file => import(pathToFileURL(join(repo, 'lib', file)).href)
async function until(check, label, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await new Promise(r => setTimeout(r, 5)) }
  assert.fail(`timed out: ${label}`)
}
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(r => setImmediate(r)) }

const bot = (id, name) => ({ id, sessionId: id, name, role: 'Exec', instructions: '', createdAt: 1 })
const joined = (nodeId, id, name) => ({ ...bot(`joined:${nodeId}:${id}`, name), type: 'remote-worker', origin: 'joined', worker: { home: 'remote', online: true, nodeId, remoteBotId: id, hostname: `box-${nodeId}` } })
const SURFACE = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const team = bots => ({ version: 1, mainBotIds: [], revision: 1, whaleStored: true, bots: Object.fromEntries(bots.map(b => [b.id, b])), rooms: {}, exchanges: [], exchangeTurns: {}, questions: {} })

async function cluster(t, { splitMain = false, nodeModel } = {}) {
  const linkLog = process.env.W3_TEST_TRACE === '1' ? (...args) => t.diagnostic(JSON.stringify(args)) : undefined
  const { NodeRegistry } = await load('hub/node-registry.js')
  const { createHubBotNetwork } = await load('hub/bot-network.js')
  const { createBotNetwork } = await load('node/bot-network.js')
  const { createFrameDispatcher } = await load('node/dispatch.js')
  const { attachHubReliable, attachNodeReliable } = await load('reliable-wire.js')
  const registry = new NodeRegistry({ log() {} })
  registry.e2eReady = nodeId => registry.nodes.get(nodeId)?.online === true   // sealing is AC's own test
  let hubCtx
  const hubNetwork = createHubBotNetwork({ registry, ctx: { get: (name, d) => hubCtx?.get(name, d) } })
  const detachHub = attachHubReliable({ registry, network: hubNetwork, log: linkLog })
  const world = (prefix, state, services) => {
    const home = mkdtempSync(join(tmpdir(), prefix))
    writeFileSync(join(home, 'state.json'), JSON.stringify(state))
    return threadWorld({ home, services })
  }
  const hub = world('w3-hub-', team([bot('chief', 'Chief'), joined('node010', 'e10', 'Exec10'), joined('node011', 'e11', 'Exec11')]),
    { 'remote-agent:registry': registry, 'remote-agent:bot-network': hubNetwork })
  hubCtx = hub.ctx
  // The hub's page Sessions keep what is appended, and check it as DSH's store does: surface markers, and every tool
  // call of a step answered before the step (or turn) ends.
  const resolveHub = hub.ctx.sessionController.resolveAgent
  hub.ctx.sessionController.resolveAgent = async (sessionId) => {
    const out = await resolveHub(sessionId)
    const session = out.agent.session
    if (typeof session.append !== 'function') {
      const calls = new Map()
      session.append = (type, data, options) => {
        if (SURFACE.has(type) && options?.surfaceOp === undefined) throw new Error(`session event "${type}" is surface-eligible and requires a surfaceOp marker`)
        if (!SURFACE.has(type) && options?.surfaceOp !== undefined) throw new Error(`session event "${type}" is not surface-eligible and cannot carry surfaceOp`)
        if (type === 'tool/call' && calls.get(data.callId) !== 'advertised') throw new Error(`tool/call ${data.callId} does not match one advertised tool call`)
        if (type === 'tool/result' && calls.get(data.message?.source?.callId) !== 'started') throw new Error(`tool/result ${data.message?.source?.callId} has no started tool call`)
        if ((type === 'step/end' || type === 'turn/end') && calls.size > 0) throw new Error(`${type} leaves unresolved tool call ${calls.keys().next().value}`)
        if (type === 'assistant/message') for (const block of data.message?.content ?? []) if (block.type === 'tool-call') calls.set(block.id, 'advertised')
        if (type === 'tool/call') calls.set(data.callId, 'started')
        if (type === 'tool/result') calls.delete(data.message.source.callId)
        const event = { type, seq: ++session.seq, time: Date.now(), data }
        session.log.push(event)
        if (splitMain) hub.ctx.emit('session/event', session, event)
        return event
      }
    }
    return out
  }
  // A page of a hub Session is what was appended to it.
  hub.ctx.sessionController.page = async ({ address }) => ({ records: (hub.agents.get(address.sessionId)?.session.log ?? []).map(event => ({ event })), hasMore: false })
  const machines = {}
  const node = (nodeId, local) => {
    const transport = new EventEmitter()
    transport.online = true
    const send = (type, data) => {
      linkLog?.('node→hub', nodeId, type, data?.type ?? null, data?.data?.status ?? data?.data?.outcome ?? null)
      if (!transport.online) return false
      queueMicrotask(() => registry.handleFrameFor(nodeId, { v: 1, t: type, id: 'x', d: structuredClone(data) }))
      return true
    }
    const network = createBotNetwork({ nodeId, send, sendHub: send })
    let nodeCtx
    const dispatch = createFrameDispatcher({ network, send, sendError() {}, logger: {}, ctx: { get: (name, d) => nodeCtx?.get(name, d) } })
    const detach = attachNodeReliable({ nodeId, transport, send, network, log: linkLog })
    registry.nodes.set(nodeId, {
      nodeId, online: true, tasks: new Map(), hello: { hostname: `box-${nodeId}`, os: 'linux' },
      conn: { closed: false, send: text => { if (!transport.online) throw new Error('closed'); const frame = JSON.parse(text); linkLog?.('hub→node', nodeId, frame.t, frame.d?.type ?? null); queueMicrotask(() => dispatch(frame, frame.d)) } },
    })
    const state = team([local])
    if (splitMain && nodeId === 'node010') {
      local.sessionId = 'e10-live'
      state.threads = { 'e10:main': { id: 'e10:main', botId: 'e10', title: 'Main', sessionId: null, lastSeq: 0 } }
    }
    const w = world(`w3-${nodeId}-`, state, { 'remote-agent:bot-network': network })
    nodeCtx = w.ctx
    machines[nodeId] = { nodeId, transport, network, w, detach }
    return machines[nodeId]
  }
  const n10 = node('node010', { ...bot('e10', 'Exec10'), ...(nodeModel === undefined ? {} : { model: nodeModel }) })
  const n11 = node('node011', bot('e11', 'Exec11'))
  await Promise.all([hub.rt.load(), n10.w.rt.load(), n11.w.rt.load()])
  await publishDirectory(hub.rt)
  await until(() => peer(n11.w.rt, 'Exec10') !== undefined && peer(n10.w.rt, 'Exec11') !== undefined && peer(n10.w.rt, 'Chief') !== undefined, 'the nodes have the team directory')
  await until(() => [n10, n11].every(node => node.network.reliablePending().every(entry => entry.type !== 'team/bot-privacy')), 'initial node privacy reports are stored')
  const goDown = nodeId => { machines[nodeId].transport.online = false; registry.nodes.get(nodeId).online = false }
  const comeBack = nodeId => {
    machines[nodeId].transport.online = true
    registry.nodes.get(nodeId).online = true
    registry.emit('e2eEstablished', { nodeId })
    machines[nodeId].transport.emit('e2e', 'ok')
  }
  t.after(async () => {
    detachHub()
    for (const m of Object.values(machines)) m.detach()
    for (const w of [hub, n10.w, n11.w]) await w.ctx.dispose?.()
  })
  return { registry, hub, n10, n11, goDown, comeBack }
}

const peer = (rt, name) => Object.values(rt.state.bots).find(b => b.origin === 'peer' && b.name === name)
const messageBot = (rt, from, to, message, requestId, when) => rt.teamTools.find(def => def.name === 'message_bot')
  .execute({ to, message, ...(requestId ? { request_id: requestId } : {}), ...(when ? { when } : {}) }, { agent: { id: from }, callId: 'c', signal: new AbortController().signal })
const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')
const delivered = w => [...w.followups, ...w.steers]
const workThread = (rt, botId) => (rt.botOf(botId).tasks ?? []).find(task => task.origin === 'bot-work')

// One turn, as DSH runs it: it takes `message` up and says `reply`.
const turns = new WeakMap()
function runTurn(w, sessionId, message, reply) {
  const seen = turns.get(w) ?? new Map()
  turns.set(w, seen)
  const turn = (seen.get(sessionId) ?? 0) + 1
  seen.set(sessionId, turn)
  let seq = turn * 10
  const emit = (type, data) => w.sessionEvent(sessionId, { type, seq: ++seq, data })
  emit('turn/start', { turn })
  emit('user/message', { content: message.content, source: message.source })
  if (reply !== undefined) {
    emit('assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    emit('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return {
    take: message => emit('user/message', { content: message.content, source: message.source }),
    end: (text) => { emit('assistant/message', { message: { content: [{ type: 'text', text }] } }); emit('turn/end', { turn, reason: { kind: 'completed' } }) },
  }
}
const userTurn = (w, sessionId, text) => runTurn(w, sessionId, { content: [{ type: 'text', text }], source: { kind: 'user' } })

test('a legacy result turn requires the same follow-up reference when delegating to a node Bot', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const result = runTurn(hub, 'chief', {
    content: [{ type: 'text', text: '[Work #W7 completed by Exec10]\nFirst check passed.' }],
    source: { kind: 'bot', role: 'reply', workRef: 'W7', exchangeId: 'legacy-result' },
  })
  const delegate = hub.rt.teamTools.find(def => def.name === 'delegate_work')
  const args = { to: 'Exec10', goal: 'Verify that the exported rows match the source.' }
  const exec = { agent: { id: 'chief' }, callId: 'verify-export', signal: new AbortController().signal }
  await assert.rejects(delegate.execute(args, exec), /this is a result/)
  await assert.rejects(delegate.execute({ ...args, follow_up_to: 'W8' }, exec), /completed work.*W7/)
  assert.equal(delivered(n10.w).length, 0)
  assert.match(await delegate.execute({ ...args, follow_up_to: '#w7' }, exec), /Handed to Exec10/)
  result.end('The follow-up is in progress.')
  await until(() => n10.w.followups.length === 1, 'the valid follow-up reaches the node')
  assert.match(textOf(n10.w.followups[0].message), /Verify that the exported rows match the source/)
})

test('a remote assignment and its answer are readable in both Main pages when Bot id differs from Session id', { skip }, async t => {
  const { hub, n10 } = await cluster(t, { splitMain: true })
  const target = n10.w
  target.ctx.sessionController.page = async ({ address }) => ({ records: (target.agents.get(address.sessionId)?.session.log ?? []).map(event => ({ event })), hasMore: false })
  const records = target.agentOf('e10-live').session.log
  target.ctx.on('session/event', (session, event) => { if (session.id === 'e10-live') records.push(event) })
  target.rt.shouldMoveForeground = () => true
  const busy = userTurn(target, 'e10-live', 'existing foreground turn')
  const chief = userTurn(hub, 'chief', 'assign a foreground task')
  const body = 'Verify the original assignment.\nKeep this line too.'
  await messageBot(hub.rt, 'chief', 'Exec10', body)
  chief.end('Assigned.')
  await until(() => target.followups.length === 1, 'the busy Main accepts the assignment into the next turn immediately')
  const [job] = target.followups
  assert.equal(job.sessionId, 'e10-live')
  assert.ok(textOf(job.message).endsWith(WORK_FILE_HINT), 'the target model gets the file delivery instruction')
  assert.equal(target.steers.length, 0, 'the current model turn must not see the task body')
  busy.end('Finished the existing turn.')
  assert.equal(delivered(hub).filter(d => d.message.source.role === 'results').length, 0)
  runTurn(target, job.sessionId, job.message, 'Visible assignment answer.')
  await until(() => pageOf(hub, 'joined:node010:e10')?.log.some(e => e.data?.source?.exchangeId === job.message.source.exchangeId), 'copy of the request')
  await until(() => delivered(hub).some(d => d.message.source.role === 'results'), 'result returned')
  await settle()
  for (const [w, botId] of [[target, 'e10'], [hub, 'joined:node010:e10']]) {
    const page = await w.call('chat', { botId, threadId: `${botId}:main` })
    assert.equal(page.ok, true)
    assert.equal(page.value.items.filter(item => item.text === body && item.name === 'Chief').length, 1)
    assert.equal(page.value.items.filter(item => item.kind === 'bot' && item.text === 'Visible assignment answer.').length, 1)
  }
  assert.equal(target.rt.chatOf('e10'), 'e10-live')
  assert.equal((target.rt.botOf('e10').tasks ?? []).length, 0)
  assert.equal(target.followups.filter(d => d.message.source.role === 'request').length, 1)
  assert.equal(delivered(hub).filter(d => d.message.source.role === 'results').length, 1)
})

for (const [kind, route, Engine, fixtureArgs] of [
  ['codex', 'local-codex-cli', CodexEngine, []],
  ['claude', 'local-claude-code', ClaudeEngine, []],
  ['claude', 'local-claude-code', ClaudeEngine, ['--result-only']],
  ['claude', 'local-claude-code', ClaudeEngine, ['--progress-then-result']],
]) {
  const variant = fixtureArgs.length > 0 ? ` (${fixtureArgs[0]})` : ''
  test(`a node Bot on ${kind}${variant} returns CLI output to the dispatcher's original chat`, { skip }, async t => {
    const { hub, n10 } = await cluster(t, { nodeModel: `${route}/default` })
    const marker = 'Verify the CLI result.'
    const caller = userTurn(hub, 'chief', 'Delegate to the CLI')
    await messageBot(hub.rt, 'chief', 'Exec10', marker)
    caller.end('Assigned.')
    await until(() => delivered(n10.w).some(({ message }) => message.source.role === 'request'), 'CLI Bot received an assignment')
    const job = delivered(n10.w).find(({ message }) => message.source.role === 'request')
    assert.ok(textOf(job.message).includes(marker))
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => process.execPath,
      spawnEngine: (_, provider, spec) => new Engine(provider, {
        ...spec, command: process.execPath, args: [join(PLUGIN, 'test', 'fixtures', `fake-${kind}.mjs`), ...fixtureArgs],
      }, { findExecutable: () => process.execPath }),
      record: () => undefined,
      saveRecord: () => {},
      presetFor: () => 'workspace-write',
      cwdFor: async () => n10.w.home,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())
    const execution = runTurn(n10.w, job.sessionId, job.message)
    let reply = ''
    let finish
    for await (const chunk of adapter.stream({
      sessionId: job.sessionId, provider: route, model: 'default', messages: [job.message],
      signal: AbortSignal.timeout(15_000),
    })) {
      if (chunk.type === 'text-delta') reply += chunk.text
      if (chunk.type === 'finish') finish = chunk.reason
    }
    assert.equal(finish?.kind, 'stop')
    assert.match(reply, fixtureArgs.includes('--progress-then-result') ? /^Checking\.\s+ok: / : /^ok: /)
    assert.equal(reply.split('ok: ').length, 2, 'the terminal result does not duplicate streamed text')
    execution.end(reply)
    await until(() => delivered(hub).some(({ message }) => message.source.role === 'results'), 'CLI result returned')
    const returns = delivered(hub).filter(({ message }) => message.source.role === 'results')
    assert.equal(returns.length, 1)
    assert.equal(returns[0].sessionId, 'chief')
    assert.ok(textOf(returns[0].message).includes(reply))
    assert.equal(n10.w.rt.state.works[job.message.source.exchangeId], undefined)
  })
}

test('a remote explicit queue does not interrupt the target Main', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  assert.equal((await n10.w.call('send', { threadId: 'e10:main', text: 'finish this first' })).ok, true)
  const busy = userTurn(n10.w, 'e10', 'finish this first')
  const caller = userTurn(hub, 'chief', 'delegate')
  await messageBot(hub.rt, 'chief', 'Exec10', 'queued remote assignment', 'queue-while-busy', 'queue')
  caller.end('Assigned.')
  await until(() => n10.w.rt.unreadOf('e10').some(item => /queued remote assignment/.test(item.text)), 'the node journalled the queued work')
  const work = Object.values(n10.w.rt.state.works).find(work => work.link?.foreground)
  assert.equal(work.link.pendingRequest?.text, 'queued remote assignment')
  assert.equal(n10.w.steers.length, 0)
  assert.equal(n10.w.followups.length, 0, 'no dispatch until the current turn ends')
  busy.end('Finished the existing turn.')
  await until(() => n10.w.followups.length === 1, 'the queued remote work reached Main')
  await until(() => work.link.pendingRequest === undefined, 'the node acknowledged the admitted request')
  assert.equal(n10.w.steers.length, 0)
  const [job] = n10.w.followups
  assert.equal(job.sessionId, 'e10')
  assert.equal(job.message.source.foregroundWork, true)
  runTurn(n10.w, 'e10', job.message, 'queued result')
  await until(() => delivered(hub).some(d => d.message.source.role === 'results'), 'the queued result returned')
  assert.equal((n10.w.rt.botOf('e10').tasks ?? []).length, 0)
})

test('a node can ask the caller for a decision and continue the same work in Main', { skip }, async t => {
  const { hub, n10, goDown, comeBack } = await cluster(t, { splitMain: true })
  const sid = 'e10-live'
  const call = (world, name, agentId, args) => world.rt.teamTools.find(def => def.name === name)
    .execute(args, { agent: { id: agentId }, callId: name, signal: new AbortController().signal })
  const caller = userTurn(hub, 'chief', 'Delegate and handle any questions.')
  await messageBot(hub.rt, 'chief', 'Exec10', 'Ask me which value to use, then return it.')
  caller.end('Assigned.')
  await until(() => n10.w.followups.length === 1, 'the remote request reaches Main')
  const request = n10.w.followups[0].message
  const id = request.source.exchangeId
  const worker = runTurn(n10.w, sid, request)
  await assert.rejects(() => call(n10.w, 'ask_back', sid, { question: 'x'.repeat(65_537) }), /must contain/)
  await assert.rejects(() => call(n10.w, 'ask_back', sid, { question: String.fromCharCode(1).repeat(65_536) }), /too large/)
  assert.equal(n10.w.rt.state.works[id].state, 'open')
  assert.equal(n10.w.rt.state.works[id].rounds, 0)
  const save = n10.w.rt.save
  n10.w.rt.save = options => options?.required && n10.w.rt.state.works[id]?.clarification?.pending
    ? Promise.reject(new Error('Disk unavailable')) : save(options)
  try {
    await assert.rejects(() => call(n10.w, 'ask_back', sid, { question: 'Could this be lost?' }), /Could not save remote clarification/)
  } finally {
    n10.w.rt.save = save
  }
  assert.equal(n10.w.rt.state.works[id].state, 'open')
  assert.equal(n10.w.rt.state.works[id].clarification, undefined)
  goDown('node010')
  const longQuestion = 'Which value? ' + 'x'.repeat(30_000) + ' End of question.'
  await call(n10.w, 'ask_back', sid, { question: longQuestion })
  worker.end('')
  assert.equal(n10.w.rt.state.works[id].state, 'need_input')
  assert.equal(hub.rt.state.works[id].state, 'open')
  comeBack('node010')
  await until(() => delivered(hub).some(d => d.message.source.role === 'ask_back'), 'the caller receives the remote question')
  assert.equal(hub.rt.state.works[id].state, 'need_input')
  const question = delivered(hub).find(d => d.message.source.role === 'ask_back').message
  assert.equal(question.source.askWork, id)
  assert.ok(textOf(question).endsWith(longQuestion), 'the remote frame retains the whole model input')
  const replying = runTurn(hub, 'chief', question)
  await call(hub, 'answer_work', 'chief', { answer: 'Use the approved value.' })
  replying.end('')
  await until(() => delivered(n10.w).some(d => d.message.source.role === 'answer'), 'the same node Main receives the answer')
  const answer = delivered(n10.w).find(d => d.message.source.role === 'answer')
  assert.equal(answer.sessionId, sid)
  assert.equal(answer.message.source.work, id)
  n10.network.post('work/clarification', { id, kind: 'question', sequence: 1, text: 'Old question again' })
  await until(() => n10.network.reliablePending().length === 0, 'the duplicate clarification is acknowledged')
  assert.equal(delivered(hub).filter(d => d.message.source.role === 'ask_back').length, 1)
  const secondWorker = runTurn(n10.w, sid, answer.message)
  await assert.rejects(() => call(n10.w, 'ask_back', sid, { question: 'x'.repeat(65_537) }), /must contain/)
  assert.equal(n10.w.rt.state.works[id].state, 'open')
  assert.match(await call(n10.w, 'ask_back', sid, { question: 'Confirm the unit?' }), /Paused your question/)
  secondWorker.end('')
  assert.equal(n10.w.rt.state.works[id].state, 'paused')
  assert.equal((await n10.w.call('resume-work', { id })).ok, true)
  await until(() => delivered(hub).filter(d => d.message.source.role === 'ask_back').length === 2, 'the resumed question reaches the caller').catch(error => {
    const stateOf = ({ rt }) => {
      const work = rt.state.works[id]
      return { state: work?.state, closed: rt.state.closedWorks[id]?.status, sequence: work?.clarification?.sequence, pending: work?.clarification?.pending?.sequence, received: work?.clarification?.received?.admitted }
    }
    throw new Error(JSON.stringify({ hub: stateOf(hub), node: stateOf(n10.w), delivered: delivered(hub).map(d => d.message.source.role) }), { cause: error })
  })
  const secondQuestion = delivered(hub).filter(d => d.message.source.role === 'ask_back').at(-1).message
  assert.equal(secondQuestion.source.askWork, id)
  assert.match(textOf(secondQuestion), /Confirm the unit\?$/)
  const secondReply = runTurn(hub, 'chief', secondQuestion)
  await call(hub, 'answer_work', 'chief', { answer: 'Use meters.' })
  secondReply.end('')
  await until(() => delivered(n10.w).filter(d => d.message.source.role === 'answer').length === 2, 'the resumed answer reaches the same Main')
  const secondAnswer = delivered(n10.w).filter(d => d.message.source.role === 'answer').at(-1)
  assert.equal(secondAnswer.sessionId, sid)
  assert.equal(secondAnswer.message.source.work, id)
  runTurn(n10.w, sid, secondAnswer.message, 'The approved value in meters.')
  await until(() => hub.rt.state.closedWorks[id]?.status === 'completed', 'the original work closes')
  assert.equal((n10.w.rt.botOf('e10').tasks ?? []).length, 0)
})

test('an upgraded node resumes a legacy linked question without a clarification record', { skip }, async t => {
  const { hub, n10, goDown, comeBack } = await cluster(t, { splitMain: true })
  const sid = 'e10-live'
  const caller = userTurn(hub, 'chief', 'Delegate one work.')
  await messageBot(hub.rt, 'chief', 'Exec10', 'Request the missing value.')
  caller.end('Assigned.')
  await until(() => n10.w.followups.length === 1, 'the original work reaches Main')
  const request = n10.w.followups[0].message
  const id = request.source.exchangeId
  const worker = runTurn(n10.w, sid, request)
  goDown('node010')
  assert.equal(n10.w.rt.askBackWork(id, 'Which value?').status, 'asked')
  worker.end('')
  await n10.w.rt.save({ required: true })
  const work = n10.w.rt.state.works[id]
  assert.equal(work.clarification, undefined)
  assert.equal(hub.rt.state.works[id].state, 'open')
  await until(() => work.clarification?.sequence === 1, 'the legacy question is recovered even while the caller is offline', 8500)
  const sequence = work.clarification.sequence
  comeBack('node010')
  await until(() => delivered(hub).some(d => d.message.source.role === 'ask_back'), 'the original caller receives the legacy question')
  const question = delivered(hub).find(d => d.message.source.role === 'ask_back').message
  assert.equal(question.source.askWork, id)
  assert.match(textOf(question), /Which value\?$/)
  const answering = runTurn(hub, 'chief', question)
  await hub.rt.teamTools.find(tool => tool.name === 'answer_work').execute(
    { answer: 'Use 42.', work_id: id }, { agent: { id: 'chief' }, callId: 'answer_work', signal: new AbortController().signal },
  )
  answering.end('')
  await until(() => delivered(n10.w).some(d => d.message.source.role === 'answer'), 'the answer returns to the original node')
  const answer = delivered(n10.w).find(d => d.message.source.role === 'answer')
  assert.equal(answer.sessionId, sid)
  assert.equal(answer.message.source.work, id)
  assert.equal(work.clarification.sequence, sequence)
  assert.equal(work.rounds, 1)
  runTurn(n10.w, sid, answer.message, 'The result is 42.')
  await until(() => hub.rt.state.closedWorks[id]?.status === 'completed', 'the original work closes')
  assert.equal(delivered(hub).filter(d => d.message.source.role === 'ask_back').length, 1)
  assert.equal(n10.w.followups.filter(d => d.message.source.role === 'request').length, 1)
})

test('a late cross-machine question settles when its legacy calling task ended', { skip }, async t => {
  const { hub, n10 } = await cluster(t, { splitMain: true })
  const sid = 'e10-live'
  const chief = hub.rt.botOf('chief')
  const callerSid = await hub.rt.createSession('Legacy caller')
  const task = { id: 'legacy-caller', title: 'Legacy caller', sessionId: callerSid, status: 'running' }
  chief.tasks = [...(chief.tasks ?? []), task]
  await hub.rt.save({ required: true })
  const caller = userTurn(hub, callerSid, 'Assign one job.')
  await messageBot(hub.rt, callerSid, 'Exec10', 'Ask for a value.')
  caller.end('Assigned.')
  await until(() => n10.w.followups.length === 1, 'the assignment reaches Main')
  const request = n10.w.followups[0].message
  const id = request.source.exchangeId
  task.status = 'cancelled'
  await hub.rt.save({ required: true })
  const worker = runTurn(n10.w, sid, request)
  await n10.w.rt.teamTools.find(tool => tool.name === 'ask_back').execute(
    { question: 'What value?' }, { agent: { id: sid }, callId: 'ask_back', signal: new AbortController().signal },
  )
  worker.end('')
  await until(() => hub.rt.state.closedWorks[id]?.status === 'cancelled'
    && n10.w.rt.state.works[id] === undefined && n10.network.reliablePending().length === 0, 'the late question is settled on both machines')
  assert.equal(delivered(hub).some(d => d.message.source.askWork === id), false)
})

test('cancelling a cross-machine work withdraws its unread clarification answer', { skip }, async t => {
  const { hub, n10 } = await cluster(t, { splitMain: true })
  const sid = 'e10-live'
  const call = (world, name, agentId, args) => world.rt.teamTools.find(def => def.name === name)
    .execute(args, { agent: { id: agentId }, callId: name, signal: new AbortController().signal })
  const caller = userTurn(hub, 'chief', 'Assign one job.')
  await messageBot(hub.rt, 'chief', 'Exec10', 'Ask for a value.')
  caller.end('Assigned.')
  await until(() => n10.w.followups.length === 1, 'the assignment reaches Main')
  const request = n10.w.followups[0].message
  const id = request.source.exchangeId
  const worker = runTurn(n10.w, sid, request)
  await call(n10.w, 'ask_back', sid, { question: 'What value?' })
  worker.end('')
  await until(() => delivered(hub).some(d => d.message.source.role === 'ask_back'), 'the caller receives the question')
  const agent = n10.w.agentOf(sid)
  const pending = []
  agent.inbox = {
    nextTurn: pending,
    nextStep: [],
    remove(id) {
      const at = pending.findIndex(message => message.id === id)
      return at !== -1 && pending.splice(at, 1).length === 1
    },
  }
  agent.followup = message => { pending.push(message) }
  const question = delivered(hub).find(d => d.message.source.role === 'ask_back').message
  const replying = runTurn(hub, 'chief', question)
  await call(hub, 'answer_work', 'chief', { answer: 'Use 10.' })
  replying.end('')
  await until(() => pending.some(message => message.source.role === 'answer'), 'the answer is queued but has not been read')
  assert.equal((await hub.call('cancel-work', { id })).ok, true)
  await until(() => n10.w.rt.state.works[id] === undefined, 'the node removed the work')
  assert.equal(pending.length, 0, 'the node withdrew the unread answer')
  assert.equal(n10.w.rt.unreadOf(sid).some(entry => entry.work === id), false)
})

test('cancelling a cross-machine work withdraws the caller’s unread question', { skip }, async t => {
  const { hub, n10 } = await cluster(t, { splitMain: true })
  const sid = 'e10-live'
  const caller = userTurn(hub, 'chief', 'Assign one job.')
  await messageBot(hub.rt, 'chief', 'Exec10', 'Ask for a value.')
  caller.end('Assigned.')
  await until(() => n10.w.followups.length === 1, 'the assignment reaches Main')
  const request = n10.w.followups[0].message
  const id = request.source.exchangeId
  const worker = runTurn(n10.w, sid, request)
  const agent = hub.agentOf('chief')
  const pending = []
  agent.inbox = {
    nextTurn: pending,
    nextStep: [],
    remove(id) {
      const at = pending.findIndex(message => message.id === id)
      return at !== -1 && pending.splice(at, 1).length === 1
    },
  }
  agent.followup = message => { pending.push(message) }
  const cancelled = []
  agent.cancel = cause => { cancelled.push(cause) }
  await n10.w.rt.teamTools.find(tool => tool.name === 'ask_back').execute(
    { question: 'What value?' }, { agent: { id: sid }, callId: 'ask_back', signal: new AbortController().signal },
  )
  worker.end('')
  await until(() => pending.some(message => message.source.askWork === id)
    && hub.rt.state.works[id]?.clarification?.received?.admitted, 'the question is admitted but unread')
  assert.equal(hub.rt.unreadOf('chief').some(args => args.askWork === id), true)
  userTurn(hub, 'chief', 'Unrelated work.')
  const before = hub.flushes.length
  assert.equal((await hub.call('cancel-work', { id })).ok, true)
  assert.equal(pending.some(message => message.source.askWork === id), false)
  assert.equal(hub.rt.unreadOf('chief').some(args => args.askWork === id), false)
  assert.ok(hub.flushes.slice(before).includes('chief'))
  assert.deepEqual(cancelled, [])
})

async function withdrawRemoteMainAssignment(t, cancel) {
  const { hub, n10 } = await cluster(t, { splitMain: true })
  const sid = 'e10-live'
  const agent = n10.w.agentOf(sid)
  const pending = []
  agent.inbox = {
    nextTurn: pending,
    nextStep: [],
    remove(id) {
      const at = pending.findIndex(message => message.id === id)
      return at !== -1 && pending.splice(at, 1).length === 1
    },
  }
  const followup = agent.followup
  agent.followup = message => { followup.call(agent, message); pending.push(message) }
  const cancelled = []
  agent.cancel = cause => { cancelled.push(cause) }
  userTurn(n10.w, sid, 'unrelated work')
  const chief = userTurn(hub, 'chief', 'delegate and wait')
  await messageBot(hub.rt, 'chief', 'Exec10', 'assignment to withdraw')
  chief.end('Assigned.')
  await until(() => pending.length === 1, 'assignment in remote Main inbox')
  const id = pending[0].source.exchangeId
  assert.equal((await cancel(hub, id)).value, true)
  await until(() => pending.length === 0 && n10.w.rt.state.works[id] === undefined, 'assignment withdrawn from remote Main')
  assert.equal(n10.w.rt.state.works[id], undefined)
  assert.deepEqual(cancelled, [], 'the unrelated Main turn should continue')
}

test('stopping the requester withdraws a remote Main assignment before it is read', { skip }, t =>
  withdrawRemoteMainAssignment(t, hub => hub.call('stop-chat', { botId: 'chief' })))

test('cancelling a specific work withdraws its remote Main assignment before it is read', { skip }, t =>
  withdrawRemoteMainAssignment(t, (hub, id) => hub.call('cancel-work', { id })))

test('a same-machine busy Main accepts the assignment for its next turn immediately', async t => {
  const w = threadWorld()
  t.after(() => w.ctx.dispose?.())
  await w.rt.load()
  const chief = await w.rt.createBot({ name: 'ChiefHere', pickModel: true })
  const target = await w.rt.createBot({ name: 'ExecHere', pickModel: true })
  const targetSid = w.rt.chatOf(target.id)
  const busy = userTurn(w, targetSid, 'existing work')
  const caller = userTurn(w, w.rt.chatOf(chief.id), 'delegate')
  await messageBot(w.rt, w.rt.chatOf(chief.id), target.name, 'finish on Main')
  caller.end('Assigned.')
  assert.equal(w.steers.length, 0)
  const job = w.followups.find(d => d.message.source.role === 'request')
  assert.equal(job?.sessionId, targetSid)
  busy.end('Finished the existing turn.')
  assert.equal(delivered(w).filter(d => d.message.source.role === 'results').length, 0)
  runTurn(w, targetSid, job.message, 'done on Main')
  await until(() => delivered(w).some(d => d.message.source.role === 'results'), 'the result returned once')
  assert.equal(delivered(w).filter(d => d.message.source.role === 'results').length, 1)
  assert.equal(w.rt.chatOf(target.id), targetSid)
  assert.equal((w.rt.botOf(target.id).tasks ?? []).length, 0)
})

test('an explicit queue assignment waits in the target Main without creating a background task', async t => {
  const w = threadWorld()
  t.after(() => w.ctx.dispose?.())
  await w.rt.load()
  const chief = await w.rt.createBot({ name: 'ChiefHere', pickModel: true })
  const target = await w.rt.createBot({ name: 'ExecHere', pickModel: true })
  const targetSid = w.rt.chatOf(target.id)
  assert.equal((await w.call('send', { threadId: `${target.id}:main`, text: 'already working' })).ok, true)
  const busy = userTurn(w, targetSid, 'already working')
  const caller = userTurn(w, w.rt.chatOf(chief.id), 'delegate')
  await messageBot(w.rt, w.rt.chatOf(chief.id), target.name, 'finish on Main', undefined, 'queue')
  caller.end('Assigned.')
  assert.equal(delivered(w).filter(d => d.message.source.role === 'request').length, 0)
  assert.equal((w.rt.botOf(target.id).tasks ?? []).length, 0)
  busy.end('previous turn done')
  await until(() => delivered(w).some(d => d.message.source.role === 'request'), 'assignment is delivered')
  const job = delivered(w).find(d => d.message.source.role === 'request')
  assert.equal(job.sessionId, targetSid)
  assert.equal(job.message.source.foregroundWork, true)
  runTurn(w, targetSid, job.message, 'done on Main')
  await until(() => delivered(w).some(d => d.message.source.role === 'results'), 'result was returned')
  assert.equal(w.rt.chatOf(target.id), targetSid)
})

test('W3 batch waits for both nodes and runs each assignment in the receiving Bot chat', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const chief = userTurn(hub, 'chief', 'check the two halves')
  await messageBot(hub.rt, 'chief', 'Exec10', 'inspect the first half')
  await messageBot(hub.rt, 'chief', 'Exec11', 'inspect the second half')
  chief.end('Both checks are underway.')

  const requestOf = (w, id) => delivered(w).find(d => d.sessionId === id && d.message.source.role === 'request')
  await until(() => delivered(n10.w).length > 0 && delivered(n11.w).length > 0, 'both nodes received work')
  const first = requestOf(n10.w, 'e10')
  const second = requestOf(n11.w, 'e11')
  assert.ok(first, 'the first request reached Exec10’s own chat')
  assert.ok(second, 'the second request reached Exec11’s own chat')
  assert.equal(workThread(n10.w.rt, 'e10'), undefined)
  assert.equal(workThread(n11.w.rt, 'e11'), undefined)

  const parent = hub.rt.state.works[first.message.source.exchangeId].parent
  assert.equal(hub.rt.state.works[second.message.source.exchangeId].parent, parent)
  runTurn(n10.w, 'e10', first.message, 'first half checked')
  await until(() => hub.rt.state.works[parent]?.results?.length === 1, 'first result persisted in the batch')
  assert.deepEqual(n10.w.rt.state.exchangeTurns.e10 ?? [], [], 'foreground handoff is not hidden in the receiving chat')
  await until(() => pageOf(hub, 'joined:node010:e10')?.log.some(e => e.data?.source?.exchangeId === first.message.source.exchangeId), 'actual worker conversation copied to its page')
  await settle()
  assert.equal(delivered(hub).filter(d => d.sessionId === 'chief').length, 0, 'a partial return never wakes Chief')
  const waiting = hub.rt.waitingView().chief
  assert.deepEqual(waiting.waits.map(item => item.id), [second.message.source.exchangeId])
  assert.deepEqual(waiting.batches, [{
    id: parent, part: 'chief', total: 2, pending: [second.message.source.exchangeId],
    returned: [{ id: first.message.source.exchangeId, from: 'joined:node010:e10', name: 'Exec10', outcome: 'done' }],
  }])

  runTurn(n11.w, 'e11', second.message, 'second half checked')
  await until(() => delivered(hub).some(d => d.sessionId === 'chief'), 'completed batch returned')
  await settle()
  const replies = delivered(hub).filter(d => d.sessionId === 'chief')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].message.source.role, 'results')
  assert.deepEqual(new Set(replies[0].message.source.results), new Set([first.message.source.exchangeId, second.message.source.exchangeId]))
  assert.match(textOf(replies[0].message), /Exec10:\nfirst half checked/)
  assert.match(textOf(replies[0].message), /Exec11:\nsecond half checked/)
})

test('W3 admits one remote assignment for a named request, including concurrent retries', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const chief = userTurn(hub, 'chief', 'check a file')
  const send = (message) => messageBot(hub.rt, 'chief', 'Exec10', message, 'file-check')
  const [first, retry] = await Promise.all([send('check the file'), send('check the file')])
  assert.match(String(first), /^Handed to Exec10/)
  assert.equal(retry, first)
  const works = Object.values(hub.rt.state.works).filter(work => work.remote !== undefined)
  assert.equal(works.length, 1)
  await assert.rejects(() => send('run a different check'), /already used for a different request/)
  chief.end('Waiting for the check.')
  await until(() => delivered(n10.w).some(delivery => delivery.message.source.role === 'request'), 'worker received work')
  await settle()
  assert.equal(delivered(n10.w).filter(delivery => delivery.message.source.role === 'request').length, 1)
})

test('cancelling a remote child releases a sibling result held by the SQLite foreground wait', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const db = hub.rt.coordDb
  const parentId = db.ensureForegroundWork({ botId: 'chief', sessionId: 'chief' }).work.workId
  const sender = hub.rt.botOf('chief')
  const dispatch = to => hub.rt.link.handoff({
    sender, target: hub.rt.botOf(to), text: 'Run this check', parent: parentId, fromPart: 'chief',
  })
  const cancelled = await dispatch('joined:node010:e10')
  const kept = await dispatch('joined:node011:e11')
  assert.equal(cancelled.ok && kept.ok, true)
  await until(() => delivered(n10.w).length === 1 && delivered(n11.w).length === 1, 'both nodes received work')
  runTurn(n11.w, 'e11', delivered(n11.w)[0].message, 'keep this result')
  await until(() => db.getWork(kept.id)?.status === 'done', 'sibling result is durable')
  assert.equal(delivered(hub).length, 0)

  assert.equal((await hub.call('cancel-work', { id: cancelled.id })).value, true)
  await until(() => n10.w.rt.state.works[cancelled.id] === undefined, 'node withdrew the assignment')
  assert.equal(db.getWork(cancelled.id).status, 'stopped')
  assert.equal(db.getCall('remote:' + cancelled.id).status, 'stopped')
  assert.equal(db.listWaits({ workId: parentId, status: 'open' }).length, 0)
  await until(() => delivered(hub).length === 1, 'the original foreground received its result')
  assert.equal(delivered(hub)[0].sessionId, 'chief')
  assert.match(textOf(delivered(hub)[0].message), /keep this result/)
  await hub.rt.kickScheduler({ workId: parentId })
  assert.equal(delivered(hub).length, 1)
})

test('scheduler recovery repairs an older remote cancellation and delivers only the saved sibling result', async t => {
  const hub = threadWorld()
  t.after(() => hub.ctx.dispose?.())
  await hub.rt.load()
  const chief = await hub.rt.createBot({ name: 'Chief', pickModel: true })
  const workerA = await hub.rt.createBot({ name: 'WorkerA', pickModel: true })
  const workerB = await hub.rt.createBot({ name: 'WorkerB', pickModel: true })
  const sid = hub.rt.chatOf(chief.id)
  const db = hub.rt.coordDb
  const parentId = db.ensureForegroundWork({ botId: chief.id, sessionId: sid }).work.workId
  function register(id, botId) {
    db.createWork({ workId: id, parentWorkId: parentId, botId, status: 'waiting', originKind: 'remote_handoff' })
    db.createCall({
      callId: 'remote:' + id, parentWorkId: parentId, childWorkId: id, callerBotId: chief.id, calleeBotId: botId,
      returnAddress: db.getWork(parentId).logicalAddress,
    })
  }
  register('cancelled-child', workerA.id)
  register('completed-child', workerB.id)
  hub.rt.state.closedWorks = { 'cancelled-child': { status: 'cancelled', from: chief.id, to: workerA.id, at: Date.now() } }
  await hub.rt.save({ required: true })
  db.settleWork({ workId: 'completed-child', outcome: 'done', force: true, summary: 'saved result' })
  assert.equal(delivered(hub).length, 0)

  await hub.rt.adoptLiveWork()
  assert.equal(db.getWork('cancelled-child').status, 'stopped')
  assert.deepEqual(db.listInbox(parentId, { unreadOnly: true }).map(msg => msg.callId), ['remote:completed-child'])
  await until(() => delivered(hub).length === 1, 'original session resumed from the scheduler inbox')
  assert.equal(delivered(hub)[0].sessionId, sid)
  assert.match(textOf(delivered(hub)[0].message), /saved result/)
  const deliveryKey = delivered(hub)[0].message.source.idempotencyKey
  assert.ok(deliveryKey, 'the recovered delivery has a stable receipt key')
  hub.ctx.sessionController.deliveryStatus = async (query) => query.sessionId === sid && query.idempotencyKey === deliveryKey
    ? { status: 'queued', consumed: false, toolCalls: 0, interruptedTools: [] }
    : { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  await hub.rt.adoptLiveWork()
  assert.equal(delivered(hub).length, 1)
})

test('remote children of a SQLite task wake its original session once, after both results arrive', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const db = hub.rt.coordDb
  const parentId = 'sqlite-parent'
  db.createWork({ workId: parentId, botId: 'chief', kind: 'task', sessionId: 'chief', status: 'running' })
  const chief = userTurn(hub, 'chief', 'check a build')
  hub.rt.live.get('chief').info = { kind: 'bot', role: 'request', coordWorkId: parentId, work: parentId }
  assert.match(String(await messageBot(hub.rt, 'chief', 'Exec10', 'compile the app')), /^Handed to Exec10/)
  assert.match(String(await messageBot(hub.rt, 'chief', 'Exec11', 'check the tests')), /^Handed to Exec11/)
  const calls = db.listCalls({ parentWorkId: parentId, status: 'open' })
  assert.equal(calls.length, 2)
  chief.end('Waiting for both checks.')
  db.parkWaiting(parentId)
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10'), 'first node got the child')
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11'), 'second node got the child')
  const request10 = delivered(n10.w).find(d => d.sessionId === 'e10').message
  const request11 = delivered(n11.w).find(d => d.sessionId === 'e11').message
  runTurn(n10.w, 'e10', request10, 'the build is green')
  await until(() => db.getCall(calls.find(call => call.childWorkId === request10.source.exchangeId).callId)?.status === 'done', 'first result settled')
  assert.equal(db.getWork(parentId).status, 'waiting')
  assert.equal(delivered(hub).length, 0)

  runTurn(n11.w, 'e11', request11, 'the tests pass')
  await until(() => delivered(hub).some(item => item.message.source?.coordWorkId === parentId), 'the original parent was woken')
  const [answer] = delivered(hub)
  assert.equal(answer.sessionId, 'chief')
  assert.match(textOf(answer.message), /the build is green/)
  assert.match(textOf(answer.message), /the tests pass/)
  await hub.rt.kickScheduler({ workId: parentId })
  assert.equal(delivered(hub).length, 1)
})

test('scheduler recovery waits for the real remote result without publishing a local failure', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const db = hub.rt.coordDb
  const parentId = db.ensureForegroundWork({ botId: 'chief', sessionId: 'chief' }).work.workId
  const dispatch = await hub.rt.link.handoff({
    sender: hub.rt.botOf('chief'),
    target: hub.rt.botOf('joined:node010:e10'),
    text: 'check the build on the node',
    parent: parentId,
    fromPart: 'chief',
  })
  assert.equal(dispatch.ok, true)
  db.parkWaiting(parentId)
  await until(() => delivered(n10.w).length === 1, 'the remote node received the request')
  const [delivery] = delivered(n10.w)
  assert.equal(delivery.sessionId, 'e10')
  assert.equal(delivery.message.source.exchangeId, dispatch.id)

  db.reconcileRuntimeInvariants()
  await hub.rt.kickScheduler({ workId: dispatch.id })
  assert.equal(db.getWork(dispatch.id).status, 'waiting')
  assert.deepEqual(db.listInbox(parentId, { unreadOnly: true }), [])
  assert.equal(delivered(hub).length, 0)
  const before = (await hub.call('exchange', { a: 'chief', b: 'joined:node010:e10' })).value
  assert.equal(before.some(entry => entry.role === 'reply'), false)

  // Simulate a ready token persisted by the older host before it restarted.
  db.requeueInterruptedWork(dispatch.id)
  assert.equal(db.getWork(dispatch.id).status, 'queued')
  await hub.rt.kickScheduler({ workId: dispatch.id })
  assert.equal(db.getWork(dispatch.id).status, 'waiting')
  assert.deepEqual(db.peekReady().filter(entry => entry.workId === dispatch.id), [])
  assert.deepEqual(db.listInbox(parentId, { unreadOnly: true }), [])

  db.createWork({ workId: 'old-remote-claim', botId: 'joined:node010:e10', status: 'running', originKind: 'remote_handoff' })
  await hub.rt.adoptLiveWork()
  assert.equal(db.getWork('old-remote-claim').status, 'waiting')

  assert.equal(hub.rt.state.works[dispatch.id]?.remote?.coordParentId, parentId)
  runTurn(n10.w, 'e10', delivery.message, 'verified build result')
  await until(() => delivered(hub).length === 1, 'the real result reached the caller')
  assert.equal(db.getWork(dispatch.id).status, 'done', JSON.stringify(delivered(hub).map(({ message }) => message.source.role)))
  assert.match(textOf(delivered(hub)[0].message), /verified build result/)
  const book = (await hub.call('exchange', { a: 'chief', b: 'joined:node010:e10' })).value
  assert.deepEqual(book.map(entry => [entry.role, entry.text]), [
    ['request', 'check the build on the node'],
    ['reply', 'verified build result'],
  ])
})

test('a remote refusal keeps its failure outcome in the exchange log', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  n10.w.rt.botOf('e10').private = true
  const dispatch = await hub.rt.link.handoff({
    sender: hub.rt.botOf('chief'),
    target: hub.rt.botOf('joined:node010:e10'),
    text: 'request for a private node Bot',
    parent: hub.rt.coordDb.ensureForegroundWork({ botId: 'chief', sessionId: 'chief' }).work.workId,
    fromPart: 'chief',
  })
  assert.equal(dispatch.ok, true)
  await until(() => hub.rt.coordDb.getWork(dispatch.id)?.status === 'failed', 'the node refused the request')
  const book = (await hub.call('exchange', { a: 'chief', b: 'joined:node010:e10' })).value
  const replies = book.filter(entry => entry.role === 'reply')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].replyTo, dispatch.id)
  assert.equal(replies[0].outcome, 'failed')
  assert.match(replies[0].text, /this Bot is private/i)
  assert.equal(delivered(n10.w).length, 0)
})

test('a background task receives a cancellation receipt if its only remote child was cancelled', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const db = hub.rt.coordDb
  const parentId = 'background-parent'
  db.createWork({ workId: parentId, botId: 'chief', kind: 'task', sessionId: 'chief', status: 'running' })
  const dispatch = await hub.rt.link.handoff({
    sender: hub.rt.botOf('chief'), target: hub.rt.botOf('joined:node010:e10'), text: 'Run this check',
    parent: parentId, fromPart: 'chief',
  })
  assert.equal(dispatch.ok, true)
  db.parkWaiting(parentId)
  await until(() => delivered(n10.w).length === 1, 'the node received work')
  assert.equal((await hub.call('cancel-work', { id: dispatch.id })).value, true)
  await until(() => delivered(hub).length === 1, 'the task received the cancellation receipt')
  assert.equal(delivered(hub)[0].message.source?.coordWorkId, parentId)
  assert.equal(delivered(hub)[0].message.source?.replyTo, dispatch.id)
  assert.match(textOf(delivered(hub)[0].message), /Cancelled/i)
})

test('W3-E2E-1 a hub Bot hands work to a node Bot: it runs in the receiving Bot\'s own chat, and the hub Bot is resumed once with the result', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const chief = userTurn(hub, 'chief', 'have Exec10 check the build')
  const out = await messageBot(hub.rt, 'chief', 'Exec10', 'check the build')
  assert.match(String(out), /^Handed to Exec10 on box-node010\./)
  chief.end('Exec10 is on it.')
  // On node010: the request stays in Exec10's own chat.
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10'), 'the request reached node010')

  assert.equal(workThread(n10.w.rt, 'e10'), undefined)
  const request = delivered(n10.w).find(d => d.sessionId === 'e10').message
  assert.equal(textOf(request), `[Message from Chief]\ncheck the build${WORK_FILE_HINT}`)
  // Exec10 answers in a real turn; the result goes home, and Chief goes on with it once.
  runTurn(n10.w, 'e10', request, 'the build is green')
  await until(() => delivered(hub).some(d => d.sessionId === 'chief' && d.message.source?.role === 'results'), 'Chief was resumed')
  await settle()
  const toChief = delivered(hub).filter(d => d.sessionId === 'chief')
  assert.equal(toChief.length, 1, 'one resume, nothing else')
  assert.equal(toChief[0].message.source.kind, 'bot')
  assert.match(textOf(toChief[0].message), /^\[Work handed back to you · from Exec10 · everything you handed on is back\]\nExec10:\nthe build is green$/)
  assert.equal(Object.keys(n10.w.rt.state.works ?? {}).length, 0, 'node010 owes nothing')
  // Chief goes on with it; nothing is left open on the hub.
  runTurn(hub, 'chief', toChief[0].message, 'Build checked.')
  await until(() => Object.keys(hub.rt.state.works ?? {}).length === 0, 'the hub work is done')
  // The pair's conversation is on the hub: the request, and the answer.
  const book = (await hub.call('exchange', { a: 'chief', b: 'joined:node010:e10' })).value.map(e => [e.role, e.text])
  assert.deepEqual(book, [['request', 'check the build'], ['reply', 'the build is green']])
})

test('W3-E2E-2 node011 and node010 hold three rounds through the hub, in the same chat on node010, and the hub keeps the conversation', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  for (let round = 1; round <= 3; round += 1) {
    const asking = userTurn(n11.w, 'e11', `round ${round}`)
    const out = await messageBot(n11.w.rt, 'e11', 'Exec10', `question ${round}`)
    assert.match(String(out), /^Handed to Exec10 on box-node010\./)
    asking.end(`asked Exec10 (${round})`)

    await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && d.sessionId === 'e10' && textOf(d.message).endsWith(`question ${round}`)), `round ${round}: the question reached node010`)
    const request = delivered(n10.w).filter(d => d.sessionId === 'e10').at(-1).message
    runTurn(n10.w, 'e10', request, `answer ${round}`)
    await until(() => delivered(n11.w).filter(d => d.sessionId === 'e11' && d.message.source?.role === 'results').length === round, `round ${round}: node011 was resumed`)
    const resume = delivered(n11.w).filter(d => d.sessionId === 'e11').at(-1).message
    assert.match(textOf(resume), new RegExp(`Exec10:\\nanswer ${round}$`))
    runTurn(n11.w, 'e11', resume, `thanks (${round})`)
  }
  assert.equal((n10.w.rt.botOf('e10').tasks ?? []).filter(task => task.origin === 'bot-work').length, 0, 'no background work thread for the pair')
  // The hub, which carried every frame, has the whole conversation of the two node Bots.
  let book = []
  for (const end = Date.now() + 3000; book.length !== 6 && Date.now() < end;) {
    book = (await hub.call('exchange', { a: 'joined:node011:e11', b: 'joined:node010:e10' })).value ?? []
    await new Promise(r => setTimeout(r, 10))
  }
  assert.deepEqual(book.map(e => [e.role, e.text]), [1, 2, 3].flatMap(r => [['request', `question ${r}`], ['reply', `answer ${r}`]]))
})

test('W3-E2E-3 a node that is away gets the work when it is back: kept at the hub, no clock runs, nothing lost', { skip }, async t => {
  const { hub, n10, goDown, comeBack } = await cluster(t)
  goDown('node010')
  const chief = userTurn(hub, 'chief', 'ask Exec10')
  await messageBot(hub.rt, 'chief', 'Exec10', 'when you are back')
  chief.end('asked')
  await settle()
  assert.equal(hub.rt.ctx.get('remote-agent:bot-network').reliablePending('node010').length, 1, 'kept at the hub for node010')
  assert.equal(workThread(n10.w.rt, 'e10'), undefined)
  comeBack('node010')
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && workMessageText(textOf(d.message)).endsWith('when you are back')), 'delivered once node010 is back')

  const request = delivered(n10.w).find(d => d.sessionId === 'e10').message
  runTurn(n10.w, 'e10', request, 'back and done')
  await until(() => delivered(hub).some(d => d.sessionId === 'chief' && /back and done/.test(textOf(d.message))), 'Chief got the result')
  assert.equal(delivered(n10.w).filter(d => workMessageText(textOf(d.message)).endsWith('when you are back')).length, 1, 'handled exactly once')
})

test('W3-E2E-4 giving up the wait stops the work on the other machine, and its answer settles nothing here', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const chief = userTurn(hub, 'chief', 'ask Exec10')
  await messageBot(hub.rt, 'chief', 'Exec10', 'long job')
  chief.end('asked')
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && workMessageText(textOf(d.message)).endsWith('long job')), 'the request reached node010')

  const request = delivered(n10.w).find(d => d.sessionId === 'e10').message
  const running = runTurn(n10.w, 'e10', request)
  const cancelled = []
  n10.w.agentOf('e10').cancel = cause => { cancelled.push(cause) }
  // The user gives the wait up on the hub.
  const child = Object.entries(hub.rt.state.works).find(([, work]) => work.to === 'joined:node010:e10')[0]
  assert.equal((await hub.call('abandon-work', { id: child })).ok, true)
  await until(() => cancelled.length === 1, 'node010 stopped that turn')
  assert.equal(n10.w.rt.state.works?.[request.source.exchangeId], undefined, 'node010 owes it no more')
  running.end('too late')
  await settle()
  await settle()
  // Chief goes on once, with "no reply came back" as that result; nothing comes from node010 afterwards.
  const toChief = delivered(hub).filter(d => d.sessionId === 'chief')
  assert.equal(toChief.length, 1)
  assert.match(textOf(toChief[0].message), /No reply came back from Exec10, and the user gave up waiting/)
})

test('W3-E2E-5 a frame that claims to come from another machine than it did is dropped', { skip }, async t => {
  const { n10, n11 } = await cluster(t)
  // node011 posts a handoff that says it is from the hub's Chief, a Bot node010 knows and would work for.
  n11.network.post('work/handoff', { id: 'spoof-1', from: { id: 'chief', name: 'Chief', nodeId: 'hub' }, to: { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }, part: 'x', text: 'do it' }, { to: 'node010' })
  await settle()
  await settle()
  assert.equal(n10.w.rt.state.works?.['spoof-1'], undefined)
  assert.equal(workThread(n10.w.rt, 'e10'), undefined)
  assert.deepEqual(n11.network.reliablePending(), [], 'acked: not sent again forever')
  assert.equal(delivered(n10.w).some(d => textOf(d.message).endsWith('do it')), false, 'nothing reached a Session')
})

test('W3-E2E-6 a node Bot hands work to a hub Bot: it runs in the hub Bot\'s own chat, and the answer goes home', { skip }, async t => {
  const { hub, n11 } = await cluster(t)
  const asking = userTurn(n11.w, 'e11', 'ask Chief')
  assert.match(String(await messageBot(n11.w.rt, 'e11', 'Chief', 'may I deploy?')), /^Handed to Chief on /)
  asking.end('asked Chief')
  await until(() => delivered(hub).some(d => d.sessionId === 'chief'), 'the request is in Chief\'s own chat')

  assert.equal(workThread(hub.rt, 'chief'), undefined)
  runTurn(hub, 'chief', delivered(hub).find(d => d.sessionId === 'chief').message, 'yes, deploy')
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11' && /yes, deploy/.test(textOf(d.message))), 'the answer reached Exec11')
  assert.equal(delivered(n11.w).filter(d => d.sessionId === 'e11')[0].message.source.role, 'results')
})

test('W3-E2E-7 Chief → Exec11 → Exec10 and back: Exec11 goes on once with Exec10\'s answer, Chief hears nothing before Exec11 is done', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const chief = userTurn(hub, 'chief', 'run the release')
  await messageBot(hub.rt, 'chief', 'Exec11', 'run the release')
  chief.end('asked Exec11')
  // Exec11 receives the assignment in its own chat, then hands part onward.
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11'), 'Exec11 got the work')

  const exec11 = runTurn(n11.w, 'e11', delivered(n11.w).find(d => d.sessionId === 'e11').message)
  assert.match(String(await messageBot(n11.w.rt, 'e11', 'Exec10', 'run the tests')), /^Handed to Exec10 on box-node010\. .*Your answer goes to Chief after that\.$/)
  exec11.end('Exec10 runs the tests.')
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10'), 'Exec10 got its part')

  assert.equal(workThread(n10.w.rt, 'e10'), undefined)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(delivered(hub).filter(d => d.sessionId === 'chief').length, 0, 'Chief hears nothing yet')
  runTurn(n10.w, 'e10', delivered(n10.w).find(d => d.sessionId === 'e10').message, 'tests pass')
  // Exec11 is resumed in its own chat, once, with Exec10's answer.
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11' && d.message.source?.role === 'results'), 'Exec11 was resumed')
  const resume = delivered(n11.w).filter(d => d.sessionId === 'e11').at(-1).message
  assert.match(textOf(resume), /Exec10:\ntests pass$/)
  assert.equal(delivered(hub).filter(d => d.sessionId === 'chief').length, 0, 'still nothing for Chief')
  runTurn(n11.w, 'e11', resume, 'released: tests pass')
  await until(() => delivered(hub).some(d => d.sessionId === 'chief'), 'Chief got Exec11\'s answer')
  const toChief = delivered(hub).filter(d => d.sessionId === 'chief')
  assert.equal(toChief.length, 1)
  assert.match(textOf(toChief[0].message), /Exec11:\nreleased: tests pass\n\n\[Handed back to Exec11 for this work\]\n\nExec10:\ntests pass$/)
})

test('W3-E2E-8 a roster frame (federation off) between rounds keeps the directory rows: the next round is answered', { skip }, async t => {
  const { n10, n11 } = await cluster(t)
  for (const round of [1, 2]) {
    const asking = userTurn(n11.w, 'e11', `round ${round}`)
    await messageBot(n11.w.rt, 'e11', 'Exec10', `question ${round}`)
    asking.end('asked')

    await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && textOf(d.message).endsWith(`question ${round}`)), `round ${round} reached node010`)
    // The hub's roster push lands on node010 now, before it answers.
    assert.equal(await handlePeerRoster(n10.w.rt, { hubId: 'hub-1', level: 'off', bots: [] }), true)
    assert.ok(peer(n10.w.rt, 'Exec11'), 'the directory row for Exec11 is still there')
    runTurn(n10.w, 'e10', delivered(n10.w).filter(d => d.sessionId === 'e10').at(-1).message, `answer ${round}`)
    await until(() => delivered(n11.w).some(d => d.sessionId === 'e11' && textOf(d.message).endsWith(`answer ${round}`)), `round ${round} answered`)
    runTurn(n11.w, 'e11', delivered(n11.w).filter(d => d.sessionId === 'e11').at(-1).message, 'ok')
  }
})

test('W3-E2E-9 the asker\'s stand-in is gone when the answer is ready: it still goes home, to where the work came from', { skip }, async t => {
  const { n10, n11 } = await cluster(t)
  const asking = userTurn(n11.w, 'e11', 'ask')
  await messageBot(n11.w.rt, 'e11', 'Exec10', 'question')
  asking.end('asked')
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && textOf(d.message).endsWith('question')), 'reached node010')

  delete n10.w.rt.state.bots[peer(n10.w.rt, 'Exec11').id]
  runTurn(n10.w, 'e10', delivered(n10.w).find(d => d.sessionId === 'e10').message, 'answer')
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11' && textOf(d.message).endsWith('answer')), 'the answer reached node011 anyway')
})

// ── W4: the hub's page of a node Bot is a copy of the Bot's own chat ──

// One turn of Exec10's own chat on node010, as DSH records it, with the events a page shows and some it does not.
function nodeTurn(w, sessionId, turn, { seqFrom, said, rpcId }) {
  let seq = seqFrom
  const emit = (type, data) => w.sessionEvent(sessionId, { type, seq: ++seq, data })
  emit('turn/start', { turn })
  emit('request/context', { provider: 'p', model: 'm' })
  emit('step/start', { turn, step: 1 })
  emit('user/message', { role: 'user', content: [{ type: 'text', text: `question ${turn}` }, { type: 'image', attachment: { id: 'node-local-1', name: 'shot.png' } }], source: { kind: 'user', ...(rpcId ? { rpcId } : {}) } })
  emit('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'let me look' }, { type: 'tool-call', id: `c${turn}`, name: 'bash', arguments: '{"command":"ls"}' }] }, stream: [{ type: 'text-delta', text: 'x'.repeat(5000) }] })
  emit('tool/call', { turn, step: 1, callId: `c${turn}`, name: 'bash', arguments: '{"command":"ls"}' })
  emit('tool/result', { turn, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: `c${turn}` }, toolCallId: `c${turn}`, content: [{ type: 'text', text: 'y'.repeat(40_000) }], isError: false } })
  emit('step/end', { turn, step: 1 })
  emit('step/start', { turn, step: 2 })
  emit('assistant/message', { turn, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: said }] }, stream: [] })
  emit('step/end', { turn, step: 2 })
  emit('turn/end', { turn, reason: { kind: 'completed' } })
  return seq
}
const pageOf = (hub, botId) => hub.agents.get(hub.rt.botOf(botId).sessionId)?.session

test('W4-1 a node Bot\'s own chat is copied to its hub page in order, with the page\'s turn numbers, and nothing else writes there', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  hub.rt.joinedRequests = new Map([['turn-x', 'page-request-1']])
  hub.rt.joinedRequestOf = id => hub.rt.joinedRequests.get(id)
  let seq = nodeTurn(n10.w, 'e10', 1, { seqFrom: 0, said: 'first answer', rpcId: 'turn-x' })
  seq = nodeTurn(n10.w, 'e10', 2, { seqFrom: seq, said: 'second answer' })
  await until(() => (pageOf(hub, 'joined:node010:e10')?.log ?? []).filter(e => e.type === 'turn/end').length === 2, 'both turns on the hub page')
  const page = pageOf(hub, 'joined:node010:e10')
  // What a page shows, in order; the request context stays on the node.
  assert.deepEqual(page.log.filter(e => e.data?.turn === 1 || e.type === 'user/message').slice(0, 11).map(e => e.type),
    ['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
  assert.equal(page.log.some(e => e.type === 'request/context'), false)
  assert.deepEqual(page.log.filter(e => e.type === 'turn/start').map(e => e.data.turn), [1, 2])
  // The page's own message comes back with the page's request id; a node attachment is a line of text.
  const user = page.log.find(e => e.type === 'user/message')
  assert.equal(user.data.source.rpcId, 'page-request-1')
  assert.deepEqual(user.data.content.map(b => b.text ?? b.type), ['question 1', '[图片 shot.png]'])
  // No stream chunks; a huge tool result is cut and says so.
  assert.deepEqual(page.log.filter(e => e.type === 'assistant/message').map(e => e.data.stream.length), [0, 0, 0, 0])
  const result = page.log.find(e => e.type === 'tool/result').data.message.content[0].text
  assert.ok(result.length < 17_000 && /more characters on the node\]$/.test(result))
  assert.deepEqual(page.log.filter(e => e.type === 'assistant/message').at(-1).data.message.content, [{ type: 'text', text: 'second answer' }])

  // Only the copy writes the page: another writer of this plugin is held off.
  const before = page.log.length
  page.append('user/message', { role: 'user', content: [{ type: 'text', text: 'made up on the hub' }], source: { kind: 'user' } })
  assert.equal(page.log.length, before)

  // A part switch on the node starts its turns from 1 again; the page goes on counting.
  nodeTurn(n10.w, 'e10-part2', 1, { seqFrom: 0, said: 'after the switch' })
  n10.w.rt.chatOwners.set('e10-part2', 'e10')
  nodeTurn(n10.w, 'e10-part2', 1, { seqFrom: 100, said: 'after the switch' })
  await until(() => page.log.filter(e => e.type === 'turn/end').length === 3, 'the next part\'s turn is on the page')
  assert.deepEqual(page.log.filter(e => e.type === 'turn/start').map(e => e.data.turn), [1, 2, 3])
})

test('W4: a file staged in the Hub API reaches the node and downloads from the echoed history', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const file = Buffer.from([0, 255, 12, 170])
  const hubStore = fakeAttachments()
  const hubUploads = { uploadStream() { assert.fail('the mirror has no local model admission') } }
  const hubGet = hub.ctx.get.bind(hub.ctx)
  hub.ctx.get = name => name === 'attachments' ? hubStore : name === 'fileUploads' ? hubUploads : hubGet(name)
  const nodeGet = n10.w.ctx.get.bind(n10.w.ctx)
  let received
  n10.w.ctx.get = name => name === 'fileUploads' ? {
    async uploadStream({ name, data }) {
      const chunks = []
      for await (const chunk of data) chunks.push(Buffer.from(chunk))
      received = { name, data: Buffer.concat(chunks) }
      return { receiptId: 'node-file' }
    },
  } : nodeGet(name)

  const botId = 'joined:node010:e10'
  const staged = await hub.call('stage-file', { name: 'data.bin', data: file.toString('base64') })
  assert.equal(staged.ok, true, JSON.stringify(staged))
  const sent = await hub.call('send', { sessionId: botId, requestId: 'hub-file-1', text: 'check', files: [staged.value.id] })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  await until(() => n10.w.prompts.some(({ request }) => request.content?.some(block => block.receiptId === 'node-file')), 'node takes the staged file')
  assert.deepEqual(received, { name: 'data.bin', data: file })
  const { request } = n10.w.prompts.find(({ request }) => request.content?.some(block => block.receiptId === 'node-file'))
  runTurn(n10.w, 'e10', {
    source: { kind: 'user', rpcId: request.requestId },
    content: [{ type: 'text', text: 'check' }, { type: 'file', attachment: { attachmentId: 'node-object', name: 'data.bin' } }],
  }, 'checked')
  await until(() => pageOf(hub, botId)?.log.some(event => event.type === 'user/message'), 'node user message replicated')
  const session = pageOf(hub, botId)
  const row = session.log.find(event => event.type === 'user/message')
  assert.equal(row.data.source.rpcId, 'hub-file-1')
  assert.deepEqual(row.data.content.map(block => block.type), ['text', 'file'])
  assert.notEqual(row.data.content[1].attachment.attachmentId, 'node-object')
  const downloaded = await hub.call('file-download', { sessionId: session.id, attachmentId: row.data.content[1].attachment.attachmentId })
  assert.equal(downloaded.ok, true, JSON.stringify(downloaded))
  assert.deepEqual(Buffer.from(downloaded.value.bytes, 'base64'), file)
})

test('the Hub sets and clears additional working folders on the node', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const workspace = mkdtempSync(join(tmpdir(), 'dsbot-node-workspace-'))
  const folder = join(workspace, 'extra')
  mkdirSync(folder)
  const nodeGet = n10.w.ctx.get.bind(n10.w.ctx)
  n10.w.ctx.get = name => name === 'remote-agent:node-policy' ? { roots: [workspace] } : nodeGet(name)
  const id = 'joined:node010:e10'
  const saved = await hub.call('update-bot', { id, extraDirs: [folder] })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.deepEqual(n10.w.rt.botOf('e10').extraDirs, [folder])
  assert.deepEqual(JSON.parse(readFileSync(n10.w.rt.statePath, 'utf8')).bots.e10.extraDirs, [folder])
  assert.deepEqual(hub.rt.botOf(id).extraDirs, [folder])
  const refused = await hub.call('update-bot', { id, extraDirs: [join(n10.w.home, '..', 'outside')] })
  assert.equal(refused.ok, false)
  assert.deepEqual(n10.w.rt.botOf('e10').extraDirs, [folder])
  const cleared = await hub.call('update-bot', { id, extraDirs: [] })
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.deepEqual(n10.w.rt.botOf('e10').extraDirs ?? [], [])
  assert.deepEqual(hub.rt.botOf(id).extraDirs ?? [], [])
})

test('Hub settings apply privacy, capabilities, computer level and copies to the owning node', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const workspace = mkdtempSync(join(tmpdir(), 'dsbot-private-fixture-'))
  const id = 'joined:node010:e10'
  const rt = n10.w.rt
  await rt.updateBot('e10', { workDir: workspace })
  const saved = () => JSON.parse(readFileSync(rt.statePath, 'utf8')).bots
  const local = await hub.call('joined-settings', { id })
  assert.equal(local.ok, true, JSON.stringify(local))
  assert.equal(local.value.workDir, workspace)
  const privacy = await hub.call('update-bot', { id, private: true })
  assert.equal(privacy.ok, true, JSON.stringify(privacy))
  assert.equal(saved().e10.private, true)
  await until(() => hub.rt.botOf(id).private === true, 'the Hub has the node privacy state')
  assert.equal((await hub.call('duplicate-bot', { id })).ok, false)
  assert.equal((await hub.call('update-bot', { id, private: false })).ok, true)
  await until(() => hub.rt.botOf(id).private !== true, 'the Hub has the open state')
  const copy = await hub.call('duplicate-bot', { id })
  assert.equal(copy.ok, true, JSON.stringify(copy))
  const row = hub.rt.botOf(copy.value.id)
  assert.equal(row.worker.nodeId, 'node010')
  assert.notEqual(row.worker.remoteBotId, 'e10')
  assert.equal(saved()[row.worker.remoteBotId].workDir, workspace)
  assert.notEqual(hub.rt.botOf(id).worker.missingFromReport, true)

  await rt.capabilitySave({ name: 'node-fixture', kind: 'pack', items: [] }, { ui: true })
  const capability = await hub.call('bot-capability', { botId: id, name: 'node-fixture', attached: true, mode: 'catalog' })
  assert.equal(capability.ok, true, JSON.stringify(capability))
  assert.ok(saved().e10.packs.includes('node-fixture'))
  assert.equal((await hub.call('computer-set-level', { botId: id, level: 'view' })).ok, false)
  rt.state.computer = { enabled: true }
  const control = await hub.call('computer-set-level', { botId: id, level: 'view' })
  assert.equal(control.ok, true, JSON.stringify(control))
  assert.equal(control.value.computer.level, 'view')
  assert.equal(saved().e10.computer.level, 'view')
  const privateWorkspace = mkdtempSync(join(tmpdir(), 'dsbot-private-owner-'))
  await rt.updateBot('e10', { private: true, workDir: privateWorkspace })
  await until(() => hub.rt.botOf(id).private === true, 'node-local privacy is mirrored to the Hub')
  assert.equal(await n10.w.ctx.get('remote-agent:bot-turn')({
    remoteBotId: 'e10', exchangeId: 'private-fixture', senderBotId: 'chief', text: 'test',
  }).then(value => value.error), 'bot-is-private')
})

test('W4-2 a copy sent twice is written once, and a turn whose start the copy missed still lands in a turn', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const network = n10.network
  const ref = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const post = (seq, type, data) => network.post('team/conv', { bot: ref, sid: 'e10', seq, type, data })
  post(5, 'step/start', { turn: 7, step: 1 })
  post(6, 'assistant/message', { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'mid-turn' }] }, stream: [] })
  post(6, 'assistant/message', { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'mid-turn' }] }, stream: [] })
  post(7, 'step/end', { turn: 7, step: 1 })
  post(8, 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await until(() => (pageOf(hub, 'joined:node010:e10')?.log ?? []).some(e => e.type === 'turn/end'), 'the turn ended on the page')
  const page = pageOf(hub, 'joined:node010:e10')
  assert.deepEqual(page.log.map(e => [e.type, e.data.turn]), [['turn/start', 1], ['step/start', 1], ['assistant/message', 1], ['step/end', 1], ['turn/end', 1]])
  assert.deepEqual(hub.rt.ctx.get('remote-agent:bot-network').reliablePending(), [], 'nothing left to send again')
})

test('W4 replica state reads a long mirror history once for an incremental batch', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const botId = 'joined:node010:e10'
  const bot = { id: botId, name: 'Exec10', nodeId: 'node010' }
  const session = await ensureMirrorSession(hub.rt, hub.rt.botOf(botId))
  const oldLog = session.log
  const history = []
  history.push({ type: 'system/message', data: {} })
  for (let turn = 1; turn <= 3333; turn += 1) {
    history.push({ type: 'turn/start', data: { turn } })
    history.push({ type: 'user/message', data: { turn } })
    history.push({ type: 'step/start', data: { turn, step: 1 } })
    history.push({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [] } } })
    history.push({ type: 'step/end', data: { turn, step: 1 } })
    history.push({ type: 'turn/end', data: { turn } })
  }
  history.push({ type: 'turn/start', data: { turn: 7000 } })
  history.push({ type: 'turn/end', data: { turn: 7000 } })
  history.push({ type: 'turn/start', data: { turn: 5000 } })
  history.push({ type: 'turn/end', data: { turn: 5000 } })
  let reads = 0
  const logged = new Proxy([...oldLog, ...history], {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) reads += 1
      return Reflect.get(target, key, receiver)
    },
  })
  session.log = logged
  session.seq = logged.length
  const readsFrom = []
  session.readEvents = async (from, to) => {
    readsFrom.push([from, to])
    return logged.slice(from, to)
  }
  const initialLength = logged.length

  const post = (seq, type, data) => n10.network.post('team/conv', { bot, sid: 'e10-long-history', seq, type, data })
  let seq = 0
  for (let turn = 1; turn <= 24; turn += 1) {
    post(++seq, 'turn/start', { turn })
    post(++seq, 'user/message', { turn, message: { role: 'user', content: [{ type: 'text', text: `request ${turn}` }] } })
    post(++seq, 'step/start', { turn, step: 1 })
    post(++seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${turn}` }] }, stream: [] })
    post(++seq, 'step/end', { turn, step: 1 })
    post(++seq, 'turn/end', { turn, reason: { kind: 'completed' } })
  }

  await until(() => session.log.length === initialLength + 144, 'all 144 events were appended')
  await settle()
  assert.ok(reads <= logged.length * 4, `expected linear history reads, got ${reads} indexed reads for ${logged.length} events`)
  assert.deepEqual(readsFrom, [[0, initialLength]], 'replica appends keep the read cursor current')
  assert.ok(session.log.some(event => event.type === 'turn/start' && event.data?.turn === 7001), 'the next hub turn follows the highest historical turn')
  assert.equal(session.log.filter(event => event.type === 'turn/end').length, 3335 + 24)
  assert.deepEqual(hub.rt.ctx.get('remote-agent:bot-network').reliablePending(), [])
})

test('W4 a mirror ignores old tool results and resumes at the next observed step', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const bot = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const post = (seq, type, data) => n10.network.post('team/conv', { bot, sid: 'e10', seq, type, data })
  const answer = (turn, step, text) => ({ turn, step, message: { role: 'assistant', content: [{ type: 'text', text }] }, stream: [] })
  post(1, 'tool/result', { turn: 8, step: 7 })
  post(2, 'turn/end', { turn: 8, reason: { kind: 'completed' } })
  post(3, 'step/start', { turn: 9, step: 36 })
  post(4, 'assistant/message', answer(9, 35, 'wrong step'))
  post(5, 'assistant/message', answer(9, 36, 'first visible answer'))
  post(6, 'step/end', { turn: 9, step: 36 })
  post(7, 'step/start', { turn: 9, step: 38 })
  post(8, 'assistant/message', answer(9, 38, 'next visible answer'))
  post(9, 'step/end', { turn: 9, step: 38 })
  post(10, 'turn/end', { turn: 9, reason: { kind: 'completed' } })
  await until(() => pageOf(hub, bot.id)?.log.at(-1)?.type === 'turn/end'
    && pageOf(hub, bot.id).log.some(e => e.type === 'assistant/message'), 'the resumed turn closed')
  assert.deepEqual(pageOf(hub, bot.id).log.map(e => [e.type, e.data.turn, e.data.step]), [
    ['turn/start', 1, undefined], ['step/start', 1, 1], ['assistant/message', 1, 1], ['step/end', 1, 1],
    ['step/start', 1, 2], ['assistant/message', 1, 2], ['step/end', 1, 2], ['turn/end', 1, undefined],
  ])
})

test('W4-3 the hub can read the replica of a node Bot’s legacy work thread', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const asker = peer(n10.w.rt, 'Chief')
  const owner = n10.w.rt.botOf('e10')
  const sessionId = await n10.w.rt.createSession('Legacy work')
  const legacy = { id: 'w4-legacy-test', title: '@Chief · 工作', origin: 'bot-work', status: 'standing', sessionId, startedAt: Date.now() }
  owner.tasks = [...(owner.tasks ?? []), legacy]
  await n10.w.rt.save({ required: true })
  await n10.w.rt.deliver({ fromId: asker.id, toId: 'e10', sessionId, role: 'request', exchangeId: 'w4-copy-test', text: 'check the build' })
  await until(() => workThread(n10.w.rt, 'e10') !== undefined && delivered(n10.w).some(d => d.sessionId === workThread(n10.w.rt, 'e10').sessionId), 'the request reached node010')
  const thread = workThread(n10.w.rt, 'e10')
  const request = delivered(n10.w).find(d => d.sessionId === thread.sessionId).message
  runTurn(n10.w, thread.sessionId, request, 'the build is green')
  const copyOf = () => hub.rt.state.replicas?.['joined:node010:e10']?.tasks?.[thread.id]
  await until(() => copyOf()?.sessionId !== undefined && (hub.agents.get(copyOf().sessionId)?.session.log ?? []).some(e => e.type === 'turn/end'), 'the thread\'s turn is on the hub')
  const copy = hub.agents.get(copyOf().sessionId).session
  // No system/message head: DSH stores one only inside a turn, and would keep nothing after it.
  assert.deepEqual(copy.log.map(e => e.type), ['turn/start', 'user/message', 'assistant/message', 'turn/end'])
  assert.equal(textOf(copy.log.find(e => e.type === 'user/message').data), '[Message from Chief]\ncheck the build')
  // Not on the Bot's own page: that stays its chat with the user.
  assert.equal((pageOf(hub, 'joined:node010:e10')?.log ?? []).some(e => /check the build/.test(JSON.stringify(e.data))), false)
  // The hub lists it on Exec10's page, standing by, and opens it.
  hub.rt.state.mainBotIds = ['chief']
  const answer = await hub.call('state', {})
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 400))
  const row = answer.value.bots.find(b => b.id === 'joined:node010:e10')
  const listed = (row.tasks ?? []).find(task => task.id === thread.id)
  assert.equal(listed?.title, '@Chief · 工作')
  assert.equal(listed.status, 'standing')
  assert.equal(listed.viewable, true)
  const read = await hub.call('bot-task-read', { botId: 'joined:node010:e10', taskId: thread.id })
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(read.value.sessionId, copyOf().sessionId)
  // Only the copy writes there.
  const before = copy.log.length
  copy.append('user/message', { role: 'user', content: [{ type: 'text', text: 'made up' }] }, { surfaceOp: 'append' })
  assert.equal(copy.log.length, before)
})

test('W4-4 a tool result the copy lost does not leave the page unloadable: the step is answered before it ends', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const ref = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const post = (seq, type, data) => n10.network.post('team/conv', { bot: ref, sid: 'e10', seq, type, data })
  post(1, 'turn/start', { turn: 1 })
  post(2, 'step/start', { turn: 1, step: 1 })
  post(3, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'k1', name: 'message_bot', arguments: '{}' }, { type: 'tool-call', id: 'k2', name: 'list_bots', arguments: '{}' }] }, stream: [] })
  post(4, 'tool/call', { turn: 1, step: 1, callId: 'k1', name: 'message_bot', arguments: '{}' })
  // seq 5 (k1's result) and k2's call and result never reach the page.
  post(8, 'step/end', { turn: 1, step: 1 })
  post(9, 'step/start', { turn: 1, step: 2 })
  post(10, 'assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'handed on' }] }, stream: [] })
  post(11, 'step/end', { turn: 1, step: 2 })
  post(12, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await until(() => (pageOf(hub, 'joined:node010:e10')?.log ?? []).some(e => e.type === 'turn/end'), 'the turn ended on the page')
  const page = pageOf(hub, 'joined:node010:e10')
  assert.deepEqual(page.log.map(e => e.type), ['turn/start', 'step/start', 'assistant/message', 'tool/call', 'tool/result', 'tool/call', 'tool/result', 'step/end', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
  const results = page.log.filter(e => e.type === 'tool/result')
  assert.deepEqual(results.map(e => e.data.message.source.callId), ['k1', 'k2'])
  assert.match(results[0].data.message.content[0].text, /did not reach the hub/)
})

test('W4-5 a node turn whose end never came is closed whole when the next one starts: open calls answered, step ended', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const ref = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const post = (seq, type, data) => n10.network.post('team/conv', { bot: ref, sid: 'e10', seq, type, data })
  post(1, 'turn/start', { turn: 1 })
  post(2, 'step/start', { turn: 1, step: 1 })
  post(3, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'k1', name: 'bash', arguments: '{}' }] }, stream: [] })
  post(4, 'tool/call', { turn: 1, step: 1, callId: 'k1', name: 'bash', arguments: '{}' })
  // The node restarted and goes on in a new part of the chat: its next turn begins there.
  n10.network.post('team/conv', { bot: ref, sid: 'e10-part2', seq: 1, type: 'turn/start', data: { turn: 1 } })
  await until(() => (pageOf(hub, 'joined:node010:e10')?.log ?? []).filter(e => e.type === 'turn/start').length === 2, 'the next turn is on the page')
  const page = pageOf(hub, 'joined:node010:e10')
  assert.deepEqual(page.log.map(e => [e.type, e.data.turn]), [['turn/start', 1], ['step/start', 1], ['assistant/message', 1], ['tool/call', 1], ['tool/result', 1], ['step/end', 1], ['turn/end', 1], ['turn/start', 2]])
  assert.equal(page.log.find(e => e.type === 'turn/end').data.reason.kind, 'interrupted')
})

test('W4-6 a work-thread copy fork.119 made (nothing of it stored) is started again', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  hub.rt.state.replicas = { 'joined:node010:e10': { sessions: {}, tasks: { t1: { title: '@Chief · 工作', sessionId: 'old-copy', sessions: { 'w-1': { seq: 50, turns: {} } } } } } }
  const ref = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const task = { id: 't1', title: '@Chief · 工作', origin: 'bot-work' }
  n10.network.post('team/conv', { bot: ref, sid: 'w-1', seq: 51, type: 'turn/start', data: { turn: 9 }, task })
  await until(() => hub.rt.state.replicas['joined:node010:e10'].tasks.t1.v === 2 && (hub.agents.get(hub.rt.state.replicas['joined:node010:e10'].tasks.t1.sessionId)?.session.log ?? []).length === 1, 'the copy started again')
  const entry = hub.rt.state.replicas['joined:node010:e10'].tasks.t1
  assert.notEqual(entry.sessionId, 'old-copy')
  assert.deepEqual(entry.sessions, { 'w-1': { seq: 51, turns: { 9: 1 } } })
})

test('W4-7 a copied message names its Bots as the hub knows them: who sent it, and whose results it brings back', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const ref = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const post = (seq, type, data) => n10.network.post('team/conv', { bot: ref, sid: 'e10', seq, type, data })
  post(1, 'turn/start', { turn: 1 })
  post(2, 'step/start', { turn: 1, step: 1 })
  // On node010, Exec11 is its peer row and Chief the hub's; Exec10 itself is a local id there.
  post(3, 'user/message', { role: 'user', content: [{ type: 'text', text: '[Work handed back to you · from Exec11]\nExec11:\nok' }], source: { kind: 'bot', role: 'results', resultFrom: ['peer:hub:node011:joined%3Anode011%3Ae11', 'peer:hub:hub:chief', 'e10', 'peer:hub:node099:gone'] } })
  post(4, 'user/message', { role: 'user', content: [{ type: 'text', text: '[Message from Chief]\nhi' }], source: { kind: 'bot', role: 'request', senderSessionId: 'peer:hub:hub:chief', senderName: 'Chief' } })
  await until(() => (pageOf(hub, 'joined:node010:e10')?.log ?? []).filter(e => e.type === 'user/message').length === 2, 'both messages on the page')
  const [results, request] = pageOf(hub, 'joined:node010:e10').log.filter(e => e.type === 'user/message')
  assert.deepEqual(results.data.source.resultFrom, ['joined:node011:e11', 'chief', 'joined:node010:e10', 'peer:hub:node099:gone'])
  assert.equal(request.data.source.senderSessionId, 'chief')
})

test('W3-E2E-10 the answer from another machine reaches a node Bot whose turn is still running: steered into that turn at once, read once', { skip }, async t => {
  const { n10, n11 } = await cluster(t)
  const asking = userTurn(n11.w, 'e11', 'ask Exec10, then keep checking things')
  await messageBot(n11.w.rt, 'e11', 'Exec10', 'question')
  // Exec11 goes on in the same turn (no end yet) while Exec10 answers on node010.
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && textOf(d.message).endsWith('question')), 'reached node010')

  runTurn(n10.w, 'e10', delivered(n10.w).find(d => d.sessionId === 'e10').message, 'answer')
  await until(() => n11.w.steers.some(d => d.sessionId === 'e11'), 'steered into the running turn on node011')
  const steered = n11.w.steers.find(d => d.sessionId === 'e11').message
  assert.equal(steered.source.role, 'results')
  assert.match(textOf(steered), /Exec10:\nanswer$/)
  assert.equal(n11.w.followups.some(d => d.sessionId === 'e11'), false, 'not queued for after the turn')
  // The turn reads it and ends: nothing comes again.
  n11.w.sessionEvent('e11', { type: 'user/message', seq: 900, data: { content: steered.content, source: steered.source } })
  asking.end('Exec10 answered')
  await settle()
  await settle()
  assert.equal(delivered(n11.w).filter(d => d.sessionId === 'e11').length, 1)
})

// ── fork.125: Stop stops what was handed on, across machines; loops and depth are refused across machines ──

test('W3-E2E-11 the user stops Chief: Exec11 on node011 and Exec10 on node010, working on what Chief handed on, both stop, and nothing comes back', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  userTurn(hub, 'chief', 'run the release')
  await messageBot(hub.rt, 'chief', 'Exec11', 'run the release')
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11'), 'Exec11 got the work')

  const exec11 = runTurn(n11.w, 'e11', delivered(n11.w).find(d => d.sessionId === 'e11').message)
  const cancelled11 = []
  n11.w.agentOf('e11').cancel = cause => { cancelled11.push(cause) }
  await messageBot(n11.w.rt, 'e11', 'Exec10', 'run the tests')
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10'), 'Exec10 got its part')

  const exec10 = runTurn(n10.w, 'e10', delivered(n10.w).find(d => d.sessionId === 'e10').message)
  const cancelled10 = []
  n10.w.agentOf('e10').cancel = cause => { cancelled10.push(cause) }
  // The user presses Stop on Chief's turn.
  hub.sessionEvent('chief', { type: 'turn/end', seq: 99, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await until(() => cancelled11.length === 1 && cancelled10.length === 1, 'both turns on the nodes were stopped')
  assert.equal(Object.keys(n11.w.rt.state.works ?? {}).length, 0, 'node011 owes nothing')
  assert.equal(Object.keys(n10.w.rt.state.works ?? {}).length, 0, 'node010 owes nothing')
  // The stopped turns end; nothing goes home, and Chief is not woken.
  exec10.end('tests pass')
  exec11.end('released')
  await new Promise(r => setTimeout(r, 50))
  await settle()
  assert.equal(delivered(hub).filter(d => d.sessionId === 'chief').length, 0, 'nothing comes back to Chief')
  assert.equal(delivered(n11.w).filter(d => d.sessionId === 'e11').length, 1, 'nothing comes back to Exec11')
})

test('W3-E2E-12 a Bot may not hand work back to a Bot waiting above it on another machine: refused at the sender, and at the receiver', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  userTurn(hub, 'chief', 'run the release')
  await messageBot(hub.rt, 'chief', 'Exec11', 'run the release')
  await until(() => delivered(n11.w).some(d => d.sessionId === 'e11'), 'Exec11 got the work')

  runTurn(n11.w, 'e11', delivered(n11.w).find(d => d.sessionId === 'e11').message)
  // Back to Chief, from Exec11's work on it: refused on node011, nothing is sent.
  const back = String(await messageBot(n11.w.rt, 'e11', 'Chief', 'what do you think?'))
  assert.match(back, /^Not sent: Chief is waiting for the result of the work you are doing/)
  // Exec11 → Exec10 is fine; then Exec10 → Chief and Exec10 → Exec11 are refused on node010.
  await messageBot(n11.w.rt, 'e11', 'Exec10', 'run the tests')
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10'), 'Exec10 got its part')

  runTurn(n10.w, 'e10', delivered(n10.w).find(d => d.sessionId === 'e10').message)
  assert.match(String(await messageBot(n10.w.rt, 'e10', 'Chief', 'ok?')), /^Not sent: Chief is waiting/)
  assert.match(String(await messageBot(n10.w.rt, 'e10', 'Exec11', 'ok?')), /^Not sent: Exec11 is waiting/)
  // A frame from a sender that did not check is refused at the receiver: Exec11 is in the chain it came with.
  n10.network.post('work/handoff', { id: 'loop-1', from: { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }, to: { id: 'joined:node011:e11', name: 'Exec11', nodeId: 'node011' }, part: 'x', text: 'again', chain: [{ id: 'chief', nodeId: 'hub' }, { id: 'joined:node011:e11', nodeId: 'node011' }, { id: 'joined:node010:e10', nodeId: 'node010' }] }, { to: 'node011' })
  await settle()
  await settle()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(n11.w.rt.state.works?.['loop-1'], undefined, 'not taken on node011')
  assert.equal(delivered(n11.w).some(d => textOf(d.message).endsWith('again')), false)
})

// fork.129 (AC 0.4.40 direct links): a stop and its work can take different ways, so the stop may come first.
test('W3-E2E-14 a stop that arrives before its work: the work is not taken when it comes, and the asker hears it stopped', { skip }, async t => {
  const { hub, n10, goDown, comeBack } = await cluster(t)
  goDown('node010')
  const chief = userTurn(hub, 'chief', 'have Exec10 check the build')
  await messageBot(hub.rt, 'chief', 'Exec10', 'check the build')
  chief.end('Exec10 is on it.')
  const id = Object.keys(hub.rt.state.works).find(key => hub.rt.state.works[key].remote?.nodeId === 'node010')
  assert.ok(id, 'the work is open on the hub')
  // its work/cancel reaches node010 first (the other way); the handoff is still held at the hub
  n10.network.receiveReliable('rel/frame', { rid: `cancel-${id}`, type: 'work/cancel', data: { id } })
  await settle()
  assert.equal(n10.w.rt.state.cancelledAhead?.[id]?.nodeId, 'hub')
  comeBack('node010')
  await until(() => hub.rt.state.works?.[id] === undefined || (hub.rt.state.works[id].results ?? []).length > 0 || delivered(hub).some(d => d.sessionId === 'chief' && d.message.source?.role === 'results'), 'the hub heard back')
  await settle()
  assert.equal(n10.w.rt.state.works?.[id], undefined, 'node010 did not take it')
  assert.equal(!delivered(n10.w).some(d => d.sessionId === 'e10' && d.message.source?.role === 'request'), true, 'Exec10 never got the request')
  assert.equal(n10.w.rt.state.cancelledAhead?.[id], undefined, 'the mark is used up')
  const back = delivered(hub).find(d => d.sessionId === 'chief' && d.message.source?.role === 'results')
  if (back) assert.match(textOf(back.message), /Stopped before it started/)
})

// fork.129 follow-up (stored page of a node task, 2026-11-26): DSH closes a turn it finds open when it loads a Session
// again ("interrupted", with a result for the call that had none). The copy kept its own record of the open turn, so
// the node's steps that came next were written under a turn that was no longer open, and the page could not be opened.
test('W4-8 the page closed a copied turn itself: the node\'s later steps go in a turn of their own, and nothing is written outside a turn', { skip }, async t => {
  const { hub, n10 } = await cluster(t)
  const session = await ensureMirrorSession(hub.rt, hub.rt.botOf('joined:node010:e10'))
  const readsFrom = []
  session.readEvents = async (from, to) => {
    readsFrom.push([from, to])
    return session.log.slice(from, to)
  }
  const ref = { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }
  const post = (seq, type, data) => n10.network.post('team/conv', { bot: ref, sid: 'e10', seq, type, data })
  post(1, 'turn/start', { turn: 1 })
  post(2, 'step/start', { turn: 1, step: 1 })
  post(3, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'k1', name: 'bash', arguments: '{}' }] }, stream: [] })
  post(4, 'tool/call', { turn: 1, step: 1, callId: 'k1', name: 'bash', arguments: '{}' })
  await until(() => (pageOf(hub, 'joined:node010:e10')?.log ?? []).some(e => e.type === 'tool/call'), 'the first steps are on the page')
  const page = pageOf(hub, 'joined:node010:e10')
  // DSH loads the page again and closes what it finds open, as it does after a restart. It writes through the Session's
  // own append: the page refuses any other writer than the copy.
  const held = Object.getOwnPropertySymbols(page).find(symbol => String(symbol).includes('replica page'))
  const dsh = (type, data, options) => page[held].call(page, type, data, options)
  dsh('tool/result', { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'k1' }, toolCallId: 'k1', content: [{ type: 'text', text: 'The tool call was interrupted after it was recorded, but no result.' }], isError: true, id: 'interrupted-k1' } }, { surfaceOp: 'append' })
  dsh('step/end', { turn: 1, step: 1 })
  dsh('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  const before = page.log.length
  // The node goes on: the result the page lost, the step's end, then a new step, and the turn's end.
  post(5, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'k1' }, toolCallId: 'k1', content: [{ type: 'text', text: 'late result' }], isError: false } })
  post(6, 'step/end', { turn: 1, step: 1 })
  post(7, 'step/start', { turn: 1, step: 2 })
  post(8, 'assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'all done' }] }, stream: [] })
  post(9, 'step/end', { turn: 1, step: 2 })
  post(10, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await until(() => page.log.length > before && page.log.at(-1).type === 'turn/end' && page.log.at(-1).data.reason.kind === 'completed', 'the node\'s turn is closed on the page')
  // Replay the page the way DSH's loader does: every turn/step event inside an open turn (and step) of its own number.
  let turn
  let step
  let lastStep = 0
  let lastTurn = 0
  for (const event of page.log) {
    const d = event.data ?? {}
    if (event.type === 'turn/start') { assert.equal(turn, undefined, `turn/start ${d.turn} while turn ${turn} is open`); assert.equal(d.turn, lastTurn + 1, 'turns count up'); turn = d.turn; lastTurn = d.turn; step = undefined; lastStep = 0; continue }
    if (event.type === 'turn/end') { assert.equal(d.turn, turn, `turn/end ${d.turn} outside turn ${turn}`); turn = undefined; step = undefined; continue }
    if (event.type === 'step/start') { assert.notEqual(turn, undefined, 'step/start outside a turn'); assert.equal(d.turn, turn); assert.equal(step, undefined, 'a step is open'); assert.equal(d.step, lastStep + 1, 'steps count up from 1'); step = d.step; lastStep = d.step; continue }
    if (event.type === 'step/end') { assert.equal([d.turn, d.step].join(), [turn, step].join(), `step/end ${d.turn}/${d.step} outside the open step ${turn}/${step}`); step = undefined; continue }
    if (['assistant/message', 'tool/call', 'tool/result'].includes(event.type) && d.turn !== undefined) assert.equal(turn, d.turn, `${event.type} of turn ${d.turn} outside it (open: ${turn})`)
  }
  assert.equal(turn, undefined, 'no turn is left open')
  assert.equal(page.log.filter(e => e.type === 'turn/start').length, 2, 'the rest of the node turn has a turn of its own')
  assert.equal(JSON.stringify(page.log).includes('late result'), false, 'what belonged to the step the page had closed is not written again')
  assert.deepEqual(readsFrom, [[4, before]], 'only the DSH-written closers are read after the cache is initialized')
  assert.equal(JSON.stringify(page.log).includes('all done'), true)
})

test('W3-E2E-13 depth: work that passed through too many hands is not taken, and one at the limit cannot be handed on further', { skip }, async t => {
  const { n10, n11 } = await cluster(t)
  const refs = n => ['a', 'b', 'c', 'd', 'e'].slice(0, n).map(id => ({ id: `x-${id}`, nodeId: 'hub' }))
  // Five Bots above already: refused on node010, never started.
  n11.network.post('work/handoff', { id: 'deep-1', from: { id: 'joined:node011:e11', name: 'Exec11', nodeId: 'node011' }, to: { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }, part: 'x', text: 'deep work', chain: refs(5) }, { to: 'node010' })
  await settle()
  await settle()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(n10.w.rt.state.works?.['deep-1'], undefined)
  assert.equal(delivered(n10.w).some(d => textOf(d.message).endsWith('deep work')), false)
  // Four above (the limit): taken, but Exec10 may not hand it on again.
  n11.network.post('work/handoff', { id: 'deep-2', from: { id: 'joined:node011:e11', name: 'Exec11', nodeId: 'node011' }, to: { id: 'joined:node010:e10', name: 'Exec10', nodeId: 'node010' }, part: 'x', text: 'at the limit', chain: [...refs(3), { id: 'joined:node011:e11', nodeId: 'node011' }] }, { to: 'node010' })
  await until(() => delivered(n10.w).some(d => d.sessionId === 'e10' && textOf(d.message).endsWith('at the limit')), 'taken on node010')

  runTurn(n10.w, 'e10', delivered(n10.w).find(d => textOf(d.message).endsWith('at the limit')).message)
  assert.match(String(await messageBot(n10.w.rt, 'e10', 'Chief', 'one more hand')), /^Not sent: this work has already passed through 4 Bots/)
})

for (const deferLast of [false, true]) test(`concurrent interjections share a busy Main and route separate answers (defer last: ${deferLast})`, { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const receiver = n10.w
  const busy = userTurn(receiver, 'e10', 'keep working on my own edit')
  const a = userTurn(hub, 'chief', 'request A')
  const b = userTurn(n11.w, 'e11', 'request B')
  const start = performance.now()
  await Promise.all([
    messageBot(hub.rt, 'chief', 'Exec10', 'check alpha', 'a1', 'interject'),
    messageBot(n11.w.rt, 'e11', 'Exec10', 'check beta', 'b1', 'interject'),
  ])
  a.end('asked A')
  b.end('asked B')
  await until(() => receiver.steers.length === 2, 'two requests reach the active step')
  const ids = new Map()
  for (const { sessionId, message } of receiver.steers) {
    assert.equal(sessionId, 'e10')
    assert.ok(textOf(message).includes(message.source.exchangeId))
    ids.set(message.source.senderName, message.source.exchangeId)
    busy.take(message)
  }
  assert.equal(ids.size, 2)
  const admitted = performance.now()
  const reply = (to, id, message) => receiver.rt.teamTools.find(tool => tool.name === 'message_bot')
    .execute({ to, message, reply_to_exchange: id }, { agent: { id: 'e10' }, callId: 'reply', signal: new AbortController().signal })
  assert.match(await reply('Chief', ids.get('Exec11'), 'wrong destination'), /not active/i)
  assert.match(await reply('Exec11', ids.get('Exec11'), 'beta-only'), /replied/i)
  assert.match(await reply('Exec11', ids.get('Exec11'), 'duplicate'), /not active/i)
  if (!deferLast) assert.match(await reply('Chief', ids.get('Chief'), 'alpha-only'), /replied/i)
  await until(() => delivered(n11.w).some(d => textOf(d.message).includes('beta-only')), 'beta before turn end')
  if (!deferLast) await until(() => delivered(hub).some(d => textOf(d.message).includes('alpha-only')), 'alpha before turn end')
  busy.end('private unrelated response')
  if (deferLast) {
    await until(() => receiver.followups.length === 1, 'only the unanswered request gets its own turn')
    const job = receiver.followups[0]
    assert.equal(job.message.source.exchangeId, ids.get('Chief'))
    runTurn(receiver, job.sessionId, job.message, 'alpha-only')
    await until(() => delivered(hub).some(d => textOf(d.message).includes('alpha-only')), 'deferred alpha')
  }
  await settle()
  assert.equal(receiver.followups.length, deferLast ? 1 : 0)
  for (const [w, expected, wrong] of [[hub, 'alpha-only', 'beta-only'], [n11.w, 'beta-only', 'alpha-only']]) {
    const texts = delivered(w).map(d => textOf(d.message))
    assert.equal(texts.filter(text => text.includes(expected)).length, 1)
    assert.equal(texts.some(text => [wrong, 'duplicate', 'private unrelated response', 'wrong destination'].some(word => text.includes(word))), false)
  }
  t.diagnostic(`admitMs=${Math.round(admitted - start)} completeMs=${Math.round(performance.now() - start)}`)
})

test('W3 multi-source interjections cross the hub both ways and keep each reply in its sender chat', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const turnsOpen = [userTurn(hub, 'chief', 'keep reviewing'), userTurn(n10.w, 'e10', 'keep coding'), userTurn(n11.w, 'e11', 'keep researching')]
  await Promise.all([
    messageBot(n10.w.rt, 'e10', 'Chief', 'urgent from e10', 'multi-e10', 'interject'),
    messageBot(n11.w.rt, 'e11', 'Chief', 'urgent from e11', 'multi-e11', 'interject'),
    messageBot(hub.rt, 'chief', 'Exec10', 'urgent from chief', 'multi-chief', 'interject'),
  ])
  await until(()=>hub.steers.filter(d=>d.sessionId==='chief').length===2 && n10.w.steers.filter(d=>d.sessionId==='e10').length===1,'all cross-node interjections entered active Main turns')
  const requests=new Map()
  for(const [world,sessionId,running] of [[hub,'chief',turnsOpen[0]],[n10.w,'e10',turnsOpen[1]]]) {
    for(const item of world.steers.filter(d=>d.sessionId===sessionId)) {
      const id=item.message.source.exchangeId
      assert.equal(item.message.source.interject,true)
      requests.set(id,{to:item.message.source.senderName,receiver:world,sessionId,entry:item})
      running.take(item.message)
    }
  }
  assert.equal(requests.size,3)
  const requestFor=name=>{const found=[...requests.entries()].find(([,request])=>request.to===name);assert.ok(found,`request from ${name}`);return found[0]}
  const fromE10=requestFor('Exec10'),fromE11=requestFor('Exec11'),fromChief=requestFor('Chief')
  const reply=(to,id,text)=>(to.rt??to).teamTools.find(tool=>tool.name==='message_bot').execute({to:requests.get(id).to,reply_to_exchange:id,message:text},{agent:{id:to===hub?'chief':'e10'},callId:'multi-reply',signal:new AbortController().signal})
  assert.match(await reply(hub,fromE11,'reply-e11'),/Replied to/)
  assert.match(await reply(n10.w.rt,fromChief,'reply-chief'),/Replied to/)
  assert.match(await reply(hub,fromE10,'reply-e10'),/Replied to/)
  assert.match(await reply(hub,fromE10,'duplicate'),/not active/i)
  // Finish the receiver turns with unrelated private text; only each addressed result may return.
  const chiefBusy=turnsOpen[0],e10Busy=turnsOpen[1],e11Busy=turnsOpen[2]
  chiefBusy.end('private chief continuation');e10Busy.end('private e10 continuation');e11Busy.end('private e11 continuation')
  await until(()=>delivered(n10.w).some(d=>textOf(d.message).includes('reply-e10')) && delivered(n11.w).some(d=>textOf(d.message).includes('reply-e11')) && delivered(hub).some(d=>textOf(d.message).includes('reply-chief')),'all three addressed replies returned')
  const checks=[[n10.w,'reply-e10','reply-e11','reply-chief'],[n11.w,'reply-e11','reply-e10','reply-chief'],[hub,'reply-chief','reply-e10','reply-e11']]
  for(const [world,own,otherA,otherB] of checks){const texts=delivered(world).map(d=>textOf(d.message));assert.equal(texts.filter(x=>x.includes(own)).length,1);assert.equal(texts.some(x=>x.includes(otherA)||x.includes(otherB)||x.includes('private ')||x.includes('duplicate')),false)}
  await settle()
})


test('W3 three Bot endpoints exchange simultaneous message streams across Hub and both nodes without crossing replies', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const { botOfRef, postFrame, refOf } = await import('../src/host/bot-link.js')
  const hubNet = hub.ctx.get('remote-agent:bot-network')
  const endpoints = [
    { id: 'hub', world: hub, network: hubNet, botId: 'chief' },
    { id: 'node010', world: n10.w, network: n10.network, botId: 'e10' },
    { id: 'node011', world: n11.w, network: n11.network, botId: 'e11' },
  ]
  const requests = new Set(), replies = new Set(), failures = []
  const paths = [[0, 1], [0, 2], [1, 0], [2, 0], [1, 2], [2, 1]]
  const batch = 8
  let start
  const dispose = []
  for (const endpoint of endpoints) {
    for (const [i] of paths.entries()) {
      const type = `test/bot-burst/${i}`
      dispose.push(endpoint.network.onReliable(type, message => {
        const data = message.data
        const sender = botOfRef(endpoint.world.rt, data.from)
        const target = botOfRef(endpoint.world.rt, data.to)
        if (message.from !== data.from.nodeId || data.to.nodeId !== endpoint.id || !sender || !target
          || JSON.stringify(refOf(endpoint.world.rt, target)) !== JSON.stringify(data.to)) {
          failures.push(`bad request route ${data.id}`)
          return
        }
        if (requests.has(data.id)) { failures.push(`duplicate request ${data.id}`); return }
        requests.add(data.id)
        postFrame(endpoint.world.rt, message.from, `${type}/reply`, {
          id: data.id, from: data.to, to: data.from, text: `reply:${data.id}`,
        })
      }))
      dispose.push(endpoint.network.onReliable(`${type}/reply`, message => {
        const data = message.data
        const sender = botOfRef(endpoint.world.rt, data.from)
        const target = botOfRef(endpoint.world.rt, data.to)
        if (message.from !== data.from.nodeId || data.to.nodeId !== endpoint.id || !sender || !target
          || JSON.stringify(refOf(endpoint.world.rt, target)) !== JSON.stringify(data.to)
          || data.text !== `reply:${data.id}`) {
          failures.push(`misrouted reply ${data.id}`)
          return
        }
        if (replies.has(data.id)) { failures.push(`duplicate reply ${data.id}`); return }
        replies.add(data.id)
      }))
    }
  }
  t.after(() => { for (const off of dispose.reverse()) off?.() })
  const refs = endpoints.map(endpoint => refOf(endpoint.world.rt, endpoint.world.rt.botOf(endpoint.botId)))
  const messages = paths.flatMap(([from, to], path) => Array.from({ length: batch }, (_, seq) => ({
    id: `burst-${path}-${seq}`, path, seq, from: refs[from], to: refs[to], text: `message-${path}-${seq}`,
  })))
  assert.equal(messages.length, 48)
  const pending = () => hubNet.reliablePending().length + n10.network.reliablePending().length + n11.network.reliablePending().length
  start = performance.now()
  for (const message of messages) {
    const endpoint = endpoints.find(entry => entry.id === message.from.nodeId)
    if (!postFrame(endpoint.world.rt, message.to.nodeId, `test/bot-burst/${message.path}`, message)) failures.push(`send rejected ${message.id}`)
  }
  await until(() => requests.size === messages.length && replies.size === messages.length && pending() === 0, 'all parallel Bot messages and replies')
  const elapsed = performance.now() - start
  assert.deepEqual([...requests].sort(), messages.map(message => message.id).sort())
  assert.deepEqual([...replies].sort(), messages.map(message => message.id).sort())
  assert.deepEqual(failures, [])
  t.diagnostic(`48 parallel Bot messages across six Hub/node directions: ${Math.round(elapsed)} ms, zero duplicates, zero cross-routed replies`)
})


test('W3 twenty-four concurrent interjections stay in one active session and return independent answers', { skip }, async t => {
  const { hub, n10, n11 } = await cluster(t)
  const receiver = n10.w
  const busy = userTurn(receiver, 'e10', 'private foreground work')
  const a = userTurn(hub, 'chief', 'request twelve checks')
  const b = userTurn(n11.w, 'e11', 'request twelve other checks')
  const requests = Array.from({ length: 24 }, (_, i) => ({ i, world: i % 2 ? n11.w : hub, bot: i % 2 ? 'e11' : 'chief', name: i % 2 ? 'Exec11' : 'Chief' }))
  const started = performance.now()
  await Promise.all(requests.map(({ i, world, bot }) => messageBot(world.rt, bot, 'Exec10', `fan-in question ${i}`, `fan-in-${i}`, 'interject')))
  a.end('requested twelve checks')
  b.end('requested twelve other checks')
  await until(() => receiver.steers.length === requests.length, 'all twenty-four messages entered the same active session', 10000)
  const admitted = performance.now()
  const ids = new Set()
  for (const item of receiver.steers) {
    assert.equal(item.sessionId, 'e10')
    assert.equal(item.message.source.interject, true)
    assert.equal(ids.has(item.message.source.exchangeId), false)
    ids.add(item.message.source.exchangeId)
    busy.take(item.message)
  }
  const tool = receiver.rt.teamTools.find(tool => tool.name === 'message_bot')
  const answers = receiver.steers.slice().reverse().map(({ message }, i) => ({
    to: message.source.senderName, message: `isolated-answer-${i}-end`, reply_to_exchange: message.source.exchangeId,
  }))
  for (const args of answers) assert.match(await tool.execute(args, { agent: { id: 'e10' }, callId: args.reply_to_exchange, signal: new AbortController().signal }), /replied/i)
  await until(() => [[hub, 'Chief'], [n11.w, 'Exec11']].every(([world, name]) => answers.filter(answer => answer.to === name).every(answer => delivered(world).some(item => textOf(item.message).includes(answer.message)))), 'each source received all twelve addressed answers', 10000)
  const duplicate = answers[0]
  assert.match(await tool.execute(duplicate, { agent: { id: 'e10' }, callId: 'duplicate', signal: new AbortController().signal }), /not active/i)
  busy.end('private foreground continuation')
  await settle()
  assert.equal(receiver.followups.length, 0)
  for (const [world, name] of [[hub, 'Chief'], [n11.w, 'Exec11']]) {
    const texts = delivered(world).map(item => textOf(item.message))
    for (const answer of answers) assert.equal(texts.filter(text => text.includes(answer.message)).length, answer.to === name ? 1 : 0)
    assert.equal(texts.some(text => text.includes('private foreground')), false)
  }
  t.diagnostic(`24 same-session interjections admitted in ${Math.round(admitted - started)} ms and independently answered in ${Math.round(performance.now() - started)} ms`)
})
