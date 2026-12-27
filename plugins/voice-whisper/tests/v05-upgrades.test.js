import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESET_PACKS, listPresetPacks, getPresetItems, buildBenchmarkVocabulary,
  rankTermsForPrompt, rankTermsForTranscript, normalizeWithEntries,
  safeTerm, DictationLog, mergeItems, splitIntoChunks
} from '../core/index.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { createVoiceService } from '../runtime/service.js';
import { createUiFixture, elements, find, visibleText, syntheticStatus, tick } from './helpers-ui.js';

function makeServiceFixture({ modelEfforts = null } = {}) {
  let vocab = null, prefs = null, logData = null, auditsData = null;
  const ctx = {
    workspaceRegistry: {
      list: () => [
        { id: 'ws-a', path: '/proj/alpha', title: 'Alpha', updatedAt: '2026-12-09T10:00:00Z' },
        { id: 'ws-b', path: '/proj/beta', title: 'Beta', updatedAt: '2026-12-08T10:00:00Z' }
      ],
      resolveByPath: async p => p === '/proj/alpha' ? { id: 'ws-a', title: 'Alpha' } : { id: 'ws-b', title: 'Beta' }
    },
    sessions: new Map([['sess-1', { id: 'sess-1' }]]),
    workingDirectory: { get: () => '/proj/alpha' },
    speechToText: {
      listProviders: () => [{ id: 'whisper-local', name: 'Local Voice', languages: ['auto', 'ru', 'en'] }]
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    llm: {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'antigravity', name: 'Antigravity' }],
      listModels: async pid => pid === 'deepseek-official'
        ? [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }]
        : [{ id: 'gemini-neon', name: 'Gemini Neon' }],
      resolveModelInfo: async (pid, mid) => modelEfforts?.[`${pid}::${mid}`] ?? (pid === 'deepseek-official'
        ? { reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } }
        : { reasoning: null })
    },
    sessionQuery: {
      filterSessions: async () => [],
      filterEvents: async () => [],
      readTitleSnapshots: async () => []
    }
  };
  const engine = {
    health: async () => ({ ready: true }),
    transcribe: async () => ({ text: 'дипсик и антигравити', audioSeconds: 5.0, inferenceSeconds: 0.25, modelId: 'whisper-turbo' }),
    dispose: async () => {}
  };
  return {
    ctx,
    create: () => createVoiceService(ctx, {
      config: { maxAudioSeconds: 120 },
      engine,
      resolvePath: async p => p,
      loadState: async () => vocab,
      saveState: async v => { vocab = structuredClone(v); },
      loadSettings: async () => prefs,
      saveSettings: async v => { prefs = structuredClone(v); },
      loadLog: async () => logData,
      saveLog: async v => { logData = structuredClone(v); },
      loadAudits: async () => auditsData,
      saveAudits: async v => { auditsData = structuredClone(v); }
    })
  };
}

test('preset dictionary packs are valid, collision-free, and produce zero false positives on Russian prose', () => {
  const packs = listPresetPacks();
  assert.equal(packs.length, 9);
  assert.ok(packs.reduce((s, p) => s + p.count, 0) >= 400);

  const items = getPresetItems('all');
  const seenCanon = new Set();
  const seenAlias = new Set();
  for (const item of items) {
    assert.deepEqual(item.scope, { global: true });
    assert.equal(item.status, 'confirmed');
    assert.ok(safeTerm(item.canonical), `Unsafe canonical: ${item.canonical}`);
    const ck = item.canonical.toLowerCase();
    assert.ok(!seenCanon.has(ck), `Duplicate canonical: ${item.canonical}`);
    seenCanon.add(ck);
    for (const alias of item.aliases) {
      assert.ok(safeTerm(alias), `Unsafe alias: ${alias}`);
      const ak = alias.toLowerCase();
      assert.ok(!seenAlias.has(ak), `Duplicate alias: ${alias}`);
      seenAlias.add(ak);
    }
  }

  const prose = 'Сегодня утром я купил свежий редис, посмотрел на паркет и прочитал кодекс. Погода отличная, озон чистый, лама спокойная. Блендер шумит, хром блестит, тон мягкий, курс и прибыль растут.';
  const vocab1000 = buildBenchmarkVocabulary(1000);
  assert.equal(vocab1000.length, 1000);
  assert.equal(normalizeWithEntries(prose, vocab1000, {}).replacements.length, 0);

  const tech = normalizeWithEntries('Мы перенесли дипсик харнес на кубернетес и кликхаус через сабагент и антигравити, проверили ебитда и ютуб через айфон.', vocab1000, {});
  assert.match(tech.text, /DeepSeek Harness/);
  assert.match(tech.text, /Kubernetes/);
  assert.match(tech.text, /ClickHouse/);
  assert.match(tech.text, /Antigravity/);
  assert.match(tech.text, /EBITDA/);
  assert.match(tech.text, /YouTube/);
  assert.match(tech.text, /iPhone/);
});

test('smart ranking prevents alphabetical starvation in 1000-word dictionaries for both Whisper and Smart Cleanup', () => {
  const vocab1000 = buildBenchmarkVocabulary(1000);
  // Mark Whisper / Parakeet / Qwen3 as user-discovered terms
  const boosted = vocab1000.map(e => ({
    ...e,
    sourceRefs: /^(Whisper|Parakeet|Qwen3)/i.test(e.canonical) ? ['audit:test'] : e.sourceRefs
  }));
  const promptTerms = rankTermsForPrompt(boosted, { maxTerms: 48, recentText: 'обсуждаем Whisper и Qwen3' });
  assert.ok(promptTerms.includes('Whisper'), 'Whisper must not be starved alphabetically');
  assert.ok(promptTerms.includes('Qwen3'), 'Qwen3 must not be starved alphabetically');

  const transcript = 'Надо подключить гринплама и кликхаус к оллама и протестировать паракит ультра.';
  const cleanupTerms = rankTermsForTranscript(vocab1000, { transcript, maxTerms: 24 });
  assert.ok(cleanupTerms.includes('Greenplum'));
  assert.ok(cleanupTerms.includes('ClickHouse'));
  assert.ok(cleanupTerms.includes('Ollama'));
  assert.ok(cleanupTerms.includes('Parakeet Ultra'));
});

test('mergeItems defaults audited terms to shared global scope unless opted out', () => {
  const singleProject = mergeItems([
    { canonical: 'Gemini 4 Neon', aliases: ['Gemini 4.Neon'], kind: 'correction', status: 'confirmed', projectIds: ['p1'], sessions: ['s1'], quote: '', why: '' }
  ], { auditId: 'a1' });
  assert.deepEqual(singleProject[0].scope, { global: true });

  const optOut = mergeItems([
    { canonical: 'LocalOnly', aliases: [], kind: 'term', status: 'confirmed', projectIds: ['p1'], sessions: ['s1'], quote: '', why: '' }
  ], { auditId: 'a1', defaultGlobal: false });
  assert.deepEqual(optOut[0].scope, { projectId: 'p1' });
});

test('VoiceService supports shared-first dictionary operations, presets, reasoning efforts, new hotkeys, and analytics', async () => {
  const f = makeServiceFixture();
  const service = await f.create();
  const sig = () => new AbortController().signal;

  const st0 = await service.status({});
  assert.ok(Array.isArray(st0.presetPacks) && st0.presetPacks.length === 9);
  assert.equal(st0.presetPacks[0].installedCount, 0);
  assert.ok(st0.analytics && st0.analytics.totals.dictations === 0);
  const dsModel = st0.models.find(m => m.id === 'deepseek-flash');
  assert.deepEqual(dsModel.efforts.map(e => e.id), ['off', 'low', 'high']);

  // New hotkeys + auditReasoningEffort
  const updated = await service.dispatch('localVoice/settings', {
    expectedRevision: 0, hotkey: 'double-option', auditReasoningEffort: 'low'
  }, sig());
  assert.equal(updated.hotkey, 'double-option');
  assert.equal(updated.auditReasoningEffort, 'low');

  // Install preset pack idempotently and check presetDelta + live stats
  const aiCount = st0.presetPacks.find(p => p.id === 'ai-ml').count;
  const installed = await service.dispatch('localVoice/dictionary', {
    operation: 'installPreset', global: true, packIds: ['ai-ml'], expectedRevision: 0, requestId: 'preset-1'
  }, sig());
  assert.ok(installed.entries.length >= 50);
  assert.equal(installed.presetDelta.added, aiCount);
  const stInstalled = await service.status({});
  const aiPackStat = stInstalled.presetPacks.find(p => p.id === 'ai-ml');
  assert.equal(aiPackStat.installedCount, aiCount);
  assert.equal(aiPackStat.removableCount, aiCount);
  assert.equal(aiPackStat.editedCount, 0);

  // Add a project-only term, then edit it, then shareAll to global
  const projectId = st0.projects[0].id;
  const added = await service.dispatch('localVoice/dictionary', {
    operation: 'add', projectId, expectedRevision: installed.revision, requestId: 'add-1',
    candidates: [{ canonical: 'MyCustomTool', aliases: ['май кастом'], kind: 'correction' }]
  }, sig());
  const custom = added.entries.find(e => e.canonical === 'MyCustomTool');
  assert.equal(custom.scope.projectId, projectId);

  const edited = await service.dispatch('localVoice/dictionary', {
    operation: 'update', projectId, id: custom.id, canonical: 'MyCustomTool', aliases: ['май кастом', 'кастом тул'],
    expectedRevision: added.revision, requestId: 'upd-1'
  }, sig());
  assert.deepEqual(edited.entries.find(e => e.id === custom.id).aliases, ['май кастом', 'кастом тул']);

  const shared = await service.dispatch('localVoice/dictionary', {
    operation: 'shareAll', global: true, expectedRevision: edited.revision, requestId: 'share-1'
  }, sig());
  assert.equal(shared.entries.every(e => e.scope.global === true), true);

  // Estimate returns zeroCost: true
  const est = await service.dispatch('localVoice/audit', { operation: 'estimate', scope: 'new' }, sig());
  assert.equal(est.zeroCost, true);

  await service.dispose();
});

test('DictationLog tracks modelId, inferSeconds, words, polish telemetry, and computes analytics', async () => {
  let saved = null;
  let clock = Date.UTC(2026, 11, 9, 12, 0, 0);
  const log = new DictationLog({ load: async () => saved, save: async v => { saved = structuredClone(v); }, now: () => clock });
  await log.append({
    dictationId: 'd1', segment: 0, sessionId: 's1', projectId: 'p1',
    seconds: 12.5, modelId: 'whisper-turbo', inferSeconds: 0.3,
    raw: 'дипсик тест', text: 'DeepSeek тест',
    hits: [{ entryId: 'e1', from: 'дипсик', to: 'DeepSeek' }]
  });
  await log.recordPolish({ dictationId: 'd1', polishMs: 420, polishMode: 'clean', polishModel: 'qwen3.5:2b', polishApplied: true });
  const an = await log.analytics({ days: 30 });
  assert.equal(an.totals.dictations, 1);
  assert.equal(an.totals.words, 2);
  assert.equal(an.totals.fixes, 1);
  assert.equal(an.totals.avgPolishMs, 420);
  assert.ok(an.totals.avgRtfx > 40);
  assert.equal(an.byModel[0].modelId, 'whisper-turbo');
  assert.equal(an.topFixes[0].term, 'DeepSeek');
  assert.equal(an.recent[0].polishMs, 420);
});

test('splitIntoChunks and LocalLlmRuntime chunked polish + warmUp work cleanly', async () => {
  const longText = 'Первое длинное предложение с кучей слов и деталей. '.repeat(35);
  const chunks = splitIntoChunks(longText, 500);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every(c => c.length <= 550));

  let calls = 0;
  const rt = new LocalLlmRuntime({
    fetchImpl: async url => {
      calls++;
      if (String(url).endsWith('/api/generate')) return { ok: true, json: async () => ({ done: true }) };
      if (String(url).endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [{ name: 'qwen3.5:2b', size: 1e9 }] }) };
      if (String(url).endsWith('/api/ps')) return { ok: true, json: async () => ({ models: [{ name: 'qwen3.5:2b', size_vram: 1e9 }] }) };
      return { ok: true, json: async () => ({ message: { content: 'Чистый текст фрагмента без паразитов.' }, eval_count: 20, eval_duration: 1e8 }) };
    }
  });
  const warmed = await rt.warmUp({ backend: 'ollama', model: 'qwen3.5:2b' });
  assert.equal(warmed.ollama.running[0].name, 'qwen3.5:2b');

  const res = await rt.polish({ text: 'Ну вот первое предложение достаточно длинное. '.repeat(8), mode: 'clean', backend: 'ollama', model: 'qwen3.5:2b', chunkThreshold: 120, maxChunkChars: 120 });
  assert.ok(res.chunks >= 2);
  assert.equal(res.tokensPerSec, 200);
  assert.ok(calls >= 3);
  await rt.dispose();
});

test('UI toggle CSS prevents knob overflow, supports new hotkeys, and renders interactive stats & shared dictionary', async t => {
  const f = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return {
          ...syntheticStatus(),
          models: [{ provider: 'deepseek-official', providerName: 'DeepSeek', id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }],
          presetPacks: listPresetPacks(),
          analytics: {
            totals: { dictations: 5, segments: 9, seconds: 185, words: 420, fixes: 7, fixedDictations: 4, avgRtfx: 44.2, avgPolishMs: 650, polishCount: 3, polishAppliedCount: 3 },
            byDay: [{ date: '2026-12-09', dictations: 5, seconds: 185, words: 420, fixes: 7, models: { 'whisper-turbo': 185 } }],
            byModel: [{ modelId: 'whisper-turbo', dictations: 5, seconds: 185, words: 420, avgRtfx: 44.2 }],
            topFixes: [{ term: 'DeepSeek', count: 5 }],
            recent: [{ dictationId: 'd1', at: Date.now(), seconds: 25, words: 60, modelId: 'whisper-turbo', sttMs: 520, polishMs: 610, polishMode: 'clean', polishModel: 'qwen3.5:2b', polishApplied: true, fixes: 2 }]
          }
        };
      }
      if (call.endpoint === 'localVoice/dictionary' && call.payload.operation === 'get') {
        return {
          schemaVersion: 1, revision: 3, scope: { global: true },
          entries: [
            { id: 'e1', canonical: 'DeepSeek', aliases: ['дипсик'], scope: { global: true }, status: 'confirmed', sourceRefs: [] }
          ],
          contexts: { own: '', global: '' }, journal: []
        };
      }
    }
  });
  t.after(() => f.dispose());

  // 1. Toggle switch CSS contract: explicit flex-start + overflow hidden + absolute knob
  const settings = await f.settings();
  const css = elements(settings.tree).filter(n => n.type === 'style').map(s => s.children.join('')).join('\n');
  assert.match(css, /\.lv-root button\.lv-switch\{[^}]*justify-content:flex-start[^}]*box-sizing:border-box[^}]*overflow:hidden/);
  assert.match(css, /\.lv-switch-knob\{[^}]*position:absolute;top:2px;left:2px;width:16px;height:16px/);

  // 2. Interactive stats card renders KPIs & clickable day bar
  const txt = visibleText(settings.tree);
  assert.ok(txt.includes('420'));
  assert.ok(txt.includes('44.2×'));
  assert.ok(txt.includes('DeepSeek ×5'));

  // 3. New hotkeys: right-option ignores AltLeft, triggers on AltRight; double-option triggers on 2 taps; alt-space triggers on Option+Space
  const chat = await f.activity('session-a');
  f.api.dictation.setHotkey('right-option');
  f.dispatchWindow('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
  f.dispatchWindow('keyup', { key: 'Alt', code: 'AltLeft', altKey: false });
  await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');

  f.dispatchWindow('keydown', { key: 'Alt', code: 'AltRight', altKey: true });
  f.dispatchWindow('keyup', { key: 'Alt', code: 'AltRight', altKey: false });
  await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');
  await f.api.dictation.cancel();

  f.api.dictation.setHotkey('alt-space');
  f.dispatchWindow('keydown', { key: ' ', code: 'Space', altKey: true });
  await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');
  await f.api.dictation.cancel();

  f.api.dictation.setHotkey('double-option');
  f.dispatchWindow('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
  f.dispatchWindow('keyup', { key: 'Alt', code: 'AltLeft', altKey: false });
  await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');
  f.dispatchWindow('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
  f.dispatchWindow('keyup', { key: 'Alt', code: 'AltLeft', altKey: false });
  await tick();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');
  await f.api.dictation.cancel();
});

test('multi-segment dictation with Smart Cleanup stream-polishes finished segments while still recording', async t => {
  let segN = 0;
  const polishInputs = [];
  const f = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return { ...syntheticStatus(), settings: { ...syntheticStatus().settings, postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b', keepAlive: '5m', useChatContext: true } } };
      }
      if (call.endpoint === 'localVoice/transcribe') {
        segN++;
        return { text: `Ну вот типа сегмент номер ${segN} готов.`, rawText: `Ну вот типа сегмент номер ${segN} готов.`, replacements: [], project: { id: 'project-a' }, dictionaryRevision: 1 };
      }
      if (call.endpoint === 'localVoice/polish') {
        polishInputs.push(call.payload.text);
        return { text: call.payload.text.replace(/Ну вот типа /g, ''), applied: true, latencyMs: 120 };
      }
    }
  });
  t.after(() => f.dispose());
  const activity = await f.activity();
  await f.click(activity, 'record'); await activity.update();

  // Emit segment 0 while still recording -> background polish runs BEFORE Stop!
  f.captures[0].segment();
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(polishInputs.length, 1, 'Segment 0 should be polished in the background during recording');
  assert.match(polishInputs[0], /сегмент номер 1/);

  // Stop emits segment 1 -> only trailing segment 1 is sent to polish after Stop!
  await f.click(activity, 'stop'); await activity.update();
  assert.equal(polishInputs.length, 2);
  assert.match(polishInputs[1], /сегмент номер 2/);
  assert.equal(f.counts.inserts.at(-1)[0], 'сегмент номер 1 готов. сегмент номер 2 готов.');
});

test('batch preset install/remove preserves manually edited and pre-existing user terms and supports undo', async () => {
  const f = makeServiceFixture();
  const service = await f.create();
  const sig = () => new AbortController().signal;

  // Pre-add a manual term that also appears in the "companies" preset ("Google")
  const manual = await service.dispatch('localVoice/dictionary', {
    operation: 'add', global: true, expectedRevision: 0, requestId: 'manual-google',
    candidates: [{ canonical: 'Google', aliases: ['гугл'], kind: 'correction' }]
  }, sig());

  // Batch-install two packs ("companies" + "finance-crypto")
  const packsMeta = listPresetPacks();
  const compCount = packsMeta.find(p => p.id === 'companies').count;
  const finCount = packsMeta.find(p => p.id === 'finance-crypto').count;
  const batchAdded = await service.dispatch('localVoice/dictionary', {
    operation: 'installPreset', global: true, packIds: ['companies', 'finance-crypto'],
    expectedRevision: manual.revision, requestId: 'batch-add-1'
  }, sig());
  assert.equal(batchAdded.presetDelta.added, compCount + finCount - 1); // - 1 pre-existing Google
  assert.equal(batchAdded.presetDelta.merged, 1);

  // Manually edit one preset term from "companies" ("DeepMind")
  const deepmind = batchAdded.entries.find(e => e.canonical === 'DeepMind');
  const edited = await service.dispatch('localVoice/dictionary', {
    operation: 'update', global: true, id: deepmind.id,
    canonical: 'DeepMind', aliases: [...deepmind.aliases, 'дипмайндс'],
    expectedRevision: batchAdded.revision, requestId: 'edit-deepmind'
  }, sig());

  const stBeforeRemove = await service.status({});
  const compStat = stBeforeRemove.presetPacks.find(p => p.id === 'companies');
  assert.equal(compStat.installedCount, compCount);
  assert.equal(compStat.removableCount, compCount - 2); // - Google (manual) - DeepMind (edited)
  assert.equal(compStat.editedCount, 2);

  // Batch remove both packs -> removes all untouched terms, keeps Google + DeepMind
  const removed = await service.dispatch('localVoice/dictionary', {
    operation: 'removePreset', global: true, packIds: ['companies', 'finance-crypto'],
    expectedRevision: edited.revision, requestId: 'batch-rem-1'
  }, sig());
  assert.equal(removed.presetDelta.removed, compCount + finCount - 2);
  assert.equal(removed.presetDelta.keptEdited, 2);
  assert.equal(removed.entries.length, 2);
  assert.ok(removed.entries.some(e => e.canonical === 'Google'));
  assert.ok(removed.entries.some(e => e.canonical === 'DeepMind' && e.aliases.includes('дипмайндс')));

  // Undo restores all removed preset entries
  const restored = await service.dispatch('localVoice/dictionary', {
    operation: 'undo', global: true, journalId: removed.journalId,
    expectedRevision: removed.revision, requestId: 'undo-rem-1'
  }, sig());
  assert.equal(restored.entries.length, compCount + finCount);

  // Install ALL 9 packs at once exceeds old 500 cap safely up to 1000 and works cleanly
  const totalPresetItems = getPresetItems('all').length;
  const allInstalled = await service.dispatch('localVoice/dictionary', {
    operation: 'installPreset', global: true, packIds: 'all',
    expectedRevision: restored.revision, requestId: 'install-all'
  }, sig());
  assert.equal(allInstalled.entries.length, totalPresetItems);

  // Remove ALL untouched presets -> only the 2 customized terms remain
  const allRemoved = await service.dispatch('localVoice/dictionary', {
    operation: 'removePreset', global: true, packIds: 'all',
    expectedRevision: allInstalled.revision, requestId: 'remove-all'
  }, sig());
  assert.equal(allRemoved.presetDelta.removed, totalPresetItems - 2);
  assert.equal(allRemoved.presetDelta.keptEdited, 2);
  assert.equal(allRemoved.entries.length, 2);

  await service.dispose();
});

test('Settings persists audit model choice, displays unmistakable live audit progress, and supports batch preset controls', async t => {
  let savedModel = { provider: 'deepseek-official', model: 'deepseek-flash' };
  let activeJob = null;
  const f = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return {
          ...syntheticStatus(),
          model: savedModel,
          settings: { ...syntheticStatus().settings, model: savedModel, auditReasoningEffort: 'max' },
          models: [
            { provider: 'deepseek-official', providerName: 'DeepSeek', id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
            { provider: 'zai-54', providerName: 'Z.AI', id: 'glm-5.4', name: 'GLM-5.4', efforts: [{ id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }] }
          ],
          activeJobs: activeJob ? [activeJob] : [],
          presetPacks: listPresetPacks().map(p => ({
            ...p,
            installedCount: p.id === 'companies' ? p.count : 0,
            removableCount: p.id === 'companies' ? p.count - 1 : 0,
            editedCount: p.id === 'companies' ? 1 : 0
          }))
        };
      }
      if (call.endpoint === 'localVoice/settings') {
        if (call.payload.model) savedModel = call.payload.model;
        return { ...syntheticStatus().settings, revision: 1, model: savedModel, auditReasoningEffort: call.payload.auditReasoningEffort ?? 'max' };
      }
      if (call.endpoint === 'localVoice/dictionary' && call.payload.operation === 'get') {
        return { schemaVersion: 1, revision: 2, scope: { global: true }, entries: [], contexts: { own: '', global: '' }, journal: [] };
      }
      if (call.endpoint === 'localVoice/audit' && call.payload.operation === 'start') {
        activeJob = {
          id: call.payload.requestId, status: 'running', scope: call.payload.scope,
          startedAt: Date.now(), model: call.payload.model, reasoningEffort: call.payload.reasoningEffort,
          progress: { phase: 'auditing', batch: 1, batches: 2, found: 3 }
        };
        return activeJob;
      }
      if (call.endpoint === 'localVoice/audit' && call.payload.operation === 'status') {
        return activeJob;
      }
    }
  });
  t.after(() => f.dispose());

  const settings = await f.settings();
  // Select GLM-5.4 -> persists immediately to localVoice/settings (no snap-back)
  await f.change(settings, 'auditModel', 'zai-54::glm-5.4');
  await settings.update();
  assert.equal(savedModel.provider, 'zai-54');
  assert.equal(savedModel.model, 'glm-5.4');

  // Start audit -> shows live spinner, active progress banner, animated track, and GLM-5.4 · Max chip
  await f.click(settings, 'startAudit');
  await settings.update();
  const txt = visibleText(settings.tree);
  assert.ok(txt.includes('auditInProgress'));
  assert.ok(txt.includes('GLM-5.4 · Max'));
  assert.ok(find(settings.tree, n => String(n.props?.className ?? '').includes('lv-banner--info')));
  assert.ok(find(settings.tree, n => String(n.props?.className ?? '').includes('lv-progress-track')));

  // Presets summary & installed pack card status + remove button
  const compCountUi = listPresetPacks().find(p => p.id === 'companies').count;
  assert.ok(txt.includes('presetsSection'));
  assert.ok(txt.includes(`packInstalled · ${compCountUi}/${compCountUi}`));
  assert.ok(txt.includes('1 packEdited'));
  assert.ok(txt.includes('removeAllPresets'));
});
