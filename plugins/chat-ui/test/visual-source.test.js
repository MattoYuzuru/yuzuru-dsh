import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseVisualSource } from '../src/visual-source.js'
import { parseData } from '../src/state.js'
import { heal } from '../src/heal/index.js'
import { validateVisual } from '../src/visual.js'

const table = rows => `{"v":1,"blocks":[{"type":"table","columns":["A","B"],"rows":${rows}}]}`
const duplicate = '["Проверка|1","Выпуск|2"].map ? [] : [["Проверка","1"],["Выпуск","2"]]'

test('recover the duplicate literal table for explicit visual fences and heal', () => {
  const source = table(duplicate)
  assert.throws(() => parseData(source))
  assert.equal(heal('json', source).status, 'unrelated')
  const healed = heal('dsh-visual', source)
  assert.equal(healed.status, 'repaired')
  const { value, notice } = parseVisualSource(source)
  assert.ok(notice)
  assert.deepEqual(validateVisual(value).blocks[0].rows, [['Проверка', '1'], ['Выпуск', '2']])
})

test('preserve literals in valid JSON and fail closed for expressions and mismatched copies', () => {
  const valid = table('[["].map ? [] : [[","test"]]')
  assert.deepEqual(parseVisualSource(valid), { value: JSON.parse(valid) })
  for (const rows of [
    duplicate.replace('Выпуск|2', 'Выпуск|3'),
    duplicate.replace('.map', '.map(x => x)'),
    duplicate.replace('[]', 'call()'),
    duplicate.replace('["Выпуск","2"]', '["Выпуск",call()]'),
    '["one|two"].map ? [] : []',
    '["a|b"].map ? [] : [["a",{"__proto__":"b"}]]',
  ]) assert.throws(() => parseVisualSource(table(rows)))
  assert.throws(() => parseVisualSource(table(duplicate) + ' '.repeat(65536)))
  assert.throws(() => validateVisual(parseVisualSource(table('["a|b|c"].map ? [] : [["a","b","c"]]')).value))
})

test('reject recovery outside the table or shadowed by a duplicate JSON key', () => {
  const conflict = '["A|B"].map ? [] : [["C","D"]]'
  for (const key of ['rows', 'r\\u006fws']) {
    assert.throws(() => parseVisualSource(table(`${conflict},"${key}":[["A","B"]]`)))
  }
  assert.throws(() => parseVisualSource(table('[["A","B"]]').replace('{', `{"rows":${conflict},`)))
})
