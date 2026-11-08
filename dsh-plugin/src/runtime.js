/**
 * The DSH-native Orchestra runtime.
 *
 * One run owns a shared JSON state, a dependency scheduler, and a bounded pool
 * of child subagents. Every stage kind from the DSL is executed on top of one
 * primitive — a DSH subagent activation — with retries, timeouts, fan-out
 * aggregation, dynamic `for_each` expansion, bounded loops, review gates,
 * approvals, and Saga-style compensation.
 * @module dsh-orchestra/runtime
 */

import { randomUUID } from 'node:crypto'
import { ChildError, createLimiter, linkSignal, runChild } from './child.js'
import { evaluate } from './expr.js'
import { getPath, setPath } from './jsonpath.js'
import { judgeApproval } from './judge.js'
import { QuestionQueue, rootAgentOf, sessionIdOf } from './questions.js'
import { buildApprovalMessage, buildCompensationPrompt, buildStagePrompt, boundJson } from './prompt.js'
import { renderDeep } from './template.js'
import { outputPathOf, seconds } from './validate.js'

/** Raised when a stage cannot proceed for a reason retrying cannot fix. */
export class StageError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, retryable?: boolean}} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'StageError'
    this.code = options.code ?? 'STAGE_FAILED'
    this.retryable = options.retryable ?? false
  }
}

const DEFAULTS = {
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

/**
 * Execute a validated pipeline.
 * @param {object} options
 * @param {import('./validate.js').PipelineValidation} options.validation
 * @param {Record<string, any>} [options.params]
 * @param {Map<string, Record<string, any>>} [options.schemas]
 * @param {Record<string, any>} options.config plugin configuration
 * @param {any} options.ctx Host plugin context
 * @param {any} options.parent calling Agent
 * @param {string} options.cwd
 * @param {AbortSignal} options.signal tool-call cancellation
 * @param {any} [options.callId] tool call id used for approval cards
 * @param {any} [options.logger]
 * @param {(record: {name: string, message?: string}) => void} [options.onStage]
 */
export async function runPipeline(options) {
  const { validation, ctx, parent, cwd, signal, callId, logger, onStage } = options
  const config = { ...DEFAULTS, ...(options.config ?? {}) }
  const params = withParameterDefaults(validation.spec.parameters ?? [], options.params ?? {})
  const schemas = options.schemas ?? new Map()
  const rootAgent = rootAgentOf(ctx, parent)
  const queue = options.queue ?? new QuestionQueue({ ctx, maxQueued: config.maxQueuedQuestions })

  const runId = randomUUID()
  const startedAt = Date.now()
  const controller = new AbortController()
  const unlink = linkSignal(signal, controller)
  const limiter = createLimiter(Math.max(1, config.maxConcurrency))
  /** @type {Record<string, any>} */
  const state = { params }
  /** @type {Map<string, {name: string, status: string, [key: string]: any}>} */
  const records = new Map()
  /** @type {Map<string, Promise<{status: string, value?: unknown, error?: Error}>>} */
  const futures = new Map()
  /** @type {string[]} */
  const children = []
  let failure
  let agentsStarted = 0

  const stageMap = validation.stageMap
  const bodyStages = validation.bodyStages
  /** @type {Map<string, string>} */
  const ownerOf = new Map()
  for (const stage of validation.stages) {
    for (const name of stage.loop?.body ?? []) ownerOf.set(name, stage.name)
    for (const name of stage.reviewGate?.retest ?? []) ownerOf.set(name, stage.name)
  }
  const mainStages = validation.stages.filter((stage) => !bodyStages.has(stage.name))
  /** @type {Map<string, number>} */
  const selectorLoad = new Map()

  if (mainStages.length > config.maxStages) {
    throw new StageError(`pipeline declares ${mainStages.length} executable stages, above the configured maximum of ${config.maxStages}`)
  }

  /**
   * Report a stage transition to the tool layer.
   * @param {Record<string, any>} record
   * @param {string} [message]
   */
  function emit(record, message) {
    try {
      onStage?.({ name: record.name, message })
    } catch {
      // Progress narration must never break a run.
    }
  }

  /**
   * Create or update the durable record for a stage.
   * @param {Record<string, any>} stage
   * @param {Partial<Record<string, any>>} patch
   */
  function upsertRecord(stage, patch) {
    const previous = records.get(stage.name)
    const record = { ...previous, name: stage.name, ...patch }
    records.set(stage.name, record)
    return record
  }

  /** @param {Record<string, any>} stage */
  function schemaFor(stage, suffix = '') {
    return schemas.get(`${stage.name}${suffix}`)
  }

  /**
   * Resolve the agent a stage should use.
   * @param {Record<string, any>} stage
   * @param {Record<string, any>} [template]
   * @returns {{name: string, spec: Record<string, any>}}
   */
  function resolveAgent(stage, template) {
    const agentName = template?.agent ?? stage.agent
    if (typeof agentName === 'string' && agentName !== '') {
      return { name: agentName, spec: validation.agents[agentName] ?? { role: 'developer' } }
    }
    const selector = template?.agentSelector ?? stage.agentSelector
    if (selector === undefined) {
      throw new StageError(`stage ${JSON.stringify(stage.name)} has no agent, agents, or agentSelector`)
    }
    const role = selector.role
    const capabilities = selector.capabilities ?? []
    const candidates = Object.entries(validation.agents)
      .filter(([, agent]) => {
        if (role !== undefined && agent.role !== role) return false
        return capabilities.every((capability) => (agent.capabilities ?? []).includes(capability))
      })
      .map(([name]) => name)
    if (candidates.length === 0) {
      throw new StageError(`stage ${JSON.stringify(stage.name)}: agentSelector ${JSON.stringify(selector)} matches no declared agent`, { code: 'NO_AGENT_MATCH' })
    }
    candidates.sort((a, b) => (selectorLoad.get(a) ?? 0) - (selectorLoad.get(b) ?? 0) || a.localeCompare(b))
    const picked = candidates[0]
    selectorLoad.set(picked, (selectorLoad.get(picked) ?? 0) + 1)
    return { name: picked, spec: validation.agents[picked] ?? { role: 'developer' } }
  }

  /**
   * Resolve a stage input value from the state.
   * @param {Record<string, any>} stage
   * @param {unknown} inputSpec
   * @param {{item?: unknown}} [extra]
   */
  function resolveInput(inputSpec, extra = {}) {
    if (inputSpec === undefined) return undefined
    if (typeof inputSpec === 'string') {
      if (inputSpec === '$.item') return extra.item
      if (!inputSpec.startsWith('$')) return inputSpec
      return getPath(state, inputSpec)
    }
    if (Array.isArray(inputSpec)) return inputSpec.map((item) => resolveInput(item, extra))
    if (inputSpec !== null && typeof inputSpec === 'object') {
      /** @type {Record<string, unknown>} */
      const result = {}
      for (const [key, value] of Object.entries(inputSpec)) result[key] = resolveInput(value, extra)
      return result
    }
    return inputSpec
  }

  /**
   * Run one child attempt with the shared limits and retry policy.
   * @param {object} request
   * @param {string} request.stageName display name for the child
   * @param {string} request.agentName
   * @param {Record<string, any>|undefined} request.agent
   * @param {string} request.prompt
   * @param {Record<string, any>|undefined} request.schema
   * @param {number} [request.timeoutMs]
   * @param {AbortSignal} [request.signal]
   * @param {Record<string, any>} [request.retry]
   */
  async function invoke(request) {
    const retry = request.retry ?? {}
    const maxAttempts = Math.max(1, Number(retry.maxAttempts ?? config.maxAttempts))
    const initial = seconds(retry.initialInterval) !== undefined ? seconds(retry.initialInterval) * 1000 : config.backoffInitialMs
    const maxInterval = seconds(retry.maxInterval) !== undefined ? seconds(retry.maxInterval) * 1000 : config.backoffMaxMs
    const coefficient = Number(retry.coefficient ?? config.backoffCoefficient)
    const timeoutMs = request.timeoutMs ?? config.stageTimeoutMs
    const attemptSignal = request.signal ?? controller.signal
    let lastError
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (attemptSignal.aborted) throw abortError(attemptSignal)
      if (agentsStarted >= config.maxTotalAgents) {
        throw new StageError(`run exceeded the configured maximum of ${config.maxTotalAgents} subagents`, { code: 'AGENT_LIMIT' })
      }
      agentsStarted += 1
      try {
        const result = await limiter.run(() =>
          runChild({
            subagents: ctx.subagents,
            provider: config.subagentProvider,
            cwd,
            parent,
            logger,
            request: {
              label: `${validation.name}/${request.stageName}${attempt > 1 ? ` (attempt ${attempt})` : ''}`,
              prompt: request.prompt,
              agentName: request.agentName,
              agent: request.agent,
              schema: request.schema,
              schemaPolicy: request.schemaPolicy,
              signal: attemptSignal,
              timeoutMs,
            },
          }),
        )
        children.push(result.childId)
        return { ...result, attempts: attempt }
      } catch (error) {
        lastError = error
        if (error instanceof ChildError && !error.retryable) throw error
        if (attempt === maxAttempts) break
        const delay = Math.min(maxInterval, initial * coefficient ** (attempt - 1))
        logger?.info?.(`orchestra: retrying ${request.stageName} after ${delay}ms: ${error instanceof Error ? error.message : String(error)}`)
        await sleep(attemptSignal, delay)
      }
    }
    throw lastError ?? new StageError(`stage ${request.stageName} failed`)
  }

  /**
   * Run a plain (single-agent) stage body.
   * @param {Record<string, any>} stage
   * @param {{item?: unknown, index?: number, template?: Record<string, any>, promptOverride?: string, agentName?: string, signal?: AbortSignal}} [context]
   */
  async function executeSingle(stage, context = {}) {
    const template = context.template
    const resolved = context.agentName === undefined ? resolveAgent(stage, template) : { name: context.agentName, spec: validation.agents[context.agentName] ?? { role: 'developer' } }
    const { name: agentName, spec } = resolved
    const input = resolveInput(template?.input ?? stage.input, { item: context.item })
    const schema = context.template === undefined ? schemaFor(stage) : schemaFor(stage, '#template') ?? schemaFor(stage)
    const prompt =
      context.promptOverride ??
      buildStagePrompt({
        pipelineName: validation.name,
        stage: { ...stage, ...(template ?? {}), name: template?.name ?? stage.name, outputSchema: template?.outputSchema ?? stage.outputSchema },
        agentName,
        agent: spec,
        input,
        params,
        item: context.item,
        index: context.index,
        total: stage.dynamic === undefined ? validation.stages.length : undefined,
        maxInputChars: config.maxInputChars,
      })
    const timeoutMs = seconds((template ?? stage).timeouts?.startToClose) !== undefined
      ? seconds((template ?? stage).timeouts.startToClose) * 1000
      : config.stageTimeoutMs
    const result = await invoke({
      stageName: template?.name ?? stage.name,
      agentName,
      agent: spec,
      prompt,
      schema,
      timeoutMs,
      signal: context.signal,
      schemaPolicy: template?.schemaViolationPolicy ?? stage.schemaViolationPolicy ?? 'fail',
      retry: template?.retry ?? stage.retry,
    })
    return { value: result.value, agentName, childId: result.childId, attempts: result.attempts, durationMs: result.durationMs, outputPath: template?.output }
  }

  /**
   * Run a multi-agent fan-out and aggregate the results.
   * @param {Record<string, any>} stage
   */
  async function executeFanout(stage) {
    const names = stage.agents ?? []
    const strategy = stage.aggregateStrategy ?? 'all'
    const group = new AbortController()
    const unlinkGroup = linkSignal(controller.signal, group)
    /** @type {{agent: string, value?: unknown, error?: Error, childId?: string, attempts?: number}[]} */
    const settled = []
    let firstAbort = false
    try {
      await Promise.all(
        names.map((agentName) =>
          executeSingle(stage, { agentName, signal: group.signal }).then(
            (result) => {
              settled.push({ agent: agentName, value: result.value, childId: result.childId, attempts: result.attempts })
              if (strategy === 'first' && !firstAbort) {
                firstAbort = true
                group.abort(new Error('another agent finished first'))
              }
            },
            (error) => {
              settled.push({ agent: agentName, error: error instanceof Error ? error : new Error(String(error)) })
            },
          ),
        ),
      )
    } finally {
      unlinkGroup()
    }
    const failures = settled.filter((item) => item.error !== undefined)
    const successes = settled.filter((item) => item.error === undefined)
    if (strategy === 'any' || strategy === 'first') {
      if (successes.length > 0) return { value: successes[0].value, agentNames: successes.map((item) => item.agent) }
      throw failures[0]?.error ?? new StageError(`stage ${stage.name}: every fan-out agent failed`)
    }
    if (strategy === 'merge') {
      /** @type {Record<string, unknown>} */
      const merged = {}
      for (const success of successes) {
        if (success.value !== null && typeof success.value === 'object' && !Array.isArray(success.value)) Object.assign(merged, success.value)
      }
      return { value: merged, agentNames: names }
    }
    if (strategy === 'vote' || strategy === 'quorum') {
      const threshold = Number(stage.quorumThreshold ?? 0.5)
      const needed = Math.floor(names.length * threshold) + 1
      if (successes.length >= needed) return { value: successes[0].value, agentNames: successes.map((item) => item.agent) }
      throw failures[0]?.error ?? new StageError(`stage ${stage.name}: ${successes.length}/${names.length} agents succeeded, below the ${threshold} quorum`)
    }
    if (failures.length > 0) throw failures[0].error
    return { value: successes.map((item) => item.value), agentNames: names }
  }

  /**
   * Expand one dynamic `for_each` stage.
   * @param {Record<string, any>} stage
   */
  async function executeDynamic(stage) {
    const dynamic = stage.dynamic
    const raw = resolveInput(dynamic.input)
    const items = (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]).slice(0, dynamic.maxItems ?? 1000)
    const maxParallel = Math.max(1, dynamic.maxParallel ?? 1)
    const itemLimiter = createLimiter(Math.min(maxParallel, config.maxConcurrency))
    const itemAbort = new AbortController()
    const unlinkItems = linkSignal(controller.signal, itemAbort)
    const results = new Array(items.length)
    const itemRecords = []
    const failures = []
    /** @type {Error | undefined} */
    let fatal
    try {
    await Promise.all(
      items.map((item, index) =>
        itemLimiter.run(async () => {
          if (controller.signal.aborted) return
          const template = renderDeep(dynamic.template, { item, index, params, stage: stage.name })
          const label = template.name ?? `${stage.name}[${index}]`
          try {
            const result = await executeSingle(stage, { item, index, template, signal: itemAbort.signal })
            results[index] = result.value
            itemRecords.push({ name: label, status: 'Succeeded', agent: result.agentName, childId: result.childId, attempts: result.attempts, durationMs: result.durationMs })
          } catch (error) {
            failures.push({ index, error })
            itemRecords.push({ name: label, status: 'Failed', error: error instanceof Error ? error.message : String(error) })
            if (dynamic.onItemFailure !== 'continue' && fatal === undefined) {
              fatal = error instanceof Error ? error : new StageError(String(error))
              itemAbort.abort(fatal)
            }
          }
        }),
      ),
    )
    } finally {
      unlinkItems()
    }
    if (fatal !== undefined) throw fatal
    const value = results.map((result) => (result === undefined ? null : result))
    return { value, agentNames: [...new Set(itemRecords.map((item) => item.agent).filter(Boolean))], items: itemRecords }
  }

  /**
   * Execute a stage that is part of a loop or review gate body: dispatch by
   * kind, but let the enclosing construct own ordering and conditions.
   * @param {Record<string, any>} stage
   */
  async function executeBody(stage) {
    if (stage.dynamic !== undefined) return writeStageOutput(stage, await executeDynamic(stage))
    if (stage.approval !== undefined) return executeApproval(stage)
    if (stage.reviewGate !== undefined) return writeStageOutput(stage, await executeReviewGate(stage))
    if ((stage.agents ?? []).length > 0) {
      const fanout = await executeFanout(stage)
      return writeStageOutput(stage, fanout)
    }
    const result = await executeSingle(stage)
    return writeStageOutput(stage, result)
  }

  /**
   * Run a bounded loop.
   * @param {Record<string, any>} stage
   */
  async function executeLoop(stage) {
    const loop = stage.loop
    const body = loop.body.map((name) => stageMap[name])
    let iterations = 0
    for (let iteration = 0; iteration < loop.maxIterations; iteration += 1) {
      if (controller.signal.aborted) throw abortError(controller.signal)
      for (const bodyStage of body) await executeBody(bodyStage)
      iterations = iteration + 1
      const again = evaluate(loop.condition, state)
      if (!again) return { value: undefined, iterations }
    }
    if (loop.onMaxReached === 'continue') return { value: undefined, iterations }
    throw new StageError(`loop ${JSON.stringify(stage.name)} reached its maximum of ${loop.maxIterations} iterations while its condition stayed true`)
  }

  /**
   * Run a review gate: review, route issues to owners, retest, repeat.
   * @param {Record<string, any>} stage
   */
  async function executeReviewGate(stage) {
    const gate = stage.reviewGate
    const maxIterations = gate.maxIterations ?? 5
    const reviewStage = {
      name: `${stage.name}:review`,
      agent: gate.agent,
      agentSelector: gate.agentSelector,
      prompt: gate.prompt,
      outputSchema: gate.outputSchema,
      input: gate.input,
    }
    const reviewSchema = schemaFor(stage, '#reviewGate')
    let verdict
    let issues = []
    let reviews = 0
    let iteration = 0
    const reviewer = resolveAgent(reviewStage)
    for (; iteration < maxIterations; iteration += 1) {
      reviews += 1
      const reviewInput = resolveInput(gate.input ?? stage.input)
      const review = await invoke({
        stageName: reviewStage.name,
        agentName: reviewer.name,
        agent: reviewer.spec,
        prompt: buildStagePrompt({
          pipelineName: validation.name,
          stage: reviewStage,
          agentName: reviewer.name,
          agent: reviewer.spec,
          input: reviewInput,
          params,
          maxInputChars: config.maxInputChars,
        }),
        schema: reviewSchema,
        timeoutMs: config.stageTimeoutMs,
      })
      const parsed = review.value
      verdict = typeof parsed === 'string' ? parsed.trim().toLowerCase() : parsed?.verdict
      issues = Array.isArray(parsed?.issues) ? parsed.issues : []
      if (verdict === 'pass') break
      for (const issue of issues.slice(0, 20)) {
        const owner = String(issue?.owner ?? '')
        const targetName = gate.routing?.[owner] ?? gate.agent
        if (typeof targetName !== 'string') continue
        const target = { name: `${stage.name}:fix-${issue.id ?? 'issue'}`, prompt: undefined, outputSchema: undefined }
        const prompt = [
          `A review gate rejected work in pipeline ${validation.name} (stage ${stage.name}).`,
          `Fix this issue as agent ${targetName} (owner role ${owner || 'unknown'}).`,
          `Issue (JSON):\n${boundJson(issue, 4000)}`,
          'Apply the fix and report concisely what you changed. Return only the fix report.',
        ].join('\n\n')
        await invoke({
          stageName: target.name,
          agentName: targetName,
          agent: validation.agents[targetName],
          prompt,
          schema: undefined,
          timeoutMs: config.stageTimeoutMs,
        })
      }
      for (const name of gate.retest ?? []) {
        const retestStage = stageMap[name]
        if (retestStage !== undefined) await executeBody(retestStage)
      }
    }
    if (verdict !== 'pass' && (gate.onMaxReached ?? 'fail') === 'fail') {
      throw new StageError(`review gate ${JSON.stringify(stage.name)} still failed after ${reviews} review${reviews === 1 ? '' : 's'}`)
    }
    return { value: { verdict, issues, iterations: reviews }, iterations: reviews }
  }

  /**
   * Ask the human to approve a stage.
   * @param {Record<string, any>} stage
   */
  async function executeApproval(stage) {
    const approval = stage.approval
    const message = buildApprovalMessage(stage, state)
    const timeoutMs = seconds(approval.timeout) !== undefined ? seconds(approval.timeout) * 1000 : config.approvalTimeoutMs
    const policy = approval.onTimeout ?? 'reject'
    const context = approvalContext(approval)
    /** @type {{approved: boolean, decidedBy: string, reason?: string, id?: string}} */
    let decision

    if (config.approvals === 'auto') {
      decision = { approved: true, decidedBy: 'config' }
    } else {
      if (config.approvalJudge !== 'off') {
        const judged = await judgeApproval({
          ctx,
          config,
          caller: parent,
          cwd,
          pipeline: validation.name,
          stage: stage.name,
          message,
          context,
          params,
          signal: controller.signal,
          logger,
        })
        if (judged.decision === 'approve' || judged.decision === 'reject') {
          decision = {
            approved: judged.decision === 'approve',
            decidedBy: `main-agent:${judged.provider ?? 'judge'}`,
            reason: judged.reason,
          }
        } else {
          logger?.info?.(`orchestra: main agent left ${stage.name} undecided (${judged.reason}); queueing for the user`)
        }
      }
      if (decision === undefined) {
        if (parent === undefined) throw new StageError(`stage ${JSON.stringify(stage.name)} needs an approval decision but there is no calling agent`, { code: 'APPROVAL_UNAVAILABLE' })
        decision = await queue.ask({
          sessionId: sessionIdOf(rootAgent) ?? 'session',
          root: rootAgent,
          caller: parent,
          callId,
          pipeline: validation.name,
          stage: stage.name,
          message,
          context,
          timeoutMs,
          onTimeout: policy,
          signal: controller.signal,
        })
      }
    }

    if (!decision.approved) {
      throw new StageError(
        `stage ${JSON.stringify(stage.name)} was rejected at its approval gate (${decision.decidedBy}${decision.reason === undefined ? '' : `: ${decision.reason}`})`,
        { code: 'APPROVAL_REJECTED' },
      )
    }
    return { value: { approved: true, by: decision.decidedBy }, decidedBy: decision.decidedBy, reason: decision.reason, questionId: decision.id }
  }

  /**
   * Render the approval's `contextFields` from the current state.
   * @param {Record<string, any>} approval
   */
  function approvalContext(approval) {
    const fields = approval.contextFields ?? []
    if (fields.length === 0) return undefined
    /** @type {Record<string, unknown>} */
    const context = {}
    for (const path of fields) context[path] = getPath(state, path)
    try {
      return JSON.stringify(context)
    } catch {
      return undefined
    }
  }

  /**
   * Write a successful stage value to its output path.
   * @param {Record<string, any>} stage
   * @param {{value?: unknown}} result
   */
  function writeStageOutput(stage, result) {
    const path = outputPathOf(stage)
    try {
      setPath(state, path, result.value === undefined ? null : result.value)
    } catch (error) {
      throw new StageError(`stage ${JSON.stringify(stage.name)}: cannot write output ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { ...result, outputPath: path }
  }

  /**
   * Run one stage's execution body.
   * @param {Record<string, any>} stage
   */
  async function executeStage(stage) {
    const started = Date.now()
    upsertRecord(stage, { status: 'Running', kind: stageKind(stage), startedAt: started })
    emit(records.get(stage.name))
    try {
      let result
      let extra = {}
      if (stage.approval !== undefined) {
        result = await executeApproval(stage)
        extra = { kind: 'approval', decidedBy: result.decidedBy, decisionReason: result.reason, questionId: result.questionId }
      } else if (stage.dynamic !== undefined) {
        const dynamic = await executeDynamic(stage)
        const path = stage.dynamic.aggregateOutput ?? outputPathOf(stage)
        try {
          setPath(state, path, dynamic.value)
        } catch (error) {
          throw new StageError(`stage ${JSON.stringify(stage.name)}: cannot write dynamic output ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`)
        }
        result = { value: dynamic.value, outputPath: path }
        extra = { kind: 'dynamic', items: dynamic.items, agents: dynamic.agentNames }
      } else if (stage.loop !== undefined) {
        const loop = await executeLoop(stage)
        result = { value: loop.value }
        extra = { kind: 'loop', iterations: loop.iterations }
      } else if (stage.reviewGate !== undefined) {
        const gate = await executeReviewGate(stage)
        result = writeStageOutput(stage, gate)
        extra = { kind: 'reviewGate', iterations: gate.iterations }
      } else if ((stage.agents ?? []).length > 0) {
        const fanout = await executeFanout(stage)
        result = writeStageOutput(stage, fanout)
        extra = { kind: 'fanout', agents: fanout.agentNames, strategy: stage.aggregateStrategy }
      } else {
        const single = await executeSingle(stage)
        result = writeStageOutput(stage, single)
        extra = { kind: 'agent', agents: [single.agentName], childId: single.childId, attempts: single.attempts }
      }
      const record = upsertRecord(stage, {
        status: 'Succeeded',
        ...extra,
        outputPath: result.outputPath,
        durationMs: Date.now() - started,
        completedAt: Date.now(),
      })
      emit(record)
      return record
    } catch (error) {
      const record = upsertRecord(stage, {
        status: 'Failed',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
        completedAt: Date.now(),
      })
      emit(record)
      throw error
    }
  }

  /**
   * Resolve a dependency to the future that actually represents it.
   * @param {string} name
   */
  function futureOf(name) {
    if (futures.has(name)) return futures.get(name)
    const owner = ownerOf.get(name)
    return owner === undefined ? undefined : futures.get(owner)
  }

  /**
   * Schedule one main stage after its dependencies settle.
   * @param {Record<string, any>} stage
   */
  function stageFuture(stage) {
    const future = (async () => {
      const dependencies = stage.dependsOn.map((name) => ({ name, future: futureOf(name) }))
      const settled = await Promise.all(dependencies.map((dependency) => dependency.future ?? Promise.resolve({ status: 'skipped' })))
      if (controller.signal.aborted) return skipStage(stage, 'run aborted')
      const dependencyStatus = new Map(dependencies.map((dependency, index) => [dependency.name, settled[index]?.status ?? 'skipped']))
      const skippedDeps = [...dependencyStatus].filter(([, status]) => status === 'skipped').map(([name]) => name)
      const failedDeps = [...dependencyStatus].filter(([, status]) => status === 'failed').map(([name]) => name)
      if (stage.requireUpstream && skippedDeps.length > 0) return skipStage(stage, `upstream skipped: ${skippedDeps.join(', ')}`)
      if (failedDeps.length > 0 && stage.onFailure === 'fail') return skipStage(stage, `upstream failed: ${failedDeps.join(', ')}`)
      if (typeof stage.condition === 'string') {
        let allowed
        try {
          allowed = evaluate(stage.condition, state)
        } catch (error) {
          return failStage(stage, new StageError(`condition evaluation failed: ${error instanceof Error ? error.message : String(error)}`))
        }
        if (!allowed) return skipStage(stage, 'condition false')
      }
      try {
        const record = await executeStage(stage)
        return { status: 'succeeded', record }
      } catch (error) {
        return failStage(stage, error)
      }
    })()
    return future
  }

  /** @param {Record<string, any>} stage @param {string} reason */
  function skipStage(stage, reason) {
    if (!records.has(stage.name)) {
      const record = upsertRecord(stage, { status: 'Skipped', kind: stageKind(stage), reason })
      emit(record)
    }
    return { status: 'skipped', reason }
  }

  /** @param {Record<string, any>} stage @param {unknown} error */
  function failStage(stage, error) {
    const failureError = error instanceof Error ? error : new StageError(String(error))
    if (controller.signal.aborted) {
      // The run is already failing or cancelled elsewhere; this stage did not run.
      return skipStage(stage, `run aborted: ${failureError.message}`)
    }
    const record = upsertRecord(stage, { status: 'Failed', kind: stageKind(stage), error: failureError.message })
    emit(record)
    if (stage.onFailure === 'fail' || stage.onFailure === 'compensate') {
      failure ??= failureError
      controller.abort(failureError)
    }
    return { status: 'failed', error: failureError }
  }

  /** Run the pipeline and assemble its result. */
  async function execute() {
    /** @type {Map<string, (value: {status: string}) => void>} */
    const settle = new Map()
    for (const stage of mainStages) {
      futures.set(
        stage.name,
        new Promise((resolve) => {
          settle.set(stage.name, resolve)
        }),
      )
    }
    for (const stage of mainStages) {
      stageFuture(stage).then((value) => settle.get(stage.name)?.(value))
    }
    await Promise.all([...futures.values()])
    unlink()

    const status = failure === undefined ? (signal.aborted ? 'Cancelled' : 'Succeeded') : 'Failed'
    let compensation
    if (status === 'Failed' && validation.spec.pipeline?.compensation !== undefined) {
      compensation = await compensate(validation.spec.pipeline.compensation)
    }
    return buildResult({
      runId,
      pipelineName: validation.name,
      status,
      startedAt,
      records,
      state,
      children,
      agentsStarted,
      failure,
      compensation,
      config,
      order: validation.stages,
    })
  }

  /**
   * Run Saga compensation actions for the stages that had succeeded.
   * @param {Record<string, any>} compensation
   */
  async function compensate(compensation) {
    const entries = []
    const actions = [...(compensation.actions ?? [])]
    if ((compensation.strategy ?? 'reverse') === 'reverse') actions.reverse()
    const compensationAbort = new AbortController()
    const unlinkCompensation = linkSignal(signal, compensationAbort)
    const runAction = async (action) => {
      const record = records.get(action.forStage)
      if (action.runOn === 'specific_stage' && record?.status !== 'Failed') return
      try {
        const result = await invoke({
          stageName: `${action.forStage}:${action.action}`,
          agentName: action.agent,
          agent: validation.agents[action.agent],
          prompt: buildCompensationPrompt(validation.name, action, state),
          schema: undefined,
          timeoutMs: config.stageTimeoutMs,
          signal: compensationAbort.signal,
          retry: { maxAttempts: compensation.maxCompensationAttempts ?? 1 },
        })
        entries.push({ forStage: action.forStage, action: action.action, agent: action.agent, status: 'Succeeded', childId: result.childId })
      } catch (error) {
        entries.push({ forStage: action.forStage, action: action.action, agent: action.agent, status: 'Failed', error: error instanceof Error ? error.message : String(error) })
      }
    }
    if ((compensation.strategy ?? 'reverse') === 'parallel') await Promise.all(actions.map(runAction))
    else for (const action of actions) await runAction(action)
    unlinkCompensation()
    return entries
  }

  return execute()
}

/**
 * Coarse kind label for records and rendering.
 * @param {Record<string, any>} stage
 */
export function stageKind(stage) {
  if (stage.approval !== undefined) return 'approval'
  if (stage.dynamic !== undefined) return 'dynamic'
  if (stage.loop !== undefined) return 'loop'
  if (stage.reviewGate !== undefined) return 'reviewGate'
  if ((stage.agents ?? []).length > 0) return 'fanout'
  if (stage.agentSelector !== undefined) return 'selector'
  return 'agent'
}

/**
 * Merge supplied parameters with declared defaults and reject unknown names.
 * @param {any[]} declared
 * @param {Record<string, any>} supplied
 */
export function withParameterDefaults(declared, supplied) {
  const known = new Set(declared.map((parameter) => parameter.name))
  for (const name of Object.keys(supplied)) {
    if (!known.has(name) && declared.length > 0) throw new StageError(`unknown pipeline parameter ${JSON.stringify(name)}; declared: ${[...known].join(', ')}`)
  }
  /** @type {Record<string, any>} */
  const params = {}
  for (const parameter of declared) {
    if (Object.hasOwn(supplied, parameter.name)) params[parameter.name] = supplied[parameter.name]
    else if (parameter.default !== undefined) params[parameter.name] = parameter.default
    else if (parameter.required === true) throw new StageError(`missing required pipeline parameter ${JSON.stringify(parameter.name)}`)
  }
  for (const [name, value] of Object.entries(supplied)) params[name] = value
  for (const parameter of declared) {
    const value = params[parameter.name]
    if (value === undefined) continue
    if (Array.isArray(parameter.enum) && !parameter.enum.includes(value)) {
      throw new StageError(`parameter ${JSON.stringify(parameter.name)} must be one of ${parameter.enum.map((item) => JSON.stringify(item)).join(', ')}`)
    }
    const expected = parameter.type
    const actual = Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value
    const ok =
      (expected === 'integer' && (actual === 'integer' || actual === 'number')) ||
      (expected === 'number' && (actual === 'number' || actual === 'integer')) ||
      (expected === 'boolean' && actual === 'boolean') ||
      (expected === 'string' && actual === 'string')
    if (!ok) throw new StageError(`parameter ${JSON.stringify(parameter.name)} must be a ${expected}, got ${actual}`)
  }
  return params
}

/**
 * Assemble the tool-facing result, bounding the final state.
 * @param {object} options
 */
export function buildResult(options) {
  const { runId, status, startedAt, records, state, children, agentsStarted, failure, compensation, config, order } = options
  const stages = order
    .map((stage) => records.get(stage.name))
    .filter(Boolean)
    .map((record) => ({
      name: record.name,
      kind: record.kind ?? 'agent',
      status: record.status,
      agents: record.agents ?? (record.agent === undefined ? undefined : [record.agent]),
      attempts: record.attempts,
      iterations: record.iterations,
      outputPath: record.outputPath,
      durationMs: record.durationMs,
      reason: record.reason,
      decidedBy: record.decidedBy,
      decisionReason: record.decisionReason,
      questionId: record.questionId,
      error: record.error,
      items: record.items?.map((item) => ({ name: item.name, status: item.status, agent: item.agent })),
    }))
  const bounded = boundState(state, config.maxStateChars)
  return {
    runId,
    pipeline: options.pipelineName ?? '',
    status,
    durationMs: Date.now() - startedAt,
    agentsStarted,
    children,
    stages,
    state: bounded.value,
    stateBytes: bounded.bytes,
    stateTruncated: bounded.truncated,
    compensation,
    error: failure === undefined ? undefined : failure instanceof Error ? failure.message : String(failure),
  }
}

/**
 * Bound the run state so a tool result stays model-sized while preserving
 * every stage's key facts.
 * @param {Record<string, any>} state
 * @param {number} maxChars
 */
export function boundState(state, maxChars) {
  const full = JSON.stringify(state)
  const bytes = Buffer.byteLength(full, 'utf8')
  if (full.length <= maxChars) return { value: state, bytes, truncated: false }
  /** @type {Record<string, any>} */
  const compact = {}
  const keys = Object.keys(state)
  const perKey = Math.max(400, Math.floor(maxChars / Math.max(1, keys.length)) - 40)
  for (const key of keys) {
    const text = JSON.stringify(state[key])
    if (text === undefined) continue
    if (text.length <= perKey) {
      compact[key] = state[key]
    } else if (typeof state[key] === 'string') {
      compact[key] = `${state[key].slice(0, perKey)}… [truncated]`
    } else {
      compact[key] = `[${text.length} characters elided]`
    }
  }
  return { value: compact, bytes, truncated: true }
}

/** @param {AbortSignal} signal */
function abortError(signal) {
  const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'))
  return Object.assign(new Error(`run aborted: ${reason.message}`), { name: 'AbortError', retryable: false })
}

/** @param {AbortSignal} signal @param {number} ms */
function sleep(signal, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(undefined)
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve(undefined)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}
