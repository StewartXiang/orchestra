/**
 * Sandboxed evaluator for Orchestra `condition` expressions.
 *
 * The DSL documents a CEL subset: comparisons, boolean operators, `in`,
 * `matches(text, pattern)`, and `size(value)`. This module implements exactly
 * that surface with a hand-written tokenizer and recursive-descent parser — no
 * JavaScript evaluation, so a pipeline file cannot execute arbitrary code in
 * the Host process.
 * @module dsh-orchestra/expr
 */

/** Error raised for a syntactically invalid or unrepresentable expression. */
export class ExpressionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'ExpressionError'
  }
}

const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'true', 'false', 'null'])

/**
 * Split an input into tokens.
 * @param {string} source
 */
function tokenize(source) {
  /** @type {{type: string, value: any, pos: number}[]} */
  const tokens = []
  let i = 0
  while (i < source.length) {
    const char = source[i]
    if (/\s/.test(char)) {
      i += 1
      continue
    }
    const two = source.slice(i, i + 2)
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two, pos: i })
      i += 2
      continue
    }
    if ('<>!+-*/%()[],.'.includes(char)) {
      tokens.push({ type: 'op', value: char, pos: i })
      i += 1
      continue
    }
    if (char === '"' || char === "'") {
      const quote = char
      let value = ''
      i += 1
      let closed = false
      while (i < source.length) {
        const current = source[i]
        if (current === '\\') {
          const next = source[i + 1]
          const escapes = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }
          value += escapes[next] ?? next
          i += 2
          continue
        }
        if (current === quote) {
          i += 1
          closed = true
          break
        }
        value += current
        i += 1
      }
      if (!closed) throw new ExpressionError(`unterminated string literal in ${JSON.stringify(source)}`)
      tokens.push({ type: 'string', value, pos: i })
      continue
    }
    if (/[0-9]/.test(char)) {
      const match = /^[0-9]+(\.[0-9]+)?/.exec(source.slice(i))
      tokens.push({ type: 'number', value: Number(match[0]), pos: i })
      i += match[0].length
      continue
    }
    if (/[A-Za-z_$]/.test(char)) {
      let j = i + 1
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j += 1
      const word = source.slice(i, j)
      tokens.push({ type: KEYWORDS.has(word) ? 'keyword' : 'ident', value: word, pos: i })
      i = j
      continue
    }
    throw new ExpressionError(`unexpected character ${JSON.stringify(char)} at ${i} in ${JSON.stringify(source)}`)
  }
  tokens.push({ type: 'eof', value: '<eof>', pos: source.length })
  return tokens
}

/**
 * Parse a condition expression into an AST; the returned tree is inert data.
 * @param {string} source
 */
export function parseExpression(source) {
  if (typeof source !== 'string' || source.trim() === '') {
    throw new ExpressionError('condition must be a non-empty string')
  }
  const tokens = tokenize(source)
  let index = 0
  const peek = () => tokens[index]
  const next = () => tokens[index++]
  const isOp = (value) => peek().type === 'op' && peek().value === value
  const isKeyword = (value) => peek().type === 'keyword' && peek().value === value
  const expect = (value) => {
    const token = next()
    if (token.type !== 'op' || token.value !== value) {
      throw new ExpressionError(`expected ${JSON.stringify(value)} at ${token.pos} in ${JSON.stringify(source)}`)
    }
  }

  /** @returns {any} */
  function parseOr() {
    let left = parseAnd()
    while (isOp('||') || isKeyword('or')) {
      next()
      left = { kind: 'binary', op: 'or', left, right: parseAnd() }
    }
    return left
  }

  /** @returns {any} */
  function parseAnd() {
    let left = parseNot()
    while (isOp('&&') || isKeyword('and')) {
      next()
      left = { kind: 'binary', op: 'and', left, right: parseNot() }
    }
    return left
  }

  /** @returns {any} */
  function parseNot() {
    if (isOp('!') || isKeyword('not')) {
      next()
      return { kind: 'unary', op: 'not', operand: parseNot() }
    }
    return parseComparison()
  }

  /** @returns {any} */
  function parseComparison() {
    const left = parseAdditive()
    const token = peek()
    if (token.type === 'keyword' && token.value === 'in') {
      next()
      return { kind: 'binary', op: 'in', left, right: parseAdditive() }
    }
    if (token.type === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(token.value)) {
      next()
      return { kind: 'binary', op: token.value, left, right: parseAdditive() }
    }
    return left
  }

  /** @returns {any} */
  function parseAdditive() {
    let left = parseUnary()
    while (isOp('+') || isOp('-')) {
      const op = next().value
      left = { kind: 'binary', op, left, right: parseUnary() }
    }
    return left
  }

  /** @returns {any} */
  function parseUnary() {
    if (isOp('-')) {
      next()
      return { kind: 'unary', op: 'negate', operand: parseUnary() }
    }
    return parsePostfix()
  }

  /** @returns {any} */
  function parsePostfix() {
    let node = parsePrimary()
    while (true) {
      if (isOp('.')) {
        next()
        const token = next()
        if (token.type !== 'ident' && token.type !== 'keyword') {
          throw new ExpressionError(`expected a property name at ${token.pos} in ${JSON.stringify(source)}`)
        }
        node = { kind: 'member', object: node, property: { kind: 'literal', value: token.value } }
        continue
      }
      if (isOp('[')) {
        next()
        const property = parseOr()
        expect(']')
        node = { kind: 'member', object: node, property }
        continue
      }
      return node
    }
  }

  /** @returns {any} */
  function parsePrimary() {
    const token = next()
    if (token.type === 'number' || token.type === 'string') {
      return { kind: 'literal', value: token.value }
    }
    if (token.type === 'keyword') {
      if (token.value === 'true') return { kind: 'literal', value: true }
      if (token.value === 'false') return { kind: 'literal', value: false }
      if (token.value === 'null') return { kind: 'literal', value: null }
      throw new ExpressionError(`unexpected keyword ${token.value} at ${token.pos} in ${JSON.stringify(source)}`)
    }
    if (token.type === 'op' && token.value === '(') {
      const inner = parseOr()
      expect(')')
      return inner
    }
    if (token.type === 'op' && token.value === '[') {
      /** @type {any[]} */
      const items = []
      if (!isOp(']')) {
        items.push(parseOr())
        while (isOp(',')) {
          next()
          items.push(parseOr())
        }
      }
      expect(']')
      return { kind: 'list', items }
    }
    if (token.type === 'ident') {
      if (isOp('(')) {
        next()
        /** @type {any[]} */
        const args = []
        if (!isOp(')')) {
          args.push(parseOr())
          while (isOp(',')) {
            next()
            args.push(parseOr())
          }
        }
        expect(')')
        return { kind: 'call', callee: token.value, args }
      }
      // `$.a.b` is the JSONPath spelling used by some pipelines: the `$` root is implicit.
      if (token.value === '$') {
        if (!isOp('.')) throw new ExpressionError(`expected a path after "$" at ${token.pos}`)
        next()
        const first = next()
        if (first.type !== 'ident' && first.type !== 'keyword') {
          throw new ExpressionError(`expected a property name at ${first.pos} in ${JSON.stringify(source)}`)
        }
        let node = { kind: 'variable', name: first.value }
        while (isOp('.')) {
          next()
          const property = next()
          if (property.type !== 'ident' && property.type !== 'keyword') {
            throw new ExpressionError(`expected a property name at ${property.pos} in ${JSON.stringify(source)}`)
          }
          node = { kind: 'member', object: node, property: { kind: 'literal', value: property.value } }
        }
        return node
      }
      return { kind: 'variable', name: token.value }
    }
    throw new ExpressionError(`unexpected token ${JSON.stringify(token.value)} at ${token.pos} in ${JSON.stringify(source)}`)
  }

  const ast = parseOr()
  const trailing = peek()
  if (trailing.type !== 'eof') {
    throw new ExpressionError(`unexpected trailing ${JSON.stringify(trailing.value)} at ${trailing.pos} in ${JSON.stringify(source)}`)
  }
  return ast
}

/**
 * Statically validate an expression, returning an error string when invalid.
 * @param {string} source
 * @returns {string | undefined}
 */
export function validateExpression(source) {
  try {
    parseExpression(source)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Evaluate an expression against the pipeline state.
 * @param {string} source
 * @param {Record<string, unknown>} state
 * @returns {boolean} truthiness of the result
 */
export function evaluate(source, state) {
  return Boolean(evaluateValue(parseExpression(source), state))
}

/**
 * Evaluate a parsed expression against the state.
 * @param {any} ast
 * @param {Record<string, unknown>} state
 */
export function evaluateValue(ast, state) {
  return evaluateNode(ast, state)
}

/** @param {any} node @param {Record<string, any>} scope */
function evaluateNode(node, scope) {
  switch (node.kind) {
    case 'literal':
      return node.value
    case 'list':
      return node.items.map((item) => evaluateNode(item, scope))
    case 'variable': {
      if (!Object.hasOwn(scope, node.name)) {
        throw new ExpressionError(`undefined variable ${JSON.stringify(node.name)}`)
      }
      return scope[node.name]
    }
    case 'member': {
      const object = evaluateNode(node.object, scope)
      const property = evaluateNode(node.property, scope)
      if (object === null || object === undefined) return undefined
      if (typeof object !== 'object') return undefined
      return object[property]
    }
    case 'unary': {
      if (node.op === 'not') return !evaluateNode(node.operand, scope)
      return -Number(evaluateNode(node.operand, scope))
    }
    case 'call':
      return evaluateCall(node, scope)
    case 'binary':
      return evaluateBinary(node, scope)
    default:
      throw new ExpressionError(`unknown expression node ${JSON.stringify(node.kind)}`)
  }
}

/** @param {any} node @param {Record<string, any>} scope */
function evaluateCall(node, scope) {
  const args = node.args.map((arg) => evaluateNode(arg, scope))
  switch (node.callee) {
    case 'size': {
      requireArity(node, args, 1)
      const value = args[0]
      if (typeof value === 'string' || Array.isArray(value)) return value.length
      if (value !== null && typeof value === 'object') return Object.keys(value).length
      throw new ExpressionError('size() expects a string, array, or object')
    }
    case 'matches': {
      requireArity(node, args, 2)
      let pattern
      try {
        pattern = new RegExp(String(args[1]))
      } catch (error) {
        throw new ExpressionError(`matches() received an invalid regular expression: ${String(error)}`)
      }
      return pattern.test(String(args[0] ?? ''))
    }
    case 'lower':
      requireArity(node, args, 1)
      return String(args[0] ?? '').toLowerCase()
    case 'upper':
      requireArity(node, args, 1)
      return String(args[0] ?? '').toUpperCase()
    case 'string':
      requireArity(node, args, 1)
      return String(args[0] ?? '')
    default:
      throw new ExpressionError(`unknown function ${JSON.stringify(node.callee)}`)
  }
}

/** @param {any} node @param {any[]} args @param {number} arity */
function requireArity(node, args, arity) {
  if (args.length !== arity) {
    throw new ExpressionError(`${node.callee}() expects ${arity} argument${arity === 1 ? '' : 's'}`)
  }
}

/** @param {any} node @param {Record<string, any>} scope */
function evaluateBinary(node, scope) {
  if (node.op === 'and') {
    return Boolean(evaluateNode(node.left, scope)) && Boolean(evaluateNode(node.right, scope))
  }
  if (node.op === 'or') {
    return Boolean(evaluateNode(node.left, scope)) || Boolean(evaluateNode(node.right, scope))
  }
  const left = evaluateNode(node.left, scope)
  const right = evaluateNode(node.right, scope)
  switch (node.op) {
    case '==':
      return deepEqual(left, right)
    case '!=':
      return !deepEqual(left, right)
    case '<':
      return compare(left, right) < 0
    case '<=':
      return compare(left, right) <= 0
    case '>':
      return compare(left, right) > 0
    case '>=':
      return compare(left, right) >= 0
    case 'in':
      if (Array.isArray(right)) return right.some((item) => deepEqual(item, left))
      if (typeof right === 'string') return right.includes(String(left))
      if (right !== null && typeof right === 'object') return Object.hasOwn(right, String(left))
      throw new ExpressionError('"in" expects an array, string, or object on the right')
    case '+':
      return left + right
    case '-':
      return Number(left) - Number(right)
    case '*':
      return Number(left) * Number(right)
    case '/':
      return Number(left) / Number(right)
    case '%':
      return Number(left) % Number(right)
    default:
      throw new ExpressionError(`unknown operator ${JSON.stringify(node.op)}`)
  }
}

/** @param {unknown} left @param {unknown} right */
function compare(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return String(left).localeCompare(String(right))
}

/** @param {unknown} left @param {unknown} right @returns {boolean} */
export function deepEqual(left, right) {
  if (left === right) return true
  if (typeof left !== typeof right) return false
  if (left === null || right === null) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((item, index) => deepEqual(item, right[index]))
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => deepEqual(left[key], right[key]))
  }
  return false
}
