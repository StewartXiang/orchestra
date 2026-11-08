import { parsePipelineText } from '../src/parse.js'
import { resolveStageSchemas, validatePipeline } from '../src/validate.js'

/**
 * Parse, validate, and resolve a pipeline from YAML text.
 * @param {string} yaml
 * @param {Record<string, any>} [options]
 */
export async function prepare(yaml, options = {}) {
  const parsed = parsePipelineText(yaml)
  if ('error' in parsed) throw new Error(parsed.error)
  const baseDir = options.baseDir ?? process.cwd()
  const validation = await validatePipeline(parsed.document, { ...options, baseDir })
  const schemas = await resolveStageSchemas(validation, { baseDir })
  return { validation, schemas }
}

/**
 * A fake subagent registry whose handler answers each activation.
 * @param {(request: {label: string, prompt: string, schema?: Record<string, any>, childId: string, index: number}) => any} handler
 */
export function fakeSubagents(handler) {
  /** @type {any[]} */
  const activations = []
  let nextId = 1
  return {
    activations,
    getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }),
    list: () => ['spawn'],
    async startActivation(spec) {
      const childId = `child-${nextId++}`
      const prompt = spec.request.prompt.map((block) => block.text ?? '').join('\n')
      const answer = await handler({
        label: spec.label,
        prompt,
        schema: spec.request.outputSchema,
        childId,
        index: activations.length,
        request: spec.request,
      })
      const normalized = typeof answer === 'string' ? { text: answer } : answer
      const activation = {
        childId,
        messageId: `msg-${childId}`,
        result: Promise.resolve({
          output: normalized.structured === undefined ? [{ type: 'text', text: normalized.text ?? '' }] : [],
          ...(normalized.structured === undefined ? {} : { structured: normalized.structured }),
          stopReason: normalized.stopReason ?? 'completed',
          diagnostic: normalized.diagnostic,
        }),
        dispose: async () => {},
      }
      activations.push({ ...activation, prompt, label: spec.label })
      return activation
    },
  }
}

/** A minimal Host context for runtime tests. */
export function fakeContext(subagents, overrides = {}) {
  /** @type {Map<string, any>} */
  const services = new Map([
    ['subagents', subagents],
    ['userQuestions', undefined],
  ])
  return {
    subagents,
    logger: { info() {}, warn() {} },
    get: (name) => services.get(name),
    ...overrides,
  }
}

/** Collect the text of one prompt section by marker. */
export function extractJsonBlock(prompt, marker) {
  const index = prompt.indexOf(marker)
  if (index === -1) return undefined
  return prompt.slice(index + marker.length)
}

export const baseConfig = {
  subagentProvider: 'spawn',
  maxConcurrency: 4,
  maxTotalAgents: 32,
  maxStages: 64,
  stageTimeoutMs: 30000,
  maxAttempts: 2,
  backoffInitialMs: 0,
  backoffMaxMs: 0,
  backoffCoefficient: 2,
  maxInputChars: 4000,
  maxStateChars: 20000,
  approvals: 'auto',
  approvalTimeoutMs: 60000,
  maxRunMs: 0,
}
