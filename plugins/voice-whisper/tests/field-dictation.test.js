import test from 'node:test';
import assert from 'node:assert/strict';
import { createUiFixture, syntheticStatus, tick, button, find, deferred } from './helpers-ui.js';

function field(f, attrs = {}) {
  class Control {
    get value() { return this.raw; }
    set value(value) { this.raw = value; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    dispatchEvent(event) { assert.equal(event.type, 'input'); assert.ok(event.bubbles); this.inputs++; }
  }
  f.doc.defaultView = { HTMLInputElement: Control, HTMLTextAreaElement: Control, Event };
  const node = Object.assign(new Control(), { ownerDocument: f.doc, tagName: 'INPUT', type: 'text', value: 'до ... после',
    selectionStart: 3, selectionEnd: 6, maxLength: -1, inputs: 0, ...attrs });
  Object.defineProperty(node, 'value', { get() { return this.raw; }, set() { throw Error('Must bypass React tracker'); } });
  f.doc.activeElement = node;
  return node;
}
async function option(f) {
  for (const type of ['keydown', 'keyup']) f.dispatchWindow(type, { key: 'Alt', code: 'AltLeft' });
  await tick();
}
async function setup(t, options = {}) {
  const f = await createUiFixture({ onRpc: ({ endpoint }) => {
    if (endpoint === 'localVoice/transcribe') return { target: 'field', text: 'новая\nзадача' };
  }, ...options });
  t.after(() => f.dispose());
  return f;
}
for (const tagName of ['INPUT', 'TEXTAREA']) test('Option and OK replace only saved selection in ' + tagName, async t => {
  const f = await setup(t), overlay = await f.overlay(), activity = await f.activity();
  const node = field(f, { tagName });
  await option(f);
  await overlay.update(); await activity.update();
  assert.ok(button(overlay.tree, 'OK'));
  assert.ok(button(activity.tree, 'record').props.disabled);
  const other = field(f);
  node.setSelectionRange(0, 0);
  await f.click(overlay, 'OK');
  await overlay.update();
  assert.equal(overlay.tree, null);
  assert.equal(node.value, tagName === 'INPUT' ? 'до новая задача после' : 'до новая\nзадача после');
  assert.equal(node.selectionStart, 15);
  assert.equal(node.inputs, 1);
  assert.equal(other.inputs, 0);
  assert.equal(f.counts.inserts.length + f.counts.sends, 0);
  const { payload } = f.requests.find(r => r.endpoint === 'localVoice/transcribe');
  assert.equal(payload.target, 'field');
  assert.equal(payload.sessionId, undefined);
});
test('field shortcut without any chat keeps cleanup out of chat and journal', async t => {
  const f = await setup(t, { onRpc({ endpoint, payload }) {
    if (endpoint.endsWith('/status')) {
      const status = syntheticStatus();
      status.currentProject = null;
      status.settings.postProcess = { mode: 'clean' };
      return status;
    }
    if (endpoint.endsWith('/transcribe')) return { target: 'field', text: 'сделать эту задачу' };
    if (endpoint.endsWith('/polish')) return { text: 'Сделать эту задачу.' };
  } });
  const overlay = await f.overlay(), node = field(f);
  await option(f); await option(f); await overlay.update();
  assert.equal(node.value, 'до Сделать эту задачу. после');
  const { payload } = f.requests.find(r => r.endpoint.endsWith('/polish'));
  assert.equal(payload.useChatContext, false);
  for (const key of ['sessionId', 'projectId', 'dictationId']) assert.ok(!(key in payload));
});
test('lost, edited, protected or too short fields recover text without redirecting it', async t => {
  const f = await setup(t), overlay = await f.overlay();
  await f.activity();
  for (const update of [{ isConnected: false }, { raw: 'edited' }, { type: 'password' }, { maxLength: 10 }]) {
    const node = field(f);
    await option(f); Object.assign(node, update); await option(f); await overlay.update();
    assert.equal(node.inputs, 0);
    const recovery = find(overlay.tree, n => n.type === 'textarea');
    assert.ok(recovery.props.readOnly);
    assert.equal(recovery.props.value, 'новая\nзадача');
    await f.click(overlay, 'closeField');
  }
  assert.equal(f.counts.inserts.length + f.counts.sends, 0);
});
test('password, token and readonly controls never trigger chat, composer keeps its mic', async t => {
  const f = await setup(t), overlay = await f.overlay();
  await f.activity();
  for (const attrs of [{ type: 'password' }, { name: 'apiKey' }, { readOnly: true }, { disabled: true }, { autocomplete: 'one-time-code' }]) {
    field(f, attrs); await option(f);
  }
  assert.equal(f.captures.length, 0);
  field(f, { closest: sel => sel.includes('[data-composer-card]') });
  await option(f); await overlay.update();
  assert.equal(f.api.dictation.getSnapshot().sessionId, 'session-a');
  assert.equal(overlay.tree, null);
});
test('Escape during preparation prevents late microphone access and cancels a recording', async t => {
  const gate = deferred();
  let block = true;
  const f = await setup(t, { onRpc: () => block ? gate.promise : undefined });
  const node = field(f);
  await option(f);
  f.dispatchWindow('keydown', { key: 'Escape' });
  block = false;
  gate.resolve(syntheticStatus()); await tick();
  assert.equal(f.captures.length, 0);
  await option(f);
  assert.equal(f.captures.length, 1);
  f.dispatchWindow('keydown', { key: 'Escape' }); await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');
  assert.equal(node.inputs, 0);
  assert.ok(f.captures[0].signal.aborted);
});
test('cold chat recovers from missing session then cold engine automatically', async t => {
  let count = 0;
  const f = await setup(t, { timer: fn => queueMicrotask(fn), onRpc() {
    count++;
    if (count === 1) throw Error('The session is not live');
    if (count === 2) return { ...syntheticStatus(), engine: { ready: false } };
  } });
  const chat = await f.activity();
  assert.equal(count, 3);
  assert.ok(f.requests.slice(1).every(r => r.payload.fresh));
  assert.equal(button(chat.tree, 'record').props.disabled, false);
  assert.equal(f.captures.length, 0);
});
test('bounded retries, recovery on focus and no retries after disposal or HTTP 403', async t => {
  let broken = true;
  const f = await setup(t, { timer: fn => queueMicrotask(fn), onRpc() { if (broken) throw Error('The session is not live'); } });
  const chat = await f.activity();
  assert.equal(f.requests.length, 6);
  assert.ok(button(chat.tree, 'refresh'));
  broken = false;
  f.dispatchWindow('focus'); await chat.update();
  assert.equal(button(chat.tree, 'record').props.disabled, false);
  chat.unmount(); f.dispatchWindow('online'); await tick();
  assert.equal(f.requests.length, 7);
  const g = await setup(t, { timer: fn => queueMicrotask(fn), onRpc() { throw Error('transport failure HTTP 403'); } });
  await g.activity(); assert.equal(g.requests.length, 1);
});
