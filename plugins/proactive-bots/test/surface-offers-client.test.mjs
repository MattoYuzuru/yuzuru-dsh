import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL('../client/src/' + file, import.meta.url), 'utf8');
const code = read('05x-surface-card.js') + '\n' + read('05x-surface-offers.js');
const ui = runInNewContext(code + '\n({ dotsOfferShapeValid, dotsOfferSourceUrl, DotsSurfaceOffers, DotsOfferSelection })', {
  URL, SmallIcon: 'svg', detectLocaleLang: t => t, dotsText: (t, en, ru) => t === 'ru' ? ru : en,
  useRef: current => ({ current }),
  h: (type, props, ...children) => ({ type, props: props || {}, children }),
});

function sample() {
  const block = { kind: 'offers', id: 'trip', label: 'Departures', currency: 'USD', initial: [],
    options: [
      { value: 'o1', label: 'Early', price: 90.99, source: 1, description: 'Carry-on' },
      { value: 'o2', label: 'Late', price: 95.25, source: 2 },
    ] };
  const botId = 'trips';
  const runId = 'run_one';
  const owner = { role: 'user', id: 'q', botId, runId, metadata: {},
    text: '/compare Departures\nEarly | 90.99 USD | Carry-on | https://example.com/early\nLate | 95,25 usd | | https://example.org/late' };
  const reply = { role: 'assistant', id: 'm', botId, runId, metadata: { localSurface: true, ownerOfferSources: true } };
  const messages = [owner, reply];
  const store = { state: { chatMessagesByBot: { [botId]: messages } } };
  const props = { store, botId, messageId: reply.id, block, t: 'en', answer: [],
    change(answer) { props.answer = structuredClone(answer); } };
  let focused;
  function render(summary = false) {
    const nodes = [], strings = [];
    function collect(node) {
      if (typeof node === 'string') strings.push(node);
      if (!node?.type) return;
      nodes.push(node);
      node.props.ref?.({ focus() { focused = node; } });
      node.children.forEach(collect);
    }
    collect(summary ? ui.DotsOfferSelection(props) : ui.DotsSurfaceOffers(props));
    return { text: strings.join(' '),
      radios: nodes.filter(n => n.props.role === 'radio'),
      link: nodes.find(n => n.type === 'a')?.props,
      clear: nodes.find(n => n.props.className === 'dots-offer-clear')?.props,
      group: nodes.find(n => n.props.role === 'radiogroup')?.props,
      focus: () => focused };
  }
  return { owner, reply, messages, props, block, render };
}

test('Offer prices, terms and single selection survive review in both languages', () => {
  const { props, render } = sample();
  const first = render();
  assert.equal(first.group['aria-label'], 'Departures');
  assert.match(first.text, /Early Carry-on \$90\.99 Lowest price/);
  assert.match(first.text, /Late Terms not specified \$95\.25 \+\$4\.26/);
  assert.deepEqual(first.radios.map(b => b.props.tabIndex), [0, -1]);
  assert.equal(first.link, undefined);
  first.radios[0].props.onClick();
  assert.deepEqual(props.answer, ['o1']);
  assert.match(render(true).text, /Early \$90\.99 Carry-on/);
  render().radios[1].props.onClick();
  assert.deepEqual(props.answer, ['o2']);
  props.t = 'ru';
  const selected = render();
  assert.match(selected.text, /Самая низкая цена/);
  assert.match(selected.text, /Снять выбор/);
  assert.match(render(true).text, /Late 95,25/);
  assert.doesNotMatch(render(true).text, /Early|Carry-on/);
  assert.equal(render(true).link, undefined);
  assert.equal(selected.link.href, 'https://example.org/late');
  assert.deepEqual(selected.radios.map(b => b.props['aria-checked']), [false, true]);
  selected.clear.onClick();
  assert.deepEqual(props.answer, []);
  assert.equal(selected.focus(), selected.radios[0]);
  assert.equal(render().link, undefined);
});

test('Keyboard selection wraps, moves focus and leaves modified shortcuts alone', () => {
  const { props, render } = sample();
  const key = (name, index, next) => {
    const card = render();
    let prevented = false;
    card.radios[index].props.onKeyDown({ key: name, preventDefault() { prevented = true; }, stopPropagation() {} });
    assert.equal(prevented, true);
    assert.deepEqual(props.answer, ['o' + (next + 1)]);
    assert.equal(card.focus(), card.radios[next]);
    assert.deepEqual(render().radios.map(r => r.props.tabIndex), next ? [-1, 0] : [0, -1]);
  };
  key('ArrowUp', 0, 1);
  key('ArrowRight', 1, 0);
  key('End', 0, 1);
  key('Home', 1, 0);
  key('ArrowLeft', 0, 1);
  key('ArrowDown', 1, 0);
  render().radios[0].props.onKeyDown({ key: 'End', ctrlKey: true });
  assert.deepEqual(props.answer, ['o1']);
});

test('Only normalized quote blocks with plain labels and prices in hundredths pass', () => {
  for (const price of [0, 0.01, 1.15, 9999999.99, 10000000]) {
    const { block } = sample();
    block.options[0].price = price;
    assert.equal(ui.dotsOfferShapeValid(block), true);
  }
  for (const patch of [
    { price: -1 }, { price: 0.001 }, { price: 10000000.01 }, { price: NaN }, { price: Infinity }, { price: '2' },
    { label: 'Late' }, { label: 'a'.repeat(97) }, { description: 'd'.repeat(181) }, { description: 'data:text/plain' },
    { label: 'javascript:noop' }, { label: 'https://example.org/' }, { description: 'See example.org/details' },
    { description: 'ｈｔｔｐｓ：／／example.org/' }, { description: 'right\u202eto left' },
    { value: 'o2' }, { value: 'constructor' }, { href: 'https://example.com' }, { source: 0 }, { source: 2 }, { source: 9 }, { source: 1.2 },
  ]) {
    const { block } = sample();
    Object.assign(block.options[0], patch);
    assert.equal(ui.dotsOfferShapeValid(block), false);
  }
  const { block } = sample();
  const eight = Array.from({ length: 8 }, (_, i) => ({ value: 'v' + i, label: 'L' + i, price: i }));
  assert.ok(ui.dotsOfferShapeValid({ ...block, options: eight }));
  for (const patch of [
    { label: 'https://example.org' }, { currency: 'XYZ' }, { initial: ['o1'] }, { id: '__proto__' },
    { options: [eight[0]] }, { options: [...eight, block.options[0]] }, { options: [null, null] },
    { multiple: true }, { url: 'https://example.org/' },
  ]) assert.equal(ui.dotsOfferShapeValid({ ...block, ...patch }), false);
});

test('Links require a single matching owner command, local provenance and a fresh binding at click time', () => {
  const { reply, owner, render, props } = sample();
  props.answer = ['o1'];
  owner.text = owner.text.replace('/compare', '/сравнить').replaceAll('\n', '\r\n');
  const { link, text } = render();
  assert.equal(link.href, 'https://example.com/early');
  assert.equal(link.rel, 'noopener noreferrer');
  assert.equal(link.target, '_blank');
  assert.equal(link.referrerPolicy, 'no-referrer');
  assert.match(text, /example\.com/);
  assert.doesNotMatch(text, /example\.org/);
  link.onClick({ preventDefault: assert.fail });
  reply.metadata.localSurface = false;
  let cancelled = false;
  link.onClick({ preventDefault() { cancelled = true; } });
  assert.ok(cancelled);
  for (const mutate of [
    f => { f.reply.metadata.localSurface = false; }, f => { delete f.reply.metadata.ownerOfferSources; },
    f => { f.reply.metadata.ownerOfferSources = 'true'; }, f => { f.reply.role = 'user'; },
    f => { f.owner.runId = 'different'; }, f => { f.owner.botId = 'different'; },
    f => { f.reply.botId = 'different'; }, f => { f.owner.role = 'assistant'; },
    f => { f.messages.push({ ...f.owner }); }, f => { f.messages.push({ ...f.reply }); },
    f => { f.owner.attachments = [{}]; }, f => { delete f.block.options[0].source; },
    f => { f.block.options[0].source = 2; }, f => { f.block.options[0].price++; },
    f => { f.block.options[0].label += 'x'; }, f => { f.block.options[0].description = 'Changed'; },
    f => { f.block.currency = 'RUB'; }, f => { f.block.label = 'Other'; },
    f => { f.owner.text = 'Please ' + f.owner.text; }, f => { f.owner.text += '\n'; },
    f => { f.owner.text = f.owner.text.replace('90.99', '90.990'); },
    f => { f.owner.text = f.owner.text.replace('example.com', 'localhost'); },
    f => { f.owner.text = f.owner.text.replace('example.org', 'localhost'); },
    f => { f.owner.text = f.owner.text.replace('Carry-on', 'Carry-on | injected'); },
  ]) {
    const f = sample();
    f.props.answer = ['o1'];
    mutate(f);
    assert.equal(f.render().link, undefined);
  }
  for (const field of ['tainted', 'source', 'context', 'channelId', 'draft', 'dryRun', 'optimistic', 'partial', 'streaming']) {
    for (const side of ['owner', 'reply']) {
      const f = sample();
      f.props.answer = ['o1'];
      f[side].metadata[field] = true;
      assert.equal(f.render().link, undefined);
      delete f[side].metadata[field];
      f[side][field] = true;
      assert.equal(f.render().link, undefined);
    }
  }
});

test('Source links reject local, spoofed, private and secret-bearing URL forms', () => {
  for (const raw of ['https://example.com', 'https://example.org/', 'https://store.example.com/item-22/abc.html']) {
    assert.equal(ui.dotsOfferSourceUrl(raw)?.href, new URL(raw).href);
  }
  for (const raw of [
    'http://example.org', 'javascript:alert(1)', '//example.org', 'https://example.org?', 'https://example.org#',
    'https://example.org/a?x=1', 'https://example.org/a#abc', 'https://example.org:443/', 'https://example.org:8443/',
    'https://user@example.com', 'https://@example.org', 'https://localhost', 'https://portal.local',
    'https://host.intranet', 'https://host.home.arpa', 'https://127.1', 'https://[::1]', 'https://0x7f000001',
    'https://127.0.0.1.nip.io', 'https://xn--bad.com', 'https://exаmple.com', 'https://example.com.',
    'https://example.org/../item', 'https://example.org/\\bad', 'https://example.org/%2f%2fother',
    'https://example.org/a%3fb', 'https://example.org/api-key/test', 'https://example.org/session/abc',
    'https://example.org/token/value', 'https://example.org/abcd1234abcd1234', 'https://example.org/x;param=3',
    'https://example.org/' + 'a/'.repeat(150),
  ]) assert.equal(ui.dotsOfferSourceUrl(raw), null, raw);
});
