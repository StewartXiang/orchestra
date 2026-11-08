/**
 * The JSONPath subset Orchestra's DSL uses for state data flow.
 *
 * Supported forms: `$`, `$.a.b`, `$['a-b']`, `$.a[0].b`, `$[0]`. Anything
 * outside that subset (filters, wildcards) is rejected so validation can tell
 * static data flow from an unanalyzable expression instead of silently writing
 * nowhere.
 * @module dsh-orchestra/jsonpath
 */

/**
 * Parse a `$`-rooted JSONPath into path segments.
 * @param {string} expr
 * @returns {(string|number)[] | null} segments, or null when the expression is not in the subset.
 */
export function parsePath(expr) {
  if (typeof expr !== 'string' || expr[0] !== '$') return null
  /** @type {(string|number)[]} */
  const segments = []
  let i = 1
  while (i < expr.length) {
    const ch = expr[i]
    if (ch === '.') {
      i += 1
      const start = i
      while (i < expr.length && /[A-Za-z0-9_-]/.test(expr[i])) i += 1
      if (i === start) return null
      segments.push(expr.slice(start, i))
      continue
    }
    if (ch === '[') {
      const close = expr.indexOf(']', i + 1)
      if (close === -1) return null
      const inner = expr.slice(i + 1, close).trim()
      if (/^\d+$/.test(inner)) {
        segments.push(Number(inner))
      } else if (
        (inner.startsWith("'") && inner.endsWith("'")) ||
        (inner.startsWith('"') && inner.endsWith('"'))
      ) {
        segments.push(inner.slice(1, -1))
      } else if (/^[A-Za-z0-9_-]+$/.test(inner)) {
        segments.push(inner)
      } else {
        return null
      }
      i = close + 1
      continue
    }
    return null
  }
  return segments
}

/**
 * Read a value by parsed segments; a missing path yields undefined.
 * @param {unknown} root
 * @param {(string|number)[]} segments
 */
export function readSegments(root, segments) {
  let current = root
  for (const segment of segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return undefined
      current = current[segment]
    } else {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
      current = current[segment]
    }
  }
  return current
}

/**
 * Read a `$`-rooted path; unparsable or missing paths yield undefined.
 * @param {unknown} root
 * @param {string} expr
 */
export function getPath(root, expr) {
  const segments = parsePath(expr)
  if (segments === null) return undefined
  return readSegments(root, segments)
}

/**
 * Write a value at a `$`-rooted path, creating intermediate containers.
 * @param {Record<string, any>} root
 * @param {string} expr
 * @param {unknown} value
 */
export function setPath(root, expr, value) {
  const segments = parsePath(expr)
  if (segments === null || segments.length === 0) {
    throw new Error(`cannot write to invalid JSONPath ${JSON.stringify(expr)}`)
  }
  let current = root
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]
    const next = segments[index + 1]
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) {
        throw new Error(`path ${JSON.stringify(expr)} expects an array at segment ${index}`)
      }
      while (current.length <= segment) current.push(null)
      const isArray = Array.isArray(current[segment])
      if (current[segment] === null || typeof current[segment] !== 'object' || isArray !== (typeof next === 'number')) {
        current[segment] = typeof next === 'number' ? [] : {}
      }
      current = current[segment]
    } else {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) {
        throw new Error(`path ${JSON.stringify(expr)} expects an object at segment ${index}`)
      }
      const isArray = Array.isArray(current[segment])
      if (current[segment] === undefined || current[segment] === null || typeof current[segment] !== 'object' || isArray !== (typeof next === 'number')) {
        current[segment] = typeof next === 'number' ? [] : {}
      }
      current = current[segment]
    }
  }
  const last = segments.at(-1)
  if (typeof last === 'number') {
    if (!Array.isArray(current)) throw new Error(`path ${JSON.stringify(expr)} expects an array at its end`)
    while (current.length <= last) current.push(null)
    current[last] = value
  } else {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      throw new Error(`path ${JSON.stringify(expr)} expects an object at its end`)
    }
    current[last] = value
  }
}

/**
 * Whether one path is a prefix of the other.
 * @param {(string|number)[]} a
 * @param {(string|number)[]} b
 */
export function pathsOverlap(a, b) {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i += 1) if (a[i] !== b[i]) return false
  return true
}
