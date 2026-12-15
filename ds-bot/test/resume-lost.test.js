// fork.126: a resume marked as sent whose message never reached the conversation (DSH refused the write) left its
// work waiting forever. At start it is sent again; one that is in the conversation is not sent twice.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { threadWorld } from './thread-t2-world.js'

const bot = (id, name) => ({ id, sessionId: id, name, role: 'Bot', instructions: '', createdAt: 1 })

async function acceptedLink(t, { events, status = 'ok', acceptResult = true, inputState, returnFiles } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-accepted-link-'))
  const id = 'accepted-link'
  const frames = []
  const network = {
    nodeId: 'node-b',
    post(type, data, options) {
      frames.push({ type, data, rid: options?.rid })
      return acceptResult
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 2, whaleStored: true, mainBotIds: [], revision: 1, rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
    bots: { writer: bot('writer', 'Writer') },
    works: { [id]: {
      to: 'writer', from: 'absent-peer', state: inputState ?? 'open', open: [], results: [], at: Date.now(),
      link: { nodeId: 'hub', foreground: true, returnFiles },
    } },
  }))
  const w = threadWorld({ home, services: { 'remote-agent:bot-network': network } })
  t.after(async () => { await w.ctx.dispose?.(); rmSync(home, { force: true, recursive: true }) })
  w.rt.readSessionEvidence = async sid => sid === 'writer'
    ? { status, persisted: status === 'ok', events: events ?? [] }
    : { status: 'not_found', events: [] }
  await w.rt.load()
  return { ...w, id, frames, results: () => frames.filter(frame => frame.type === 'work/result') }
}

const linkedTurn = (turn, source, text, reason, mid = []) => [
  { type: 'turn/start', data: { turn } },
  { type: 'user/message', data: { source, content: [] } },
  ...mid,
  ...(text === '' ? [] : [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }]),
  { type: 'turn/end', data: { turn, reason: { kind: reason } } },
]

const linkedSource = { kind: 'bot', role: 'request', exchangeId: 'accepted-link', senderSessionId: 'absent-peer' }

test('startup returns a completed linked continuation to the original caller once, even without its peer row', async t => {
  const w = await acceptedLink(t, { events: [
    ...linkedTurn(1, linkedSource, 'incomplete draft', 'interrupted'),
    ...linkedTurn(2, { kind: 'bot', role: 'resume', work: 'accepted-link', exchangeId: 'continuation' }, 'the recovered result', 'completed'),
    ...linkedTurn(3, { kind: 'user' }, 'unrelated status message', 'completed'),
  ] })
  await w.rt.adoptLiveWork()
  await w.rt.reconcileLinkedWorks()
  assert.deepEqual(w.results().map(frame => frame.data), [{ id: w.id, text: 'the recovered result', outcome: 'done' }])
  assert.equal(w.rt.state.works[w.id], undefined)
  assert.equal(w.followups.length, 0)
})

test('startup reports the interrupted linked work without replaying an uncertain tool or returning an unrelated turn', async t => {
  const w = await acceptedLink(t, { acceptResult: false, events: [
    ...linkedTurn(1, linkedSource, 'partial draft', 'interrupted', [
      { type: 'tool/call', data: { callId: 'tool-1', name: 'run' } },
      { type: 'tool/result', data: { message: { toolCallId: 'tool-1' }, error: { code: 'TOOL_OUTCOME_UNKNOWN' } } },
    ]),
    ...linkedTurn(2, { kind: 'user' }, 'generic auto-continue output', 'completed'),
  ] })
  await w.rt.adoptLiveWork()
  await w.rt.reconcileLinkedWorks()
  assert.equal(w.results().length, 1)
  assert.equal(w.results()[0].data.id, w.id)
  assert.equal(w.results()[0].data.outcome, 'failed')
  assert.match(w.results()[0].data.text, /verify.*before retrying/i)
  assert.doesNotMatch(w.results()[0].data.text, /generic auto-continue output|partial draft/)
  assert.equal(w.rt.state.works[w.id].link.pendingResult.rid, w.results()[0].rid)
  assert.equal(w.followups.length, 0)
})

test('startup holds accepted linked work when its history cannot be read', async t => {
  const w = await acceptedLink(t, { status: 'error' })
  await w.rt.adoptLiveWork()
  assert.equal(w.results().length, 0)
  assert.ok(w.rt.state.works[w.id])
  assert.equal(w.followups.length, 0)
})

test('startup returns the authorized artifact for a completed file-only linked work', async t => {
  const w = await acceptedLink(t, { returnFiles: true, events: linkedTurn(1, linkedSource, '', 'completed', [
    { type: 'deliverables/presented', seq: 3, data: { files: [{ path: 'proof.txt' }] } },
  ]) })
  w.rt.mobileEndpoint = async (method, locator) => {
    assert.equal(method, 'file-download')
    assert.deepEqual(locator, { sessionId: 'writer', seq: 3, index: 0 })
    return { bytes: Buffer.from('proof').toString('base64'), name: 'proof.txt', mime: 'text/plain' }
  }
  await w.rt.adoptLiveWork()
  await w.rt.reconcileLinkedWorks()
  assert.equal(w.results().length, 1)
  assert.equal(w.results()[0].data.outcome, 'done')
  assert.equal(w.results()[0].data.artifacts?.[0]?.name, 'proof.txt')
  assert.equal(w.results()[0].data.artifacts?.[0]?.size, 5)
  assert.equal(w.results()[0].data.artifacts?.[0]?.sha256, 'c1cda26362828b69266512052b97cb3729e3b052e4ade47c0a1e3383defe73c7')
})

test('startup never returns an unrelated turn following a cut linked work', async t => {
  const cut = linkedTurn(1, linkedSource, 'interrupted draft', 'aborted')
  cut.at(-1).data.reason.reason = { kind: 'hook', reason: 'ds-bot/steer' }
  const w = await acceptedLink(t, { events: [
    ...cut,
    ...linkedTurn(2, { kind: 'user' }, 'unrelated ordinary chat', 'completed'),
  ] })
  await w.rt.adoptLiveWork()
  assert.equal(w.results().length, 1)
  assert.equal(w.results()[0].data.outcome, 'failed')
  assert.doesNotMatch(w.results()[0].data.text, /unrelated ordinary chat|interrupted draft/)
})

async function world(t, { inSession, marked = true, batch = false, partial = false, remote = false, stopped = false, pendingLink = false, beforeLoad, artifacts }) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-resume-lost-'))
  const open = batch ? ['r1', 'r2'] : ['r1']
  const results = [{ id: 'r1', name: 'Writer', from: 'writer', text: 'the plan', at: 1, resume: true }]
  if (batch && !partial) results.push({ id: 'r2', name: 'Reviewer', text: 'review failed', outcome: 'failed', at: 2, resume: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 2, whaleStored: true, mainBotIds: [], revision: 1, rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
    bots: { chief: bot('chief', 'Chief'), writer: bot('writer', 'Writer') },
    ...(stopped ? { stoppedWorks: { 'cancelled-request': Date.now() } } : {}),
    works: {
      w1: { to: 'chief', origin: 'person', part: 'chief', open, results, ...(artifacts ? { artifacts } : {}), ...(marked ? { resume: open } : {}), at: 1 },
      ...(partial ? { r2: { to: 'writer', from: 'chief', parent: 'w1', open: [], results: [], at: 1, ...(remote ? { remote: { nodeId: 'node-b' } } : {}) } } : {}),
      ...(pendingLink ? { 'linked-request': {
        to: 'writer', from: 'chief', open: [], results: [], at: Date.now(),
        link: { nodeId: 'node-b', foreground: true, pendingRequest: { text: 'Deferred assignment', sessionId: 'writer', when: 'queue' } },
      } } : {}),
    },
  }))
  if (stopped) {
    const args = { fromId: 'chief', toId: 'writer', role: 'request', exchangeId: 'cancelled-request', address: { foreground: true }, requireDurable: true, text: 'Do not execute' }
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { writer: [{ at: Date.now(), args }] } }))
  }
  if (pendingLink) {
    const args = { fromId: 'chief', toId: 'writer', role: 'request', exchangeId: 'linked-request', address: { foreground: true }, requireDurable: true, text: 'Deferred assignment' }
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { writer: [{ at: Date.now(), args }] } }))
  }
  const w = threadWorld({ home })
  t.after(async () => { await w.ctx.dispose?.(); rmSync(home, { force: true, recursive: true }) })
  if (inSession) w.agentOf('chief').session.log.push({ type: 'user/message', seq: 1, data: { content: [], source: { kind: 'bot', role: 'results', work: 'w1', results: inSession } } })
  beforeLoad?.(w)
  await w.rt.load()
  await w.rt.adoptLiveWork()
  if (w.rt.state.works.w1.resume !== undefined && inSession === undefined) {
    for (let i = 0; i < 100 && ![...w.followups, ...w.steers].some(d => d.sessionId === 'chief'); i += 1) await new Promise(r => setTimeout(r, 10))
  }
  return w
}

test('a resume that never reached the conversation is sent again at start, once', async t => {
  const w = await world(t, { inSession: false })
  const sent = [...w.followups, ...w.steers].filter(d => d.sessionId === 'chief')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].message.source.role, 'results')
  assert.match(sent[0].message.content[0].text, /Writer:\nthe plan/)
})

test('a resume that is in the conversation is not sent again', async t => {
  const w = await world(t, { inSession: ['r1'] })
  assert.equal([...w.followups, ...w.steers].some(d => d.sessionId === 'chief'), false)
})

test('startup resumes a batch whose last result was saved before the resume marker', async t => {
  const w = await world(t, { batch: true, marked: false })
  const sent = [...w.followups, ...w.steers].filter(d => d.sessionId === 'chief')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].message.source.results, ['r1', 'r2'])
  assert.match(sent[0].message.content[0].text, /Reviewer:\nreview failed/)
})

test('a recovered chat batch carries the available node file in its single receipt', async t => {
  const file = { nodeId: 'node-b', artifactId: 'a'.repeat(48), sha256: 'b'.repeat(64), mime: 'text/plain', size: 17, name: 'proof.txt' }
  const w = await world(t, { batch: true, marked: true, artifacts: [file] })
  const sent = [...w.followups, ...w.steers].filter(d => d.sessionId === 'chief')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].message.source.workArtifacts, [file])
})

test('a past batch in the same conversation does not hide a lost current resume', async t => {
  const w = await world(t, { batch: true, inSession: ['previous'] })
  const sent = [...w.followups, ...w.steers].filter(d => d.sessionId === 'chief')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].message.source.results, ['r1', 'r2'])
})

test('the matching batch already in the conversation is not resent if its marker was lost', async t => {
  const w = await world(t, { batch: true, marked: false, inSession: ['r1', 'r2'] })
  assert.equal([...w.followups, ...w.steers].some(d => d.sessionId === 'chief'), false)
  assert.deepEqual(w.rt.state.works.w1.resume, ['r1', 'r2'])
})

test('startup does not wake a parent whose batch still has an outstanding result', async t => {
  const w = await world(t, { batch: true, partial: true, remote: true, marked: false })
  assert.equal([...w.followups, ...w.steers].some(d => d.sessionId === 'chief'), false)
  assert.equal(w.rt.state.works.w1.results.length, 1)
  assert.equal(w.rt.state.works.w1.open.length, 2)
})

test('a rejected result steer falls back to the same receipt in the serial queue', async t => {
  const w = await world(t, { batch: true, partial: true, remote: true, marked: false })
  const work = w.rt.state.works.w1
  work.results.push({ id: 'r2', name: 'Reviewer', text: 'review finished', at: 2, resume: true })
  w.rt.busyWithWork = () => true
  w.rt.workTurnSessionOf = () => 'chief'
  const sent = []
  const second = Promise.withResolvers()
  w.rt.deliver = async (args) => {
    sent.push(args)
    if (sent.length === 1) throw Object.assign(new Error('steer was not admitted'), { delivered: false })
    second.resolve()
  }
  assert.equal(w.rt.resumeWork('w1'), true)
  await second.promise
  assert.deepEqual(sent.map(args => args.steer === true), [true, false])
  assert.equal(sent[1].exchangeId, sent[0].exchangeId)
  assert.deepEqual(sent[1].results, ['r1', 'r2'])
  assert.deepEqual(sent[1].address, { foreground: true })
  assert.equal(w.rt.resumeWork('w1'), false)
})

test('an uncertain result steer does not resend a potentially admitted batch', async t => {
  const w = await world(t, { batch: true, partial: true, remote: true, marked: false })
  const work = w.rt.state.works.w1
  work.results.push({ id: 'r2', name: 'Reviewer', text: 'review finished', at: 2, resume: true })
  w.rt.busyWithWork = () => true
  w.rt.workTurnSessionOf = () => 'chief'
  const reported = Promise.withResolvers()
  w.rt.warn = (...args) => {
    if (args[0] === 'ds-bot: work handed back to %s did not reach it: %s') reported.resolve()
  }
  const deliver = t.mock.method(w.rt, 'deliver', async () => {
    if (deliver.mock.callCount() <= 1) throw new Error('session flush outcome unknown')
  })
  assert.equal(w.rt.resumeWork('w1'), true)
  await reported.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(deliver.mock.callCount(), 1)
  assert.deepEqual(work.resume, ['r1', 'r2'])
})

test('an admitted result with an uncertain flush is not retried through the serial queue', async t => {
  const w = await world(t, { batch: true, partial: true, remote: true, marked: false })
  const work = w.rt.state.works.w1
  work.results.push({ id: 'r2', name: 'Reviewer', text: 'review finished', at: 2, resume: true })
  const reported = Promise.withResolvers()
  w.rt.warn = (...args) => {
    if (args[0] === 'ds-bot: work handed back to %s did not reach it: %s') reported.resolve()
  }
  const deliver = t.mock.method(w.rt, 'deliver', async () => {
    if (deliver.mock.callCount() <= 1) throw Object.assign(new Error('session flush failed'), { delivered: true })
  })
  assert.equal(w.rt.resumeWork('w1'), true)
  await reported.promise
  assert.notEqual(deliver.mock.calls[0].arguments[0].steer, true)
  await new Promise(resolve => setTimeout(resolve, 1150))
  assert.equal(deliver.mock.callCount(), 1)
  assert.deepEqual(work.resume, ['r1', 'r2'])
})

test('a remote child is not an orphan just because the hub has no local turn for it', async t => {
  const w = await world(t, { batch: true, partial: true, remote: true, marked: false })
  assert.equal(await w.rt.reconcileLinkedWorks(), 0)
  assert.equal(w.rt.state.works.r2?.remote.nodeId, 'node-b')
  assert.deepEqual(w.rt.state.works.w1.results.map(r => r.id), ['r1'])
  assert.equal(w.rt.state.works.w1.resume, undefined)
})

test('delivery recovery recognises a receipt in either live inbox', async t => {
  const w = await world(t, {})
  const args = { toId: 'writer', role: 'request', exchangeId: 'already-admitted', address: { foreground: true } }
  const agent = w.agentOf('writer')
  for (const queue of ['nextStep', 'nextTurn']) {
    agent.inbox = { [queue]: [{ source: { kind: 'bot', ...args } }] }
    assert.equal(await w.rt.hasRecoverableDelivery('writer', args), true, queue)
  }
  agent.inbox = { nextTurn: [{ source: { kind: 'bot', ...args, role: 'reply' } }] }
  assert.equal(await w.rt.hasRecoverableDelivery('writer', args), false)
})

test('linked admission distinguishes the durable journal from a Harness receipt', async t => {
  const w = await world(t, {})
  const args = { fromId: 'chief', toId: 'writer', role: 'request', exchangeId: 'linked-not-yet-sent', address: { foreground: true }, text: 'assignment', requireDurable: true }
  t.mock.method(w.rt, 'ensureCapabilities', async () => { throw new Error('temporarily unavailable') })
  await assert.rejects(w.rt.deliver(args), /temporarily unavailable/)

  assert.equal(await w.rt.hasRecoverableDelivery('writer', args), true, 'journal remains available for normal recovery')
  assert.equal(await w.rt.hasRecoverableDelivery('writer', args, { requireAdmission: true }), false)
  w.agentOf('writer').inbox = { nextTurn: [{ source: { kind: 'bot', role: 'request', exchangeId: args.exchangeId } }] }
  assert.equal(await w.rt.hasRecoverableDelivery('writer', args, { requireAdmission: true }), true)
})

test('delivery recovery holds when history is unreadable and no receipt is known', async t => {
  const w = await world(t, {})
  w.rt.readSessionEvidence = async () => ({ status: 'error' })
  await assert.rejects(w.rt.hasRecoverableDelivery('writer', { toId: 'writer', role: 'request', exchangeId: 'unknown' }), /could not verify delivery/)
})

test('startup does not wake a durably queued request for stopped work', async t => {
  const pending = ['unrelated', 'cancelled-request'].map(exchangeId => ({
    id: exchangeId, source: { kind: 'bot', role: 'request', exchangeId },
  }))
  const startup = Promise.withResolvers()
  const w = await world(t, {
    stopped: true, batch: true, partial: true, remote: true,
    beforeLoad(w) {
      w.agentOf('writer').inbox = {
        nextStep: [],
        nextTurn: pending,
        remove(id) {
          const at = pending.findIndex(message => message.id === id)
          return at !== -1 && pending.splice(at, 1).length === 1
        },
      }
      const reconcile = w.rt.reconcileTasksAfterRestart
      t.mock.method(w.rt, 'reconcileTasksAfterRestart', (...args) => {
        const result = reconcile(...args)
        startup.resolve(result)
        return result
      })
    },
  })
  assert.equal(w.rt.isStoppedWork('cancelled-request'), true)
  await startup.promise
  assert.deepEqual(pending.map(message => message.id), ['unrelated'])
  assert.ok(w.flushes.includes(w.agentOf('writer').session.id))
  assert.equal([...w.followups, ...w.steers].some(d => d.message.source?.exchangeId === 'cancelled-request'), false)
  assert.equal(await w.rt.hasRecoverableDelivery('writer', { toId: 'writer', role: 'request', exchangeId: 'cancelled-request' }), false)
})

test('startup leaves an unacknowledged handoff to reliable link redelivery', async t => {
  const startup = Promise.withResolvers()
  const w = await world(t, {
    pendingLink: true,
    beforeLoad(w) {
      const reconcile = w.rt.reconcileTasksAfterRestart
      t.mock.method(w.rt, 'reconcileTasksAfterRestart', (...args) => {
        const result = reconcile(...args)
        startup.resolve(result)
        return result
      })
    },
  })
  await startup.promise
  assert.equal([...w.followups, ...w.steers].some(d => d.message.source?.exchangeId === 'linked-request'), false)
  assert.equal(w.rt.state.works['linked-request']?.link?.pendingRequest?.text, 'Deferred assignment')
  assert.equal(w.rt.unreadOf('writer').some(args => args.exchangeId === 'linked-request'), false)
  assert.equal(await w.rt.hasRecoverableDelivery('writer', { toId: 'writer', role: 'request', exchangeId: 'linked-request' }), false)
})
