/**
 * Prompt composition for one stage's subagent.
 *
 * A fresh DSH child has no conversation history, so the prompt must stand
 * alone: who it acts as, which stage it owns, its input data, and the exact
 * return contract. Structured schemas are worth surfacing in the prompt even
 * when the subagent enforces them, because the child also has to decide what
 * to put in the answer.
 * @module dsh-orchestra/prompt
 */

import { render } from './template.js'

/**
 * @typedef {object} StagePromptInput
 * @property {string} pipelineName
 * @property {Record<string, any>} stage
 * @property {string} agentName
 * @property {Record<string, any> | undefined} agent
 * @property {unknown} input
 * @property {Record<string, any>} params
 * @property {unknown} [item]
 * @property {number} [index]
 * @property {number} [total]
 * @property {number} [maxInputChars]
 */

/**
 * Build the task prompt sent to one child subagent.
 * @param {StagePromptInput} options
 * @returns {string}
 */
export function buildStagePrompt(options) {
  const { pipelineName, stage, agentName, agent, input, params, item, index, total, maxInputChars = 12000 } = options
  const role = agent?.role ?? 'developer'
  const capabilities = agent?.capabilities ?? []
  const tools = agent?.tools ?? []
  const sections = []

  if (typeof agent?.systemPrompt === 'string' && agent.systemPrompt.trim() !== '') {
    sections.push(agent.systemPrompt.trim())
  }

  sections.push(
    [
      'You are one agent in a declared multi-agent pipeline (Agent Orchestra running inside DeepSeek Harness).',
      `Pipeline: ${pipelineName}`,
      `Stage: ${stage.name}${total === undefined ? '' : ` (${(index ?? 0) + 1}/${total})`}`,
      `Agent: ${agentName}`,
      `Role: ${role}`,
      capabilities.length > 0 ? `Focus areas: ${capabilities.join(', ')}` : undefined,
      tools.length > 0 ? `Preferred tools: ${tools.join(', ')}` : undefined,
    ]
      .filter(Boolean)
      .join('\n'),
  )

  if (typeof stage.prompt === 'string' && stage.prompt.trim() !== '') {
    sections.push(
      render(stage.prompt, {
        input,
        stage: stage.name,
        params,
        role,
        agent: agentName,
        tools: tools.join(', '),
        item,
        index,
      }),
    )
  } else {
    sections.push('Complete this stage and return its result.')
  }

  if (item !== undefined) {
    sections.push(`Assigned item #${(index ?? 0) + 1} of a dynamic for_each expansion:\n${boundJson(item, Math.min(maxInputChars, 6000))}`)
  } else if (input !== undefined) {
    sections.push(`Stage input (JSON):\n${boundJson(input, maxInputChars)}`)
  } else {
    sections.push('This stage has no input data.')
  }

  if (Object.keys(params ?? {}).length > 0) {
    sections.push(`Run parameters (JSON):\n${boundJson(params, Math.min(maxInputChars, 4000))}`)
  }

  const schema = stage.outputSchema
  if (schema !== undefined) {
    sections.push(
      [
        'Return contract:',
        '- Submit the final result through the structured-output mechanism this session provides (a result tool), not as prose.',
        '- It must satisfy this JSON Schema:',
        boundJson(schema, 6000),
      ].join('\n'),
    )
  } else {
    sections.push(
      [
        'Return contract:',
        '- Your final message is this stage\'s entire output.',
        '- If the result is structured data, end with exactly one JSON object (or array) and no surrounding prose; it will be parsed and stored for downstream stages.',
        '- Do not print pipeline state or attempt to write other stages\' outputs.',
      ].join('\n'),
    )
  }

  return sections.join('\n\n')
}

/**
 * Build the prompt for an approval stage (used for the run record only; the
 * human sees the stage's own message).
 * @param {Record<string, any>} stage
 * @param {Record<string, any>} inputs
 */
export function buildApprovalMessage(stage, inputs) {
  const approval = stage.approval ?? {}
  const message = approval.message ?? `Approve stage ${stage.name}?`
  const context = {}
  for (const path of approval.contextFields ?? []) context[path] = inputs[path]
  const suffix = Object.keys(context).length === 0 ? '' : `\n\nContext:\n${boundJson(context, 2000)}`
  return `${message}${suffix}`
}

/**
 * Build a compensation agent's prompt.
 * @param {string} pipelineName
 * @param {{forStage: string, action: string, agent: string}} action
 * @param {Record<string, any>} state
 */
export function buildCompensationPrompt(pipelineName, action, state) {
  return [
    `Pipeline ${pipelineName} failed after stage ${JSON.stringify(action.forStage)} completed.`,
    `Perform the "${action.action}" compensation for that stage.`,
    `You are agent ${JSON.stringify(action.agent)}.`,
    'Inspect the pipeline state below, undo the effects of the failed run where possible, and report what you did.',
    `State (JSON):\n${boundJson(state, 8000)}`,
  ].join('\n\n')
}

/**
 * Compact JSON with a hard character bound.
 * @param {unknown} value
 * @param {number} maxChars
 */
export function boundJson(value, maxChars) {
  let text
  try {
    text = JSON.stringify(value, (_key, item) => (typeof item === 'string' && item.length > 4000 ? `${item.slice(0, 4000)}… [string truncated]` : item), 2)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = 'null'
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n… [truncated ${text.length - maxChars} characters]`
}
