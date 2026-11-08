import assert from 'node:assert/strict'
import test from 'node:test'
import { judgeApproval } from '../src/judge.js'
import { fakeContext, fakeSubagents } from './helpers.js'

const base = {
  config: { judgeProvider: 'fork', judgeTimeoutMs: 5000 },
  caller: { id: 'root', sessionId: 's1' },
  cwd: '/tmp',
  pipeline: 'demo',
  stage: 'deploy',
  message: 'Ship the build to production?',
  context: '{"test":"pass"}',
  params: { env: 'prod' },
}

test('the main-conversation judge can approve a gate', async () => {
  let prompt
  const subagents = fakeSubagents(({ label, prompt: text }) => {
    prompt = text
    assert.match(label, /orchestra-judge\/demo\/deploy/)
    return { structured: { decision: 'approve', reason: 'the user approved deploying earlier' } }
  })
  const decision = await judgeApproval({ ...base, ctx: fakeContext(subagents) })
  assert.equal(decision.decision, 'approve')
  assert.equal(decision.provider, 'fork')
  assert.match(decision.reason, /approved deploying/)
  assert.match(prompt, /Ship the build to production\?/)
  assert.match(prompt, /Never guess/)
  assert.match(prompt, /"env": "prod"/)
})

test('an undecided judge leaves the gate for the human', async () => {
  const subagents = fakeSubagents(() => ({ structured: { decision: 'undecided', reason: 'no explicit authorization' } }))
  const decision = await judgeApproval({ ...base, ctx: fakeContext(subagents) })
  assert.equal(decision.decision, 'undecided')
  assert.equal(decision.reason, 'no explicit authorization')
})

test('judge failures degrade to undecided and fall back to another provider', async () => {
  const failing = fakeSubagents(() => {
    throw new Error('model exploded')
  })
  const decision = await judgeApproval({ ...base, ctx: fakeContext(failing) })
  assert.equal(decision.decision, 'undecided')
  assert.match(decision.reason, /judge failed: .*model exploded/)

  const providers = []
  const subagents = {
    getProvider: (name) => {
      providers.push(name)
      return name === 'spawn' ? { capabilities: { outputSchema: true } } : undefined
    },
    async startActivation() {
      throw new Error('should not start')
    },
  }
  const ctx = { subagents, logger: { warn() {} }, get: () => undefined }
  const fallback = await judgeApproval({ ...base, ctx, config: { judgeProvider: 'fork', judgeTimeoutMs: 5000 } })
  assert.equal(fallback.decision, 'undecided')
  assert.deepEqual(providers.slice(0, 2), ['fork', 'spawn'])
})
