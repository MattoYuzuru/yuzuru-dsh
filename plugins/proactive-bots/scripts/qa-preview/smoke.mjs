#!/usr/bin/env node
/**
 * Optional DOM integration smoke. This runs the actual plugin bundle in jsdom,
 * with React, an in-process plugin runtime, real HTTP handlers and follow
 * frames. Requires esbuild, react, react-dom and jsdom in argv[2]/node_modules.
 * No browser, profile, port, credential or external model needed.
 * node scripts/qa-preview/smoke.mjs /path/to/temporary/dependency-directory
 * Append --surfaces for forms, Today and presets, or --all-tracks for an
 * integrated checkout. Add --commands to exercise the local command route.
 * Run --empty [--english] separately for the onboarding-to-guide route.
 * Run --from-scratch to test new bots, opt-in schedules and a first chat.
 * Run --presets separately to exercise the bilingual editor without a model.
 * Run --empty --preset-journey=choice-guide for a complete fresh profile.
 * Append --expect-direct to require the saved instructions in the simulated provider's system prompt.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Script } from 'node:vm';
import { deps, plugin, routes, client, shellBundle, follow, dispose, runtime, countProviderCalls } from './host.mjs';

const { JSDOM } = createRequire(join(deps, 'package.json'))('jsdom');
const fatal = [];
const requests = [];
const stats = {};
async function until(predicate, description) {
  const end = performance.now() + 5500;
  while (performance.now() < end) {
    if (fatal.length) throw fatal[0];
    const value = predicate();
    if (value) return value;
    await delay(15);
  }
  throw Error('Timed out waiting for ' + description);
}
function mount(query = '') {
  const dom = new JSDOM('<div id="app"></div>', {
    url: 'http://dots.test/' + query, pretendToBeVisual: true, runScripts: 'outside-only',
  });
  const w = dom.window;
  const d = w.document;
  w.structuredClone = structuredClone;
  w.URL.createObjectURL = URL.createObjectURL;
  w.URL.revokeObjectURL = URL.revokeObjectURL;
  // Link cancellation callbacks across the jsdom and native fetch realms.
  w.AbortController = AbortController;
  w.Element.prototype.scrollIntoView = () => {};
  // jsdom has no layout engine. Exercise the pane-width state transitions
  // separately from the browser preview's actual CSS and measured dimensions.
  if (new URLSearchParams(query).has('compact')) {
    w.ResizeObserver = class TestPaneObserver {
      observe(target) {
        if (!target.matches('.dots-studio-v2')) return;
        this.pending = w.setTimeout(() => this.callback([{ target, contentRect: { width: 390 } }]), 0);
      }
      constructor(callback) { this.callback = callback; }
      disconnect() { w.clearTimeout(this.pending); }
    };
  }
  w.addEventListener('error', e => fatal.push(e.error));
  w.EventSource = class TestStream {
    controller = new AbortController();
    constructor() {
      this.run().catch(e => fatal.push(e));
    }
    async run() {
      for await (const frame of follow(this.controller.signal)) {
        this.onmessage({ data: JSON.stringify(frame) });
      }
    }
    close() { this.controller.abort(); }
  };
  w.fetch = async (input, init) => {
    if (/demo-(Studio|Headset)|QA (Studio|Headset)/.test(JSON.stringify([input, init?.body]))) {
      fatal.push(new Error('Private microphone choice appeared in an HTTP request'));
    }
    const request = new Request(new URL(input, w.location.href), init);
    const path = new URL(request.url).pathname;
    const route = routes.get(path);
    if (!route) throw Error('missing test route ' + path);
    const response = await route.fetch(request);
    requests.push({ path, method: request.method, status: response.status });
    return response;
  };
  for (const [filename, source] of [['shell.js', shellBundle], ['client.js', client]]) {
    new Script(source, { filename }).runInContext(dom.getInternalVMContext());
  }
  return {
    w, d, find: selector => d.querySelector(selector),
    close() {
      w.dispatchEvent(new w.Event('pagehide'));
      w.close();
    },
  };
}

async function exerciseChat() {
  const page = mount();
  const { w, find, d } = page;
  try {
    const composer = await until(() => find('.dots-composer-input'), 'the composer');
    const chooser = await until(() => find('.dots-model-chip'), 'model picker');
    chooser.click();
    const model = await until(() => [...d.querySelectorAll('[role=dialog] button')]
      .find(b => b.textContent.includes('qwen3.8-flash')), 'configured Qwen model');
    model.click();
    await until(() => find('.dots-model-chip')?.textContent.includes('qwen3.8-flash'), 'pinned model');
    stats.model = 'qwen3.8-flash';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const paste = new w.Event('paste', { bubbles: true, cancelable: true });
    const files = [new w.File([png], 'demo.png', { type: 'image/png' })];
    Object.defineProperty(paste, 'clipboardData', { value: { files } });
    composer.dispatchEvent(paste);
    await until(() => find('img[alt="demo.png"]'), 'staged PNG');
    stats.paste = paste.defaultPrevented;
    const prompt = 'Проверь связь';
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(composer, prompt);
    composer.dispatchEvent(new w.Event('input', { bubbles: true }));
    await until(() => find('.dots-send-dsh:not(.is-stop)')?.disabled === false, 'enabled send button');
    const start = performance.now();
    find('.dots-send-dsh:not(.is-stop)').click();
    await until(() => d.body.textContent.includes(prompt), 'user bubble');
    stats.echoMs = Math.round(performance.now() - start);
    await until(() => d.body.textContent.includes('Проверка связи'), 'simulated assistant reply');
    stats.replyMs = Math.round(performance.now() - start);
    await until(() => !find('.dots-send-dsh.is-stop'), 'end of run');
    const rows = await runtime.repository.listChatMessages('bot_prime');
    assert.equal(rows.filter(m => m.role === 'user' && m.text === prompt).length, 1);
    assert.equal(rows.find(m => m.role === 'user').attachments?.[0]?.name, 'demo.png');
    assert.ok(find('.dots-md strong') || find('.dots-md b'), 'bold Markdown');
    stats.attachment = 'persisted';
  } finally { page.close(); }
}

async function exerciseRefresh() {
  const page = mount('?lang=en');
  try {
    await until(() => page.find('.dots-model-chip')?.textContent.includes('qwen3.8-flash'), 'saved route after remount');
    await until(() => page.d.body.textContent.includes('Проверка связи'), 'saved text after remount');
    const img = await until(() => page.find('img[alt="demo.png"]'), 'saved image after remount');
    const src = img.getAttribute('src');
    assert.match(src, /^(?:blob:nodedata:|data:image\/png|\/api\/proactive-bots\/attachments)/);
    if (src.startsWith('blob:')) {
      const expected = requests.filter(r => r.method === 'GET' && r.path.endsWith('/attachments'));
      assert.ok(expected.length >= 2, 'the scoped photo must be fetched after a remount');
      assert.ok(expected.every(r => r.status === 200));
      const blob = await (await fetch(src)).blob();
      assert.equal(blob.type, 'image/png');
      stats.photoBytes = blob.size;
      assert.ok(blob.size > 0);
    }
    const chooser = page.find('.dots-model-chip');
    chooser.click();
    const auto = await until(() => page.find('.dots-auto-model'), 'Auto routing button');
    assert.equal(auto.disabled, false);
    auto.click();
    await until(() => !page.find('[role=dialog]'), 'closed model picker');
    assert.equal((await runtime.repository.getBot('bot_prime')).modelRouting.pinnedRoute ?? null, null);
    stats.autoRestored = true;
    stats.remount = true;
  } finally { page.close(); }
}

async function exerciseReminder() {
  const bot = await runtime.repository.getBot('bot_prime');
  await runtime.memoryIngestor.ingestTurn({
    bot, runId: 'qa-reminder', source: 'user_chat', trustedUserText: true,
    userText: 'Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт.', assistantText: 'Хорошо.',
  });
  const page = mount('?lang=ru');
  try {
    (await until(() => page.find('.dots-center-identity'), 'profile button')).click();
    (await until(() => [...page.d.querySelectorAll('[role=tab]')].find(el => el.textContent === 'Память'), 'memory tab')).click();
    const section = await until(() => [...page.d.querySelectorAll('details')].find(el =>
      el.textContent.includes('Напоминания по теме · 1')), 'one active topic reminder');
    section.querySelector('summary').click();
    const cancel = section.querySelector('button[aria-label^="Отменить напоминание"]');
    assert.match(cancel.getAttribute('aria-label'), /паспорт/);
    cancel.click();
    await until(() => !section.querySelector('button'), 'reminder removed');
    assert.equal(runtime.sqliteStore.listArmedProspectiveTriggers({ botId: bot.id }).length, 0);
    stats.reminderCancelled = true;
  } finally { page.close(); }
}

async function exerciseVoices() {
  const page = mount('?settings&lang=ru');
  const { w, find } = page;
  const before = countProviderCalls();
  const original = await runtime.repository.getSettings();
  let started = 0, closed = 0, stopped = 0, opened = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  w.AudioContext = class {
    constructor() { opened++; this.first = opened === 1; }
    async resume() {}
    async decodeAudioData(bytes) {
      assert.ok(bytes.byteLength > 11000);
      if (this.first) await pending;
      return {};
    }
    createBufferSource() { return { connect() {}, disconnect() {}, start() { started++; }, stop() { stopped++; } }; }
    async close() { closed++; }
  };
  try {
    (await until(() => find('[data-dots-section=voice]'), 'voice pane')).click();
    const vendor = await until(() => find('[data-dots-pane=voice] option[value="local-qwen3-tts-0.6b"]')?.parentElement, 'model options');
    const change = (el, value) => {
      el.value = value;
      el.dispatchEvent(new w.Event('change', { bubbles: true }));
    };
    change(vendor, 'local-qwen3-tts-0.6b');
    const voice = await until(() => find('.dots-voice-choice option[value=Ryan]')?.parentElement, 'local voice list');
    change(voice, 'Ryan');
    const details = await until(() => find('.dots-voice-examples'), 'voice samples');
    details.querySelector('summary').click();
    const button = await until(() => find('.dots-voice-row .dots-example-play'), 'listen to selected voice');
    button.click();
    await until(() => opened === 1, 'user activation');
    const second = details.querySelectorAll('.dots-example-play')[1];
    second.click();
    await until(() => started === 1 && closed === 1, 'second sample replaces delayed first sample');
    release();
    await delay(50);
    assert.equal(started, 1, 'old preview cannot start again');
    assert.equal(voice.value, 'Ryan', 'listening must not change the selected voice');
    second.click();
    await until(() => closed === 2 && stopped === 1, 'stop sample');
    const choose = name => find('.dots-voice-pick[aria-label*="' + name + '"]');
    (await until(() => choose('Serena'), 'choose a second local sample')).click();
    await until(() => voice.value === 'Serena', 'selection updates without playback');
    assert.equal((await runtime.repository.getSettings()).defaultTtsVoice, original.defaultTtsVoice);
    (await until(() => choose('Ryan'), 'choose the previous sample')).click();
    await until(() => voice.value === 'Ryan', 'return to the first voice');
    find('.dots-voice-row .dots-example-play').click();
    await until(() => started === 2, 'active preview');
    find('[data-dots-section=general]').click();
    await until(() => closed === 3 && stopped === 2, 'stop on navigation');
    find('.dots-settings-foot .dots-btn-primary').click();
    await until(() => find('.dots-settings-foot .dots-btn-primary')?.disabled && !find('.dots-settings-foot .dots-btn-ghost'), 'save voice');
    const saved = await runtime.repository.getSettings();
    assert.equal(saved.defaultTtsEngineId, 'local-qwen3-tts-0.6b');
    assert.equal(saved.defaultTtsVoice, 'Ryan');
    assert.equal(countProviderCalls(), before);
    stats.audioPreview = { started, closed, stopped, choseTwice: true, providerCalls: 0 };
  } finally {
    release();
    page.close();
    await runtime.repository.saveSettings({ defaultTtsEngineId: original.defaultTtsEngineId, defaultTtsVoice: original.defaultTtsVoice });
  }
}

async function exerciseSettings(lang) {
  const page = mount('?settings&devices&lang=' + lang);
  try {
    const section = await until(() => page.find('.dots-settings'), lang + ' settings');
    const text = section.textContent;
    assert.ok(text.length > 200 && !text.includes('settings.appearanceSection'));
    if (lang === 'ru') assert.match(text, /[а-яё]{5}/i);
    if (lang === 'en') assert.match(text, /[a-z]{5}/i);
    assert.equal(section.lang, lang);
    assert.ok(section.querySelector('.dots-settings-markdown .dots-md-p'), 'settings Markdown rendered');
    const microphone = await until(() => section.querySelector('option[value="demo-Headset"]')?.parentElement, 'microphone list');
    microphone.value = 'demo-Headset';
    microphone.dispatchEvent(new page.w.Event('change', { bubbles: true }));
    assert.equal(page.w.localStorage.getItem('dots.call.microphone.v1'), 'demo-Headset');
    const size = lang === 'ru' ? 18 : 13;
    const sizeButton = [...section.querySelectorAll('button')].find(b => b.textContent === String(size));
    assert.ok(sizeButton, 'expected a font size control');
    sizeButton.click();
    await until(() => sizeButton.getAttribute('aria-selected') === 'true', 'font size preview');
    const next = lang === 'ru' ? 'en' : 'ru';
    const switcher = [...section.querySelectorAll('.dots-language button')]
      .find(b => b.textContent === (next === 'ru' ? 'Русский' : 'English'));
    assert.ok(switcher, 'language switcher missing');
    switcher.click();
    await until(() => section.lang === next, 'language selection took effect');
    assert.match(section.textContent, next === 'ru' ? /Язык интерфейса/ : /Interface language/);
    assert.equal(page.w.localStorage.getItem('dsh.dots.interfaceLanguage'), JSON.stringify(next));
    assert.equal(microphone.value, 'demo-Headset');
    assert.equal(sizeButton.getAttribute('aria-selected'), 'true', 'language change must preserve draft');
    const save = section.querySelector('.dots-settings-foot .dots-btn-primary');
    assert.equal(save.disabled, false);
    save.click();
    await until(() => save.disabled && !section.querySelector('.dots-settings-foot .dots-btn-ghost'), 'settings saved');
    assert.equal((await runtime.repository.getSettings()).chatFontSize, size);
    stats.localMicrophone = true;
    stats.draftSaved = true;
    stats[lang + 'Settings'] = true;
  } finally { page.close(); }
}

try {
  const journey = process.argv.find(arg => arg.startsWith('--preset-journey='));
  if (process.argv.includes('--web-evidence')) {
    const { exerciseWebEvidence } = await import('./web-evidence.mjs');
    await exerciseWebEvidence({ stats, mount, until, countProviderCalls, requests });
  } else if (journey) {
    const { exercisePresetJourney } = await import('../../test/preset-journey.mjs');
    await exercisePresetJourney({ stats, mount, until, countProviderCalls, requests, runtime }, journey.split('=')[1]);
  } else if (process.argv.includes('--from-scratch')) {
    const { exerciseCustomBots } = await import('../../test/custom-bot-ui.mjs');
    await exerciseCustomBots({ stats, mount, until, countProviderCalls, requests, runtime });
  } else if (process.argv.includes('--presets')) {
    const { exercisePresetEditing } = await import('./interactive.mjs');
    await exercisePresetEditing({ stats, mount, until, countProviderCalls, requests, runtime });
  } else if (process.argv.includes('--empty')) {
    const { exerciseOnboardingGuide } = await import('./try-guide.mjs');
    await exerciseOnboardingGuide({ stats, mount, until, countProviderCalls, requests, runtime,
      lang: process.argv.includes('--english') ? 'en' : 'ru' });
  } else {
    const full = process.argv.includes('--all-tracks');
    const commands = process.argv.includes('--commands');
    if (full && !process.argv.includes('--gallery')) {
      const { exerciseGuide } = await import('./try-guide.mjs');
      await exerciseGuide({ stats, mount, until, countProviderCalls, requests });
    }
    await exerciseSettings('ru');
    await exerciseSettings('en');
    if (full) await exerciseVoices();
    await exerciseChat();
    await exerciseRefresh();
    await exerciseReminder();
    if (process.argv.includes('--surfaces') || full || commands) {
      const { exerciseInteractive } = await import('./interactive.mjs');
      await exerciseInteractive({ plugin, runtime, stats, requests, mount, until, countProviderCalls, full, commands });
    }
  }
  assert.deepEqual(fatal, []);
  assert.deepEqual(requests.filter(r => r.status >= 400), []);
} catch (error) {
  process.exitCode = 1;
  console.error(error);
} finally {
  console.log(JSON.stringify({ kind: 'React/jsdom + simulated provider', ...stats,
    requests: requests.length, failed: requests.filter(r => r.status >= 400) }));
  await dispose();
}
