import test from 'node:test';
import assert from 'node:assert/strict';
import { localSurface, parseSurface, resolveSurfaceAction } from '../core/surfaces/protocol.js';
import { choiceCommand, telegramChoices } from '../core/remote/shared/choices.js';

const parse = (input, scrub = s => s) => choiceCommand(input, 'example_bot', true, scrub);
const desktop = prompt => parseSurface(JSON.parse(localSurface(prompt).split('\n')[1]));

function fixture(t) {
  const view = { bots: [{ id: 'dot', title: 'Выбор' }], botId: 'dot', modelId: 'small', effort: 'low', revision: 'v1' };
  const route = { key: 'frozen', label: 'Модель', paid: true, rates: [0.2, 1.1] };
  const state = { now: 1, reads: 0 };
  const choices = telegramChoices({
    adapter: { carryRoute: () => { state.reads++; return route; } },
    scrub: text => state.redact ? text.replaceAll(state.redact, '[redacted]') : text,
    now: () => state.now, button: (text, command) => ({ text, command }),
  });
  t.after(choices.clear);
  const run = cmd => choices.handle(cmd, view, new AbortController().signal);
  const start = input => run({ input: parse(input) });
  const control = (card, op, index) => {
    const found = card.rows.flat().find(({ command }) => command.op === op && (index == null || command.index === index));
    assert.ok(found, op + ' expected');
    return found.command;
  };
  const click = (card, op, index) => run(control(card, op, index));
  return { view, route, state, run, start, click, control, choices };
}

test('Personal text command accepts desktop aliases only as plain, short and distinct choices', () => {
  const sample = 'Что выбрать? | А | Б';
  for (const prefix of ['/choose', '/опрос', '/POLL', '/poll@example_bot']) {
    assert.deepEqual(parse(prefix + ' ' + sample).options, ['А', 'Б']);
  }
  assert.equal(parse('/choose@other ' + sample).ignore, true);
  assert.equal(parse('/pollution ' + sample), undefined);
  for (const command of ['/места билет', '/seats please', '/опрос', '/choose Q | A', '/choose Q|A|a',
    '/choose Q | A || B', '/choose Q | A | B\nC', '/choose Q | A | ' + 'ы'.repeat(97),
    '/poll Q | ' + Array.from({ length: 25 }, (_, n) => n).join('|')]) assert.ok(parse(command).error, command);
  for (const bad of ['Код из СМС', 'Passcode', 'api-ключ', '/project', 'name@example.org',
    'https://example.org/', '@account', '<b>скрыто</b>', 'название\u202e', 'test\u0000', '8 911 000 00 00',
    'скрытый\u200bтекст', 'example.org', '[redacted]', 'Слово <script>', 'без памяти']) {
    assert.ok(parse('/опрос День? | Пн | ' + bad).error);
  }
  assert.ok(parse('/poll Q | A | B', v => v.replaceAll('A', '[redacted]')).error);
});

test('All available seats, prices, aisle, row labels and accessibility match Dots on the computer', async t => {
  const surface = desktop('/места');
  const field = surface.blocks.find(b => b.kind === 'seats');
  const f = fixture(t);
  const start = await f.start('/места');
  assert.ok(start.text.includes(field.label));
  assert.equal(field.max, 2);
  assert.equal(field.screen, 'top');
  for (const [i, row] of field.rows.entries()) {
    assert.equal(row.seats[3], null);
    const available = row.seats.filter(s => s && !s.taken);
    for (const seat of available) {
      const shown = await f.click(await f.start('/seats'), 'row', i);
      const positions = shown.rows.flat().filter(b => b.command.op === 'seat').map(b => b.command.index);
      assert.deepEqual(positions, available.map(s => i * 6 + Number(s.label) - 1));
      const picked = await f.click(shown, 'seat', i * 6 + Number(seat.label) - 1);
      const summary = await f.click(picked, 'review');
      const action = resolveSurfaceAction(surface, { [field.id]: [seat.value] });
      assert.ok(summary.text.includes(action.text.split(' — ')[1].replace(' RUB', ' ₽')), action.text);
      assert.ok(summary.text.includes('Итого ' + seat.price + ' ₽'));
      assert.equal((await f.click(summary, 'close')).send, undefined);
    }
  }
});

test('Page 4 is reachable without an inference. Only the exact reviewed answer is usable once', async t => {
  const f = fixture(t);
  const source = '/опрос День? | ' + Array.from({ length: 24 }, (_, i) => 'Вариант ' + (i + 1)).join(' | ');
  let card = await f.start(source);
  for (let n = 1; n <= 3; n++) card = await f.click(card, 'page', n);
  assert.doesNotMatch(JSON.stringify(card.rows.map(r => r.map(b => b.command))), /День|Вариант/);
  const picked = await f.click(card, 'pick', 23);
  assert.equal(f.state.reads, 0);
  const final = await f.click(picked, 'review');
  const control = f.control(final, 'send');
  const [yes, no] = await Promise.all([f.run(control), f.run(control)]);
  const surface = desktop(source);
  const field = surface.blocks.find(b => b.kind === 'choice');
  const action = resolveSurfaceAction(surface, { [field.id]: [field.options[23].value] });
  assert.equal(yes.send.context, action.text);
  assert.equal(no.send, undefined);
});

test('Price changes, pause, stale controls, registered secrets and deadlines invalidate a confirmation', async t => {
  for (const invalidate of [f => { f.route.rates[1] += 0.1; }, f => { f.route.key = 'changed'; },
    f => { f.view.botId = 'other'; }, f => { f.view.revision = 'v2'; }, f => { f.view.paused = true; },
    f => { f.view.modelId = 'another'; }, f => { f.state.redact = 'Пятница'; },
    f => { f.state.now += 180_000; }, f => { f.state.now += 600_000; }]) {
    const f = fixture(t);
    const fresh = await f.start('/choose День? | Пятница | Суббота');
    const card = await f.click(await f.click(fresh, 'pick', 0), 'review');
    const old = f.control(card, 'send');
    assert.ok(f.choices.sending(old));
    invalidate(f);
    assert.equal((await f.run(old)).send, undefined);
    assert.equal((await f.run(old)).send, undefined);
  }
});
