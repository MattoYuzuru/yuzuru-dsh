import assert from 'node:assert/strict';

async function exerciseStarters({ find, d, w }, until, lang) {
  const input = await until(() => find('.dots-composer-input'), 'first chat input');
  const row = () => find('.dots-chat-starters[role=group][aria-label]');
  const edit = text => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  const labels = lang === 'ru' ? ['План на день', 'Объяснить тему', 'Ещё примеры']
    : ['Plan my day', 'Explain a topic', 'More examples'];
  const stale = (await until(row, 'first chat actions')).querySelector('button');
  edit('My own question');
  stale.click();
  await until(() => !row(), 'suggestions hidden for an existing draft');
  assert.equal(input.value, 'My own question');
  edit('');
  const topics = lang === 'ru' ? [/день/, /небо/] : [/day/, /sky/];
  for (const [i, topic] of topics.entries()) {
    const buttons = [...(await until(row, 'suggested questions')).querySelectorAll('button[type=button]')];
    assert.deepEqual(buttons.map(b => b.textContent), labels);
    assert.equal(input.value, '');
    buttons[i].focus();
    buttons[i].click();
    buttons[1 - i].click(); // Two clicks before React commits must still yield one draft.
    await until(() => !row(), 'suggestions hidden while editing');
    assert.equal(d.activeElement, input);
    assert.equal(input.value, buttons[i].title);
    assert.match(input.value, topic);
    assert.ok(!input.value.startsWith('/'));
    edit('My own question');
    await until(() => find('.dots-send-dsh:enabled'), 'editable draft');
    assert.equal(input.value, 'My own question');
    assert.ok(!row());
    edit('');
  }
  await until(row, 'suggestions after clearing the draft');
  assert.ok(!find('[data-message-role=user]'));
}

export async function exerciseOnboardingGuide({ mount, until, countProviderCalls, requests, runtime, stats, lang }) {
  const page = mount('?compact=320&lang=' + lang);
  const { find, d, w } = page;
  const calls = countProviderCalls();
  try {
    const name = await until(() => find('.dots-onboard .dots-suggestion-chip'), 'name suggestions');
    assert.ok(!find('.dots-onboard details[open]'));
    assert.ok(!find('.dots-rhythm-chip[aria-pressed=true]'));
    name.click();
    const field = find('#dots-first-name');
    field.focus();
    field.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, isComposing: true, key: 'Enter' }));
    const length = find('.dots-choice-card[aria-checked=true]');
    length.closest('details').querySelector('summary').click();
    length.focus();
    length.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
    await until(() => length.getAttribute('aria-checked') === 'false', 'change length by keyboard');
    assert.equal(d.activeElement, find('.dots-choice-card[aria-checked=true]'));
    const note = find('#dots-first-note');
    const edit = text => {
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(note, text);
      note.dispatchEvent(new w.Event('input', { bubbles: true }));
    };
    note.closest('details').querySelector('summary').click();
    edit('Sample');
    find('.dots-first-settings button').click();
    (await until(() => find('.dots-global-bar .dots-rpanel-back'), 'preferences before creation')).click();
    await until(() => find('.dots-onboard:not([hidden])'), 'return to setup');
    assert.equal(find('#dots-first-name').value, name.textContent);
    assert.equal(find('#dots-first-note').value, 'Sample');
    edit('');
    assert.equal(requests.filter(r => r.method !== 'GET').length, 0);
    if (lang === 'en') {
      find('.dots-rhythm-chip').click();
      await until(() => find('.dots-rhythm-chip[aria-pressed=true]'), 'opt in to morning brief');
    }
    (await until(() => find('.dots-onboard-cta:enabled'), 'ready to create')).click();
    await until(() => find('[data-message-role=assistant] .dots-open-try'), 'onboarding welcome');
    await exerciseStarters(page, until, lang);
    const bots = await runtime.repository.listBots();
    assert.equal(bots.length, 1);
    const triggers = await runtime.repository.getTriggers(bots[0].id);
    assert.equal(triggers.length, lang === 'en' ? 1 : 0);
    if (triggers.length) assert.equal(triggers[0].cron.expression, '0 9 * * *');
    find('[data-message-role=assistant] .dots-open-try').click();
    await until(() => find('.dots-try-command'), 'guide from the welcome message');
    assert.equal(d.activeElement, find('.dots-try-toggle'));
    const seats = [...d.querySelectorAll('.dots-try-command')].find(b => b.title === (lang === 'ru' ? '/места' : '/seats'));
    seats.click();
    const input = await until(() => find('.dots-composer-input'), 'draft in first chat');
    assert.equal(input.value, seats.title);
    assert.equal(d.activeElement, input);
    const key = (node, key, extra) => node.dispatchEvent(new w.KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key, ...extra,
    }));
    const toggle = find('.dots-chat-topbar-right > button:last-child');
    toggle.focus();
    toggle.click();
    const folder = await until(() => find('.dots-folder-pill[aria-selected=true]'), 'first folder');
    await until(() => d.activeElement === folder, 'focus inside the drawer');
    assert.ok(find('.dots-main[inert]'));
    key(folder, 'ArrowRight');
    await until(() => folder.getAttribute('aria-selected') === 'false', 'change chat folder');
    assert.equal(d.activeElement, find('.dots-folder-pill[aria-selected=true]'));
    const first = find('.dots-rpanel-head button');
    const last = find('.dots-chat-row-item');
    first.focus();
    key(first, 'Tab', { shiftKey: true });
    assert.equal(d.activeElement, last);
    key(last, 'Tab');
    assert.equal(d.activeElement, first);
    first.click();
    const filter = await until(() => find('.dots-modal .dots-presets input'), 'preset search');
    assert.ok(find('.dots-rpanel[inert]'));
    key(filter, 'Escape');
    await until(() => !find('.dots-modal') && d.activeElement === first, 'return to drawer');
    key(first, 'Escape');
    await until(() => !find('.dots-panel-scrim') && d.activeElement === toggle, 'return to chat');
    assert.equal(input.value, seats.title);
    assert.ok(!find('.dots-main[inert]'));
    stats.drawerNavigation = { lang, preservedDraft: true, nestedEscape: true };
    const posts = requests.filter(r => r.method !== 'GET');
    assert.equal(posts.length, 1);
    assert.ok(posts[0].path.endsWith('/onboarding'));
    assert.equal(countProviderCalls(), calls);
    stats.onboardingGuide = { lang, draft: seats.title, providerCalls: 0, schedules: triggers.length, setupDraftRestored: true };
  } finally { page.close(); }
}

// Before any seeded messages, the first-run chat has a direct entrance.
// Later, returning users can get here from Today or the chat menu.
export async function exerciseGuide({ mount, until, countProviderCalls, requests, stats, enter }) {
  const calls = countProviderCalls();
  const writes = () => requests.filter(r => r.method !== 'GET').length;
  const before = writes();
  for (const lang of ['ru', 'en']) {
    const ru = lang === 'ru';
    const page = mount(ru ? '?lang=ru&compact=320' : '?lang=en&dark');
    const { w, find, d } = page;
    const click = async selector => (await until(() => find(selector), selector)).click();
    const key = (node, key) => node.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }));
    const more = '.dots-chat-topbar-right .dots-popover-anchor > button';
    const menu = async () => {
      await click(more);
      await click('.dots-menu-pop .dots-open-try');
      return until(() => find('.dots-try-toggle[aria-expanded=true]'), 'guide from chat');
    };
    const available = () => until(() => find('.dots-try-command'), 'example cards');
    try {
      if (!enter) {
        await exerciseStarters(page, until, lang);
        await click('.dots-chat-hero-empty .dots-open-try');
        await available();
        assert.match(d.activeElement.textContent, ru ? /Что попробовать/ : /What to try/);
        assert.equal(d.activeElement.getAttribute('aria-expanded'), 'true');
        continue;
      }
      await until(() => find('[data-message-role=user]'), 'existing chat');
      assert.equal(find('.dots-chat-starters'), null);
      await click('.dots-today-link');
      const toggle = await until(() => find('.dots-try-toggle'), 'collapsed guide on Today');
      assert.equal(toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(find('.dots-try-guide'), null);
      toggle.click();
      const first = await available();
      first.focus();
      first.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await until(() => !find('.dots-try-guide'), 'dismissed guide');
      assert.equal(d.activeElement, toggle);
      toggle.click();
      await available();
      const examples = [...d.querySelectorAll('.dots-try-command')];
      assert.equal(examples.length, 4);
      const dates = examples.find(b => b.title === (ru ? '/даты' : '/dates'));
      dates.click();
      const input = await until(() => find('.dots-composer-input'), 'draft only');
      assert.equal(input.value, dates.title);
      assert.equal(d.activeElement, input);
      const text = ru ? 'Мой черновик' : 'My draft';
      enter(page, input, text);
      await click(more);
      const botSettings = await until(() => find('.dots-menu-pop .dots-menu-item'), 'bot settings');
      assert.equal(botSettings.textContent, ru ? 'Настройки бота' : 'Bot settings');
      assert.ok([...d.querySelectorAll('.dots-menu-item')].some(item => item.textContent === (ru ? 'Настройки Dots' : 'Dots settings')));
      botSettings.focus();
      key(botSettings, 'ArrowDown');
      assert.notEqual(d.activeElement, botSettings);
      key(d.activeElement, 'Escape');
      await until(() => !find('.dots-menu-pop'), 'escape from the menu');
      assert.equal(d.activeElement, find(more));
      await click(more);
      await click('.dots-menu-pop .dots-menu-item');
      const tabs = '.dots-profile-pills [role=tab]';
      const selected = await until(() => find(tabs + '[aria-selected=true]'), 'profile settings');
      assert.equal(selected.textContent, ru ? 'Настройки' : 'Settings');
      selected.focus();
      key(selected, 'Home');
      await until(() => find(tabs).getAttribute('aria-selected') === 'true', 'activity tab');
      assert.equal(d.activeElement, find(tabs));
      key(d.activeElement, 'ArrowRight');
      await until(() => find(tabs + '[aria-selected=true]')?.textContent === (ru ? 'Память' : 'Memory'), 'memory tab');
      await click('.dots-rpanel-head button:last-child');
      await until(() => !find(tabs), 'closed profile');
      assert.equal(input.value, text);
      await menu();
      assert.equal(find('.dots-try-command'), null);
      await click('[data-try=return]');
      const restored = await until(() => find('.dots-composer-input'), 'original draft');
      assert.equal(restored.value, text);
      enter(page, restored, '');
      await menu();
      await available();
      await click('[data-try=presets]');
      await until(() => find('.dots-modal .dots-preset-card'), 'picker via guide');
      await click('.dots-modal-head > .dots-bare-icon');
      await until(() => !find('.dots-modal'), 'dismiss picker');
      await click('[data-try=assignment]');
      const title = await until(() => find('.dots-assignments input[aria-label="' + (ru ? 'Название' : 'Title') + '"]'), 'blank assignment');
      enter(page, title, 'In progress');
      await click('[data-try=assignment]');
      assert.equal(d.activeElement, title);
      assert.equal(title.value, 'In progress');
      const id = ru ? 'dive' : 'voice';
      await click('[data-try=' + id + ']');
      await until(() => find('[data-dots-pane=' + id + ']:not([hidden])'), 'guide opens ' + id);
    } finally { page.close(); }
  }
  assert.equal(writes(), before);
  assert.equal(countProviderCalls(), calls);
  stats[enter ? 'upgradeGuide' : 'firstChatGuide'] = { languages: ['ru', 'en'], writes: 0, providerCalls: 0 };
  if (enter) stats.chatMenuKeyboard = ['ru', 'en'];
}
