import assert from 'node:assert/strict';

export async function exerciseOnboardingGuide({ mount, until, countProviderCalls, requests, stats, lang }) {
  const page = mount('?compact=320&lang=' + lang);
  const { find, d } = page;
  const calls = countProviderCalls();
  try {
    const name = await until(() => find('.dots-onboard .dots-suggestion-chip'), 'name suggestions');
    name.click();
    (await until(() => find('.dots-onboard-cta:enabled'), 'ready to create')).click();
    const button = await until(() => find('[data-message-role=assistant] .dots-open-try'), 'onboarding welcome');
    button.click();
    await until(() => find('.dots-try-command'), 'guide from the welcome message');
    assert.equal(d.activeElement, find('.dots-try-toggle'));
    const seats = [...d.querySelectorAll('.dots-try-command')].find(b => b.title === (lang === 'ru' ? '/места' : '/seats'));
    seats.click();
    const input = await until(() => find('.dots-composer-input'), 'draft in first chat');
    assert.equal(input.value, seats.title);
    assert.equal(d.activeElement, input);
    const posts = requests.filter(r => r.method !== 'GET');
    assert.equal(posts.length, 1);
    assert.ok(posts[0].path.endsWith('/onboarding'));
    assert.equal(countProviderCalls(), calls);
    stats.onboardingGuide = { lang, draft: seats.title, providerCalls: 0 };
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
        await click('.dots-chat-hero-empty .dots-open-try');
        await available();
        assert.match(d.activeElement.textContent, ru ? /Что попробовать/ : /What to try/);
        assert.equal(d.activeElement.getAttribute('aria-expanded'), 'true');
        continue;
      }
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
