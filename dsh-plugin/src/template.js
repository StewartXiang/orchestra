/**
 * `{{ ... }}` placeholder rendering for prompts, dynamic templates, and paths.
 *
 * Mirrors Orchestra's template contract: dotted variable lookup plus the
 * documented filters (`sha256`, `upper`, `lower`, `default("…")`); unknown
 * variables and filters fail loudly instead of rendering an empty string.
 * @module dsh-orchestra/template
 */

import { createHash } from 'node:crypto'

/** Raised for an unresolvable placeholder or unknown filter. */
export class TemplateError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'TemplateError'
  }
}

const PLACEHOLDER = /\{\{\s*([\s\S]+?)\s*\}\}/g
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$-]*(\.[A-Za-z_$][A-Za-z0-9_$-]*|\[[^\]]+\])*$/

/**
 * Render every placeholder in a string.
 * @param {string} template
 * @param {Record<string, unknown>} context
 * @returns {string}
 */
export function render(template, context) {
  return String(template).replace(PLACEHOLDER, (_match, expression) => {
    const value = evaluatePlaceholder(String(expression).trim(), context)
    return stringify(value)
  })
}

/**
 * Recursively render placeholders in strings inside objects and arrays.
 * @template T
 * @param {T} value
 * @param {Record<string, unknown>} context
 * @returns {T}
 */
export function renderDeep(value, context) {
  if (typeof value === 'string') return /** @type {any} */ (render(value, context))
  if (Array.isArray(value)) return /** @type {any} */ (value.map((item) => renderDeep(item, context)))
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const result = {}
    for (const [key, item] of Object.entries(value)) result[key] = renderDeep(item, context)
    return /** @type {any} */ (result)
  }
  return value
}

/**
 * Extract placeholder expressions without rendering them.
 * @param {string} template
 * @returns {string[]}
 */
export function collectPlaceholders(template) {
  return [...String(template).matchAll(PLACEHOLDER)].map((match) => match[1].trim())
}

/**
 * Render a value as text: objects and arrays become compact JSON.
 * @param {unknown} value
 */
export function stringify(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** @param {string} expression @param {Record<string, unknown>} context */
function evaluatePlaceholder(expression, context) {
  const parts = splitFilters(expression)
  const variable = parts[0].trim()
  const filters = parts.slice(1).map((part) => part.trim())
  let value
  try {
    value = resolveVariable(variable, context)
  } catch (error) {
    const hasDefault = filters.some((filter) => filter.startsWith('default'))
    if (!hasDefault) throw error
    value = undefined
  }
  for (const filter of filters) value = applyFilter(filter, value, expression)
  return value
}

/**
 * Split `value | filter` while ignoring pipes inside quoted strings.
 * @param {string} expression
 */
function splitFilters(expression) {
  /** @type {string[]} */
  const parts = []
  let current = ''
  let quote = ''
  for (let i = 0; i < expression.length; i += 1) {
    const char = expression[i]
    if (quote) {
      current += char
      if (char === '\\') {
        current += expression[i + 1] ?? ''
        i += 1
      } else if (char === quote) {
        quote = ''
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '|') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts
}

/** @param {string} variable @param {Record<string, unknown>} context */
function resolveVariable(variable, context) {
  if (!IDENTIFIER.test(variable)) {
    throw new TemplateError(`invalid template variable ${JSON.stringify(variable)}`)
  }
  const tokens = variable.match(/[A-Za-z_$][A-Za-z0-9_$-]*|\[[^\]]+\]/g) ?? []
  let current = context
  for (const token of tokens) {
    if (token.startsWith('[')) {
      const inner = token.slice(1, -1).trim()
      const key = /^['"]/.test(inner) ? inner.slice(1, -1) : /^\d+$/.test(inner) ? Number(inner) : inner
      if (current === null || typeof current !== 'object' || !(key in current)) {
        throw new TemplateError(`template variable ${JSON.stringify(variable)} is missing ${JSON.stringify(String(key))}`)
      }
      current = /** @type {any} */ (current)[key]
      continue
    }
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, token)) {
      throw new TemplateError(`template variable ${JSON.stringify(variable)} is missing ${JSON.stringify(token)}`)
    }
    current = /** @type {any} */ (current)[token]
  }
  return current
}

/** @param {string} filter @param {unknown} value @param {string} expression */
function applyFilter(filter, value, expression) {
  const name = filter.split('(')[0].trim()
  switch (name) {
    case 'sha256': {
      const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
      return createHash('sha256').update(text).digest('hex')
    }
    case 'upper':
      return stringify(value).toUpperCase()
    case 'lower':
      return stringify(value).toLowerCase()
    case 'json':
      return JSON.stringify(value ?? null)
    case 'default': {
      const match = /^default\s*\(\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)')\s*\)$/.exec(filter)
      if (!match) throw new TemplateError(`invalid default() filter ${JSON.stringify(filter)} in ${JSON.stringify(expression)}`)
      const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)
      if (empty) return match[1] ?? match[2]
      return value
    }
    default:
      throw new TemplateError(`unknown filter ${JSON.stringify(name)} in ${JSON.stringify(expression)}`)
  }
}
