// node scripts/qa-preview/smoke.mjs /path/to/qa-deps --from-scratch
import assert from 'node:assert/strict';

export async function exerciseCustomBots({ stats, mount, until, countProviderCalls, requests, runtime }) {
  const { repository } = runtime;
  const saved = new Map();
  const creates = () => requests.filter(r => r.method === 'POST' && r.path.endsWith('/bots')).length;
  for (const [mode, lang, name] of [
    ['manual', 'ru', 'Учитель'],
    ['cron', 'en', 'Morning'],
    ['heartbeat', 'ru', 'Наблюдатель'],
    ['back-to-manual', 'en', 'Personal'],
    ['draft', 'ru', 'Черновик'],
  ]) {
    const page = mount('?view=presets&compact=320&lang=' + lang);
    const { w, find } = page;
    const change = (el, value) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
      el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    };
    const click = async selector => (await until(() => find(selector + ':enabled'), selector)).click();
    const calls = countProviderCalls(), writes = creates();
    try {
      await click('.dots-modal-head .dots-seg-btn:nth-child(2)');
      const schedule = await until(() => find('.dots-custom-schedule'), 'custom schedule');
      const builder = () => find('.dots-modal .dots-rhythm-builder');
      assert.equal(schedule.value, 'manual');
      assert.equal(schedule.selectedOptions[0].textContent, lang === 'ru' ? 'Только по запросу' : 'Only when I ask');
      assert.equal(find('.dots-modal [role=switch]').getAttribute('aria-checked'), 'true');
      assert.ok(!builder());
      assert.match(find('.dots-modal [role=status]').textContent, lang === 'ru' ? /Автозапуска нет/ : /No automatic runs/);
      change(find('.dots-modal input.dots-input'), name);
      if (mode === 'draft') await click('.dots-modal [role=switch]');
      if (['cron', 'heartbeat', 'back-to-manual'].includes(mode)) {
        change(schedule, 'scheduled');
        await until(builder, 'schedule editor');
        if (mode === 'cron') change(builder().querySelector('input[type=time]'), '08:30');
        else await click('.dots-modal .dots-rhythm-builder .dots-react-pill:nth-child(4)');
        if (mode === 'back-to-manual') {
          change(schedule, 'manual');
          await until(() => !builder(), 'schedule hidden again');
        }
      }
      await click('.dots-modal .dots-actions .dots-btn-primary');
      await until(() => !find('.dots-modal'), 'created bot');
      const bot = (await repository.listBots()).find(b => b.name === name);
      assert.equal(creates(), writes + 1);
      assert.equal(countProviderCalls(), calls);
      assert.equal(bot.status, mode === 'draft' ? 'draft' : 'active');
      const triggers = await repository.getTriggers(bot.id);
      if (mode === 'cron' || mode === 'heartbeat') {
        saved.set(bot.id, triggers);
        assert.equal(triggers.length, 1);
        assert.equal(triggers[0].kind, mode);
        if (mode === 'cron') {
          assert.equal(triggers[0].cron.expression, '30 8 * * *');
          assert.equal(triggers[0].cron.exactTime, true);
          const now = new Date('2026-03-28T05:00:00Z');
          const fire = runtime.scheduler.computeNextFire(triggers[0], { now });
          const clock = new Intl.DateTimeFormat('en-GB', { timeZone: triggers[0].cron.timezone, hour: '2-digit', minute: '2-digit' });
          assert.equal(clock.format(new Date(fire)), '08:30');
        } else assert.equal(triggers[0].heartbeat.baseIntervalMs, 7_200_000);
      } else {
        assert.equal(bot.horizon, 'H0_reactive');
        assert.deepEqual(triggers, []);
      }
      if (mode === 'manual') {
        await until(() => find('.dots-center-identity-name')?.textContent === name, 'new chat');
        const text = 'Объясни, почему идёт дождь.';
        change(find('.dots-composer-input'), text);
        await click('.dots-send-dsh:not(.is-stop)');
        await until(() => find('[data-message-role=assistant]')?.textContent.includes('Проверка связи'), 'simulated reply');
        await until(() => !find('.dots-send-dsh.is-stop'), 'end of run');
        assert.equal(countProviderCalls(), calls + 1);
        const messages = await repository.listChatMessages(bot.id);
        assert.deepEqual(messages.filter(m => m.role === 'user').map(m => m.text), [text]);
        assert.ok(messages.some(m => m.role === 'assistant' && m.text.includes('Проверка связи')));
        assert.deepEqual(await repository.getTriggers(bot.id), []);
      }
      stats[mode] = { status: bot.status, triggers: triggers.length, simulatedCalls: countProviderCalls() - calls };
    } finally { page.close(); }
  }
  for (const [id, triggers] of saved) assert.deepEqual(await repository.getTriggers(id), triggers);
}
