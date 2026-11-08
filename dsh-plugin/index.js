/**
 * dsh-orchestra — run Agent Orchestra YAML pipelines on DSH subagents.
 *
 * The bundle contributes one model-facing tool. It parses and validates the
 * Orchestra DSL, then delegates every stage to a fresh DSH child agent through
 * `ctx.subagents`, keeping the DSL's data flow, dependencies, fan-out, dynamic
 * expansion, bounded loops, review gates, approvals, and compensation.
 *
 * The tool definition is written as raw JSON Schema on purpose: a profile
 * plugin resolves its own dependencies, so this package imports nothing from
 * the DSH installation except the Services it is injected with.
 * @module dsh-orchestra
 */

import { dirname, resolve as resolvePath } from 'node:path'
import { parsePipelineFile, parsePipelineText } from './src/parse.js'
import { QuestionQueue, rootAgentOf, sessionIdOf } from './src/questions.js'
import { runPipeline } from './src/runtime.js'
import { resolveStageSchemas, validatePipeline } from './src/validate.js'

export const inject = ['tools', 'subagents', 'systemPrompt', 'workingDirectory']

const DEFAULTS = {
  toolName: 'orchestra',
  subagentProvider: 'spawn',
  maxConcurrency: 4,
  maxTotalAgents: 64,
  maxStages: 128,
  stageTimeoutMs: 1800000,
  maxAttempts: 3,
  backoffInitialMs: 2000,
  backoffMaxMs: 60000,
  backoffCoefficient: 2,
  maxInputChars: 12000,
  maxStateChars: 60000,
  approvals: 'ask',
  approvalTimeoutMs: 3600000,
  approvalJudge: 'main',
  judgeProvider: 'fork',
  judgeTimeoutMs: 60000,
  maxQueuedQuestions: 16,
}

const DESCRIPTION = `Run a declared multi-agent pipeline (Agent Orchestra YAML) by delegating each stage to a DSH subagent. Use this when the user asks to run, validate, or dry-run an orchestra pipeline, or when work is a DAG of stages that must hand results to each other and each deserve its own agent. For one or two independent delegations, use the subagent tool instead.

Document shape:
\`\`\`yaml
apiVersion: orchestra.io/v1
kind: Pipeline
metadata: { name: review-demo, namespace: local }
spec:
  agents:
    walnut: { role: developer, model: <model-id> }   # role: developer|tester|designer|ci_engineer|chat|standby
  pipeline:
    stages:
      - { name: plan, agent: walnut, input: "$.params.task", output: "$.plan" }
      - { name: build, agent: walnut, dependsOn: [plan], input: "$.plan", output: "$.code", outputSchema: { type: object, properties: { patch: { type: string } }, required: [patch] } }
      - { name: test, agents: [almond], dependsOn: [build], input: "$.code", aggregateStrategy: vote }
\`\`\`

Stage fields:
- Execution body (choose one): \`agent\`, \`agents: [...]\` with \`aggregateStrategy: all|any|first|merge|vote|quorum\` (+\`quorumThreshold\`), \`agentSelector: {role, capabilities}\`, \`dynamic\`, \`loop\`, \`reviewGate\`, or \`approval\`.
- \`dependsOn\`, \`condition\` (CEL subset: comparisons, and/or/not, in, size(x), matches(text, re); state paths like \`plan.done\` or \`$.params.env\`), \`requireUpstream\`.
- \`input\` / \`output\`: a JSONPath over the run state \`{ params, <stage name>: value, ... }\`; output defaults to \`$.<stage>\`.
- \`outputSchema\`: JSON Schema (local \`$ref\` supported); makes the child submit a structured result instead of prose.
- \`prompt\`: instructions with \`{{ input }}\`, \`{{ stage }}\`, \`{{ params.x }}\`, \`{{ role }}\`, \`{{ agent }}\`.
- \`retry: { maxAttempts, initialInterval, maxInterval, coefficient }\` (durations like 10s/5m), \`timeouts: { startToClose }\`.
- \`dynamic: { generator: for_each, input: '$.items', template: { name: 'fix-{{ item.id }}', agent|agentSelector, prompt, outputSchema }, maxParallel, maxItems, onItemFailure, aggregateOutput }\`.
- \`loop: { body: [stageNames], condition: '<expr>', maxIterations, onMaxReached: fail|continue }\`; \`reviewGate: { agent, input, prompt, outputSchema, maxIterations, routing: {owner: agent}, retest: [stageNames] }\`.
- \`onFailure: fail|continue|compensate\`, \`spec.parameters\` (\`{{ params.x }}\` references must be declared), \`spec.pipeline.compensation.actions\`.

Agents also accept DSH extensions: \`provider\` (LLM provider id), \`agentPreset\`, and \`systemPrompt\`. Omitting them inherits the calling session's model.

The run returns per-stage outcomes plus the final state (bounded). Pass \`dryRun: true\` to validate and inspect the execution plan without spawning any agent.`

export const PARAMETERS = {
  type: 'object',
  properties: {
    pipeline: { type: 'string', description: 'The Agent Orchestra YAML document. Provide this or `file`, not both.' },
    file: { type: 'string', description: 'Path to a pipeline YAML file, resolved against the session working directory. Provide this or `pipeline`, not both.' },
    params: {
      type: 'object',
      additionalProperties: true,
      description: 'Runtime parameter values (JSON) made available as `$.params.*` and `{{ params.* }}`; defaults come from `spec.parameters`.',
    },
    dryRun: { type: 'boolean', description: 'Validate the document and return the execution plan without spawning any subagent.' },
  },
}

export const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['run', 'validation'] },
    pipeline: { type: 'string' },
    status: { type: 'string' },
    runId: { type: 'string' },
    durationMs: { type: 'integer' },
    agentsStarted: { type: 'integer' },
    stages: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {} } },
    state: {},
    stateBytes: { type: 'integer' },
    stateTruncated: { type: 'boolean' },
    warnings: { type: 'array', items: { type: 'string' } },
    errors: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
    compensation: {},
    plan: {},
  },
  required: ['kind', 'pipeline', 'status'],
}

/**
 * Validate configuration and apply defaults.
 * @param {Record<string, any>} raw
 */
export function normalizeConfig(raw) {
  const config = { ...DEFAULTS, ...(raw ?? {}) }
  const problems = []
  const stringField = (name, pattern) => {
    if (typeof config[name] !== 'string' || config[name].trim() === '') problems.push(`${name} must be a non-empty string`)
    else if (pattern !== undefined && !pattern.test(config[name])) problems.push(`${name} has an invalid value ${JSON.stringify(config[name])}`)
  }
  const integerField = (name, minimum, maximum) => {
    if (!Number.isSafeInteger(config[name]) || config[name] < minimum) problems.push(`${name} must be an integer >= ${minimum}`)
    else if (maximum !== undefined && config[name] > maximum) problems.push(`${name} must be <= ${maximum}`)
  }
  stringField('toolName', /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
  stringField('subagentProvider')
  integerField('maxConcurrency', 1, 32)
  integerField('maxTotalAgents', 1, 10000)
  integerField('maxStages', 1, 10000)
  integerField('stageTimeoutMs', 1000)
  integerField('approvalTimeoutMs', 1000)
  integerField('maxInputChars', 500)
  integerField('maxStateChars', 1000)
  integerField('maxAttempts', 1, 20)
  integerField('backoffInitialMs', 0)
  integerField('backoffMaxMs', 0)
  if (typeof config.backoffCoefficient !== 'number' || config.backoffCoefficient < 1) problems.push('backoffCoefficient must be a number >= 1')
  if (!['ask', 'auto'].includes(config.approvals)) problems.push('approvals must be "ask" or "auto"')
  if (!['main', 'off'].includes(config.approvalJudge)) problems.push('approvalJudge must be "main" or "off"')
  stringField('judgeProvider')
  integerField('judgeTimeoutMs', 1000)
  integerField('maxQueuedQuestions', 1, 200)
  if (problems.length > 0) throw new Error(`dsh-orchestra configuration is invalid: ${problems.join('; ')}`)
  return config
}

/**
 * Render one settled run as model-facing text.
 * @param {Record<string, any>} value
 */
export function renderRun(value) {
  const lines = [`orchestra "${value.pipeline}" · ${value.status} · ${(value.durationMs / 1000).toFixed(1)}s · ${value.agentsStarted} subagent${value.agentsStarted === 1 ? '' : 's'}`]
  if (value.error !== undefined) lines.push(`error: ${value.error}`)
  const icons = { Succeeded: '✓', Failed: '✗', Skipped: '–', Running: '…' }
  const kinds = { fanout: 'fan-out', reviewGate: 'review gate', dynamic: 'dynamic', loop: 'loop', approval: 'approval', selector: 'selector' }
  for (const stage of value.stages ?? []) {
    const icon = icons[stage.status] ?? '·'
    const agents = stage.agents ?? []
    const who = agents.length === 0 ? undefined : agents.length === 1 ? `agent ${agents[0]}` : `agents ${agents.join('+')}`
    const details = [
      kinds[stage.kind],
      who,
      stage.attempts !== undefined && stage.attempts > 1 ? `${stage.attempts} attempts` : undefined,
      stage.iterations !== undefined ? `${stage.iterations} iteration${stage.iterations === 1 ? '' : 's'}` : undefined,
      stage.decidedBy === undefined ? undefined : `by ${stage.decidedBy}`,
      stage.reason,
      stage.error,
    ].filter(Boolean)
    const timing = stage.durationMs === undefined ? '' : ` · ${(stage.durationMs / 1000).toFixed(1)}s`
    lines.push(`${icon} ${stage.name}${details.length === 0 ? '' : `  (${details.join(', ')})`}${timing}`)
    for (const item of stage.items ?? []) {
      lines.push(`    ${item.status === 'Succeeded' ? '✓' : '✗'} ${item.name}${item.agent === undefined ? '' : ` · ${item.agent}`}`)
    }
  }
  if (value.compensation !== undefined && value.compensation.length > 0) {
    lines.push('', 'compensation:')
    for (const entry of value.compensation) {
      lines.push(`  ${entry.status === 'Succeeded' ? '✓' : '✗'} ${entry.forStage}: ${entry.action}${entry.error === undefined ? '' : ` — ${entry.error}`}`)
    }
  }
  if (value.state !== undefined) {
    lines.push('', `run state${value.stateTruncated === true ? ` (${value.stateBytes} bytes, bounded)` : ''}:`, JSON.stringify(value.state, null, 2))
  }
  return lines.join('\n')
}

/**
 * Render a validation or dry-run result.
 * @param {Record<string, any>} value
 */
export function renderValidation(value) {
  const lines = []
  if (value.errors.length > 0) {
    lines.push(`orchestra "${value.pipeline}": ${value.errors.length} error${value.errors.length === 1 ? '' : 's'}`)
    for (const error of value.errors) lines.push(`  ✗ ${error}`)
  } else {
    lines.push(`orchestra "${value.pipeline}": valid${value.warnings.length > 0 ? ` (${value.warnings.length} warning${value.warnings.length === 1 ? '' : 's'})` : ''}`)
  }
  for (const warning of value.warnings) lines.push(`  ! ${warning}`)
  if (value.plan !== undefined) {
    lines.push('', `execution plan · ${value.plan.agents} declared agent${value.plan.agents === 1 ? '' : 's'} · up to ${value.plan.maxConcurrentAgents} concurrent`)
    value.plan.waves.forEach((wave, index) => {
      const stages = wave.map((stage) => `${stage.name}${stage.kind === 'agent' ? '' : ` [${stage.kind}]`}`).join(', ')
      lines.push(`  wave ${index + 1}: ${stages}`)
    })
    if (value.plan.bodyStages.length > 0) lines.push(`  loop/gate body stages: ${value.plan.bodyStages.join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Describe a validated pipeline for a dry run.
 * @param {import('./src/validate.js').PipelineValidation} validation
 * @param {Record<string, any>} config
 */
export function buildPlan(validation, config) {
  return {
    agents: Object.keys(validation.agents).length,
    maxConcurrentAgents: config.maxConcurrency,
    maxTotalAgents: config.maxTotalAgents,
    waves: validation.waves.map((wave) => wave.map((name) => ({ name, kind: stageKindOf(validation.stageMap[name]) }))),
    bodyStages: [...validation.bodyStages],
    stages: validation.stages.map((stage) => ({
      name: stage.name,
      kind: stageKindOf(stage),
      agents: stage.agents ?? (stage.agent === undefined ? undefined : [stage.agent]),
      dependsOn: stage.dependsOn,
      condition: stage.condition,
      output: stage.output === undefined ? `$.${stage.name}` : typeof stage.output === 'string' ? stage.output : stage.output.path,
    })),
  }
}

/** @param {Record<string, any>} stage */
function stageKindOf(stage) {
  if (stage.approval !== undefined) return 'approval'
  if (stage.dynamic !== undefined) return 'dynamic'
  if (stage.loop !== undefined) return 'loop'
  if (stage.reviewGate !== undefined) return 'reviewGate'
  if ((stage.agents ?? []).length > 0) return 'fanout'
  if (stage.agentSelector !== undefined) return 'selector'
  return 'agent'
}

/**
 * Validate parsed tool arguments; the raw schema cannot enforce every pairing.
 * @param {unknown} args
 */
function validateArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
  const record = /** @type {Record<string, unknown>} */ (args)
  if (record.pipeline !== undefined && typeof record.pipeline !== 'string') throw new Error('`pipeline` must be a YAML string')
  if (record.file !== undefined && typeof record.file !== 'string') throw new Error('`file` must be a path string')
  if (record.params !== undefined && (record.params === null || typeof record.params !== 'object' || Array.isArray(record.params))) {
    throw new Error('`params` must be an object')
  }
  if (record.dryRun !== undefined && typeof record.dryRun !== 'boolean') throw new Error('`dryRun` must be a boolean')
  if (record.pipeline !== undefined && record.file !== undefined) throw new Error('provide either `pipeline` or `file`, not both')
  if (record.pipeline === undefined && record.file === undefined) throw new Error('provide a pipeline YAML document in `pipeline` or a path in `file`')
}

/**
 * Drop `undefined` members so the canonical value is lossless JSON; a returned
 * object key with an undefined value is not JSON-serializable.
 * @param {unknown} value
 * @returns {unknown}
 */
export function pruneUndefined(value) {
  if (Array.isArray(value)) return value.map(pruneUndefined)
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      result[key] = pruneUndefined(item)
    }
    return result
  }
  return value
}

/**
 * Render the question queue for the model.
 * @param {Record<string, any>} value
 */
export function renderQuestions(value) {
  const lines = []
  if (value.action === 'answer') lines.push(value.accepted === true ? 'answer accepted' : `answer rejected${value.reason === undefined ? '' : `: ${value.reason}`}`)
  const open = (value.questions ?? []).filter((question) => question.status !== 'settled')
  const done = (value.questions ?? []).filter((question) => question.status === 'settled')
  lines.push(`${open.length} pending, ${done.length} recently settled`)
  for (const question of open) {
    lines.push(`  • ${question.id} · ${question.pipeline}/${question.stage} · ${question.status}\n    ${question.message}`)
  }
  for (const question of done.slice(-5)) {
    lines.push(`  ✓ ${question.id} · ${question.pipeline}/${question.stage} · ${question.decision ?? 'settled'}${question.decidedBy === undefined ? '' : ` by ${question.decidedBy}`}${question.reason === undefined ? '' : ` — ${question.reason}`}`)
  }
  return lines.join('\n')
}

/**
 * Mount the Orchestra tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, any>} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const name = config.toolName

  ctx.effect(() => {
    const disposePrompt = ctx.systemPrompt.section({
      name: `tool:${name}`,
      order: ctx.systemPrompt.getSectionOrder('TOOL_WORKFLOW') + 10,
      text: `Use the ${name} tool for declarative multi-agent pipelines: author or read an Agent Orchestra YAML document, then run it so each stage is its own subagent with dependency-ordered data flow. Prefer a dry run (\`dryRun: true\`) to validate a new or edited pipeline before spending subagents on it. Do not use it for a single delegation — the subagent tool is cheaper.`,
    })

    const queue = new QuestionQueue({ ctx, maxQueued: config.maxQueuedQuestions })
    const questionsToolName = `${name}_questions`
    const disposeTool = ctx.tools.register({
      name,
      description: DESCRIPTION,
      parameters: PARAMETERS,
      output: {
        schema: RESULT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: value.kind === 'validation' ? renderValidation(value) : renderRun(value) }],
      },
      async execute(args, exec) {
        validateArguments(args)
        const parent = exec.agent
        if (parent === undefined) throw new Error(`${name} requires a calling agent`)

        const cwd = await ctx.workingDirectory.ensure(parent, exec.signal)
        const sourcePath = args.file === undefined ? undefined : resolvePath(cwd, args.file)
        const loaded = sourcePath === undefined ? parsePipelineText(args.pipeline) : await parsePipelineFile(sourcePath)
        if ('error' in loaded) {
          return pruneUndefined({ kind: 'validation', pipeline: args.file ?? '<inline>', status: 'Invalid', errors: [loaded.error], warnings: [], stages: [] })
        }

        const baseDir = sourcePath === undefined ? cwd : dirname(sourcePath)
        const validation = await validatePipeline(loaded.document, { baseDir })
        const schemas = await resolveStageSchemas(validation, { baseDir })
        if (validation.errors.length > 0 || args.dryRun === true) {
          return pruneUndefined({
            kind: 'validation',
            pipeline: validation.name,
            status: validation.errors.length === 0 ? 'Valid' : 'Invalid',
            errors: validation.errors,
            warnings: validation.warnings,
            plan: validation.errors.length === 0 ? buildPlan(validation, config) : undefined,
            stages: [],
          })
        }

        const result = await runPipeline({
          validation,
          params: args.params ?? {},
          schemas,
          config,
          ctx,
          parent,
          cwd,
          signal: exec.signal,
          callId: exec.callId,
          logger: ctx.logger,
          queue,
          onStage: (event) => ctx.logger?.info?.(`orchestra: ${event.name}${event.message === undefined ? '' : ` — ${event.message}`}`),
        })
        return pruneUndefined({
          kind: 'run',
          pipeline: result.pipeline,
          status: result.status,
          runId: result.runId,
          durationMs: result.durationMs,
          agentsStarted: result.agentsStarted,
          stages: result.stages,
          state: result.state,
          stateBytes: result.stateBytes,
          stateTruncated: result.stateTruncated,
          error: result.error,
          compensation: result.compensation,
          warnings: validation.warnings,
          errors: [],
        })
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${name}: ${args.file ?? 'inline pipeline'}`,
        rawInput: args.pipeline ?? args.file,
      }),
      presentResult: () => ({ card: 'generic' }),
    })

    const disposeQuestions = ctx.tools.register({
      name: questionsToolName,
      description: `Inspect or answer approval questions that an Orchestra pipeline queued for this session's main conversation. Questions are queued, not blocking: unrelated pipeline stages keep running. Use \`list\` to see pending questions and \`answer\` with a question id and decision.`,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'answer'], description: 'List pending questions, or answer one by id.' },
          id: { type: 'string', description: 'Question id from a list result or from the main-agent notification.' },
          decision: { type: 'string', enum: ['approve', 'reject'], description: 'Decision for `answer`.' },
          reason: { type: 'string', description: 'Optional one-line reason recorded with the decision.' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', const: 'questions' },
            action: { type: 'string' },
            questions: { type: 'array', items: {} },
            accepted: { type: 'boolean' },
            reason: { type: 'string' },
          },
          required: ['kind', 'action', 'questions'],
        },
        render: (_args, value) => [{ type: 'text', text: renderQuestions(value) }],
      },
      async execute(args, exec) {
        if (args === null || typeof args !== 'object') throw new Error('arguments must be an object')
        const record = /** @type {Record<string, any>} */ (args)
        if (record.action !== 'list' && record.action !== 'answer') throw new Error('action must be "list" or "answer"')
        const agent = exec.agent
        if (agent === undefined) throw new Error(`${questionsToolName} requires a calling agent`)
        const root = rootAgentOf(ctx, agent)
        const sessionId = sessionIdOf(root) ?? 'session'
        if (record.action === 'list') {
          return { kind: 'questions', action: 'list', questions: queue.list(sessionId), accepted: false }
        }
        if (typeof record.id !== 'string' || record.id === '') throw new Error('`id` is required for answer')
        if (record.decision !== 'approve' && record.decision !== 'reject') throw new Error('`decision` must be "approve" or "reject"')
        const outcome = queue.answer(sessionId, record.id, record.decision === 'approve', {
          by: 'main-agent',
          ...(record.reason === undefined ? {} : { reason: record.reason }),
        })
        return {
          kind: 'questions',
          action: 'answer',
          questions: queue.list(sessionId),
          accepted: outcome.accepted === true,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        }
      },
      presentCall: () => ({ card: 'generic', title: questionsToolName }),
      presentResult: () => ({ card: 'generic' }),
    })

    return () => {
      disposePrompt()
      disposeTool()
      disposeQuestions()
      queue.close()
    }
  })
}
