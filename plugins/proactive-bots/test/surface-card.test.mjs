import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const component = readFileSync(new URL('../client/src/05x-surface-card.js', import.meta.url), 'utf8');

function example() {
  const seat = (value, type, price, taken = false) => ({ value, type, price, taken, label: value.slice(-1) });
  return { version: '1.0', surfaceId: 'trip', actionLabel: 'Buy now', blocks: [
    { kind: 'text', variant: 'h1', text: 'Premiere' },
    { kind: 'choice', id: 'cinema', label: 'Cinema', multiple: false, initial: [],
      options: [{ label: 'North', value: 'n' }, { label: 'South', value: 's' }] },
    { kind: 'divider' },
    { kind: 'seats', id: 'seating', label: 'Tickets', screen: 'left', max: 2, initial: [], currency: 'RUB',
      rows: [
        { label: 'A', seats: [seat('a1', 'standard', 100), null, seat('a2', 'vip', 400, true), seat('a3', 'comfort', 250)] },
        { label: 'B', seats: [seat('b1', 'standard', 100, true)] },
        { label: 'C', seats: [seat('c1', 'accessible', 100), seat('c2', 'vip', 400)] },
      ] },
    { kind: 'question', id: 'notes', label: 'Notes', multiline: true, initial: '' },
  ] };
}

// Keep the checks portable to a clean plugin checkout, with no browser or host packages.
function harness(surface = example(), submitSurface) {
  const props = { surface, store: { submitSurface }, t: 'en', botId: 'cinema', messageId: 'message_1' };
  const hooks = [];
  let cursor, nodes, strings, focused;
  const ui = runInNewContext(component + '\n({ DotsSurfaceCard, dotsSurfaceNavigate })', {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    SmallIcon: 'svg', Fragment: 'fragment',
    dotsText: (t, en, ru) => t === 'ru' ? ru : en,
    detectLocaleLang: t => t,
    useEffect: () => {},
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], next => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }];
    },
    useRef(current) {
      const i = cursor++;
      return hooks[i] ??= { current };
    },
  });
  const render = () => {
    nodes = [];
    strings = [];
    cursor = 0;
    function visit(node) {
      if (typeof node === 'string') return strings.push(node);
      if (!node?.type) return;
      if (typeof node.type === 'function') return visit(node.type(node.props));
      nodes.push(node);
      if (typeof node.props.ref === 'function') node.props.ref({ focus() { focused = node.props; } });
      node.children.forEach(visit);
    }
    const root = ui.DotsSurfaceCard(props);
    visit(root);
    return {
      nodes, key: root.props.key, text: strings.join(' '),
      get: name => nodes.find(n => n.props.className?.split(' ').includes('dots-surface-' + name))?.props,
      find: text => nodes.find(n => n.children.includes(text))?.props,
      seat: label => nodes.find(n => n.props['aria-label']?.startsWith(label))?.props,
      focused: () => focused,
    };
  };
  return { props, render };
}

test('choices and mixed-price seats have an editable localized preview, one guarded chat action and a receipt', async () => {
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const { render, props } = harness(example(), body => { calls.push(structuredClone(body)); return promise; });
  let card = render();
  assert.equal(card.get('review').disabled, true);
  assert.equal(card.get('submit'), undefined);
  assert.equal(card.get('theatre')['data-screen'], 'left');
  assert.match(card.text, /Accessible/);
  assert.doesNotMatch(card.text, /Buy now/);
  card.find('South').onClick();
  card = render();
  card.find('North').onClick();
  assert.equal(card.seat('Row A · Seat 2').disabled, true);
  card.seat('Row A · Seat 2').onClick();
  render().seat('Row A · Seat 3').onClick();
  render().seat('Row C · Seat 1').onClick();
  assert.equal(render().seat('Row A · Seat 1')['aria-disabled'], true);
  render().seat('Row A · Seat 1').onClick();
  render().get('input').onChange({ target: { value: '  Aisle please ' } });
  assert.equal(render().get('review').disabled, false);
  render().get('review').onClick();
  props.t = 'ru';
  card = render();
  assert.match(card.text, /Итого\s+350/);
  assert.match(card.text, /Комфорт/);
  assert.match(card.text, /Доступное место/);
  assert.match(card.text, /Отправить в чат/);
  assert.equal(card.get('seat'), undefined);
  assert.equal(calls.length, 0);
  card.get('edit').onClick();
  render().get('input').onChange({ target: { value: '  Early ' } });
  render().get('review').onClick();
  const { onClick } = render().get('submit');
  const sent = onClick();
  await onClick();
  assert.equal(render().get('submit').disabled, true);
  assert.equal(render().get('edit').disabled, true);
  assert.deepEqual(calls, [{ botId: 'cinema', messageId: 'message_1', surfaceId: 'trip',
    answers: { cinema: ['n'], seating: ['a3', 'c1'], notes: 'Early' } }]);
  resolve();
  await sent;
  assert.match(render().text, /Ответ отправлен в чат/);
  assert.equal(render().get('submit'), undefined);
  props.surface.submitted = calls[0].answers;
  props.store = {};
  assert.equal(render().get('input'), undefined);
  assert.match(render().text, /Early/);
});

test('roving seat focus skips taken seats, gaps and fully occupied rows in each orientation', () => {
  const { render, props } = harness(example(), () => {});
  for (const screen of ['top', 'left', 'right', 'bottom']) {
    props.surface.blocks[3].screen = screen;
    const card = render();
    assert.equal(card.get('theatre')['data-screen'], screen);
    const move = (from, key, to) => {
      card.seat(from).onKeyDown({ key, preventDefault() {}, stopPropagation() {} });
      assert.equal(card.focused(), card.seat(to));
    };
    move('Row A · Seat 1', 'ArrowRight', 'Row A · Seat 3');
    move('Row A · Seat 3', 'ArrowDown', 'Row C · Seat 2');
    move('Row C · Seat 2', 'Home', 'Row C · Seat 1');
    move('Row C · Seat 1', 'ArrowUp', 'Row A · Seat 1');
    move('Row C · Seat 1', 'End', 'Row C · Seat 2');
  }
});

test('input limits, reversible multi-choice, safe retry and message identity', async () => {
  const surface = example();
  const choice = surface.blocks[1];
  choice.multiple = true;
  choice.options = Array.from({ length: 10 }, (_, n) => ({ label: 'Label ' + n, value: 'v' + n }));
  surface.blocks.splice(2, 2);
  let attempts = 0;
  const { render, props } = harness(surface, async () => {
    if (!attempts++) throw new Error('private backend detail');
  });
  for (let i = 0; i < 8; i++) render().find('Label ' + i).onClick();
  assert.equal(render().find('Label 8').disabled, true);
  render().find('Label 1').onClick();
  assert.equal(render().find('Label 8').disabled, false);
  const input = value => render().get('input').onChange({ target: { value } });
  input('   ');
  assert.equal(render().get('review').disabled, true);
  input('a\u202eb');
  assert.equal(render().get('review').disabled, true);
  input('a'.repeat(281));
  assert.equal(render().get('input').value.length, 280);
  render().get('review').onClick();
  await render().get('submit').onClick();
  assert.doesNotMatch(render().text, /private backend detail/);
  assert.match(render().text, /Retry in chat/);
  await render().get('submit').onClick();
  assert.match(render().text, /Sent to chat/);
  const key = render().key;
  props.messageId = 'message_2';
  assert.notEqual(render().key, key);
});

test('a blocked submission shows safe guidance in either language and keeps the draft', async () => {
  const surface = example();
  surface.blocks = [surface.blocks[4]];
  const { render, props } = harness(surface, async () => {
    throw Object.assign(new Error('private backend detail'), { status: 403 });
  });
  render().get('input').onChange({ target: { value: 'Notes' } });
  render().get('review').onClick();
  await render().get('submit').onClick();
  assert.match(render().text, /Reply blocked/);
  props.t = 'ru';
  assert.match(render().text, /Отправка заблокирована/);
  assert.doesNotMatch(render().text, /private backend detail/);
  render().get('edit').onClick();
  assert.equal(render().get('input').value, 'Notes');
});

test('unsupported shapes and missing message or delivery bindings produce no active controls', () => {
  for (const mutate of [
    p => { p.surface.version = 'future'; },
    p => { p.messageId = ''; },
    p => { p.store = {}; },
    p => { p.surface.blocks[1].id = '__proto__'; },
    p => { p.surface.blocks[1].initial = ['n', 'n']; },
    p => { p.surface.blocks[3].initial = ['a2']; },
    p => { p.surface.blocks[3].rows[0].seats[0].type = 'script'; },
    p => { p.surface.blocks[3].currency = 'x'; },
    p => { p.surface.submitted = {}; },
    p => { p.surface.blocks.push({ kind: 'iframe' }); },
    p => { p.surface.blocks.push(...Array(21).fill({ kind: 'divider' })); },
  ]) {
    const { render, props } = harness(example(), () => assert.fail());
    mutate(props);
    const card = render();
    assert.match(card.text, /unavailable/);
    assert.deepEqual(card.nodes.map(node => node.type), ['div']);
  }
  const { render, props } = harness(example(), () => assert.fail());
  props.surface.blocks[0].text = '<img src="https://invalid.test">';
  props.surface.event = { name: 'open', url: 'https://invalid.test' };
  assert.match(render().text, /<img/);
  assert.equal(render().nodes.some(n => n.type === 'img' || n.props.href || n.props.dangerouslySetInnerHTML), false);
});
