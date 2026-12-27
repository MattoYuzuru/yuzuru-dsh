import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

// Exercise the real settings callbacks and switch with a tiny hook host.
function mount(api, lang = 'ru') {
  const values = [], effects = [], timers = new Map(), nodes = [];
  let cursor, serial = 0;
  const host = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in values)) values[i] = initial;
      return [values[i], next => { values[i] = next; }];
    },
    useRef(initial) { return values[cursor++] ??= { current: initial }; },
    useEffect(callback, deps) {
      const i = cursor++;
      if (values[i]?.deps.every((item, index) => item === deps[index])) return;
      values[i]?.cleanup?.();
      effects.push(() => { values[i] = { deps, cleanup: callback() }; });
    },
    setTimeout(fn, delay) { timers.set(++serial, { fn, delay }); return serial; },
    clearTimeout(id) { timers.delete(id); },
    dotsText: (l, en, ru) => l === 'ru' ? ru : en,
  };
  const load = name => readFileSync(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8');
  const code = load('05-ui-primitives').split('function Switch(')[1].split('function Segmented(')[0];
  const component = runInNewContext('function Switch(' + code + '\n' + load('05x-autonomy-sources') + '\nDotsSources', host);
  const store = { api };
  function visit(node) {
    if (!node?.type) return;
    if (typeof node.type === 'function') return visit(node.type(node.props));
    nodes.push(node);
    node.children.forEach(visit);
  }
  async function render() {
    await setImmediate();
    cursor = 0;
    nodes.length = 0;
    visit(component({ store, snap: {}, t: lang }));
    for (const effect of effects.splice(0)) effect();
  }
  return {
    render, switch: () => nodes.find(n => n.props.role === 'switch'),
    button: text => nodes.find(n => n.type === 'button' && n.children.includes(text)),
    content: () => nodes.flatMap(n => n.children).filter(x => typeof x === 'string').join(' '),
    poll() {
      const timer = [...timers.values()].find(x => x.delay === 700);
      assert.ok(timer);
      timer.fn();
    },
  };
}

test('switch opens a separate consent step, polls progress and can unload via the owner API', async () => {
  const writes = [];
  let view = { version: 'a', available: true, enabled: false, installed: false, phase: 'off' };
  const ui = mount(async (url, opts) => {
    if (!opts) {
      assert.equal(url, '/api/proactive-bots/autonomy?area=sources');
      return { ...view };
    }
    assert.equal(url, '/api/proactive-bots/autonomy');
    writes.push(structuredClone(opts));
    return opts.body.action === 'install'
      ? { ...view, phase: 'downloading', version: 'b', downloaded: 200, total: 400 }
      : { ...view, phase: 'off', version: 'd', enabled: false, installed: true };
  });
  await ui.render();
  await ui.render();
  assert.match(ui.content(), /94 МиБ/);
  ui.switch().props.onClick();
  await ui.render();
  assert.match(ui.content(), /76 МБ/);
  ui.button('Отменить').props.onClick();
  await ui.render();
  assert.deepEqual(writes, []);
  ui.switch().props.onClick();
  await ui.render();
  ui.button('Установить и включить').props.onClick();
  await ui.render();
  assert.deepEqual(writes[0], { method: 'POST', body: { area: 'sources', action: 'install', version: 'a', confirmDownload: true } });
  assert.match(ui.content(), /50%/);
  assert.ok(ui.button('Отменить'));
  view = { ...view, version: 'c', phase: 'on', enabled: true, installed: true };
  ui.poll();
  await ui.render();
  assert.equal(ui.switch().props['aria-checked'], true);
  ui.switch().props.onClick();
  await ui.render();
  assert.deepEqual(writes[1], { method: 'POST', body: { area: 'sources', action: 'disable', version: 'c' } });
  assert.equal(ui.switch().props['aria-checked'], false);
  assert.match(ui.content(), /без сети/);
});

test('connection failure offers a status retry, administrator settings stay read-only', async () => {
  let calls = 0;
  const ui = mount(async () => {
    if (++calls === 1) throw new Error('do not show');
    return { available: true, managed: true, enabled: false, version: 'a', phase: 'failed', error: 'managed' };
  }, 'en');
  await ui.render();
  await ui.render();
  assert.doesNotMatch(ui.content(), /do not show/);
  ui.button('Refresh').props.onClick();
  await ui.render();
  assert.match(ui.content(), /Managed by the administrator/);
  assert.equal(ui.switch().props.disabled, true);
  ui.switch().props.onClick();
  await ui.render();
  assert.equal(calls, 2);
});
