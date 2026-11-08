import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPlan, normalizeConfig, renderRun, renderValidation } from '../index.js'

test('configuration defaults apply and bad values are rejected', () => {
  const config = normalizeConfig({})
  assert.equal(config.toolName, 'orchestra')
  assert.equal(config.subagentProvider, 'spawn')
  assert.equal(config.approvals, 'ask')
  assert.throws(() => normalizeConfig({ maxConcurrency: 0 }), /maxConcurrency/)
  assert.throws(() => normalizeConfig({ approvals: 'never' }), /approvals/)
  assert.throws(() => normalizeConfig({ toolName: 'bad name' }), /toolName/)
})

test('run and validation renderers stay human readable', () => {
  const run = renderRun({
    pipeline: 'demo',
    status: 'Failed',
    durationMs: 1234,
    agentsStarted: 2,
    error: 'stage broken failed',
    stages: [
      { name: 'plan', kind: 'agent', status: 'Succeeded', agents: ['alpha'], durationMs: 100 },
      { name: 'broken', kind: 'agent', status: 'Failed', agents: ['beta'], error: 'boom' },
      { name: 'skip', kind: 'agent', status: 'Skipped', reason: 'condition false' },
    ],
    compensation: [{ forStage: 'plan', action: 'rollback', status: 'Succeeded' }],
    state: { plan: { ok: true } },
    stateBytes: 20,
    stateTruncated: false,
  })
  assert.match(run, /orchestra "demo" · Failed/)
  assert.match(run, /✓ plan/)
  assert.match(run, /✗ broken/)
  assert.match(run, /– skip.*condition false/)
  assert.match(run, /rollback/)
  assert.match(run, /"plan"/)

  const validation = renderValidation({
    pipeline: 'demo',
    status: 'Valid',
    errors: [],
    warnings: ['one warning'],
    plan: { agents: 2, maxConcurrentAgents: 4, waves: [[{ name: 'plan', kind: 'agent' }], [{ name: 'test', kind: 'fanout' }]], bodyStages: [] },
  })
  assert.match(validation, /valid \(1 warning\)/)
  assert.match(validation, /wave 1: plan/)
  assert.match(validation, /wave 2: test \[fanout\]/)
})

test('dry-run plan reports waves, kinds, and body stages', async () => {
  const { prepare } = await import('./helpers.js')
  const { validation } = await prepare(`apiVersion: orchestra.io/v1
kind: Pipeline
metadata: {name: plan-demo, namespace: local}
spec:
  agents: {alpha: {role: developer}}
  pipeline:
    stages:
      - {name: one, agent: alpha}
      - {name: two, agents: [alpha], dependsOn: [one]}
`)
  const plan = buildPlan(validation, normalizeConfig({}))
  assert.equal(plan.agents, 1)
  assert.deepEqual(plan.waves, [[{ name: 'one', kind: 'agent' }], [{ name: 'two', kind: 'fanout' }]])
  assert.deepEqual(plan.stages.map((stage) => stage.output), ['$.one', '$.two'])
})
