import assert from 'node:assert/strict'
import test from 'node:test'
import { getPath, parsePath, setPath } from '../src/jsonpath.js'
import { evaluate, validateExpression } from '../src/expr.js'
import { render } from '../src/template.js'
import { parallelWaves, topologicalOrder } from '../src/dag.js'

test('jsonpath reads and writes the documented subset', () => {
  assert.deepEqual(parsePath('$.a.b[0][\'c-d\']'), ['a', 'b', 0, 'c-d'])
  assert.equal(parsePath('$.a[*]'), null)
  const root = { a: { b: [{ 'c-d': 7 }] } }
  assert.equal(getPath(root, '$.a.b[0][\'c-d\']'), 7)
  assert.equal(getPath(root, '$.a.missing'), undefined)
  setPath(root, '$.x.y[1].z', 'ok')
  assert.deepEqual(root.x, { y: [null, { z: 'ok' }] })
})

test('condition expressions follow the CEL subset', () => {
  const state = {
    test: { result: 'pass' },
    diagnosis: { bugs: [{ id: 'b1' }, { id: 'b2' }] },
    params: { event: 'build_fail', env: 'dev' },
    empty: '',
  }
  assert.equal(evaluate('test.result == "pass"', state), true)
  assert.equal(evaluate("test.result != 'pass'", state), false)
  assert.equal(evaluate('size(diagnosis.bugs) > 0', state), true)
  assert.equal(evaluate('size(diagnosis.bugs) < 3 and test.result == "pass"', state), true)
  assert.equal(evaluate('$.params.event == "build_fail"', state), true)
  assert.equal(evaluate('"b1" in diagnosis.bugs', state), false)
  assert.equal(evaluate('not ("zz" in diagnosis.bugs)', state), true)
  assert.equal(evaluate('empty == ""', state), true)
  assert.equal(evaluate('matches(test.result, "^pa")', state), true)
  assert.equal(evaluate('params.env == "prod" or test.result == "pass"', state), true)
  assert.match(validateExpression('test.result == '), /unexpected token "<eof>"/)
  assert.equal(validateExpression('test.result == "pass"'), undefined)
  assert.throws(() => evaluate('unknown.value == 1', state), /undefined variable/)
})

test('template rendering supports filters and fails on unknown variables', () => {
  assert.equal(render('fix-{{ item.id }}', { item: { id: 'b7' } }), 'fix-b7')
  assert.equal(render('{{ params.env | upper }}', { params: { env: 'dev' } }), 'DEV')
  assert.equal(render('{{ missing | default("fallback") }}', {}), 'fallback')
  assert.match(render('{{ params.task | sha256 }}', { params: { task: 'hello' } }), /^[0-9a-f]{64}$/)
  assert.equal(render('{{ input }}', { input: { a: 1 } }), '{"a":1}')
  assert.throws(() => render('{{ nope }}', {}), /missing "nope"/)
  assert.throws(() => render('{{ params.env | weird }}', { params: { env: 'x' } }), /unknown filter/)
})

test('dag helpers order deterministic waves and detect cycles', () => {
  const stages = [
    { name: 'design', dependsOn: [] },
    { name: 'code', dependsOn: ['design'] },
    { name: 'art', dependsOn: ['design'] },
    { name: 'test', dependsOn: ['code', 'art'] },
  ]
  assert.deepEqual(topologicalOrder(stages).order, ['design', 'code', 'art', 'test'])
  assert.deepEqual(parallelWaves(stages), [['design'], ['code', 'art'], ['test']])
  const cyclic = [
    { name: 'a', dependsOn: ['b'] },
    { name: 'b', dependsOn: ['a'] },
  ]
  assert.deepEqual(topologicalOrder(cyclic).cycle, ['a', 'b'])
})
