/**
 * Main-conversation approval judgment.
 *
 * Before a gate reaches the human, a fresh child agent decides it from the
 * main conversation: `fork` inherits the root Session's completed turns, so the
 * judgment is the main agent's own context, not a guess. The child is expected
 * to answer `undecided` unless authorization is explicit; that is the signal to
 * queue the question for the human.
 *
 * Only completed turns are inherited (DSH fork semantics). The in-flight turn
 * that started the pipeline is not part of the fork, which is exactly why an
 * `undecided` result falls through to the human instead of being invented.
 * @module dsh-orchestra/judge
 */

import { runChild } from './child.js'
import { boundJson } from './prompt.js'
import { rootAgentOf } from './questions.js'

/** Object-rooted contract for the judge's structured answer. */
export const JUDGE_SCHEMA = {
  type: 'object',
  required: ['decision'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'reject', 'undecided'] },
    reason: { type: 'string' },
  },
}

/**
 * Ask the main conversation to decide an approval gate.
 * @param {object} options
 * @param {any} options.ctx Host context with `subagents`
 * @param {Record<string, any>} options.config plugin configuration
 * @param {any} options.caller Agent running the tool call
 * @param {string} options.cwd
 * @param {string} options.pipeline
 * @param {string} options.stage
 * @param {string} options.message
 * @param {string} [options.context]
 * @param {Record<string, any>} [options.params]
 * @param {AbortSignal} [options.signal]
 * @param {any} [options.logger]
 * @returns {Promise<{decision: 'approve'|'reject'|'undecided', reason: string, provider?: string, childId?: string}>}
 */
export async function judgeApproval(options) {
  const { ctx, config, caller, cwd, pipeline, stage, message, context, params, signal, logger } = options
  const root = rootAgentOf(ctx, caller) ?? caller
  const provider = pickProvider(ctx, config.judgeProvider)
  if (provider === undefined) {
    return { decision: 'undecided', reason: 'no subagent provider is available for judging' }
  }

  const facts = [
    'You are the decision proxy for the main conversation of this DSH session. A pipeline approval gate is waiting for a decision.',
    '',
    'Decide ONLY from the conversation you inherited plus the facts below. Do not invent authorization.',
    '- approve: the user explicitly authorized this exact action, or an action that necessarily includes it.',
    '- reject: the user forbade it, asked to stop, or the action clearly conflicts with their instructions.',
    '- undecided: anything else. Never guess.',
    '',
    `Pipeline: ${pipeline}`,
    `Stage: ${stage}`,
    `Gate message: ${message}`,
    params === undefined || Object.keys(params).length === 0 ? undefined : `Pipeline parameters (JSON):\n${boundJson(params, 3000)}`,
    context === undefined ? undefined : `Gate context:\n${boundJson(context, 3000)}`,
    '',
    'Reply with the structured result {"decision": "approve" | "reject" | "undecided", "reason": "<one sentence>"}.',
  ]
    .filter((line) => line !== undefined)
    .join('\n')

  try {
    const result = await runChild({
      subagents: ctx.subagents,
      provider,
      cwd,
      parent: root,
      logger,
      request: {
        label: `orchestra-judge/${pipeline}/${stage}`,
        prompt: facts,
        agentName: 'approval-judge',
        agent: {},
        schema: JUDGE_SCHEMA,
        schemaPolicy: 'warn',
        signal,
        timeoutMs: config.judgeTimeoutMs,
      },
    })
    const parsed = parseDecision(result.value)
    return { ...parsed, provider, childId: result.childId }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger?.warn?.(`orchestra: approval judge failed for ${stage}: ${reason}`)
    return { decision: 'undecided', reason: `judge failed: ${reason}`, provider }
  }
}

/**
 * Prefer the configured provider, then the other conversation-aware backend.
 * @param {any} ctx
 * @param {string} preferred
 */
function pickProvider(ctx, preferred) {
  const candidates = [preferred, preferred === 'fork' ? 'spawn' : 'fork'].filter(
    (name, index, list) => typeof name === 'string' && name !== '' && list.indexOf(name) === index,
  )
  for (const name of candidates) {
    try {
      if (ctx.subagents.getProvider?.(name) !== undefined) return name
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

/** @param {unknown} value */
function parseDecision(value) {
  if (value !== null && typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value)
    const decision = normalize(record.decision)
    if (decision !== undefined) return { decision, reason: typeof record.reason === 'string' ? record.reason : '' }
  }
  if (typeof value === 'string') {
    const decision = normalize(value)
    if (decision !== undefined) return { decision, reason: value.slice(0, 200) }
  }
  return { decision: 'undecided', reason: 'the judge returned no recognizable decision' }
}

/** @param {unknown} value @returns {'approve'|'reject'|'undecided'|undefined} */
function normalize(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  if (text.startsWith('approve') || text === 'yes' || text === 'allow') return 'approve'
  if (text.startsWith('reject') || text === 'no' || text === 'deny') return 'reject'
  if (text.startsWith('undecided')) return 'undecided'
  return undefined
}
