import assert from 'node:assert/strict'
import test from 'node:test'
import { QuestionQueue, rootAgentOf } from '../src/questions.js'

/** @param {(request: any) => any} asker */
function contextWith(asker) {
  const calls = []
  const userQuestions = {
    async askTimed(request, callId, timeoutMs) {
      calls.push({ request, callId, timeoutMs })
      return asker(request, callId, timeoutMs)
    },
  }
  return {
    calls,
    logger: { info() {}, warn() {} },
    get: (name) => (name === 'userQuestions' ? userQuestions : undefined),
  }
}

/** @param {string} id */
function fakeAgent(id, sessionId = 's1') {
  const messages = []
  return {
    id,
    sessionId,
    messages,
    followup(message) {
      messages.push(message)
    },
  }
}

test('questions are asked one at a time and answered in order', async () => {
  const order = []
  const ctx = contextWith(async (request) => {
    order.push(request.questions[0].header)
    await new Promise((resolve) => setTimeout(resolve, 5))
    return { answers: [{ id: 'orchestra-approval', selected: ['Approve'] }] }
  })
  const queue = new QuestionQueue({ ctx })
  const root = fakeAgent('root')
  const first = queue.ask({ sessionId: 's1', root, caller: root, pipeline: 'p', stage: 'a', message: 'first?', timeoutMs: 1000, onTimeout: 'reject' })
  const second = queue.ask({ sessionId: 's1', root, caller: root, pipeline: 'p', stage: 'b', message: 'second?', timeoutMs: 1000, onTimeout: 'reject' })
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.approved, true)
  assert.equal(two.approved, true)
  assert.equal(ctx.calls.length, 2)
  assert.deepEqual(order, ['Orchestra · a', 'Orchestra · b'])
  assert.equal(queue.list('s1').filter((question) => question.status === 'settled').length, 2)
})

test('a timed-out question applies its onTimeout policy', async () => {
  const ctx = contextWith(async () => ({ pending: true }))
  const queue = new QuestionQueue({ ctx })
  const root = fakeAgent('root')
  const decision = await queue.ask({ sessionId: 's1', root, caller: root, pipeline: 'p', stage: 'gate', message: 'ok?', timeoutMs: 1000, onTimeout: 'approve' })
  assert.equal(decision.approved, true)
  assert.match(decision.decidedBy, /timeout:approve/)
})

test('a delegated caller wakes the main agent and accepts orchestra_questions answers', async () => {
  const ctx = contextWith(async () => {
    const error = new Error('DELEGATED_CALLER')
    throw error
  })
  const queue = new QuestionQueue({ ctx })
  const root = fakeAgent('root')
  const caller = fakeAgent('child')
  const pending = queue.ask({ sessionId: 's1', root, caller, callId: 'call-1', pipeline: 'p', stage: 'gate', message: 'ship it?', timeoutMs: 5000, onTimeout: 'reject' })
  // The wake is a normal follow-up message carrying the question id.
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(root.messages.length, 1)
  const text = root.messages[0].content[0].text
  assert.match(text, /ship it\?/)
  assert.match(text, /orchestra_questions/)
  const id = /"id": "([^"]+)"/.exec(text)?.[1]
  assert.ok(id !== undefined)
  const outcome = queue.answer('s1', id, true, { by: 'main-agent', reason: 'user approved earlier' })
  assert.equal(outcome.accepted, true)
  const decision = await pending
  assert.equal(decision.approved, true)
  assert.equal(decision.decidedBy, 'main-agent')
})

test('queue depth is capped and unknown ids are refused', async () => {
  const ctx = contextWith(async () => ({ pending: true }))
  const queue = new QuestionQueue({ ctx, maxQueued: 2 })
  const root = fakeAgent('root')
  const first = queue.ask({ sessionId: 's1', root, caller: root, pipeline: 'p', stage: 'a', message: 'a?', timeoutMs: 200, onTimeout: 'reject' })
  const second = queue.ask({ sessionId: 's1', root, caller: root, pipeline: 'p', stage: 'b', message: 'b?', timeoutMs: 200, onTimeout: 'reject' })
  await assert.rejects(
    queue.ask({ sessionId: 's1', root, caller: root, pipeline: 'p', stage: 'c', message: 'c?', timeoutMs: 200, onTimeout: 'reject' }),
    /already holds 2 unanswered/,
  )
  const outcome = queue.answer('s1', 'missing', true)
  assert.equal(outcome.accepted, false)
  await Promise.all([first, second])
})

test('rootAgentOf prefers the live registry root', () => {
  const root = fakeAgent('root')
  const child = fakeAgent('child')
  const ctx = {
    get: (name) =>
      name === 'agents'
        ? { roots: () => [root], isOwnedBy: (id, owner) => id === 'child' && owner.id === 'root' }
        : undefined,
  }
  assert.equal(rootAgentOf(ctx, child).id, 'root')
  assert.equal(rootAgentOf(ctx, root).id, 'root')
  assert.equal(rootAgentOf({ get: () => undefined }, child).id, 'child')
})
