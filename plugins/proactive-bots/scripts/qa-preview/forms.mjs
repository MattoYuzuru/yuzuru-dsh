import assert from 'node:assert/strict';

// Real React inputs, owner HTTP handlers, follow updates and restored messages.
// The synthetic public address is inspected as a DOM attribute only.
export async function exerciseForms({ stats, mount, until, countProviderCalls, requests, runtime, enter }) {
  const page = mount('?lang=ru&compact');
  const { w, d } = page;
  const sent = () => requests.filter(req => req.method === 'POST' && req.path.endsWith('/surfaces')).length;
  const chat = () => runtime.repository.listChatMessages('bot_prime');
  try {
    let composer = await until(() => page.find('.dots-composer-input'), 'the composer');
    const command = async (slug, selector, text) => {
      const calls = countProviderCalls();
      const before = sent();
      enter(page, composer, '/');
      const chip = await until(() => [...d.querySelectorAll('.dots-card-example')]
        .find(node => node.textContent.startsWith(slug)), 'draft ' + slug);
      chip.click();
      await until(() => composer.value === chip.title, 'command insertion');
      if (text) {
        enter(page, composer, text);
        await until(() => composer.value === text, 'edited command');
      }
      const button = await until(() => page.find('.dots-send-dsh:not(.is-stop):enabled'), 'send command');
      button.click();
      await until(() => !page.find('.dots-send-dsh.is-stop') && !composer.value && page.find(selector), 'response to ' + slug);
      assert.equal(countProviderCalls(), calls);
      assert.equal(sent(), before);
      return page.find(selector).closest('.dots-surface-card');
    };
    const reply = async card => {
      const id = card.closest('[data-message-id]').dataset.messageId;
      const before = sent();
      card.querySelector('.dots-surface-review').click();
      const button = await until(() => card.querySelector('.dots-surface-submit'), 'review form');
      assert.equal(sent(), before);
      button.click();
      await until(() => sent() === before + 1, 'form submission');
      const rows = (await chat()).filter(m => m.metadata?.replyTo?.messageId === id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].metadata?.tainted, true);
      return rows[0].text;
    };
    const calendar = await command('/даты', '.dots-surface-date');
    const [start, end, clock] = calendar.querySelectorAll('.dots-surface-date input');
    const progress = calendar.querySelector('.dots-surface-progress');
    assert.ok(progress.textContent.includes(start.getAttribute('aria-label')));
    assert.equal(end.disabled, true);
    enter(page, start, '2028-02-28');
    await until(() => !end.disabled && end.min === start.value, 'linked start');
    enter(page, end, '2028-02-29');
    enter(page, clock, '16:15');
    const review = calendar.querySelector('.dots-surface-review');
    await until(() => !review.disabled, 'valid time window');
    assert.equal(progress.textContent, 'Заполнено 3/3');
    enter(page, start, '2028-03-01');
    await until(() => review.disabled && end.getAttribute('aria-invalid') === 'true'
      && calendar.querySelector('[role=alert]'), 'rechecked end date');
    assert.ok(progress.textContent.includes(end.getAttribute('aria-label')));
    calendar.querySelectorAll('.dots-surface-date')[1].querySelector('.dots-surface-quick button').click();
    await until(() => !review.disabled && end.value === start.value, 'corrected day');
    const window = await reply(calendar);
    assert.equal(window.match(/2028-03-01/g)?.length, 2);
    assert.match(window, /16:15/);
    stats.calendar = { linked: true, edited: true, localTime: true, feedback: true };

    const offers = await command('/сравнить', '.dots-surface-offers',
      '/сравнить Тарифы\nСтарт | 300 RUB | 5 ГБ\nПлюс | 500,50 RUB | 20 ГБ | https://example.com/plus');
    const list = offers.querySelectorAll('.dots-offer-option');
    assert.equal(list.length, 2);
    assert.equal(offers.querySelector('a'), null);
    list[0].focus();
    list[0].dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    await until(() => list[1].getAttribute('aria-checked') === 'true', 'keyboard choice');
    assert.equal(d.activeElement, list[1]);
    const link = offers.querySelector('.dots-offer-link');
    assert.equal(link?.href, 'https://example.com/plus');
    assert.match(link.textContent, /example\.com/);
    assert.equal(link.referrerPolicy || link.getAttribute('referrerpolicy'), 'no-referrer');
    offers.querySelector('.dots-offer-clear').click();
    await until(() => !offers.querySelector('a') && offers.querySelector('.dots-surface-review').disabled, 'clear choice');
    list[1].click();
    await until(() => offers.querySelector('.dots-offer-link'), 'restore source from same-run command');
    // Opening Today unmounts the chat, both while editing and at review.
    const before = sent();
    const beforeCalls = countProviderCalls();
    const returnToOffers = async () => {
      page.find('.dots-today-link').click();
      (await until(() => page.find('.dots-global-bar .dots-rpanel-back'), 'Today')).click();
      composer = await until(() => page.find('.dots-composer-input'), 'the composer after Today');
      return until(() => [...d.querySelectorAll('.dots-surface-card')].find(card => card.textContent.includes('Тарифы')), 'reopened comparison');
    };
    const restored = await returnToOffers();
    await until(() => restored.querySelector('.dots-offer-option[aria-checked=true]'), 'retained comparison');
    assert.match(restored.querySelector('.dots-offer-option[aria-checked=true]').textContent, /Плюс/);
    restored.querySelector('.dots-surface-review').click();
    await until(() => restored.querySelector('.dots-surface-submit'), 'retained comparison to review');
    const reviewAgain = await returnToOffers();
    await until(() => reviewAgain.querySelector('.dots-surface-submit'), 'retained review');
    assert.equal(countProviderCalls(), beforeCalls);
    assert.equal(sent(), before);
    reviewAgain.querySelector('.dots-surface-edit').click();
    await until(() => reviewAgain.querySelector('.dots-offer-option[aria-checked=true]'), 'edit restored answer');
    assert.equal(await reply(reviewAgain), 'Тарифы — Плюс · 500.5 RUB · 20 ГБ');
    stats.surfaceDrafts = { edit: true, review: true, sideEffects: 0 };
    stats.comparison = { keyboard: true, ownerSource: true, edited: true, compactAnswer: true };
  } finally { page.close(); }
}
