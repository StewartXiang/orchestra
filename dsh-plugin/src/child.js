/**
 * Child subagent invocation: one stage attempt is one managed activation.
 *
 * The child is started through `ctx.subagents` with caller delivery, so it does
 * not send the parent model a completion notice; this runtime awaits the result
 * itself. Every path disposes the activation, and every wait is linked to the
 * run's cancellation signal.
 * @module dsh-orchestra/child
 */

import { extractJson, toSubagentSchema, validateValue } from './schema.js'

/** Error carrying a machine-readable code for stage retry decisions. */
export class ChildError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, retryable?: boolean, childId?: string}} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'ChildError'
    this.code = options.code ?? 'CHILD_ERROR'
    this.retryable = options.retryable ?? true
    this.childId = options.childId
  }
}

/**
 * A concurrency gate shared by every stage attempt in one run.
 * @param {number} max
 */
export function createLimiter(max) {
  let active = 0
  /** @type {(() => void)[]} */
  const queue = []
  return {
    /**
     * @template T
     * @param {() => Promise<T>} work
     * @returns {Promise<T>}
     */
    async run(work) {
      if (active >= max) await new Promise((resolve) => queue.push(() => resolve(undefined)))
      active += 1
      try {
        return await work()
      } finally {
        active -= 1
        const next = queue.shift()
        if (next !== undefined) next()
      }
    },
    get active() {
      return active
    },
  }
}

/**
 * Combine a caller signal with a per-attempt controller.
 * @param {AbortSignal} parent
 * @param {AbortController} controller
 */
export function linkSignal(parent, controller) {
  if (parent.aborted) {
    controller.abort(parent.reason)
    return () => {}
  }
  const abort = () => controller.abort(parent.reason)
  parent.addEventListener('abort', abort, { once: true })
  return () => parent.removeEventListener('abort', abort)
}

/** @param {AbortSignal} signal @param {number} ms */
function sleep(signal, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve(undefined)
    }, ms)
    timer.unref?.()
    const abort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Start one activation, retrying the admission failures that mean "too many
 * children right now" rather than "this request is wrong".
 * @param {any} subagents
 * @param {any} spec SubagentActivationSpec
 */
async function startActivation(subagents, spec) {
  let lastError
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await subagents.startActivation(spec)
    } catch (error) {
      lastError = error
      const code = error?.code ?? error?.info?.code ?? ''
      const message = error instanceof Error ? error.message : String(error)
      const retryable = code === 'ACTIVATION_LIMIT_REACHED' || /ACTIVATION_LIMIT_REACHED|too many/i.test(message)
      if (!retryable || attempt === 5) break
      await sleep(spec.signal, 500 * (attempt + 1))
    }
  }
  throw lastError
}

/** @param {readonly any[]} blocks */
export function outputText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')
    .trim()
}

/**
 * @typedef {object} ChildRequest
 * @property {string} label
 * @property {string} prompt
 * @property {string} agentName
 * @property {Record<string, any> | undefined} agent
 * @property {Record<string, any> | undefined} schema resolved output schema
 * @property {AbortSignal} signal
 * @property {number} timeoutMs
 * @property {'fail'|'warn'} [schemaPolicy]
 */

/**
 * Run one child to completion and normalize its result.
 * @param {object} options
 * @param {any} options.subagents
 * @param {string} options.provider
 * @param {string} options.cwd
 * @param {any} options.parent
 * @param {any} options.logger
 * @param {ChildRequest} options.request
 * @returns {Promise<{value: unknown, text: string, childId: string, attempts: number, durationMs: number}>}
 */
export async function runChild(options) {
  const { subagents, provider, cwd, parent, request } = options
  const started = Date.now()
  const capability = subagents.getProvider?.(provider)?.capabilities
  const supportsSchema = capability?.outputSchema === true
  const schema = request.schema
  // The runtime schema subset excludes constraints such as minimum/maximum;
  // convert first, and fall back to text parsing when the schema is not
  // representable as an object-rooted subset.
  const portable = schema === undefined ? null : toSubagentSchema(schema)
  const outputSchema = schema !== undefined && supportsSchema && portable !== null ? portable : undefined
  const controller = new AbortController()
  const unlink = linkSignal(request.signal ?? new AbortController().signal, controller)

  const agentOptions = {}
  if (request.agent?.provider !== undefined) agentOptions.provider = request.agent.provider
  if (request.agent?.model !== undefined) agentOptions.model = request.agent.model

  const spec = {
    provider,
    label: request.label,
    delivery: 'caller',
    signal: controller.signal,
    request: {
      cwd,
      prompt: [{ type: 'text', text: request.prompt }],
      parent,
      ...(request.agent?.agentPreset !== undefined && request.agent.agentPreset !== ''
        ? { agentPreset: request.agent.agentPreset }
        : {}),
      ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
      ...(outputSchema === undefined ? {} : { outputSchema }),
    },
  }

  let activation
  try {
    activation = await startActivation(subagents, spec)
  } catch (error) {
    unlink()
    const message = error instanceof Error ? error.message : String(error)
    throw new ChildError(`cannot start subagent for agent ${JSON.stringify(request.agentName)}: ${message}`, {
      code: 'CHILD_START_FAILED',
      retryable: true,
    })
  }

  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`stage timed out after ${request.timeoutMs}ms`))
      resolve(undefined)
    }, request.timeoutMs)
    timer.unref?.()
  })
  const aborted = new Promise((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(undefined), { once: true })
  })

  try {
    const result = await Promise.race([activation.result, timeout.then(() => null), aborted.then(() => null)])
    if (result === null) {
      const reason = controller.signal.aborted ? String(controller.signal.reason?.message ?? controller.signal.reason ?? 'aborted') : 'aborted'
      throw new ChildError(`child for stage label ${JSON.stringify(request.label)} did not finish: ${reason}`, {
        code: controller.signal.reason?.message?.includes?.('timed out') ? 'CHILD_TIMEOUT' : 'CHILD_ABORTED',
        retryable: false,
        childId: activation.childId,
      })
    }
    if (result.stopReason !== 'completed') {
      const diagnostic = result.diagnostic === undefined ? '' : `: ${result.diagnostic}`
      throw new ChildError(
        `child ended with ${result.stopReason}${diagnostic}${outputText(result.output) === '' ? '' : `\nLast output:\n${bound(outputText(result.output), 1200)}`}`,
        { code: `CHILD_${String(result.stopReason).toUpperCase()}`, retryable: result.stopReason === 'error', childId: activation.childId },
      )
    }
    const text = outputText(result.output)
    return {
      value: normalizeValue(result, text, request.schema, {
        policy: request.schemaPolicy ?? 'fail',
        portable: outputSchema !== undefined,
        logger: options.logger,
      }),
      text,
      childId: activation.childId,
      attempts: 1,
      durationMs: Date.now() - started,
    }
  } finally {
    clearTimeout(timer)
    unlink()
    try {
      await activation.dispose()
    } catch (error) {
      options.logger?.warn?.(`orchestra: child dispose failed for ${request.label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * Turn a settled activation into the stage value: structured output first,
 * then JSON parsed from the final text, then the text itself.
 *
 * A value that violates the declared schema follows `schemaViolationPolicy`:
 * `fail` fails the stage (the original engine's `SchemaViolation`), `warn`
 * keeps the value and logs it. DSH validates the portable subset itself, so a
 * violation here is a constraint the subset cannot express (minimum, pattern,
 * …) or a fallback that never produced JSON.
 * @param {any} result
 * @param {string} text
 * @param {Record<string, any> | undefined} schema
 * @param {{policy: 'fail'|'warn', portable: boolean, logger?: any}} options
 */
function normalizeValue(result, text, schema, options) {
  const { policy, portable, logger } = options
  if (result.structured !== undefined) {
    if (schema !== undefined) enforceSchema(result.structured, schema, options)
    return result.structured
  }
  if (schema !== undefined) {
    const parsed = extractJson(text)
    if (parsed !== undefined) {
      enforceSchema(parsed, schema, options)
      return parsed
    }
    logger?.warn?.(`orchestra: child returned no structured value and no JSON was found in its text${portable ? '' : ' (the schema is not representable as a structured-output schema)'}`)
    return text
  }
  const parsed = extractJson(text)
  if (parsed !== undefined && parsed !== null && typeof parsed === 'object') return parsed
  return text
}

/** @param {unknown} value @param {Record<string, any>} schema @param {{policy: 'fail'|'warn', logger?: any}} options */
function enforceSchema(value, schema, options) {
  const violation = validateValue(value, schema)
  if (violation === undefined) return
  if (options.policy === 'warn') {
    options.logger?.warn?.(`orchestra: result violates its output schema: ${violation}`)
    return
  }
  throw new ChildError(`result violates its output schema: ${violation}`, { code: 'SCHEMA_VIOLATION', retryable: false })
}

/** @param {string} text @param {number} max */
function bound(text, max) {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated]`
}
