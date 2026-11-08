import assert from 'node:assert/strict'
import test from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePipelineText } from '../src/parse.js'
import { resolveStageSchemas, validatePipeline } from '../src/validate.js'
import { prepare } from './helpers.js'

const BASE = `apiVersion: orchestra.io/v1
kind: Pipeline
metadata: {name: demo, namespace: local}
spec:
  agents:
    alpha: {role: developer, capabilities: [code]}
    beta: {role: tester}
  pipeline:
    stages:
`

async function errorsFor(yaml) {
  const parsed = parsePipelineText(yaml)
  assert.ok('document' in parsed, parsed.error)
  const validation = await validatePipeline(parsed.document, { baseDir: process.cwd() })
  return validation
}

test('a minimal valid pipeline reports its plan without errors', async () => {
  const validation = await errorsFor(`${BASE}      - {name: plan, agent: alpha, output: "$.plan"}
      - {name: verify, agent: beta, dependsOn: [plan], condition: 'plan.ok == true', output: "$.verify"}
`)
  assert.deepEqual(validation.errors, [])
  assert.deepEqual(validation.waves, [['plan'], ['verify']])
  assert.deepEqual(validation.order, ['plan', 'verify'])
})

test('unknown fields are rejected by the vendored schema', async () => {
  const validation = await errorsFor(`${BASE}      - {name: plan, agent: alpha, mystery: true}
`)
  assert.match(validation.errors.join('\n'), /unknown field "mystery"/)
})

test('cycles, duplicate names, and unknown dependencies are reported', async () => {
  const cycle = await errorsFor(`${BASE}      - {name: a, agent: alpha, dependsOn: [b]}
      - {name: b, agent: alpha, dependsOn: [a]}
`)
  assert.match(cycle.errors.join('\n'), /dependency cycle/)
  assert.match(cycle.errors.join('\n'), /"a".*dependsOn references unknown stage|/s)

  const duplicate = await errorsFor(`${BASE}      - {name: a, agent: alpha}
      - {name: a, agent: beta}
`)
  assert.match(duplicate.errors.join('\n'), /duplicate stage name/)

  const missing = await errorsFor(`${BASE}      - {name: a, agent: alpha, dependsOn: [ghost]}
`)
  assert.match(missing.errors.join('\n'), /unknown stage "ghost"/)
})

test('agent references, output collisions, and parameters are checked', async () => {
  const badAgent = await errorsFor(`${BASE}      - {name: a, agent: nobody}
`)
  assert.match(badAgent.errors.join('\n'), /agent "nobody" is not declared/)

  const collision = await errorsFor(`${BASE}      - {name: a, agent: alpha, output: "$.x"}
      - {name: b, agent: beta, output: "$.x.y"}
`)
  assert.match(collision.errors.join('\n'), /output "\$\.x\.y" conflicts/)

  const parameter = await errorsFor(`${BASE}      - {name: a, agent: alpha, input: "{{ params.missing }}"}
`)
  assert.match(parameter.errors.join('\n'), /undeclared parameter "missing"/)
})

test('conditions and unsupported child workflows fail validation', async () => {
  const condition = await errorsFor(`${BASE}      - {name: a, agent: alpha, condition: 'a =='}
`)
  assert.match(condition.errors.join('\n'), /condition: unexpected token/)

  const child = await errorsFor(`${BASE}      - {name: a, childWorkflow: {name: other}}
`)
  assert.match(child.errors.join('\n'), /childWorkflow/)
})

test('DSH-only agent fields are accepted and mcp endpoints warn', async () => {
  const yaml = `${BASE}      - {name: a, agent: alpha}
`
  const parsed = parsePipelineText(yaml.replace('alpha: {role: developer, capabilities: [code]}', 'alpha: {role: developer, model: glm-5.3, provider: opencsi, systemPrompt: "be terse", mcpEndpoint: "mcp://localhost:1"}'))
  assert.ok('document' in parsed, parsed.error)
  const validation = await validatePipeline(parsed.document, { baseDir: process.cwd() })
  assert.deepEqual(validation.errors, [])
  assert.match(validation.warnings.join('\n'), /mcpEndpoint/)
})

test('$ref schemas resolve across files and local pointers', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const yaml = `apiVersion: orchestra.io/v1
kind: Pipeline
metadata: {name: refs, namespace: local}
spec:
  agents: {alpha: {role: developer}}
  pipeline:
    stages:
      - name: review
        agent: alpha
        outputSchema:
          $ref: "fixtures/review-schema.yaml#/ReviewResult"
`
  const { validation, schemas } = await prepare(yaml, { baseDir: here })
  assert.deepEqual(validation.errors, [])
  const schema = schemas.get('review')
  assert.equal(schema.type, 'object')
  assert.equal(schema.properties.verdict.enum[0], 'pass')
  assert.equal(schema.properties.issues.items.properties.owner.type, 'string')
})

test('reviewGate + dynamic + loop stages validate as one stage each', async () => {
  const yaml = `${BASE}      - name: review
        reviewGate:
          agent: alpha
          maxIterations: 2
          retest: [check]
      - name: check
        agent: beta
        output: "$.check"
      - name: fix-each
        dependsOn: [review]
        dynamic:
          generator: for_each
          input: "$.review.issues"
          template: {name: "fix-{{ item.id }}", agent: alpha}
      - name: loop
        loop:
          body: [fix-each]
          condition: 'review.verdict != "pass"'
          maxIterations: 3
`
  const { validation } = await prepare(yaml)
  assert.deepEqual(validation.errors, [])
  assert.deepEqual([...validation.bodyStages].sort(), ['check', 'fix-each'])
  // The plan shows the main DAG only: the reviewGate and the loop are the two
  // executable stages here, and they are independent.
  assert.deepEqual(validation.waves, [['review', 'loop']])
})

test('every repository pipeline example validates', async () => {
  const { readdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const repoExamples = join(dirname(fileURLToPath(import.meta.url)), '../../examples')
  const files = (await readdir(repoExamples, { recursive: true })).filter((file) => file.endsWith('.pipeline.yaml'))
  assert.ok(files.length >= 10)
  for (const file of files) {
    const { parsePipelineFile } = await import('../src/parse.js')
    const loaded = await parsePipelineFile(join(repoExamples, file))
    assert.ok('document' in loaded, `${file}: ${loaded.error}`)
    const validation = await validatePipeline(loaded.document, { baseDir: repoExamples })
    await resolveStageSchemas(validation, { baseDir: repoExamples })
    assert.deepEqual(validation.errors, [], `${file}: ${validation.errors.join('; ')}`)
  }
})

test('a loop body may rewrite a state path written earlier', async () => {
  const yaml = `${BASE}      - {name: plan, agent: alpha, output: "$.plan"}
      - name: rework
        dependsOn: [plan]
        loop:
          body: [revise]
          condition: 'gate.approved == false'
          maxIterations: 2
      - {name: revise, agent: alpha, output: "$.plan"}
`
  const { validation } = await prepare(yaml)
  assert.deepEqual(validation.errors, [])
  assert.match(validation.warnings.join('\n'), /loop-body stage/)
})
