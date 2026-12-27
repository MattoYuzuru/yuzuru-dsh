#!/usr/bin/env node
// Run with external test dependencies: node test/settings-search-dom.mjs /path/to/qa
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Script } from 'node:vm';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<main style="width:320px"></main>', { url: 'https://dots.invalid/', runScripts: 'outside-only' });
const w = dom.window;
const d = w.document;
Object.assign(globalThis, { window: w, document: d, HTMLElement: w.HTMLElement });
const React = require('react');
const { flushSync } = require('react-dom');
const { createRoot } = require('react-dom/client');
let plugin;
w.__ModuleLoader__ = { load: spec => { plugin = spec.factory(name => {
  assert.equal(name, 'react');
  return React;
}); } };
w.structuredClone = structuredClone;
new Script(readFileSync(new URL('../client.js', import.meta.url), 'utf8')).runInContext(dom.getInternalVMContext());

// jsdom can check applied styles and DOM relationships, not pixel layout.
const css = readFileSync(new URL('../client/src/05x-settings-styles.js', import.meta.url), 'utf8');
const style = d.createElement('style');
style.textContent = new Script(css + '\nDOTS_SETTINGS_CSS').runInContext(dom.getInternalVMContext());
d.head.appendChild(style);
const root = createRoot(d.querySelector('main'));
const one = selector => d.querySelector(selector);
const input = () => one('.dots-settings-search [role=combobox]');
const options = () => [...d.querySelectorAll('.dots-search-results [role=option]')];
const type = (node, value) => flushSync(() => {
  node.focus();
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value);
  node.dispatchEvent(new w.Event('input', { bubbles: true }));
});
const search = query => type(input(), query);
const press = (key, props) => {
  const event = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...props });
  flushSync(() => input().dispatchEvent(event));
  return event.defaultPrevented;
};
const jump = query => {
  search(query);
  assert.ok(options().length > 0, query);
  assert.ok(press('Enter'));
  assert.equal(input().value, '');
  assert.equal(input().getAttribute('aria-expanded'), 'false');
};
const target = () => d.activeElement.closest('[data-dots-setting]')?.dataset.dotsSetting;
const pane = () => d.activeElement.closest('[data-dots-pane]')?.dataset.dotsPane;
const scrolled = [];
w.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this); };

function exercise(view) {
  const requests = [];
  const t = key => plugin.LOCALES.ru[key] || key;
  const store = new plugin.DotsClientStore({ t, fetchImpl: null });
  store.loadRouting = async () => {};
  store.api = async (path, options) => {
    requests.push([path, options?.method || 'GET']);
    return { examples: [] };
  };
  const bot = { id: 'bot_prime', name: 'SyntheticName' };
  const settings = { ...store.state.settings, quietHoursEnabled: false, integrations: { mcp: { defaultServers: ['SyntheticServer'] } } };
  store.setState({ settings, bots: [bot], interfaceLanguage: 'ru', vaultSites: ['SyntheticSite'],
    chatMessagesByBot: { bot_prime: [{ text: 'SyntheticMessage' }] } });
  flushSync(() => root.render(React.createElement(plugin.DotsSettingsPage, { key: view, store, view, t })));

  assert.equal(d.querySelectorAll('.dots-settings-start button').length, 4);
  assert.equal(input().getAttribute('aria-label'), 'Поиск по настройкам');
  assert.match(d.getElementById(input().getAttribute('aria-describedby')).textContent, /Enter.*Escape/);
  const list = d.getElementById(input().getAttribute('aria-controls'));
  assert.equal(list.role, 'listbox');
  assert.ok(list.hidden);
  for (const word of ['SyntheticName', 'SyntheticServer', 'SyntheticSite', 'SyntheticMessage']) {
    search(word);
    assert.ok(list.hidden);
    assert.match(one('.dots-settings-search [role=status]').textContent, /Ничего/);
    assert.ok(press('Enter'));
    assert.equal(input().value, word);
  }

  search('лимит');
  assert.ok(options().length > 1);
  assert.equal(w.getComputedStyle(list).overflowWrap, 'anywhere');
  assert.equal(w.getComputedStyle(list).insetInline, '0');
  assert.equal(w.getComputedStyle(options()[0]).gridTemplateColumns, 'minmax(0, 1fr)');
  assert.ok(!list.hidden);
  assert.equal(input().getAttribute('aria-expanded'), 'true');
  const current = () => d.getElementById(input().getAttribute('aria-activedescendant'));
  assert.ok(current() === options()[0]);
  assert.ok(press('ArrowUp'));
  assert.ok(current() === options().at(-1));
  assert.ok(press('ArrowDown'));
  assert.ok(current() === options()[0]);
  assert.equal(current().getAttribute('aria-selected'), 'true');
  assert.ok(scrolled.at(-1) === current());
  assert.ok(d.activeElement === input());
  assert.equal(press('Enter', { isComposing: true }), false);
  assert.equal(press('Tab'), false);
  assert.ok(press('Escape'));
  assert.equal(press('Escape'), false);
  assert.ok(list.hidden);
  assert.ok(!input().hasAttribute('aria-activedescendant'));
  assert.deepEqual(requests, []);

  // A background refresh or a language change should not reset the query or draft.
  search('каталог моделей');
  flushSync(() => store.setState({ interfaceLanguage: 'en' }));
  assert.equal(input().value, 'каталог моделей');
  assert.match(current().textContent, /Custom model catalog.*Connections.*Local models/);
  flushSync(() => input().blur());
  assert.ok(list.hidden);
  flushSync(() => input().focus());
  const down = new w.MouseEvent('mousedown', { bubbles: true, cancelable: true });
  current().dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  flushSync(() => current().click());
  assert.equal(pane(), 'integrations');
  assert.equal(target(), 'settings.modelCatalog');
  assert.ok(d.activeElement.closest('details').open);
  type(d.activeElement, '[{');
  assert.equal(d.activeElement.getAttribute('aria-invalid'), 'true');
  jump('monthly budget');
  assert.equal(pane(), 'models');
  assert.equal(target(), 'settings.monthlyCapUsd');
  assert.ok(d.activeElement.closest('details').open);
  assert.ok(scrolled.at(-1) === d.activeElement);
  jump('дневной лимит');
  assert.equal(target(), 'settings.hardCapUsd');
  flushSync(() => store.setState({ interfaceLanguage: 'ru', settings: { ...settings, revision: 2 } }));
  assert.equal(target(), 'settings.hardCapUsd');
  jump('JSON');
  assert.equal(d.activeElement.value, '[{');
  assert.ok(one('.dots-settings-foot .dots-btn-primary').disabled);

  search('срочные');
  assert.match(current().textContent, /Сначала включите расписание/);
  assert.ok(press('Enter'));
  assert.equal(target(), 'config.quietHours');
  assert.equal(d.activeElement.getAttribute('aria-checked'), 'false');
  jump('язык');
  assert.ok(d.activeElement.closest('.dots-language'));
  assert.equal(d.activeElement.getAttribute('aria-selected'), 'true');
  jump('тема');
  assert.equal(d.activeElement.getAttribute('aria-checked'), 'true');
  jump('пароль');
  assert.equal(target(), 'auth.vaultTitle');
  assert.equal(d.activeElement.tagName, 'SUMMARY');
  assert.ok(!d.activeElement.parentElement.open);
  jump('опрос');
  assert.equal(pane(), 'surfaces');
  assert.equal(d.activeElement.tagName, 'SECTION');
  jump('reset');
  assert.equal(pane(), 'reset');
  assert.equal(d.activeElement.tagName, 'SECTION');
  assert.ok(!one('.dots-btn-danger-solid'));
  assert.deepEqual(requests, []);
  jump('микрофон');
  assert.equal(target(), 'microphone');
  assert.equal(d.activeElement.tagName, 'SELECT');
  assert.deepEqual(requests, [[plugin.API.CALL_ENGINES + '?list=samples', 'GET']]);
  assert.equal(w.localStorage.length, 0);
  assert.equal(store.state.dotsSettingsSection, view === 'studio' ? 'voice' : null);
  flushSync(() => root.render(null));
  store.dispose();
}

try {
  exercise('page');
  exercise('studio');
  console.log('Settings search passed for DSH and Studio in a 320px DOM fixture.');
} finally {
  root.unmount();
  w.close();
}
