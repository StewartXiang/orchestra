/**
 * Pipeline validation: the Orchestra JSON Schema plus the static checks its
 * validator performs, adapted to what the DSH runtime can honor.
 *
 * Validation never stops at the first problem: structural failures are
 * reported together, semantic checks run only when the structure is sound, and
 * every DSH-specific limitation surfaces as a warning (or an error when the
 * pipeline cannot run at all).
 * @module dsh-orchestra/validate
 */

import { readFile } from 'node:fs/promises'
import { parse } from 'yaml'
import Ajv2020 from 'ajv/dist/2020.js'
import { parallelWaves, topologicalOrder } from './dag.js'
import { validateExpression } from './expr.js'
import { parsePath, pathsOverlap } from './jsonpath.js'
import { collectPlaceholders } from './template.js'

const SCHEMA_URL = new URL('../schema/pipeline.schema.json', import.meta.url)
const SUPPORTED_API_VERSIONS = new Set(['orchestra.io/v1'])
const DNS1123 = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
const DURATION = /^(\d+)(ns|us|ms|s|m|h|d|w)$/
const DURATION_UNITS = { ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600, d: 86400, w: 604800 }

const EXECUTION_KEYS = ['agent', 'agents', 'childWorkflow', 'approval', 'dynamic', 'loop', 'reviewGate']

/** @type {import('ajv').ValidateFunction | undefined} */
let compiled

/** Load and compile the vendored schema once. */
async function validator() {
  if (compiled !== undefined) return compiled
  const schema = JSON.parse(await readFile(SCHEMA_URL, 'utf8'))
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false, allowUnionTypes: true, verbose: false })
  compiled = ajv.compile(schema)
  return compiled
}

/**
 * @typedef {object} PipelineValidation
 * @property {string[]} errors
 * @property {string[]} warnings
 * @property {Record<string, any>} document
 * @property {Record<string, any>} spec
 * @property {Record<string, any>[]} stages
 * @property {Record<string, any>} stageMap
 * @property {Record<string, any>} agents
 * @property {string[]} order
 * @property {string[][]} waves
 * @property {Set<string>} bodyStages
 * @property {string} name
 */

/**
 * Validate a parsed pipeline document.
 * @param {Record<string, any>} document
 * @param {{baseDir?: string, providerNames?: string[]}} [options]
 * @returns {Promise<PipelineValidation>}
 */
export async function validatePipeline(document, options = {}) {
  /** @type {string[]} */
  const errors = []
  /** @type {string[]} */
  const warnings = []
  const empty = {
    errors,
    warnings,
    document,
    spec: /** @type {Record<string, any>} */ ({}),
    stages: [],
    stageMap: {},
    agents: {},
    order: [],
    waves: [],
    bodyStages: new Set(),
    name: 'pipeline',
  }

  const validate = await validator()
  const clean = stripNulls(document)
  if (!validate(clean)) {
    for (const issue of validate.errors ?? []) {
      errors.push(formatAjvError(issue))
    }
    return empty
  }

  const apiVersion = document.apiVersion
  if (!SUPPORTED_API_VERSIONS.has(apiVersion)) {
    errors.push(`unsupported apiVersion ${JSON.stringify(apiVersion)}; supported: ${[...SUPPORTED_API_VERSIONS].join(', ')}`)
    return empty
  }

  const spec = document.spec
  const agents = spec.agents ?? {}
  const rawStages = spec.pipeline?.stages ?? []
  const stageMap = {}
  /** @type {Set<string>} */
  const seen = new Set()

  /** @type {Record<string, any>[]} */
  const stages = rawStages.map((stage, position) => normalizeStage(stage, position))
  for (const stage of stages) {
    if (seen.has(stage.name)) errors.push(`duplicate stage name ${JSON.stringify(stage.name)}`)
    seen.add(stage.name)
    stageMap[stage.name] = stage
    if (!DNS1123.test(stage.name)) {
      errors.push(`stage ${JSON.stringify(stage.name)} is not a DNS-1123 name (lowercase letters, digits, hyphens, at most 63 characters)`)
    }
  }

  const result = { ...empty, spec, stages, stageMap, agents, name: document.metadata?.name ?? 'pipeline' }
  if (errors.length > 0) return result

  const uses = (stage) => EXECUTION_KEYS.filter((key) => stage[key] !== undefined)
  for (const stage of stages) {
    const kinds = uses(stage)
    if (kinds.length === 0) errors.push(`stage ${JSON.stringify(stage.name)} declares no execution body (agent, agents, agentSelector, approval, dynamic, loop, or reviewGate)`)
    if (kinds.length > 1) errors.push(`stage ${JSON.stringify(stage.name)} declares conflicting execution bodies: ${kinds.join(', ')}; choose exactly one`)
    if (stage.childWorkflow !== undefined) {
      errors.push(`stage ${JSON.stringify(stage.name)} uses childWorkflow, which this runtime does not execute; inline the stages or use a separate orchestra call`)
    }
  }

  result.bodyStages = collectBodyStages(stages, stageMap)
  checkDag(stages, stageMap, errors, warnings, result.bodyStages)
  const { order, cycle } = topologicalOrder(stages)
  if (cycle !== undefined) {
    errors.push(`dependency cycle detected among stages: ${cycle.join(', ')}`)
  }
  // Loop/gate bodies are owned by their enclosing construct; the plan shows the
  // main DAG only, with body stages listed separately.
  result.order = order.filter((name) => !result.bodyStages.has(name))
  result.waves = parallelWaves(stages.filter((stage) => !result.bodyStages.has(stage.name)))

  checkAgents(stages, stageMap, agents, errors, warnings)
  checkDataFlow(stages, errors, warnings, result.bodyStages)
  checkSecrets(stages, spec.secrets ?? [], errors)
  checkTimeouts(stages, errors)
  checkParameters(stages, spec.parameters ?? [], errors)
  checkConditions(stages, errors)
  checkCompensation(spec.pipeline?.compensation, stageMap, agents, errors)
  checkLoops(stages, stageMap, errors, warnings)
  checkDshCompatibility(spec, stages, agents, warnings, options)

  return result
}

/**
 * Defaults applied by the original engine when a field is omitted.
 * @param {Record<string, any>} stage
 * @param {number} position
 */
export function normalizeStage(stage, position = 0) {
  return {
    ...stage,
    position,
    dependsOn: Array.isArray(stage.dependsOn) ? [...stage.dependsOn] : [],
    onFailure: stage.onFailure ?? 'fail',
    aggregateStrategy: stage.aggregateStrategy ?? 'all',
    schemaViolationPolicy: stage.schemaViolationPolicy ?? 'fail',
    requireUpstream: stage.requireUpstream === true,
    priority: stage.priority ?? 50,
  }
}

/**
 * The output path a stage writes to.
 * @param {Record<string, any>} stage
 */
export function outputPathOf(stage) {
  const output = stage.output
  if (typeof output === 'string' && output !== '') return output
  if (output !== null && typeof output === 'object' && typeof output.path === 'string') return output.path
  return `$.${stage.name}`
}

/** Collect stage names executed inside a loop or reviewGate body. @param {Record<string, any>[]} stages @param {Record<string, any>} stageMap */
export function collectBodyStages(stages, stageMap) {
  /** @type {Set<string>} */
  const body = new Set()
  for (const stage of stages) {
    for (const name of stage.loop?.body ?? []) body.add(name)
    for (const name of stage.reviewGate?.retest ?? []) body.add(name)
  }
  return body
}

/** @param {unknown} value */
function stripNulls(value) {
  if (Array.isArray(value)) return value.map(stripNulls)
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const result = {}
    for (const [key, item] of Object.entries(value)) if (item !== null) result[key] = stripNulls(item)
    return result
  }
  return value
}

/** @param {import('ajv').ErrorObject} issue */
function formatAjvError(issue) {
  const path = issue.instancePath === '' ? '(root)' : issue.instancePath.replaceAll('/', '.').replace(/^\./, '')
  if (issue.keyword === 'unevaluatedProperties' && typeof issue.params === 'object' && issue.params !== null) {
    return `[${path}] unknown field ${JSON.stringify(/** @type {any} */ (issue.params).unevaluatedProperty)}`
  }
  if (issue.keyword === 'additionalProperties' && typeof issue.params === 'object' && issue.params !== null) {
    return `[${path}] unknown property ${JSON.stringify(/** @type {any} */ (issue.params).additionalProperty)}`
  }
  return `[${path}] ${issue.message}`
}

/** @param {Record<string, any>[]} stages @param {Record<string, any>} stageMap @param {string[]} errors @param {string[]} warnings @param {Set<string>} bodyStages */
function checkDag(stages, stageMap, errors, warnings, bodyStages) {
  /** @type {Set<string>} */
  const hasDependents = new Set()
  for (const stage of stages) {
    for (const dependency of stage.dependsOn) {
      if (!stageMap[dependency]) errors.push(`stage ${JSON.stringify(stage.name)}: dependsOn references unknown stage ${JSON.stringify(dependency)}`)
      hasDependents.add(dependency)
    }
  }
  if (stages.length > 1) {
    for (const stage of stages) {
      if (stage.dependsOn.length === 0 && !hasDependents.has(stage.name) && !bodyStages.has(stage.name)) {
        warnings.push(`stage ${JSON.stringify(stage.name)} looks orphaned (no dependencies and no dependents)`)
      }
    }
  }
}

/** @param {Record<string, any>[]} stages @param {Record<string, any>} stageMap @param {Record<string, any>} agents @param {string[]} errors @param {string[]} warnings */
function checkAgents(stages, stageMap, agents, errors, warnings) {
  const agentNames = Object.keys(agents)
  const requireAgent = (stage, name) => {
    if (typeof name !== 'string' || name === '') return
    if (!agents[name]) errors.push(`stage ${JSON.stringify(stage.name)}: agent ${JSON.stringify(name)} is not declared under spec.agents`)
  }
  const checkSelector = (stage, selector) => {
    if (selector === undefined) return
    if (JSON.stringify(selector).includes('{{')) return
    const role = selector.role
    const capabilities = selector.capabilities ?? []
    const matches = agentNames.filter((name) => {
      const agent = agents[name]
      if (role !== undefined && String(agent.role) !== String(role)) return false
      return capabilities.every((capability) => (agent.capabilities ?? []).includes(capability))
    })
    if (matches.length === 0) {
      warnings.push(`stage ${JSON.stringify(stage.name)}: agentSelector ${JSON.stringify(selector)} matches no declared agent`)
    }
  }
  for (const stage of stages) {
    requireAgent(stage, stage.agent)
    for (const name of stage.agents ?? []) requireAgent(stage, name)
    checkSelector(stage, stage.agentSelector)
    if (stage.dynamic?.template !== undefined) {
      const template = stage.dynamic.template
      requireAgent(stage, template.agent)
      checkSelector(stage, template.agentSelector)
      if (template.agent === undefined && template.agentSelector === undefined) {
        errors.push(`stage ${JSON.stringify(stage.name)}: dynamic.template needs an agent or agentSelector`)
      }
    }
    if (stage.reviewGate !== undefined) {
      requireAgent(stage, stage.reviewGate.agent)
      checkSelector(stage, stage.reviewGate.agentSelector)
      for (const [owner, name] of Object.entries(stage.reviewGate.routing ?? {})) {
        if (!agents[name]) errors.push(`stage ${JSON.stringify(stage.name)}: reviewGate.routing[${JSON.stringify(owner)}] targets undeclared agent ${JSON.stringify(name)}`)
      }
    }
  }
  const counts = { mcp: 0, queue: 0, concurrency: 0 }
  for (const agent of Object.values(agents)) {
    if (agent.mcpEndpoint !== undefined) counts.mcp += 1
    if (agent.taskQueue !== undefined) counts.queue += 1
    if (agent.maxConcurrency !== undefined) counts.concurrency += 1
  }
  if (counts.mcp > 0) warnings.push(`${counts.mcp} agent(s) declare mcpEndpoint, which DSH ignores: children are spawned directly`)
  if (counts.queue > 0) warnings.push(`${counts.queue} agent(s) declare taskQueue, which DSH ignores: there are no Temporal queues`)
  if (counts.concurrency > 0) warnings.push(`${counts.concurrency} agent(s) declare maxConcurrency, which is advisory here: parallelism follows the tool configuration`)
}

/**
 * @param {Record<string, any>[]} stages
 * @param {string[]} errors
 * @param {string[]} warnings
 * @param {Set<string>} bodyStages stages executed inside a loop or review gate
 */
function checkDataFlow(stages, errors, warnings, bodyStages) {
  /** @type {Record<string, string>} */
  const declaredOutputs = {}
  let loopRewrites = 0
  for (const stage of stages) {
    const path = outputPathOf(stage)
    const segments = parsePath(path)
    if (segments === null) {
      errors.push(`stage ${JSON.stringify(stage.name)}: output path ${JSON.stringify(path)} is outside the supported JSONPath subset`)
      continue
    }
    for (const [otherName, otherPath] of Object.entries(declaredOutputs)) {
      const otherSegments = parsePath(otherPath)
      if (otherSegments === null || !pathsOverlap(segments, otherSegments)) continue
      // A loop body rewrites state on purpose: bodies run sequentially, so this
      // is the sanctioned rework path rather than a concurrent clobber.
      if (bodyStages.has(stage.name) || bodyStages.has(otherName)) {
        loopRewrites += 1
        continue
      }
      errors.push(`stage ${JSON.stringify(stage.name)} output ${JSON.stringify(path)} conflicts with stage ${JSON.stringify(otherName)} output ${JSON.stringify(otherPath)}`)
    }
    declaredOutputs[stage.name] = path
  }
  if (loopRewrites > 0) {
    warnings.push(`${loopRewrites} loop-body stage(s) rewrite a state path declared earlier; loop bodies run sequentially, so rework-by-rewrite is allowed`)
  }
  for (const stage of stages) {
    if (typeof stage.input !== 'string') continue
    if (!stage.input.startsWith('$.')) continue
    if (stage.input.startsWith('$.params.')) continue
    const covered = Object.values(declaredOutputs).some((output) => stage.input === output || stage.input.startsWith(`${output}.`))
    if (!covered) warnings.push(`stage ${JSON.stringify(stage.name)}: input ${JSON.stringify(stage.input)} is not produced by any stage output; it resolves to undefined unless a parameter provides it`)
  }
}

/** @param {Record<string, any>[]} stages @param {any[]} secrets @param {string[]} errors */
function checkSecrets(stages, secrets, errors) {
  const declared = new Set(secrets.map((secret) => secret.name))
  for (const stage of stages) {
    if (typeof stage.input !== 'string') continue
    for (const match of stage.input.matchAll(/\$\{secrets\.([A-Za-z0-9_-]+)\}/g)) {
      if (!declared.has(match[1])) errors.push(`stage ${JSON.stringify(stage.name)} references undeclared secret ${JSON.stringify(match[1])}`)
    }
  }
}

/** @param {Record<string, any>[]} stages @param {string[]} errors */
function checkTimeouts(stages, errors) {
  for (const stage of stages) {
    const timeouts = stage.timeouts
    if (timeouts === undefined) continue
    const heartbeat = seconds(timeouts.heartbeat)
    const startToClose = seconds(timeouts.startToClose)
    const scheduleToClose = seconds(timeouts.scheduleToClose)
    if (heartbeat !== undefined && startToClose !== undefined && heartbeat >= startToClose) {
      errors.push(`stage ${JSON.stringify(stage.name)}: heartbeat (${timeouts.heartbeat}) must be less than startToClose (${timeouts.startToClose})`)
    }
    if (startToClose !== undefined && scheduleToClose !== undefined && startToClose > scheduleToClose) {
      errors.push(`stage ${JSON.stringify(stage.name)}: startToClose (${timeouts.startToClose}) must not exceed scheduleToClose (${timeouts.scheduleToClose})`)
    }
  }
}

/** @param {string | undefined} value */
export function seconds(value) {
  if (typeof value !== 'string') return undefined
  const match = DURATION.exec(value)
  if (!match) return undefined
  return Number(match[1]) * DURATION_UNITS[match[2]]
}

/** @param {Record<string, any>[]} stages @param {any[]} parameters @param {string[]} errors */
function checkParameters(stages, parameters, errors) {
  const declared = new Set(parameters.map((parameter) => parameter.name))
  for (const stage of stages) {
    for (const value of [stage.input, stage.condition, stage.idempotencyKey, stage.prompt]) {
      if (typeof value !== 'string') continue
      for (const expression of collectPlaceholders(value)) {
        const variable = expression.split('|')[0].trim()
        if (variable.startsWith('params.')) {
          const key = variable.slice('params.'.length)
          if (!declared.has(key)) errors.push(`stage ${JSON.stringify(stage.name)}: template {{ ${expression} }} references undeclared parameter ${JSON.stringify(key)}`)
        }
      }
    }
  }
}

/** @param {Record<string, any>[]} stages @param {string[]} errors */
function checkConditions(stages, errors) {
  for (const stage of stages) {
    if (typeof stage.condition === 'string') {
      const invalid = validateExpression(stage.condition)
      if (invalid !== undefined) errors.push(`stage ${JSON.stringify(stage.name)} condition: ${invalid}`)
    }
    if (typeof stage.loop?.condition === 'string') {
      const invalid = validateExpression(stage.loop.condition)
      if (invalid !== undefined) errors.push(`stage ${JSON.stringify(stage.name)} loop.condition: ${invalid}`)
    }
  }
}

/** @param {any} compensation @param {Record<string, any>} stageMap @param {Record<string, any>} agents @param {string[]} errors */
function checkCompensation(compensation, stageMap, agents, errors) {
  if (compensation === undefined) return
  for (const action of compensation.actions ?? []) {
    if (!stageMap[action.forStage]) errors.push(`compensation action forStage ${JSON.stringify(action.forStage)} is not a declared stage`)
    if (!agents[action.agent]) errors.push(`compensation action for ${JSON.stringify(action.forStage)}: agent ${JSON.stringify(action.agent)} is not declared under spec.agents`)
  }
}

/** @param {Record<string, any>[]} stages @param {Record<string, any>} stageMap @param {string[]} errors @param {string[]} warnings */
function checkLoops(stages, stageMap, errors, warnings) {
  /** @type {Map<string, string>} */
  const owners = new Map()
  for (const stage of stages) {
    for (const name of stage.loop?.body ?? []) {
      if (!stageMap[name]) {
        errors.push(`stage ${JSON.stringify(stage.name)}: loop.body references unknown stage ${JSON.stringify(name)}`)
        continue
      }
      if (owners.has(name)) warnings.push(`stage ${JSON.stringify(name)} is a body stage of both ${JSON.stringify(owners.get(name))} and ${JSON.stringify(stage.name)}; it runs only inside the first loop encountered`)
      else owners.set(name, stage.name)
      if (name === stage.name) errors.push(`stage ${JSON.stringify(stage.name)}: loop.body cannot contain the loop stage itself`)
    }
    for (const name of stage.reviewGate?.retest ?? []) {
      if (!stageMap[name]) errors.push(`stage ${JSON.stringify(stage.name)}: reviewGate.retest references unknown stage ${JSON.stringify(name)}`)
      else if (owners.has(name)) warnings.push(`stage ${JSON.stringify(name)} is both a reviewGate retest stage and a body stage of ${JSON.stringify(owners.get(name))}`)
      else owners.set(name, stage.name)
    }
  }
}

/** @param {Record<string, any>} spec @param {Record<string, any>[]} stages @param {Record<string, any>} agents @param {string[]} warnings @param {{providerNames?: string[]}} options */
function checkDshCompatibility(spec, stages, agents, warnings, options) {
  for (const [name, agent] of Object.entries(agents)) {
    if (agent.provider !== undefined && options.providerNames !== undefined && !options.providerNames.includes(agent.provider)) {
      warnings.push(`agent ${JSON.stringify(name)}: LLM provider ${JSON.stringify(agent.provider)} is not registered in this DSH profile`)
    }
    if (agent.model !== undefined && agent.provider === undefined) {
      warnings.push(`agent ${JSON.stringify(name)}: model ${JSON.stringify(agent.model)} is applied without a provider override; it must exist on the session's provider`)
    }
    if (agent.agentPreset !== undefined && agent.agentPreset !== '') {
      // A preset mounts its own tools/persona; the runtime passes it through.
    }
  }
  const stageCounts = { artifacts: 0, cache: 0, approval: 0 }
  for (const stage of stages) {
    if (stage.artifacts !== undefined) stageCounts.artifacts += 1
    if (stage.cache?.enabled === true) stageCounts.cache += 1
    if (stage.approval !== undefined) stageCounts.approval += 1
  }
  if (stageCounts.artifacts > 0) warnings.push(`${stageCounts.artifacts} stage(s) declare artifacts; this runtime records them in the result but does not collect files`)
  if (stageCounts.cache > 0) warnings.push(`${stageCounts.cache} stage(s) enable cache; every run spawns fresh subagents instead of reusing results`)
  if (stageCounts.approval > 0) warnings.push(`${stageCounts.approval} stage(s) use approval; the gate asks through DSH user questions (or auto-approves when configured)` )
  if (spec.pipeline?.schedule !== undefined) warnings.push('pipeline.schedule is ignored; use DSH scheduled tasks to trigger a run')
  if (spec.global?.notification !== undefined) warnings.push('spec.global.notification is ignored; DSH has no notification channels')
}

/**
 * Load optional review schemas referenced by stages; failures are validation errors.
 * @param {PipelineValidation} validation
 * @param {{baseDir?: string}} options
 */
export async function resolveStageSchemas(validation, options = {}) {
  const { resolveSchema } = await import('./schema.js')
  /** @type {Map<string, Record<string, any>>} */
  const schemas = new Map()
  for (const stage of validation.stages) {
    const candidates = [
      [stage, stage.outputSchema],
      [stage.dynamic?.template, stage.dynamic?.template?.outputSchema],
      [stage.reviewGate, stage.reviewGate?.outputSchema],
    ]
    for (const [owner, schema] of candidates) {
      if (schema === undefined) continue
      try {
        const resolved = await resolveSchema(schema, { document: validation.document, baseDir: options.baseDir })
        schemas.set(schemaKey(owner, stage, schema), resolved)
      } catch (error) {
        validation.errors.push(`stage ${JSON.stringify(stage.name)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return schemas
}

/** @param {any} owner @param {Record<string, any>} stage @param {unknown} schema */
function schemaKey(owner, stage, schema) {
  if (owner === stage) return stage.name
  if (owner === stage.dynamic?.template) return `${stage.name}#template`
  return `${stage.name}#reviewGate`
}

/** Parse a review schema file used only for validation convenience. @param {string} path */
export async function loadYamlFile(path) {
  return parse(await readFile(path, 'utf8'))
}
