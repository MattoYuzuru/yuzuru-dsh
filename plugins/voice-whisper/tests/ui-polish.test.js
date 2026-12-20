import test from 'node:test';
import assert from 'node:assert/strict';
import { createUiFixture, elements, find, byAria, button, visibleText, syntheticResult, syntheticStatus, deferred, tick } from './helpers-ui.js';

// These are fixture render/contract tests, not live Desktop screenshots or audio tests.
const onlyIcon = control => {
  assert.ok(control, 'Missing icon control'); assert.equal(control.type, 'button');
  assert.ok(control.props['aria-label']); assert.equal(control.props.title, control.props['aria-label']);
  assert.equal(visibleText(control), '', 'An icon-only control has a visible text label');
  assert.ok(find(control, node => node.type === 'svg'), 'Icon control has no SVG');
};
function assertNoDangerousCalls(f) {
  assert.equal(f.counts.media, 0); assert.equal(f.counts.decoder, 0); assert.equal(f.counts.persistence, 0); assert.equal(f.counts.sends, 0);
  assert.ok(!f.requests.some(call => /audit|history|prepare|model/.test(call.endpoint)));
}
async function completeDictation(f, activity) {
  await f.click(activity, 'record'); await activity.update();
  await f.click(activity, 'stop'); await activity.update();
}
function tapOption(f, { code = 'AltLeft', extraDown, pointerDown = false, shiftKey = false, metaKey = false } = {}) {
  f.dispatchWindow('keydown', { key: 'Alt', code, altKey: true, shiftKey, metaKey });
  if (extraDown) f.dispatchWindow('keydown', { altKey: true, ...extraDown });
  if (pointerDown) f.dispatchWindow('pointerdown', { altKey: true });
  f.dispatchWindow('keyup', { key: 'Alt', code, altKey: false, shiftKey, metaKey });
}

for (const locale of ['en', 'ru']) test(`idle ${locale} activity has one borderless circular microphone and no language/settings/teach chip`, async t => {
  const f = await createUiFixture({ locale }); t.after(() => f.dispose()); const activity = await f.activity();
  const controls = elements(activity.tree).filter(node => node.type === 'button');
  assert.equal(controls.length, 1); onlyIcon(controls[0]); assert.equal(controls[0].props['aria-label'], f.dictionaries[locale].record);
  assert.equal(visibleText(activity.tree), '');
  const css = elements(activity.tree).filter(node => node.type === 'style').map(style => style.children.join('')).join('\n');
  const classNames = String(controls[0].props.className).split(/\s+/);
  const iconDeclarations = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(match => classNames.some(name => match[1].includes(`.${name}`)) && !/:hover|:focus|:disabled/.test(match[1])).map(match => match[2]).join(';');
  assert.match(iconDeclarations, /border\s*:\s*0(?:px)?(?:\b|!)/); assert.match(iconDeclarations, /border-radius\s*:\s*(?:50%|999\d*px)/);
  assertNoDangerousCalls(f); assert.equal(f.captures.length, 0);
});

const deadHost = detail => async call => { if (call.endpoint === 'localVoice/status') throw new Error(detail); };
const notice = tree => find(tree, node => node.props.role === 'alert' && String(node.props.className).split(/\s+/).includes('lv-notice'));
for (const locale of ['en', 'ru']) test(`dead Host half shows one compact localized ${locale} notice and keeps the raw transport detail in tooltips`, async t => {
  const detail = 'transport failure for /api/localVoice/status: HTTP 404';
  const f = await createUiFixture({ locale, timer: fn => queueMicrotask(fn), onRpc: deadHost(detail) }); t.after(() => f.dispose()); const activity = await f.activity();
  const text = f.dictionaries[locale], alert = notice(activity.tree); assert.ok(alert, 'Missing compact notice');
  assert.equal(alert.props.title, detail); assert.equal(visibleText(alert), text.hostUnavailable);
  assert.ok(!visibleText(activity.tree).includes('transport failure'), 'Raw transport text leaks into the composer');
  const controls = elements(activity.tree).filter(node => node.type === 'button'); assert.equal(controls.length, 2);
  assert.equal(controls[0].props['aria-label'], text.hostUnavailable); assert.equal(controls[0].props.title, text.hostUnavailable);
  assert.equal(controls[0].props.disabled, true); onlyIcon(byAria(activity.tree, text.refresh)); assertNoDangerousCalls(f);
});

test('other transport failures read as unreachable and plain operation errors stay verbatim, all compact', async t => {
  const f = await createUiFixture({ timer: fn => queueMicrotask(fn), onRpc: deadHost('transport failure for /api/localVoice/status: HTTP 503') }); t.after(() => f.dispose());
  assert.equal(visibleText(notice((await f.activity()).tree)), 'unreachable');
  const plain = 'Whisper executable failed'; const g = await createUiFixture({ onRpc: async call => { if (call.endpoint === 'localVoice/transcribe') throw new Error(plain); } }); t.after(() => g.dispose());
  const activity = await g.activity(); await completeDictation(g, activity);
  const alert = notice(activity.tree); assert.ok(alert, 'Missing compact notice'); assert.equal(visibleText(alert), plain); assert.equal(alert.props.title, plain);
  assert.ok(!find(activity.tree, node => String(node.props.className).split(/\s+/).includes('lv-alert')));
});

test('recording uses only accessible square Stop and X Cancel icons', async t => {
  const f = await createUiFixture(); t.after(() => f.dispose()); const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update();
  const controls = elements(activity.tree).filter(node => node.type === 'button'); assert.equal(controls.length, 2);
  onlyIcon(byAria(activity.tree, 'stop')); onlyIcon(byAria(activity.tree, 'cancel'));
  assert.ok(find(byAria(activity.tree, 'stop'), node => node.type === 'rect' && Number(node.props.width) > 0 && Number(node.props.width) === Number(node.props.height)), 'Stop icon must contain a square');
  assertNoDangerousCalls(f);
  await f.click(activity, 'cancel'); await activity.update(); assert.equal(elements(activity.tree).filter(node => node.type === 'button').length, 1);
});

test('decoding and transcribing show a status spinner and icon-only cancellation', async t => {
  const stopGate = deferred(), transcribeGate = deferred();
  const f = await createUiFixture({ stopGate, transcribeGate }); t.after(() => f.dispose()); const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update(); const stopping = f.click(activity, 'stop'); await activity.update();
  onlyIcon(byAria(activity.tree, 'cancel')); assert.equal(byAria(activity.tree, 'stop'), undefined);
  assert.ok(find(activity.tree, node => node.props.role === 'status' && visibleText(node) === 'decoding'));
  assert.ok(find(activity.tree, node => String(node.props.className).split(/\s+/).includes('lv-spinner')));
  stopGate.resolve(); await f.transcribing.promise; await activity.update();
  onlyIcon(byAria(activity.tree, 'cancel')); assert.ok(find(activity.tree, node => node.props.role === 'status' && visibleText(node) === 'transcribing'));
  transcribeGate.resolve(syntheticResult()); await stopping; await activity.update(); assertNoDangerousCalls(f);
});

test('transcript finished after switching chats goes to the original chat draft, never the visible one', async t => {
  const transcribeGate = deferred(); const f = await createUiFixture({ transcribeGate }); t.after(() => f.dispose()); const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update(); const stopping = f.click(activity, 'stop'); const call = await f.transcribing.promise;
  await activity.update(f.activityProps('session-b')); transcribeGate.resolve(syntheticResult()); await stopping; await activity.update();
  assert.equal(call.signal.aborted, false, 'Switching chats must not abort recognition');
  assert.equal(f.counts.inserts.length, 1); assert.equal(f.counts.inserts[0][1].sessionId, 'session-a'); assert.equal(f.counts.inserts[0][0], 'DeepSeek fixture');
  assertNoDangerousCalls(f);
});

test('recording survives window blur, hiding and chat switches; other chats show a stop pill and the sidebar marks only the source chat', async t => {
  const f = await createUiFixture(); t.after(() => f.dispose()); const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update();
  // Window blur must clear any armed modifier hotkey state WITHOUT stopping or disposing active recording.
  f.dispatchWindow('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
  f.dispatchWindow('blur', {});
  f.dispatchWindow('keyup', { key: 'Alt', code: 'AltLeft', altKey: false });
  await tick();
  assert.ok(!f.listened.includes('visibilitychange'), 'Visibility loss must not be wired to cancellation');
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording'); assert.equal(f.captures[0].disposals, 0);
  const other = await f.activity('session-b');
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording'); assert.equal(f.captures[0].disposals, 0);
  assert.ok(byAria(other.tree, 'recordingElsewhere')); assert.equal(byAria(other.tree, 'record'), undefined);
  assert.ok(byAria(activity.tree, 'stop')); assert.ok(find(activity.tree, node => node.type === 'canvas' && node.props.role === 'img'));
  const source = await f.mark('session-a'), unrelated = await f.mark('session-b');
  assert.ok(find(source.tree, node => node.props?.role === 'img' && String(node.props.className).includes('lv-mark'))); assert.equal(find(unrelated.tree, node => String(node.props?.className ?? '').includes('lv-mark')), undefined);
  await f.click(other, 'recordingElsewhere'); await activity.update(); await other.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle'); assert.equal(f.counts.inserts[0][1].sessionId, 'session-a'); assertNoDangerousCalls(f);
});

test('long dictation passes dictationId, segment index, and previousText tail across fragments and joins in order', async t => {
  let n = 0; const f = await createUiFixture({ onRpc: async call => { if (call.endpoint === 'localVoice/transcribe') { n++; return syntheticResult('project-a', `part ${n}`, `raw ${n}`); } } });
  t.after(() => f.dispose()); const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update();
  f.captures[0].segment(); await tick(); await tick();
  f.captures[0].segment(); await activity.update();
  const transcribeCalls = f.requests.filter(call => call.endpoint === 'localVoice/transcribe');
  assert.equal(transcribeCalls.length, 2, 'Fragments must be recognized before Stop');
  assert.equal(transcribeCalls[0].payload.segment, 0);
  assert.equal(transcribeCalls[1].payload.segment, 1);
  assert.equal(transcribeCalls[0].payload.dictationId, transcribeCalls[1].payload.dictationId);
  assert.equal(transcribeCalls[1].payload.previousText, 'part 1');
  assert.equal(f.counts.inserts.length, 0);
  await f.click(activity, 'stop'); await activity.update();
  assert.equal(f.counts.inserts[0][0], 'part 1 part 2 part 3'); assertNoDangerousCalls(f);
});

test('a long recording needs a second Cancel press, a short one cancels at once', async t => {
  const f = await createUiFixture(); t.after(() => f.dispose()); const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update();
  f.captures[0].seconds = 45;
  await f.click(activity, 'cancel'); await activity.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');
  assert.ok(byAria(activity.tree, 'confirmCancel'));
  await f.click(activity, 'confirmCancel'); await activity.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle'); assertNoDangerousCalls(f);
});

test('text for a chat whose composer is gone is delivered automatically when that chat is opened again', async t => {
  let mounted = true; const f = await createUiFixture({ insertResult: () => mounted }); t.after(() => f.dispose());
  const first = await f.activity('session-a');
  await f.click(first, 'record'); await first.update();
  first.unmount(); mounted = false;
  await f.api.dictation.stop();
  assert.equal(f.counts.inserts.length, 1); assert.equal(f.api.dictation.getSnapshot().pending['session-a'], 'DeepSeek fixture');
  mounted = true; await f.activity('session-a');
  assert.equal(f.counts.inserts.length, 2); assert.equal(f.counts.inserts[1][0], 'DeepSeek fixture'); assert.equal(f.api.dictation.getSnapshot().pending['session-a'], undefined);
  assertNoDangerousCalls(f);
});

test('editing the draft while recording inserts directly at the current cursor without a review popup or autosend', async t => {
  let draftRevision = 1;
  const f = await createUiFixture({ captureRevision: () => draftRevision, insertResult: (_text, span) => span?.revision === draftRevision });
  t.after(() => f.dispose());
  const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update();
  draftRevision = 2; // User edits the draft while dictating
  await f.click(activity, 'stop'); await activity.update();
  assert.equal(f.counts.inserts.length, 1);
  assert.equal(f.counts.inserts[0][0], 'DeepSeek fixture');
  assert.equal(f.counts.inserts[0][1].revision, 2);
  assert.equal(find(activity.tree, node => node.type === 'textarea'), undefined);
  assert.equal(f.api.dictation.getSnapshot().pending['session-a'], undefined);
  assertNoDangerousCalls(f);
});

test('Option hotkey starts recording in active chat and stops it from Plugins (with all chats unmounted), delivering to original chat', async t => {
  let chatAlive = true;
  const f = await createUiFixture({ insertResult: () => chatAlive }); t.after(() => f.dispose());
  const chatA = await f.activity('session-a');

  // Solo Option tap starts recording in chat A
  tapOption(f);
  await tick(); await chatA.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');
  assert.equal(f.api.dictation.getSnapshot().sessionId, 'session-a');

  // User leaves chat A and opens Plugins (no chat composer mounted at all!)
  chatA.unmount(); chatAlive = false;
  const settings = await f.settings();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');

  // Solo Option tap while in Plugins stops recording and queues transcript for chat A
  tapOption(f, { code: 'AltRight' });
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');
  assert.equal(f.api.dictation.getSnapshot().pending['session-a'], 'DeepSeek fixture');

  // Returning to chat A delivers the transcript automatically
  settings.unmount(); chatAlive = true;
  await f.activity('session-a');
  assert.equal(f.counts.inserts.at(-1)[0], 'DeepSeek fixture');
  assert.equal(f.counts.inserts.at(-1)[1].sessionId, 'session-a');
  assertNoDangerousCalls(f);
});

test('Option key chords (Option+Backspace, Option+Arrow, Option+Shift, Option+click) and hotkey=off never toggle recording', async t => {
  const f = await createUiFixture(); t.after(() => f.dispose());
  const chatA = await f.activity('session-a');

  tapOption(f, { extraDown: { key: 'Backspace', code: 'Backspace' } });
  tapOption(f, { extraDown: { key: 'ArrowLeft', code: 'ArrowLeft' } });
  tapOption(f, { shiftKey: true });
  tapOption(f, { metaKey: true });
  tapOption(f, { pointerDown: true });
  await tick(); await chatA.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');
  assert.equal(f.captures.length, 0);

  // Turning hotkey off prevents solo Option tap from triggering
  f.api.dictation.setHotkey('off');
  tapOption(f);
  await tick(); await chatA.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');
  assert.equal(f.captures.length, 0);
  assertNoDangerousCalls(f);
});

test('Settings stays cold on open, shows simplified audit/dictionary UI, and handles audit estimate, run, rollback, and hotkey', async t => {
  const auditReport = { id: 'a1', at: Date.now(), scope: 'new', model: { provider: 'fixture', model: 'never-contacted' }, sessions: 3, dictations: 2, batches: 1, tokens: 1200, added: 1, merged: 0, confirmed: 1, pending: 0, skipped: 0, rejected: 0, errors: [], context: 'Контекст', journalId: 'j1', undone: false, usage: { inputTokens: 100, outputTokens: 20 }, metrics: { dictations: 2, fixes: 4 } };
  let rolledBack = false;
  const f = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') return { ...syntheticStatus(), audits: [{ ...auditReport, undone: rolledBack }] };
      if (call.endpoint === 'localVoice/dictionary' && call.payload.operation === 'get') {
        return {
          schemaVersion: 1, revision: 7, scope: { projectId: 'project-a' },
          entries: [
            { id: 'e1', canonical: 'Antigravity', aliases: ['антигравити'], scope: { projectId: 'project-a' }, status: 'confirmed', sourceRefs: [] },
            { id: 'e2', canonical: 'Ralph', aliases: ['RALP'], scope: { global: true }, status: 'pending', sourceRefs: ['quote:…ralph loop…'] }
          ],
          contexts: { own: '', global: 'Разработка на DeepSeek Harness' }, journal: []
        };
      }
      if (call.endpoint === 'localVoice/audit' && call.payload.operation === 'estimate') return { scope: 'new', sessions: 4, dictations: 3, batches: 1, tokens: 12000, skippedParts: 0 };
      if (call.endpoint === 'localVoice/audit' && call.payload.operation === 'rollback') { rolledBack = true; return { audit: { ...auditReport, undone: true }, revision: 8 }; }
      if (call.endpoint === 'localVoice/dictionary' && call.payload.operation === 'review') return { schemaVersion: 1, revision: 8, entries: [], contexts: { own: '', global: '' }, journal: [] };
      if (call.endpoint === 'localVoice/dictionary' && call.payload.operation === 'move') return { schemaVersion: 1, revision: 8, entries: [], contexts: { own: '', global: '' }, journal: [] };
    }
  });
  t.after(() => f.dispose());
  const settings = await f.settings();
  // Cold mount: only status + dictionary get
  assert.ok(f.requests.every(call => ['localVoice/status', 'localVoice/dictionary'].includes(call.endpoint)));
  assert.ok(visibleText(settings.tree).includes('Antigravity'));
  assert.ok(visibleText(settings.tree).includes('Ralph'));
  assert.ok(button(settings.tree, 'startAudit'));
  assert.ok(button(settings.tree, 'approveAll'));

  // Estimate on demand
  await f.click(settings, 'estimate'); await settings.update();
  assert.ok(f.requests.some(call => call.endpoint === 'localVoice/audit' && call.payload.operation === 'estimate'));
  assert.ok(visibleText(settings.tree).includes('~12k'));

  // Change hotkey via dropdown -> updates dictation hotkey live
  await f.change(settings, 'hotkey', 'off');
  assert.equal(f.api.dictation.getHotkey(), 'off');

  // Roll back audit
  await f.click(settings, 'rollbackAudit'); await settings.update();
  assert.equal(rolledBack, true);
});
