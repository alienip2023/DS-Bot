import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CodeModeExecutor } from '../src/host/code-mode.js'

test('code-mode uses the DSH 0.3 host registry without setExecutor', async () => {
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  const agent = { session: { id: 'code-mode-dsh030', header: { cwd: process.cwd() } } }
  const scope = createScope(root, agent)
  agent.ctx = scope.ctx
  root.tools.register(defineTool({
    name: 'read',
    description: 'read',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'ok',
  }))
  let tools
  let executor
  const fiber = agent.ctx.plugin({
    inject: ['tools', 'systemPrompt'],
    apply(ctx) {
      tools = ctx.tools
      executor = new CodeModeExecutor(ctx, { mode: 'hybrid', maxResultChars: 10000 })
      executor.mountRoot()
    },
  })
  await fiber
  try {
    assert.equal(typeof tools.setExecutor, 'undefined')
    assert.equal(executor.modernTools, true)
    assert.equal(typeof tools.setHosts, 'function')
    assert.deepEqual(tools.getAll(agent).map(tool => tool.name), ['read', 'run_code', 'wait_for_script'])
    const result = await tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: 'run-1', name: 'run_code', arguments: JSON.stringify({ code: 'return await tools.read({})' }) }],
      signal: new AbortController().signal,
    })
    assert.match(result.results[0].result.content.map(block => block.text ?? '').join('\n'), /ok/)
  } finally {
    executor?.dispose()
    await fiber.dispose()
    await scope.dispose()
    await root.fiber.dispose()
  }
})
