/**
 * Schema resolution and structural validation for stage input/output contracts.
 *
 * Orchestra lets a stage point at a schema with `$ref` (`#/…` inside the
 * pipeline document, or `file.yaml#/Pointer`). DSH subagents accept only an
 * object-rooted JSON Schema subset, so this module resolves references, strips
 * unsupported keywords, and validates JSON values with the resolved schema for
 * the text-output fallback.
 * @module dsh-orchestra/schema
 */

import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { parse } from 'yaml'

/** Raised when a schema reference cannot be resolved. */
export class SchemaReferenceError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'SchemaReferenceError'
  }
}

/**
 * Resolve every `$ref` in a stage schema.
 * @param {unknown} schema
 * @param {{document: Record<string, any>, baseDir?: string}} options
 * @returns {Promise<Record<string, any>>}
 */
export async function resolveSchema(schema, options) {
  if (schema === undefined || schema === null) return {}
  if (typeof schema !== 'object' || Array.isArray(schema)) {
    throw new SchemaReferenceError('schema must be a YAML mapping')
  }
  /** @type {Map<string, Record<string, any>>} */
  const loaded = new Map()
  const rootContext = { document: options.document ?? {}, baseDir: options.baseDir ?? process.cwd() }
  return /** @type {Record<string, any>} */ (await walk(schema, 0, rootContext))

  /**
   * @param {any} node
   * @param {number} depth
   * @param {{document: any, baseDir: string}} context
   * @returns {Promise<any>}
   */
  async function walk(node, depth, context) {
    if (depth > 32) throw new SchemaReferenceError('schema $ref nesting exceeds 32 levels')
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return Promise.all(node.map((item) => walk(item, depth + 1, context)))
    if (typeof node.$ref === 'string') {
      const resolved = await dereference(node.$ref, depth + 1, context)
      const { $ref: _ref, ...siblings } = node
      return walk({ ...resolved.value, ...siblings }, depth + 1, resolved.context)
    }
    /** @type {Record<string, any>} */
    const result = {}
    for (const [key, value] of Object.entries(node)) result[key] = await walk(value, depth + 1, context)
    return result
  }

  /**
   * Resolve one reference, returning both the value and the document context
   * the value came from (local `#/...` refs inside an external file stay local
   * to that file).
   * @param {string} reference
   * @param {number} depth
   * @param {{document: any, baseDir: string}} context
   */
  async function dereference(reference, depth, context) {
    const separator = reference.indexOf('#')
    const filePart = separator === -1 ? reference : reference.slice(0, separator)
    const pointer = separator === -1 ? '' : reference.slice(separator + 1)
    let targetContext = context
    if (filePart !== '') {
      const candidates = schemaCandidates(context.baseDir, filePart)
      const cached = [...loaded.keys()].find((candidate) => candidates.includes(candidate))
      let path = cached
      if (path === undefined) {
        let text
        let lastError
        for (const candidate of candidates) {
          try {
            text = await readFile(candidate, 'utf8')
            path = candidate
            break
          } catch (error) {
            lastError = error
          }
        }
        if (path === undefined || text === undefined) {
          throw new SchemaReferenceError(`cannot read schema file ${JSON.stringify(filePart)} below ${context.baseDir}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
        }
        loaded.set(path, parse(text))
      }
      targetContext = { document: loaded.get(path), baseDir: dirname(path) }
    }
    if (targetContext.document === undefined) {
      throw new SchemaReferenceError(`cannot resolve $ref ${JSON.stringify(reference)}: no pipeline document is available`)
    }
    const value = followPointer(targetContext.document, pointer)
    if (value === undefined) {
      throw new SchemaReferenceError(`cannot resolve $ref ${JSON.stringify(reference)}: pointer ${JSON.stringify(pointer)} is missing`)
    }
    return { value: await walk(value, depth, targetContext), context: targetContext }
  }
}

/**
 * Candidate locations for a relative schema reference: the pipeline's directory
 * first, then its ancestors (pipelines in `examples/` commonly reference a
 * repository-root `config/` file).
 * @param {string} base
 * @param {string} filePart
 */
export function schemaCandidates(base, filePart) {
  if (isAbsolute(filePart)) return [filePart]
  const candidates = []
  let directory = resolve(base)
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(resolve(directory, filePart))
    const parent = resolve(directory, '..')
    if (parent === directory) break
    directory = parent
  }
  return candidates
}

/**
 * Follow an RFC 6901 JSON pointer inside a document.
 * @param {unknown} document
 * @param {string} pointer e.g. `/ReviewResult` or empty
 */
export function followPointer(document, pointer) {
  if (pointer === '' || pointer === '/') return document
  if (!pointer.startsWith('/')) return undefined
  let current = document
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (current === null || typeof current !== 'object') return undefined
    current = /** @type {any} */ (current)[key]
    if (current === undefined) return undefined
  }
  return current
}

/**
 * Reduce a resolved schema to the object-rooted subset a DSH subagent accepts.
 * Returns null when the schema cannot be expressed as that subset (then the
 * caller validates the returned value itself).
 * @param {unknown} schema
 * @returns {Record<string, any> | null}
 */
export function toSubagentSchema(schema) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return null
  const converted = convert(/** @type {any} */ (schema), 0)
  if (converted === null || converted.type !== 'object') return null
  return converted
}

/** @param {any} node @param {number} depth */
function convert(node, depth) {
  if (depth > 24 || node === null || typeof node !== 'object' || Array.isArray(node)) return null
  const result = {}
  if (Array.isArray(node.type)) {
    const branches = node.type.map((type) => convert({ ...node, type }, depth + 1)).filter(Boolean)
    if (branches.length === 1) return branches[0]
    return { oneOf: branches }
  }
  if (typeof node.type === 'string') {
    if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(node.type)) return null
    result.type = node.type
  }
  if (node.const !== undefined) result.const = node.const
  if (Array.isArray(node.enum)) result.enum = node.enum
  if (Array.isArray(node.oneOf)) {
    const branches = node.oneOf.map((branch) => convert(branch, depth + 1))
    if (branches.some((branch) => branch === null)) return null
    result.oneOf = branches
    return result
  }
  if (result.type === 'object') {
    result.properties = {}
    for (const [key, value] of Object.entries(node.properties ?? {})) {
      const property = convert(value, depth + 1)
      if (property === null) return null
      result.properties[key] = property
    }
    if (Array.isArray(node.required) && node.required.length > 0) result.required = [...node.required]
    if (node.additionalProperties === false) result.additionalProperties = false
    else if (node.additionalProperties !== undefined && typeof node.additionalProperties === 'object') {
      const extra = convert(node.additionalProperties, depth + 1)
      if (extra !== null) result.additionalProperties = extra
    }
    if (Object.keys(result.properties).length === 0 && !result.required) return null
    return result
  }
  if (result.type === 'array') {
    if (node.items === undefined) return null
    const items = convert(node.items, depth + 1)
    if (items === null) return null
    result.items = items
    return result
  }
  if (result.type === undefined && result.const === undefined && result.enum === undefined && result.oneOf === undefined) {
    return null
  }
  return result
}

/**
 * Validate a value against an (already resolved) JSON Schema subset.
 * Covers type, properties, required, additionalProperties, items, enum, const,
 * oneOf, minimum/maximum, pattern, and nullable type arrays.
 * @param {unknown} value
 * @param {Record<string, any>} schema
 * @returns {string | undefined} the first violation, if any
 */
export function validateValue(value, schema) {
  return check(value, schema, '$', 0)
}

/** @param {unknown} value @param {any} schema @param {string} path @param {number} depth */
function check(value, schema, path, depth) {
  if (depth > 40 || schema === null || typeof schema !== 'object') return undefined
  if (schema.oneOf !== undefined) {
    const failures = schema.oneOf.map((branch) => check(value, branch, path, depth + 1))
    if (failures.every((failure) => failure !== undefined)) {
      return `${path}: value matches none of the allowed shapes`
    }
    return undefined
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    return `${path}: must equal ${JSON.stringify(schema.const)}`
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    return `${path}: must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}`
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value
    const matches = types.some((type) => {
      if (type === actual) return true
      if (type === 'number' && actual === 'integer') return true
      if (type === 'integer' && actual === 'number') return false
      return false
    })
    if (!matches) return `${path}: expected ${types.join(' | ')}, got ${actual}`
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path}: must be >= ${schema.minimum}`
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path}: must be <= ${schema.maximum}`
  }
  if (typeof value === 'string' && typeof schema.pattern === 'string') {
    if (!new RegExp(schema.pattern).test(value)) return `${path}: does not match pattern ${JSON.stringify(schema.pattern)}`
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let index = 0; index < value.length; index += 1) {
      const failure = check(value[index], schema.items, `${path}[${index}]`, depth + 1)
      if (failure !== undefined) return failure
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) return `${path}: missing required property ${JSON.stringify(key)}`
    }
    const properties = schema.properties ?? {}
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        const failure = check(item, properties[key], `${path}.${key}`, depth + 1)
        if (failure !== undefined) return failure
      } else if (schema.additionalProperties === false) {
        return `${path}: unexpected property ${JSON.stringify(key)}`
      } else if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === 'object') {
        const failure = check(item, schema.additionalProperties, `${path}.${key}`, depth + 1)
        if (failure !== undefined) return failure
      }
    }
  }
  return undefined
}

/**
 * Extract the first JSON object or array from model text (code fences allowed).
 * @param {string} text
 * @returns {unknown | undefined}
 */
export function extractJson(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  const candidates = [trimmed]
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/g
  for (const match of trimmed.matchAll(fence)) candidates.push(match[1].trim())
  const balanced = firstBalanced(trimmed)
  if (balanced !== undefined) candidates.push(balanced)
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      return JSON.parse(candidate)
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

/** @param {string} text */
function firstBalanced(text) {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{' && text[start] !== '[') continue
    const open = text[start]
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i += 1) {
      const char = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === open) depth += 1
      else if (char === close) {
        depth -= 1
        if (depth === 0) {
          const candidate = text.slice(start, i + 1)
          try {
            JSON.parse(candidate)
            return candidate
          } catch {
            break
          }
        }
      }
    }
  }
  return undefined
}

/** Resolve a schema base directory from a pipeline path. @param {string | undefined} path */
export function schemaBaseDir(path) {
  return path === undefined ? process.cwd() : dirname(path)
}
