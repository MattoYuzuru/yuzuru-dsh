import assert from 'node:assert/strict';
import test from 'node:test';
import { createProactiveBotsRuntime } from '../index.js';
import { answerLocalSurface, isLocalSurfaceCommand } from '../core/surfaces/local.js';
import { buildSurfaceFence, compactSurfaceText, localSurface, parseSurface,
  prepareSurfaceMessage, resolveSurfaceAction, surfacePrompt } from '../core/surfaces/protocol.js';

const wire = fence => JSON.parse(fence.split('\n')[1]);
const form = shorthand => parseSurface(wire(buildSurfaceFence(shorthand)));
const timestamp = '2028-01-03T11:00:00.000Z';
const resolve = (surface, answers) => resolveSurfaceAction(surface, answers, timestamp);
const compare = '/compare Plans\nStarter | 0 EUR | 5 GB | https://example.com/free\nPremium | 14.95 EUR | All calls';
const offer = { label: 'Plans', currency: 'EUR', offers: [{ label: 'Starter', price: 0 },
  { label: 'Premium', price: 14.95, description: 'All calls' }] };
const botId = 'bot_prime';

test('A2UI 1.0 resolves dynamic calendar bounds after the final component and data updates', () => {
  const start = wire(localSurface('/dates'));
  const { components, catalogId, dataModel } = start.createSurface;
  assert.ok(catalogId.endsWith('/v1_0/catalogs/basic/catalog.json'));
  assert.deepEqual(dataModel, { q1: '', q2: '', q3: '' });
  assert.deepEqual(components[2].min, { '@path': '/q1' });
  const update = (kind, body) => ({ version: '1.0', [kind]: { surfaceId: 'pick', ...body } });
  const frames = [start, update('updateComponents', { components: [{ ...components[2], max: { '@path': '/lastDay' } }] }),
    update('updateDataModel', { path: '/', value: { q1: '2028-02-28', q2: '2028-03-01', lastDay: '2028-03-01' } }),
    update('updateDataModel', { path: '/q1', value: '2028-02-29' }),
    update('updateDataModel', { path: '/q3', value: '09:45' })];
  const surface = parseSurface(frames);
  const jsonl = prepareSurfaceMessage({ role: 'assistant', text: '~~~a2ui\n' + frames.map(v => JSON.stringify(v)).join('\n') + '\n~~~' });
  assert.deepEqual(jsonl.metadata.surface.blocks, surface.blocks);
  const [first, second, time] = surface.blocks;
  assert.equal(first.initial, '2028-02-29');
  assert.equal(second.minFrom, 'q1');
  assert.equal(second.max, '2028-03-01');
  assert.equal(time.mode, 'time');
  const answers = { q1: first.initial, q2: first.initial, q3: time.initial };
  const { event, text } = resolve(surface, answers);
  assert.deepEqual(event.action.context, answers);
  assert.equal(event.action.timestamp, timestamp);
  assert.match(text, /2028-02-29[\s\S]+09:45/);
  for (const change of [{ q1: '2028-03-01' }, { q2: '2028-03-02' }, { q1: '' }, { q3: '' }, { q4: true }]) {
    assert.throws(() => resolve(surface, { ...answers, ...change }));
  }
  assert.throws(() => parseSurface([...frames, update('updateDataModel', { path: '/q2', value: '2028-02-28' })]));
});

test('rejects invalid civil values, cross-type links, forward references, private bindings and cyclic ranges', () => {
  const date = { type: 'date', label: 'When?' };
  for (const [type, invalid] of [
    ['date', ['0000-01-01', '1900-02-29', '2027-02-29', '2028-02-31', '2028-4-1', '2028-01-01Z', '2027-01-01 ']],
    ['time', ['9:05', '00:61', '24:00', '09:30Z', '16:20:01', '09:30+01:00']],
    ['datetime', ['1900-02-29T01:03', '2027-01-01T02:61', '2028-02-03 15:10', '2028-01-02T03:04Z']],
  ]) {
    const simple = form({ ...date, type });
    for (const root of invalid) {
      assert.throws(() => resolve(simple, { root }));
      assert.throws(() => form({ ...date, type, initial: root }));
      assert.throws(() => form({ ...date, type, min: root }));
    }
    for (const root of [null, [], 0, true, { '@path': '/day' }]) assert.throws(() => resolve(simple, { root }));
  }
  const value = '2000-02-29T09:05';
  const rawTime = wire(buildSurfaceFence({ type: 'time', label: 'Time', min: '09:00' }));
  rawTime.createSurface.components[0].min = '09:00';
  assert.throws(() => parseSurface(rawTime), 'literal times require an offset under the Basic schema');
  const bounded = form({ type: 'datetime', label: 'When?', min: value, max: value });
  assert.equal(resolve(bounded, { root: value }).answers.root, value);
  assert.throws(() => resolve(bounded, { root: '2000-02-29T09:04' }));
  for (const change of [{ minFrom: 0 }, { minFrom: 2 }, { maxFrom: '1' }, { type: 'time', minFrom: 1 },
    { min: '2028-02-01', max: '2028-01-15' }, { minFrom: 1, min: '2028-02-01' }, { action: 'book' }]) {
    assert.throws(() => form({ fields: [date, { ...date, ...change }] }));
  }
  for (const replacement of [{ '@path': '/q1' }, { '@path': '/q2' }, { '@path': '/__proto__' },
    { '@path': '/q1/1' }, { '@path': '/missing' }, { '@function': 'now' }, { path: '/q1' }]) {
    const card = wire(localSurface('/даты'));
    card.createSurface.dataModel.q2 = '2028-02-03';
    card.createSurface.components[1].min = replacement;
    assert.throws(() => parseSurface(card));
  }
  const timeRange = form({ fields: [{ type: 'time', label: 'End' }, { type: 'time', label: 'Start', maxFrom: 1 }] });
  assert.throws(() => resolve(timeRange, { q1: '09:00', q2: '09:01' }));
  assert.equal(resolve(timeRange, { q1: '09:00', q2: '08:59' }).answers.q2, '08:59');
});

test('comparison fields carry a single priced choice and never accept model-supplied links or actions', () => {
  const surface = form(offer);
  const submitted = resolve(surface, { root: ['o2'] });
  assert.equal(submitted.text, 'Plans — Premium · 14.95 EUR · All calls');
  assert.deepEqual(submitted.event.action.context, { root: ['o2'] });
  for (const root of [[], ['o1', 'o2'], ['o1', 'o1'], ['o3'], 'o2', [2], { label: 'Premium', price: 1 }]) {
    assert.throws(() => resolve(surface, { root }));
  }
  for (const change of [{ label: 'Premium' }, { description: 'https://example.com' }, { label: 'example.com' },
    { description: 'file:///path' }, { label: 'mailto:somewhere' }, { price: 1.999 }, { price: -1 }, { price: 1e7 + 1 },
    { price: '10' }, { price: Infinity }, { price: null }, { label: 'x'.repeat(97) }, { value: 'o2' },
    { description: 'x'.repeat(181) }, { source: 2 }, { source: 'https://example.com' }, { href: 'https://example.com' },
    { action: { name: 'buy' } }]) {
    assert.throws(() => form({ ...offer, offers: [{ ...offer.offers[0], ...change }, offer.offers[1]] }));
  }
  for (const change of [{ currency: 'BTC' }, { offers: [offer.offers[0]] }, { offers: Array(9).fill(offer.offers[0]) }]) {
    assert.throws(() => form({ ...offer, ...change }));
  }
  const input = wire(buildSurfaceFence(offer));
  input.createSurface.dataModel = { root: ['o2'] };
  assert.throws(() => parseSurface(input), 'no preselected offer');
  delete input.createSurface.dataModel;
  input.createSurface.catalogId = wire(localSurface('/dates')).createSurface.catalogId;
  assert.throws(() => parseSurface(input), 'OfferPicker is not a Basic component');
});

test('only a trusted owner command can supply a source reference, never a URL inside A2UI', async () => {
  const text = localSurface(compare);
  assert.doesNotMatch(text, /example\.com/);
  assert.equal(compactSurfaceText(compare), '/compare');
  assert.equal(compactSurfaceText('/опрос День? | Ср | Сб'), '/опрос');
  const index = msg => msg.metadata.surface.blocks[0].options[0].source;
  assert.equal(index(prepareSurfaceMessage({ role: 'assistant', text })), undefined);
  const runner = { repository: { appendChatMessage: prepareSurfaceMessage }, clock: () => new Date() };
  const params = { runId: 'run', botId, prompt: compare, live: () => true, now: new Date() };
  const request = async extra => (await answerLocalSurface(runner, { ...params, ...extra })).chatMessage;
  assert.equal(index(await request({})), undefined);
  assert.equal(index(await request({ ownerRequested: true, card: text })), undefined);
  assert.equal(index(await request({ ownerRequested: true, userMessage: { runId: 'other', botId, role: 'user', text: compare } })), undefined);
  const valid = await request({ ownerRequested: true });
  assert.equal(index(valid), 1);
  assert.doesNotMatch(JSON.stringify(valid), /example\.com/);
  assert.equal(resolve(valid.metadata.surface, { root: ['o1'] }).text, 'Plans — Starter · 0 EUR · 5 GB');
});

test('source filters reject credentials, query strings, tokens and suspicious authorities before persistence', () => {
  const addresses = [
    'http://example.com', 'https://example.com:443/a', 'https://example.com?', 'https://example.com#fragment',
    'https://example.com/path?key=fixture', 'https://example.com/session/preview', 'https://example.com/login/redirect',
    'https://owner:fixture@example.com', 'https://example.com@evil.com', 'https://example.com/%3Fquery',
    'https://127.0.0.1', 'https://localhost', 'https://host.local', 'https://[::1]', 'https://127.0.0.1.nip.io',
    'https://exаmple.com', 'https://xn--e1a.com', 'https://example.com/../details', 'https://example.com\\@evil.com',
    'https://example.com/verify/fixture', 'https://example.com/0123456789abcdef', 'https://example.com/access-token/fixture',
    'https://example.com/12345678-9abc-4def-8123-456789012345', 'javascript:alert(1)',
  ];
  for (const url of addresses) {
    const bad = compare.replace('https://example.com/free', url);
    assert.equal(isLocalSurfaceCommand(bad), true);
    assert.equal(localSurface(bad), '');
    assert.equal(prepareSurfaceMessage({ role: 'user', text: bad }).text, '/compare');
  }
  for (const malformed of [compare.replace('0 EUR', '0 RUB'), compare.replace('14.95', '14.955'),
    '/сравнить', '/compare Plans\nStarter | 20 RUB', '/даты extra', '/dates now']) {
    assert.equal(isLocalSurfaceCommand(malformed), true);
    assert.equal(localSurface(malformed), '');
  }
  for (const other of ['/compareAll', '/dateset', '/сравнитьцены', '/датыначала']) assert.equal(isLocalSurfaceCommand(other), false);
  assert.equal(prepareSurfaceMessage({ role: 'user', text: compare }).text, compare);
  const ru = localSurface('/сравнить Тарифы\nПлюс | 14,95 RUB | Пакет\nСтарт | 0 rub');
  assert.equal(parseSurface(wire(ru)).blocks[0].options[0].price, 14.95);
});

test('bounded, stable model prompts do not interpolate the request', () => {
  for (const [a, b, kind] of [['Покажи календарь', 'Make a date picker', 'datetime'],
    ['Сравни цены', 'Compare offers', 'offers']]) {
    const prompt = surfacePrompt(a + ' marker');
    assert.equal(prompt, surfacePrompt(b));
    assert.ok(prompt.length < 540);
    const card = prepareSurfaceMessage({ role: 'assistant', text: prompt });
    assert.equal(card.metadata.surface.blocks[0].kind, kind);
    assert.doesNotMatch(prompt, /marker/);
  }
});

test('local dates and offers do not run a model until submission, which includes only the selected quote', async t => {
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai'], listModels: () => [{ id: 'glm-5.3-flash' }],
    prepareCall: config => ({ config, async *stream(input) { calls.push(input); yield { type: 'text-delta', text: 'Done' }; } }),
  } }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null });
  t.after(() => runtime.dispose());
  const send = async promptOverride => (await runtime.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
    method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride }),
  }))).json();
  for (const prompt of ['/dates', '/даты', '/сравнить', '/compare', compare.replace('/free', '?param=fixture')]) {
    const { kind, chatMessage } = await send(prompt);
    assert.equal(kind, 'local_surface');
    assert.equal(Boolean(chatMessage.metadata.surface), ['/dates', '/даты'].includes(prompt));
  }
  const { chatMessage } = await send(compare.replace('5 GB', 'Unselected plan 87041'));
  assert.equal(chatMessage.metadata.surface.blocks[0].kind, 'offers');
  assert.equal(calls.length, 0);
  assert.deepEqual(await runtime.repository.listRuns(), []);
  const result = await runtime.features.surfaces.handle({ method: 'POST', body: {
    action: 'submit', botId, messageId: chatMessage.id, surfaceId: 'pick', answers: { root: ['o2'] },
  } });
  assert.equal(result.interrupted, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools, undefined);
  assert.match(JSON.stringify(calls[0]), /14\.95 EUR/);
  assert.doesNotMatch(JSON.stringify(calls[0]), /example\.com|param=fixture|87041|OfferPicker|@path|createSurface/);
});
