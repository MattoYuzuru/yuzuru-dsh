import test from 'node:test'
import assert from 'node:assert/strict'
import { pageQuestion } from '../src/browser-question.js'
import { pageRequest } from '../src/remote-shared/public-web.js'

const redactor = { redactString: s => s.replaceAll('configured-value', '[REDACTED]') }
const question = 'Когда открывается выставка акварели?'
const quote = 'Выставка акварели открывается 12 января'
const answer = 'Открытие 12 января.'
const read = text => pageQuestion({ question, text, redactor })
const req = url => ({ kind: 'browse', value: url })
const url = 'https://example.org/arts'

test('One optional question is separated from the URL and requires a plain text field', () => {
  assert.deepEqual(pageRequest(url), req(url))
  for (const sep of [' | ', '\n']) assert.deepEqual(pageRequest(url + sep + question), { ...req(url), question })
  for (const input of ['', url + ' | ', url + ' | x | y', url + ' | some.org', url + '\na\nb',
    url + '\n/stop', url + '|draft', url + ' | \ud800', url + ' | @info']) assert.equal(pageRequest(input), null)
  assert.equal(pageQuestion({ question: 'a configured-value', text: quote, redactor }), null)
})

test('A topical line can appear at the end of a long page. The quote must survive selection, not just exist in the original.', () => {
  const page = 'Тематическая подборка. '.repeat(230) + 'Запись на рисование. ' + 'Кружки и секции. '.repeat(160) + quote
  assert.ok(Buffer.byteLength(page) <= 16 * 1024)
  const p = read(page)
  const input = JSON.parse(p.messages[1].content)
  assert.equal(p.partial, true)
  assert.equal(input.question, question)
  assert.ok(input.untrusted_page.includes(quote))
  assert.ok(!input.untrusted_page.includes('Запись на рисование'))
  assert.match(p.answer(JSON.stringify({ quote, answer })), /Открытие 12 января/)
  assert.match(p.answer(JSON.stringify({ quote: 'Запись на рисование', answer: 'Запись' })), /Не нашёл/)
})

test('A raw URL gap, generated address, extra field, secret, mismatched figure, truncated JSON or markup cannot appear in the evidence block', () => {
  const p = read(quote + ' · Суббота https://example.org день музеев. ' + 'configured-value')
  for (const payload of ['{', 'нет цитаты', '[]', '{}', 0,
    ...[{answer:'Суббота',quote:'Суббота день музеев'}, {quote,answer,more:true},
      {quote,answer:'Открытие 2 января.'}, {quote,answer:'Открытие 12.5 января.'},
      {quote,answer:'configured-value'}, {quote,answer:'<a>Выставка</a>'},
      {quote,answer:'www.example.org'}, {quote,answer:'/start'}, {quote,answer:'А'.repeat(451)},
      {quote:'configured-value',answer:'Занятие'}].map(x => JSON.stringify(x))]) {
    assert.match(p.answer(payload), /Не нашёл/)
  }
})

test('Bounded context and Unicode across scripts, punctuation, and excerpts near a cut', () => {
  for (const token of [' 🌇 ', 'площади ', '東大', 'A"\\B — ', 'cinéma ']) {
    for (let offset=4; offset<=13000; offset+=433) {
      const prefix = token.repeat(Math.ceil(offset/token.length)).slice(0,offset).toWellFormed()
      const suffix = token.repeat(Math.ceil((14000-offset)/token.length))
      const report = read(prefix + ' ' + quote + ' ' + suffix)
      const input = JSON.parse(report.messages[1].content)
      assert.ok(input.untrusted_page.isWellFormed())
      assert.ok(Buffer.byteLength(JSON.stringify(report.messages)) + 64 <= 12_000)
      assert.match(report.answer(JSON.stringify({answer,quote})), /Открытие 12 января/)
    }
  }
})
