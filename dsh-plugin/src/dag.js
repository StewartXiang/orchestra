/**
 * DAG helpers: deterministic Kahn topological order, parallel waves, and
 * dependency bookkeeping. Pure functions over parsed stages.
 * @module dsh-orchestra/dag
 */

/**
 * @typedef {object} DagStage
 * @property {string} name
 * @property {string[]} [dependsOn]
 */

/**
 * Stable Kahn topological order; a cycle returns the involved names instead.
 * @param {DagStage[]} stages
 * @returns {{order: string[], cycle?: string[]}}
 */
export function topologicalOrder(stages) {
  /** @type {Map<string, number>} */
  const inDegree = new Map(stages.map((stage) => [stage.name, 0]))
  /** @type {Map<string, string[]>} */
  const dependents = new Map(stages.map((stage) => [stage.name, []]))
  for (const stage of stages) {
    for (const dependency of stage.dependsOn ?? []) {
      if (!inDegree.has(dependency)) continue
      inDegree.set(stage.name, (inDegree.get(stage.name) ?? 0) + 1)
      dependents.get(dependency)?.push(stage.name)
    }
  }
  /** @type {string[]} */
  const ready = stages.filter((stage) => inDegree.get(stage.name) === 0).map((stage) => stage.name)
  /** @type {string[]} */
  const order = []
  while (ready.length > 0) {
    const name = /** @type {string} */ (ready.shift())
    order.push(name)
    const next = []
    for (const dependent of dependents.get(name) ?? []) {
      const remaining = (inDegree.get(dependent) ?? 0) - 1
      inDegree.set(dependent, remaining)
      if (remaining === 0) next.push(dependent)
    }
    // Deterministic: declaration order decides among newly freed stages.
    next.sort((a, b) => indexOf(stages, a) - indexOf(stages, b))
    for (const item of next) ready.push(item)
  }
  if (order.length !== stages.length) {
    return { order, cycle: stages.filter((stage) => (inDegree.get(stage.name) ?? 0) > 0).map((stage) => stage.name) }
  }
  return { order }
}

/**
 * Group stages into waves of mutually independent work (dry-run display).
 * @param {DagStage[]} stages
 * @returns {string[][]}
 */
export function parallelWaves(stages) {
  /** @type {Map<string, number>} */
  const inDegree = new Map(stages.map((stage) => [stage.name, 0]))
  /** @type {Map<string, string[]>} */
  const dependents = new Map(stages.map((stage) => [stage.name, []]))
  for (const stage of stages) {
    for (const dependency of stage.dependsOn ?? []) {
      if (!inDegree.has(dependency)) continue
      inDegree.set(stage.name, (inDegree.get(stage.name) ?? 0) + 1)
      dependents.get(dependency)?.push(stage.name)
    }
  }
  const position = (name) => indexOf(stages, name)
  /** @type {string[][]} */
  const waves = []
  let ready = stages.filter((stage) => inDegree.get(stage.name) === 0).map((stage) => stage.name)
  while (ready.length > 0) {
    ready.sort((a, b) => position(a) - position(b))
    waves.push([...ready])
    const next = []
    for (const name of ready) {
      for (const dependent of dependents.get(name) ?? []) {
        const remaining = (inDegree.get(dependent) ?? 0) - 1
        inDegree.set(dependent, remaining)
        if (remaining === 0) next.push(dependent)
      }
    }
    ready = next
  }
  return waves
}

/** @param {DagStage[]} stages @param {string} name */
function indexOf(stages, name) {
  return stages.findIndex((stage) => stage.name === name)
}
