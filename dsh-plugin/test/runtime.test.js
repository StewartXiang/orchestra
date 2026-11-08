import assert from 'node:assert/strict'
import test from 'node:test'
import { runPipeline } from '../src/runtime.js'
import { baseConfig, fakeContext, fakeSubagents, prepare } from './helpers.js'

const HEADER = `apiVersion: orchestra.io/v1
kind: Pipeline
metadata: {name: demo, namespace: local}
spec:
  agents:
    alpha: {role: developer, capabilities: [code]}
    beta: {role: tester, capabilities: [test]}
  pipeline:
    stages:
`

/**
 * Run a pipeline body (the stages list) with a fake registry.
 * @param {string} stages YAML stages body
 * @param {(request: any) => any} handler
 * @param {{yaml?: string, params?: Record<string, any>, config?: Record<string, any>, signal?: AbortSignal}} [options]
 */
async function run(stages, handler, options = {}) {
  const { validation, schemas } = await prepare(options.yaml ?? HEADER + stages)
  assert.deepEqual(validation.errors, [], `pipeline should validate: ${validation.errors.join('; ')}`)
  const subagents = fakeSubagents(handler)
  const ctx = fakeContext(subagents)
  const controller = new AbortController()
  if (options.signal !== undefined) {
    if (options.signal.aborted) controller.abort(options.signal.reason)
    else options.signal.addEventListener('abort', () => controller.abort(options.signal.reason), { once: true })
  }
  const result = await runPipeline({
    validation,
    schemas,
    params: options.params ?? {},
    config: { ...baseConfig, ...(options.config ?? {}) },
    ctx,
    parent: { id: 'parent' },
    cwd: '/tmp',
    signal: controller.signal,
    callId: 'call-1',
    logger: ctx.logger,
    queue: options.queue,
  })
  return { result, subagents, validation }
}

test('linear pipeline hands JSON between stages and enforces structured output', async () => {
  const { result, subagents } = await run(
    `      - name: plan
        agent: alpha
        input: "$.params.task"
        output: "$.plan"
      - name: build
        agent: beta
        dependsOn: [plan]
        input: "$.plan"
        output: "$.code"
        outputSchema:
          type: object
          properties: {patch: {type: string}}
          required: [patch]
`,
    ({ label, prompt, schema }) => {
      if (label.includes('/plan')) {
        assert.match(prompt, /write the plan/)
        return '{"steps":["a","b"]}'
      }
      assert.equal(schema.type, 'object')
      assert.match(prompt, /"steps"/)
      return { structured: { patch: 'PATCH-OK' } }
    },
    { params: { task: 'write the plan' } },
  )
  assert.equal(result.status, 'Succeeded')
  assert.equal(result.agentsStarted, 2)
  assert.deepEqual(result.state.plan, { steps: ['a', 'b'] })
  assert.deepEqual(result.state.code, { patch: 'PATCH-OK' })
  assert.deepEqual(result.stages.map((stage) => stage.status), ['Succeeded', 'Succeeded'])
  assert.equal(subagents.activations.length, 2)
})

test('condition false skips a stage and requireUpstream cascades the skip', async () => {
  const { result } = await run(
    `      - name: gate
        agent: alpha
        output: "$.gate"
      - name: optional
        agent: alpha
        dependsOn: [gate]
        condition: 'gate.ok == true'
        output: "$.optional"
      - name: downstream
        agent: alpha
        dependsOn: [optional]
        requireUpstream: true
        output: "$.downstream"
`,
    () => '{"ok":false}',
  )
  assert.equal(result.status, 'Succeeded')
  assert.equal(result.stages.find((stage) => stage.name === 'gate').status, 'Succeeded')
  assert.equal(result.stages.find((stage) => stage.name === 'optional').status, 'Skipped')
  assert.equal(result.stages.find((stage) => stage.name === 'downstream').status, 'Skipped')
  assert.equal(result.state.optional, undefined)
  assert.equal(result.state.downstream, undefined)
})

test('fan-out aggregation supports merge and all', async () => {
  const merged = await run(
    `      - name: gather
        agents: [alpha, beta]
        aggregateStrategy: merge
        output: "$.merged"
`,
    ({ prompt }) => (prompt.includes('Agent: alpha') ? '{"a":1}' : '{"b":2}'),
  )
  assert.equal(merged.result.status, 'Succeeded')
  assert.deepEqual(merged.result.state.merged, { a: 1, b: 2 })

  const all = await run(
    `      - name: gather
        agents: [alpha, beta]
        aggregateStrategy: all
        output: "$.all"
`,
    ({ prompt }) => (prompt.includes('Agent: alpha') ? '{"a":1}' : '{"b":2}'),
  )
  assert.deepEqual(all.result.state.all, [{ a: 1 }, { b: 2 }])
})

test('dynamic for_each expands one subagent per item in order', async () => {
  const { result, subagents } = await run(
    `      - name: split
        agent: alpha
        output: "$.split"
      - name: fix-each
        dependsOn: [split]
        dynamic:
          generator: for_each
          input: "$.split.items"
          maxParallel: 2
          aggregateOutput: "$.fixes"
          template:
            name: "fix-{{ item.id }}"
            agent: alpha
`,
    ({ label, prompt }) => {
      if (label.includes('/split')) return '{"items":[{"id":"a"},{"id":"b"}]}'
      assert.match(prompt, /Assigned item/)
      return `fixed ${label.includes('fix-a') ? 'a' : 'b'}`
    },
  )
  assert.equal(result.status, 'Succeeded')
  assert.deepEqual(result.state.fixes, ['fixed a', 'fixed b'])
  const dynamic = result.stages.find((stage) => stage.name === 'fix-each')
  assert.equal(dynamic.kind, 'dynamic')
  assert.deepEqual(dynamic.items.map((item) => item.name), ['fix-a', 'fix-b'])
  assert.equal(subagents.activations.length, 3)
})

test('loop repeats its body until the condition clears', async () => {
  let reviews = 0
  const { result } = await run(
    `      - name: review
        agent: alpha
        output: "$.review"
        outputSchema:
          type: object
          properties: {verdict: {type: string}}
          required: [verdict]
      - name: review-loop
        loop:
          body: [review]
          condition: 'review.verdict != "pass"'
          maxIterations: 3
`,
    () => {
      reviews += 1
      return { structured: { verdict: reviews >= 2 ? 'pass' : 'fail' } }
    },
  )
  assert.equal(result.status, 'Succeeded')
  const loop = result.stages.find((stage) => stage.name === 'review-loop')
  assert.equal(loop.kind, 'loop')
  assert.equal(loop.iterations, 2)
  assert.equal(reviews, 2)
})

test('retry policy retries a failed child', async () => {
  let attempts = 0
  const { result } = await run(
    `      - name: flaky
        agent: alpha
        retry: {maxAttempts: 2, initialInterval: 1ms, maxInterval: 1ms}
        output: "$.flaky"
`,
    () => {
      attempts += 1
      return attempts === 1 ? { stopReason: 'error', text: 'boom' } : 'recovered'
    },
  )
  assert.equal(result.status, 'Succeeded')
  assert.equal(attempts, 2)
  assert.deepEqual(result.stages[0].attempts, 2)
  assert.equal(result.state.flaky, 'recovered')
})

test('approval gates auto-approve when configured', async () => {
  const { result } = await run(
    `      - name: deploy-approval
        approval:
          approvers: ["ou_user"]
          message: "ship it?"
          policy: any
`,
    () => 'unused',
    { config: { approvals: 'auto' } },
  )
  assert.equal(result.status, 'Succeeded')
  assert.equal(result.stages[0].kind, 'approval')
})

test('a failing stage runs configured compensation', async () => {
  const labels = []
  const { result } = await run(
    `      - name: publish
        agent: alpha
        output: "$.publish"
      - name: broken
        agent: beta
        dependsOn: [publish]
        retry: {maxAttempts: 1}
        output: "$.broken"
    compensation:
      strategy: reverse
      actions:
        - {forStage: publish, agent: alpha, action: rollback}
`,
    ({ label }) => {
      labels.push(label)
      if (label.includes('/broken')) return { stopReason: 'error', text: 'nope' }
      return 'publish-ok'
    },
  )
  assert.equal(result.status, 'Failed')
  assert.match(result.error, /error|nope/)
  assert.equal(result.compensation.length, 1)
  assert.equal(result.compensation[0].forStage, 'publish')
  assert.equal(result.compensation[0].status, 'Succeeded')
  assert.ok(labels.some((label) => label.includes('publish:rollback')))
})

test('an already-aborted signal cancels the run without spawning children', async () => {
  const controller = new AbortController()
  controller.abort(new Error('user cancelled'))
  const { result, subagents } = await run(
    `      - name: solo
        agent: alpha
`,
    () => 'never',
    { signal: controller.signal },
  )
  assert.equal(result.status, 'Cancelled')
  assert.equal(subagents.activations.length, 0)
  assert.equal(result.stages[0].status, 'Skipped')
})

test('dynamic agentSelector routes each item to a matching agent', async () => {
  const calls = []
  const yaml = `apiVersion: orchestra.io/v1
kind: Pipeline
metadata: {name: route, namespace: local}
spec:
  agents:
    dev: {role: developer}
    qa: {role: tester}
  pipeline:
    stages:
      - name: split
        agent: dev
        output: "$.split"
      - name: fix-each
        dependsOn: [split]
        dynamic:
          generator: for_each
          input: "$.split.issues"
          maxParallel: 2
          aggregateOutput: "$.fixes"
          template:
            name: "fix-{{ item.id }}"
            agentSelector:
              role: "{{ item.owner }}"
`
  const { result } = await run(
    '',
    ({ label }) => {
      if (label.includes('/split')) return '{"issues":[{"id":"x","owner":"developer"},{"id":"y","owner":"tester"}]}'
      calls.push(label)
      return 'done'
    },
    { yaml },
  )
  assert.equal(result.status, 'Succeeded')
  assert.equal(calls.length, 2)
  const dynamic = result.stages.find((stage) => stage.name === 'fix-each')
  assert.deepEqual(dynamic.items.map((item) => item.agent).sort(), ['dev', 'qa'])
})

test('reviewGate routes issues, retests, and re-reviews until it passes', async () => {
  let reviews = 0
  const calls = []
  const { result } = await run(
    `      - name: review
        reviewGate:
          agent: alpha
          prompt: "Review the build"
          maxIterations: 3
          outputSchema:
            type: object
            properties:
              verdict: {type: string, enum: [pass, fail]}
              issues:
                type: array
                items:
                  type: object
                  properties:
                    id: {type: string}
                    owner: {type: string}
          routing: {developer: alpha}
          retest: [check]
      - name: check
        agent: beta
        output: "$.check"
`,
    ({ label }) => {
      calls.push(label)
      if (label.includes('/review:review')) {
        reviews += 1
        return { structured: reviews === 1 ? { verdict: 'fail', issues: [{ id: 'i1', owner: 'developer' }] } : { verdict: 'pass', issues: [] } }
      }
      if (label.includes('/check')) return 'checks ok'
      return 'fixed i1'
    },
  )
  assert.equal(result.status, 'Succeeded')
  const gate = result.stages.find((stage) => stage.name === 'review')
  assert.equal(gate.kind, 'reviewGate')
  assert.equal(gate.iterations, 2)
  assert.equal(result.state.review.verdict, 'pass')
  assert.equal(reviews, 2)
  assert.ok(calls.some((label) => label.includes('review:fix-i1')))
  assert.ok(calls.some((label) => label.includes('/check')))
})

test('stage schemas are reduced to the structured-output subset', async () => {
  let received
  const { result } = await run(
    `      - name: check
        agent: alpha
        output: "$.check"
        outputSchema:
          type: object
          required: [score, verdict]
          properties:
            score: {type: number, minimum: 0, maximum: 1, description: "confidence"}
            verdict: {type: string, enum: [pass, fail]}
            note: {type: [string, "null"]}
`,
    ({ schema }) => {
      received = schema
      return { structured: { score: 0.9, verdict: 'pass', note: null } }
    },
  )
  assert.equal(result.status, 'Succeeded')
  assert.equal(received.type, 'object')
  assert.equal(received.properties.score.type, 'number')
  assert.equal(received.properties.score.minimum, undefined)
  assert.equal(received.properties.score.maximum, undefined)
  assert.equal(received.properties.verdict.enum[1], 'fail')
  assert.equal(received.properties.note.oneOf.length, 2)
})

test('a value violating the declared schema fails the stage', async () => {
  const { result } = await run(
    `      - name: strict
        agent: alpha
        output: "$.strict"
        retry: {maxAttempts: 1}
        outputSchema:
          type: object
          required: [result]
          properties:
            result: {type: string}
`,
    () => '{"result": 42}',
  )
  assert.equal(result.status, 'Failed')
  assert.match(result.error, /violates its output schema/)
  assert.equal(result.stages[0].status, 'Failed')
})

test('an approval gate is first judged by the main conversation', async () => {
  const { result } = await run(
    `      - name: deploy-gate
        approval:
          approvers: ["ou_user"]
          message: "Deploy to production?"
          onTimeout: reject
`,
    ({ label }) => {
      assert.match(label, /orchestra-judge\/demo\/deploy-gate/)
      return { structured: { decision: 'approve', reason: 'user pre-approved the deploy' } }
    },
    { config: { approvals: 'ask', approvalJudge: 'main' } },
  )
  assert.equal(result.status, 'Succeeded')
  const gate = result.stages.find((stage) => stage.name === 'deploy-gate')
  assert.equal(gate.kind, 'approval')
  assert.match(gate.decidedBy, /^main-agent/)
  assert.match(gate.decisionReason, /pre-approved/)
})

test('an undecided gate is queued for the user instead of blocking other stages', async () => {
  let asked
  const queue = {
    async ask(question) {
      asked = question
      return { approved: true, decidedBy: 'user', reason: 'approved from the queue', id: 'q-1' }
    },
  }
  const { result } = await run(
    `      - name: gate
        approval:
          approvers: ["ou_user"]
          message: "Proceed?"
      - name: independent
        agent: alpha
        output: "$.independent"
`,
    ({ label }) => {
      if (label.includes('orchestra-judge')) return { structured: { decision: 'undecided', reason: 'no authorization found' } }
      return 'done'
    },
    { config: { approvals: 'ask', approvalJudge: 'main' }, queue },
  )
  assert.equal(result.status, 'Succeeded')
  const gate = result.stages.find((stage) => stage.name === 'gate')
  assert.equal(gate.decidedBy, 'user')
  assert.equal(gate.questionId, 'q-1')
  assert.match(asked.message, /Proceed\?/)
  assert.equal(asked.onTimeout, 'reject')
  assert.equal(result.stages.find((stage) => stage.name === 'independent').status, 'Succeeded')
  assert.equal(result.state.independent, 'done')
})

test('a judge rejection fails the gate without asking', async () => {
  let asked = false
  const queue = { async ask() { asked = true; return { approved: true, decidedBy: 'user' } } }
  const { result } = await run(
    `      - name: gate
        approval:
          approvers: ["ou_user"]
          message: "Delete production data?"
`,
    () => ({ structured: { decision: 'reject', reason: 'the user explicitly forbade deletions' } }),
    { config: { approvals: 'ask', approvalJudge: 'main' }, queue },
  )
  assert.equal(result.status, 'Failed')
  assert.match(result.error, /rejected at its approval gate/)
  assert.equal(asked, false)
})

test('a loop body can fan out across several agents', async () => {
  const { result, subagents } = await run(
    `      - name: setup
        agent: alpha
        output: "$.setup"
      - name: review-loop
        dependsOn: [setup]
        loop:
          body: [review]
          condition: 'size(review) < 2'
          maxIterations: 2
      - name: review
        agents: [alpha, beta]
        output: "$.review"
`,
    ({ prompt }) => (prompt.includes('Agent: alpha') ? '{"a":1}' : '{"b":2}'),
  )
  assert.equal(result.status, 'Succeeded')
  const loop = result.stages.find((stage) => stage.name === 'review-loop')
  assert.equal(loop.iterations, 1)
  assert.deepEqual(result.state.review, [{ a: 1 }, { b: 2 }])
  assert.equal(subagents.activations.length, 3)
})

test('a loop that never clears fails at its iteration cap', async () => {
  const { result } = await run(
    `      - name: rework-loop
        loop:
          body: [check]
          condition: 'check.ok == false'
          maxIterations: 2
          onMaxReached: fail
      - name: check
        agent: alpha
        output: "$.check"
`,
    () => '{"ok":false}',
  )
  assert.equal(result.status, 'Failed')
  assert.match(result.error, /maximum of 2 iterations/)
  assert.equal(result.stages.find((stage) => stage.name === 'rework-loop').status, 'Failed')
})
