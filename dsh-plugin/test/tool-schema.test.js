import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

/**
 * Mount the plugin into a fake Host context and capture its registrations.
 * @param {Record<string, any>} [config]
 */
function mount(config = {}) {
  /** @type {any[]} */
  const tools = []
  /** @type {any[]} */
  const sections = []
  let dispose
  const ctx = {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      getSectionOrder() {
        return 2600
      },
    },
    workingDirectory: { ensure: async () => '/tmp' },
    subagents: {
      getProvider: () => ({ capabilities: {} }),
      list: () => [],
      async startActivation() {
        throw new Error('not used')
      },
    },
    logger: { info() {}, warn() {} },
    get: () => undefined,
    effect(callback) {
      dispose = callback()
    },
  }
  apply(ctx, config)
  return { tools, sections, dispose }
}

test('every registered tool declares a complete object JSON Schema', () => {
  const { tools } = mount({})
  assert.equal(tools.length, 2)
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string')
    const parameters = tool.parameters
    assert.equal(parameters.type, 'object', `${tool.name} parameters must be object-rooted`)
    assert.equal(typeof parameters.properties, 'object', `${tool.name} parameters need a properties map`)
    for (const [key, property] of Object.entries(parameters.properties)) {
      assert.equal(typeof property, 'object', `${tool.name}.${key} must be a schema object`)
      assert.equal(property.required, undefined, `${tool.name}.${key} must not carry the shorthand required marker; use the root required array`)
    }
    if (parameters.required !== undefined) {
      assert.ok(Array.isArray(parameters.required), `${tool.name} required must be an array`)
      for (const key of parameters.required) {
        assert.ok(Object.hasOwn(parameters.properties, key), `${tool.name} required names an undeclared property ${key}`)
      }
    }
    assert.equal(tool.output.schema.type, 'object')
  }
})

test('the question queue tool is registered beside the pipeline tool', () => {
  const { tools, sections } = mount({ toolName: 'orch' })
  assert.deepEqual(tools.map((tool) => tool.name), ['orch', 'orch_questions'])
  assert.equal(sections.length, 1)
  assert.match(sections[0].text, /orch/)
})

test('invalid configuration fails at mount time', () => {
  assert.throws(() => mount({ approvals: 'never' }), /approvals/)
  assert.throws(() => mount({ approvalJudge: 'sometimes' }), /approvalJudge/)
  assert.throws(() => mount({ judgeTimeoutMs: 0 }), /judgeTimeoutMs/)
})
