import { setTimeout as delay } from 'node:timers/promises'

export const name = 'chat-ui-fixture-provider'
export const inject = ['llm']

const model = {
  provider: 'chat-ui-fixture',
  id: 'fixture',
  name: 'Chat UI fixture',
  description: 'Deterministic local responses for renderer integration tests',
  inputModalities: ['text'],
}

const form = {
  version: '1.0',
  createSurface: {
    surfaceId: 'fixtureForm',
    catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
    components: [
      { id: 'root', component: 'Column', children: ['title', 'field', 'current', 'prepare'] },
      { id: 'title', component: 'Text', text: 'A2UI fixture form' },
      { id: 'field', component: 'TextField', label: 'Fixture city', value: { '@path': '/city' } },
      { id: 'current', component: 'Text', text: { '@path': '/city' } },
      { id: 'prepare', component: 'Button', child: 'prepareLabel', action: {
        event: { name: 'reply', userMessage: 'A2UI fixture draft', context: { city: { '@path': '/city' } } },
      } },
      { id: 'prepareLabel', component: 'Text', text: 'Prepare fixture draft' },
    ],
    dataModel: { city: 'Moscow' },
  },
}

const fixture = [
  'Deterministic Chat UI test fixtures.',
  '',
  '**Host prompt verified.** Intelligent UI instructions reached the fixture provider.',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Start] --> B[Finish]',
  '```',
  '',
  '```dsh-chart',
  JSON.stringify({ type: 'line', title: 'Test', labels: ['A', 'B'], series: [{ name: 'Series', data: [1, 3] }] }),
  '```',
  '',
  '```dsh-ui',
  JSON.stringify({ v: 1, template: 'mortgage', priceRub: 8000000, downRub: 2000000, annualPct: 12, years: 20 }),
  '```',
  '',
  '```a2ui',
  JSON.stringify(form),
  '```',
  '',
  '```dsh-visual',
  JSON.stringify({
    v: 1,
    title: 'Visual fixture',
    blocks: [
      { type: 'grid', columns: 2, children: [
        { type: 'card', tone: 'blue', icon: 'target', title: 'Card A', text: 'Fixture card' },
        { type: 'card', tone: 'green', icon: 'check', title: 'Card B', text: 'Second card' },
      ] },
      { type: 'process', items: [
        { title: 'Start', text: 'First step' },
        { title: 'Finish', text: 'Second step' },
      ] },
    ],
  }),
  '```',
  '',
  'Ordinary chat content after the fixtures.',
].join('\n')

const fence=(lang,code)=>['```'+lang,code,'```'].join('\n')
const mixed=[fixture,
  fence('mermaid','invalid diagram'),
  'Вторая схема после ошибки',
  fence('mermaid','sequenceDiagram\nAPI->>Data: Query'),
  fence('dsh-ui',JSON.stringify({v:1,template:'mortgage',priceRub:8000000,downRub:2000000,annualPct:12,years:20})),
  fence('dsh-chart','{"dataset":"demo-monthly"}'),
  fence('dsh-ui','{"v":1,"template":"cinema"}'),
  fence('a2ui',JSON.stringify(form))].join('\n\n')

const fallbackFixture = [
  '```mermaid',
  'invalid diagram',
  '```',
  '',
  '```dsh-chart',
  '{"type":"unknown"}',
  '```',
  '',
  '```dsh-ui',
  '{"v":1,"template":"unknown"}',
  '```',
  '',
  '```a2ui',
  '{"version":"0.0","createSurface":{}}',
  '```',
  '',
  '```javascript',
  'const ordinaryCode = true;',
  '```',
].join('\n')

const jsonFallbackFixture = [
  'Testing ```json fallback alongside ordinary JSON and a native dsh-ui widget.',
  '',
  '```json',
  JSON.stringify({
    v: 1,
    title: 'Recovered visual from json fence',
    subtitle: 'Fallback renderer check',
    blocks: [
      { type: 'callout', tone: 'blue', icon: 'check', title: 'Recovered', text: 'Rendered from **json** fence.' },
      { type: 'metrics', items: [{ label: 'Status', value: 'OK', tone: 'green' }] },
    ],
  }),
  '```',
  '',
  '```json',
  JSON.stringify({ type: 'bar', title: 'Recovered chart', labels: ['A', 'B'], series: [{ name: 'Count', data: [4, 7] }] }),
  '```',
  '',
  '```json',
  JSON.stringify({ ordinary: true, items: [1, 2, 3] }, null, 2),
  '```',
  '',
  '```dsh-ui',
  JSON.stringify({ v: 1, template: 'mortgage', priceRub: 8000000, downRub: 2000000, annualPct: 12, years: 20 }),
  '```',
].join('\n')

class FixtureAdapter {
  providerInfo(provider) {
    return { id: provider, name: 'Local test fixtures' }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  listModels() {
    return Promise.resolve([model])
  }

  resolveModel(provider, id) {
    if (provider !== model.provider || id !== model.id) {
      throw new Error('Unknown fixture model')
    }
    return Promise.resolve({ ...model, context: { contextWindow: 8192 }, defaultMaxTokens: 1024 })
  }

  async prepareCall(provider, id) {
    return {
      model: await this.resolveModel(provider, id),
      stream: options => this.stream(options),
    }
  }

  async *stream({ messages, signal }) {
    const user = messages.findLast(message => message.role === 'user'
      && (message.source === undefined || message.source.kind === 'user'))
    const userText = user?.content.find(block => block.type === 'text')?.text.trim().toLowerCase() ?? ''
    const wantsFallback = userText === 'fallback'
    const hasGuidance = messages.some(message => message.role === 'system' && message.content.some(block =>
      block.type === 'text' && block.text.split('\n').includes('[Intelligent UI · DSH]')))
    if (!wantsFallback && !hasGuidance) throw new Error('Missing Intelligent UI instructions in the Host system prompt')
    const answer = wantsFallback ? fallbackFixture
      : userText === 'mixed' ? mixed
      : userText === 'json-fallback' ? jsonFallbackFixture
      : fixture
    yield { type: 'block-start', index: 0, blockType: 'text' }
    for (const piece of answer.match(/.{1,24}/gsu)) {
      await delay(35, undefined, { signal })
      yield { type: 'text-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter([model.provider], new FixtureAdapter())
}
