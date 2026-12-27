import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

const component = await readFile(new URL('../client/src/05x-remote.js', import.meta.url), 'utf8');

function fixture(language = 'ru') {
  const values = [], refs = [], actions = [], effects = [];
  let index, refIndex, mounted = false, tree;
  let status = { enabled: false, connected: false, persistent: true };
  const sensitive = randomUUID();
  const code = randomUUID();
  const ownerId = '270195';
  const store = {
    async api(path, request) {
      assert.equal(path, '/api/proactive-bots/remote');
      if (!request) return { status };
      assert.equal(request.method, 'POST');
      const body = request.body;
      actions.push(body.action);
      if (body.action === 'desktop_connect') {
        assert.ok(body.token === sensitive && body.ownerId === ownerId);
        status = { ...status, sender: { username: 'cloud_fixture', ownerId, linked: false } };
      }
      if (body.action === 'desktop_confirm') {
        assert.ok(body.code === '91234567');
        status = { ...status, sender: { ...status.sender, linked: true } };
      }
      if (body.action === 'desktop_off') status = { ...status, sender: null };
      if (body.action === 'connect') {
        if (body.token !== sensitive) throw new Error('Rejected private value ' + body.token);
        if (body.botId !== 'prime') throw new Error('Wrong initial bot');
        status = { ...status, enabled: true, connected: true, username: 'test_bot' };
        return { status, pairingCode: code };
      }
      if (body.action === 'confirm') {
        assert.equal(body.ownerId, ownerId);
        status = { ...status, pendingOwnerId: null, ownerId };
      }
      if (body.action === 'frames') status = { ...status, videoFrames: body.enabled };
      if (body.action === 'revoke') status = { enabled: false, persistent: true };
      return { status };
    },
  };
  const sandbox = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    SmallIcon: 'icon', Switch: 'switch',
    useState(initial) {
      const cursor = index++;
      if (!(cursor in values)) values[cursor] = initial;
      return [values[cursor], update => { values[cursor] = typeof update === 'function' ? update(values[cursor]) : update; }];
    },
    useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
    useEffect(effect) { if (!mounted) effects.push(effect); },
    dotsText: (lang, en, ru) => lang === 'ru' ? ru : en,
    setInterval() {}, clearInterval() {},
  };
  const render = vm.runInNewContext(component + '\nDotsRemoteSettings', sandbox);
  const elements = current => current && typeof current === 'object'
    ? [current, ...current.children.flatMap(elements)] : [];
  const find = (type, label) => elements(tree).find(el => el.type === type && (!label || el.children.includes(label)));
  const redraw = async () => {
    await setImmediate();
    index = refIndex = 0;
    tree = render({ store, snap: { bots: [{ id: 'prime', name: 'Prime' }] }, t: language });
    for (const el of elements(tree)) {
      if (el.props.ref) el.props.ref.current ??= { value: el.props.defaultValue || '' };
    }
    mounted = true;
    for (const effect of effects.splice(0)) effect();
  };
  const click = async label => {
    const button = find('button', label);
    assert.ok(button && !button.props.disabled, 'enabled control ' + label);
    button.props.onClick();
    await redraw();
  };
  return { redraw, click, find, actions, sensitive, code, inputs: () => elements(tree).filter(el => el.type === 'input'),
    pending: () => { status = { ...status, pendingOwnerId: ownerId }; },
    state: () => JSON.stringify([tree, values, store]),
  };
}

for (const language of ['ru', 'en']) test('Cloud sender settings clear both protected fields and never start the poller · ' + language, async () => {
  const ui = fixture(language);
  const ru = language === 'ru';
  await ui.redraw();
  await ui.redraw();
  const [id, token] = ui.inputs().slice(-2);
  id.props.ref.current.value = '270195';
  token.props.ref.current.value = ui.sensitive;
  assert.equal(token.props.type, 'password');
  await ui.click(ru ? 'Отправить запрос привязки' : 'Send pairing request');
  assert.equal(token.props.ref.current.value, '');
  assert.ok(!ui.state().includes(ui.sensitive));
  assert.ok(!ui.find('button', ru ? 'Подключить Telegram' : 'Connect Telegram'));
  const pin = ui.inputs()[0];
  assert.equal(pin.props.type, 'password');
  pin.props.ref.current.value = '91234567';
  await ui.click(ru ? 'Проверить код' : 'Confirm code');
  assert.equal(pin.props.ref.current.value, '');
  assert.ok(!ui.state().includes('91234567'));
  assert.match(ui.state(), /@cloud_fixture · ID 270195/);
  await ui.click(ru ? 'Удалить локальный токен' : 'Remove local token');
  assert.ok(!ui.state().includes('@cloud_fixture'));
  assert.deepEqual(ui.actions, ['desktop_connect', 'desktop_confirm', 'desktop_off']);
});

test('the owner settings form clears the password, binds explicitly, toggles frames and confirms revoke', async () => {
  const ui = fixture();
  await ui.redraw();
  await ui.redraw();
  const password = ui.find('input');
  assert.equal(password.props.type, 'password');
  assert.equal(password.props.autoComplete, 'new-password');
  password.props.ref.current.value = ui.sensitive;
  await ui.click('Подключить Telegram');
  assert.equal(password.props.ref.current.value, '');
  assert.equal(ui.state().includes(ui.sensitive), false);
  assert.equal(ui.state().includes(ui.code), true);
  ui.pending();
  await ui.click('Обновить');
  assert.equal(ui.state().includes(ui.code), false);
  await ui.click('Разрешить доступ');
  const control = ui.find('switch');
  control.props.onChange(true);
  await ui.redraw();
  assert.equal(ui.find('switch').props.checked, true);
  await ui.click('Отключить');
  assert.deepEqual(ui.actions, ['connect', 'confirm', 'frames']);
  await ui.click('Отозвать доступ');
  assert.deepEqual(ui.actions, ['connect', 'confirm', 'frames', 'revoke']);
  assert.ok(ui.find('button', 'Подключить Telegram'));
});

test('English settings never display an error that echoes a secret', async () => {
  const ui = fixture('en');
  await ui.redraw();
  await ui.redraw();
  const password = ui.find('input');
  password.props.ref.current.value = 'incorrect-private-value';
  await ui.click('Connect Telegram');
  assert.equal(password.props.ref.current.value, '');
  assert.equal(ui.state().includes('incorrect-private-value'), false);
  assert.match(ui.state(), /Check the connection to Dots and Telegram/);
});
