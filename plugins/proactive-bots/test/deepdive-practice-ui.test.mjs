import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeature } from '../core/features/dive.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { library } from './deepdive-learning-ui.mjs';
import { waitFor } from './deepdive-live-fixture.mjs';

const botId = 'bot_practice', callId = 'call_practice';
async function setup(t, opts = {}) {
  const calls = [], helpers = [], call = { botId, callId, active:true };
  const dive = createFeature({
    dataDir:':memory:', redactor:new RedactionEngine(), callManager:{ getState:() => call },
  }, {
    available:opts.native ?? true,
    async launchNative({ onMessage, onClose }) {
      const bridge = {
        messages:[], closed:false,
        send(msg) {
          this.messages.push(msg);
          if (msg.cmd === 'practice') onMessage({ kind:'state', phase:'recording', source:'call', app:'Numbers' });
        },
        close() { this.closed = true; onClose(); },
        press(action) { onMessage({ kind:'practice', action, version:this.messages.findLast(m => m.cmd === 'card').version }); },
      };
      helpers.push(bridge);
      return bridge;
    },
  });
  const api = async (target, options = {}) => {
    const url = new URL(target, 'http://localhost');
    assert.equal(url.pathname, '/api/proactive-bots/dive');
    const body = structuredClone(options.body);
    if (body) calls.push(body);
    const data = await dive.handle({ method:options.method || 'GET', query:url.searchParams, body });
    if (body?.action === 'practice.start') await opts.beforeResponse?.();
    return structuredClone({ ok:true, ...data });
  };
  const ui = library(dive, botId, api, call);
  t.after(async () => { ui.close(); await dive.dispose(); });
  const { click, render } = ui;
  const visible = label => render().includes(label);
  const settle = async () => { for (let i=0; i<3; i++) { render(); await new Promise(resolve => setImmediate(resolve)); } };
  await settle();
  await click('Открыть пример');
  await settle();
  await click('Создать локальный черновик');
  await settle();
  const [{ id, revision, version }] = (await api('/api/proactive-bots/dive?skills=1&botId=' + botId)).skills;
  assert.equal(render().find(node => node.type === 'select' && !node.props['aria-label']).props.value, id);
  assert.ok(visible('Пробный прогон'));
  assert.ok(visible('Новая демонстрация'));
  assert.equal(visible('Открыть пример'), false);
  assert.equal(visible('Пройти по шагам'), false);
  if (opts.firstStep) {
    version.steps[0].text = opts.firstStep;
    await api('/api/proactive-bots/dive', { method:'POST', body:{ botId, id, revision, action:'skill.edit', template:version } });
    await click('Обновить');
  }
  await click('К одобрению');
  await click('Одобрить локально');
  assert.ok(render('en').includes('Practice step by step'));
  await click('Пройти по шагам');
  return { ...ui, dive, calls, helpers, call, visible, settle };
}

test('corrections preserve literal brackets, repeated fields and custom names in a hand-edited skill', async t => {
  const firstStep = 'Посмотреть [Поле 1] и {{value1}}. Сравнить {{value1}} и [раздел] с {{раздел}}';
  const { click, calls, find, visible } = await setup(t, { native:false, firstStep });
  assert.equal(find('input', 'value1').props.value, '');
  await click('Начать практику');
  await click('Остановить практику');
  await click('Исправить шаги');
  const editor = find('textarea','Новая инструкция для шага 1').props;
  assert.equal(editor.value, 'Посмотреть [Поле 1] и [Поле 1 (2)]. Сравнить [Поле 1 (2)] и [раздел] с [раздел (2)]');
  editor.onChange({ target:{ value:editor.value + ' ещё раз' } });
  await click('Сохранить черновик');
  assert.deepEqual(calls.at(-1).corrections, [{ step:1, text:firstStep + ' ещё раз' }]);
  assert.ok(visible('Исправлен шаг 1'));
  assert.ok(!visible('Отчёт по поставкам'));
});

test('approved owner card practices a prefilled demo, pauses, goes back, checks the outcome and clears owner edits', async t => {
  const { visible, input, find, click, calls, helpers, dive } = await setup(t, { native:false });
  assert.equal(find('input','Название отчёта · Шаг 1').props.value, 'Поставки');
  assert.equal(find('input','Период · Шаг 2').props.value, 'май');
  assert.equal(find('input','Формат экспорта · Шаг 4').props.value, 'PDF');
  input('value1', 'Ананас');
  await click('Начать практику');
  assert.ok(visible('Открыть отчёт Ананас'));
  assert.ok(visible('Шаг 1 / 4 · Numbers'));
  assert.equal(find('progress').props.value, 1);
  assert.equal(dive.practiceVoice({ botId, callId }), null);
  await click('Дальше');
  await click('Пауза');
  assert.ok(visible('Практика на паузе'));
  assert.equal(visible('Выбрать период май'), false);
  await click('Продолжить');
  assert.ok(visible('Выбрать период май'));
  await click('Назад');
  assert.ok(visible('Открыть отчёт Ананас'));
  for (let i=0; i<4; i++) await click('Дальше');
  assert.ok(visible('Сверьте ожидаемый результат'));
  await click('Готово');
  assert.ok(visible('Практика завершена. Сверьте результат самостоятельно.'));
  assert.equal(find('input','value1').props.value, 'Поставки');
  assert.equal(helpers.length, 0);
  assert.equal(calls.filter(c => JSON.stringify(c).includes('Ананас')).length, 1);
});

test('one-window and call opt-ins are separate; voice and notch updates reach the same card and revoke closes both', async t => {
  const { render, visible, find, click, calls, helpers, dive } = await setup(t);
  const surface = value => find('select', 'Где проходить шаги').props.onChange({ target:{ value } });
  const box = text => render().find(node => node.props?.type === 'checkbox' && node.props['aria-label']?.includes(text)).props;
  const toggle = text => box(text).onChange({ target:{ checked:true } });
  surface('window');
  assert.equal(box('один кадр').checked, false);
  assert.equal(box('в этом звонке').checked, false);
  assert.ok(render().find(node => node.children?.includes('Выбрать одно окно')).props.disabled);
  toggle('один кадр');
  surface('island');
  surface('window');
  assert.equal(box('один кадр').checked, false);
  toggle('один кадр');
  toggle('в этом звонке');
  await click('Выбрать одно окно');
  await waitFor(() => visible('Шаг 1 / 4 · Numbers'));
  const started = calls.find(c => c.action === 'practice.start');
  assert.equal(started.consent, true);
  assert.equal(started.voiceConsent, true);
  assert.equal(started.callId, callId);
  assert.equal(started.surface, 'window');
  const link = dive.practiceVoice({ botId, callId });
  await link.answer({ text:'Практика, дальше.' });
  await waitFor(() => visible('Шаг 2 / 4 · Numbers'));
  helpers[0].press('pause');
  await waitFor(() => visible('Практика на паузе'));
  await click('Отозвать навык');
  assert.ok(helpers[0].closed && link.signal.aborted);
  assert.equal(visible('Пройти по шагам'), false);
});

test('unmounting during startup releases a late owner response', async t => {
  const gate = Promise.withResolvers();
  const { find, click, helpers, close } = await setup(t, { beforeResponse:() => gate.promise });
  find('select', 'Где проходить шаги').props.onChange({ target:{ value:'window' } });
  find('input', 'Разрешаю читать один кадр выбранного окна на Mac по каждому запросу подсказки, до 60 раз. Кадры и распознанный текст не сохраняются.')
    .props.onChange({target:{checked:true}});
  const pending = click('Выбрать одно окно');
  await waitFor(() => helpers.length === 1);
  close();
  gate.resolve();
  await pending;
  await waitFor(() => helpers[0].closed);
});
