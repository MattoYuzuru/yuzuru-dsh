import test from 'node:test';
import assert from 'node:assert/strict';
import { quantityQuestion } from '../core/execution/quantitative.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { createProactiveBotsRuntime } from '../index.js';

test('standalone quantities get an explicit unit and format check, not a second model', () => {
  for (const [question, directive] of [
    ['Цена 1250 рублей. Скидка 8% на товар, плюс доставка 80 ₽. Сколько заплатить? Ответь только числом.', /final number only/],
    ['Сначала снизь 350 на 12%, затем прибавь 160. Ответь только число.', /final number only/],
    ['Один ярд длиннее метра? Только да или нет.', /one word/],
    ['Какой вариант сока дешевле за литр? А — один литр за 129 руб. Б — 1,5 л за 186 руб. Ответ только А или Б.', /letter/],
    ['В зале 109 человек. В автобус помещается 53 человека. Сколько целых автобусов нужно заказать? Без пояснений, только число.', /final number only/],
    ['Пакет весит 1480 граммов. Он тяжелее 1,90 килограмма? Ответь да или нет.', /one word/],
    ['Is a foot longer than a meter? Yes or no.', /one word/],
    ['Calculate 310 minus 18% plus 45. Number only', /final number only/],
    ['A trip is 374 km at 88 km/h with one stop for 35 minutes. How many whole minutes are needed, rounded up? Only the number.', /final number only/],
    ['Entrance costs $9 and a pass costs $26. When does a pass pay off?', /calculation/],
    ['A single ticket costs $10. A pack costs $43. Compare when bundles pay off. No extras.', /calculation/],
    ['How many cans of 150 ml fit into 2 litres?', /unit conversions/],
  ]) assert.match(quantityQuestion(question), directive, question);
});

test('references, mixed tasks, other domains, identifiers, history and tool requests keep their context', () => {
  for (const prompt of [
    'А если у нас будет 15% скидки и 200 ₽ доставки, сколько итого?',
    'А какая цена за два литра второго сока?', 'Сколько денег у меня останется после 26 и 27 числа?',
    'Сколько это стоит в 2026 г. и в 2027 г.?', 'How much are 45 and 50 dollars with my previous discount?',
    'Напиши код, который считает, сколько будет 3 + 4', 'Сколько лайков набрали посты 13 и 12?',
    'Сравни iPhone 15 и 16 по камерам', 'Сколько стоит билет на завтра по 5 и 6 июня?',
    'Посчитай 23 процента от 700 ₽. Отправь Ване.', 'Сколько в файле записей с ценами 10 и 25 ₽?',
    'Откуда фраза «Сколько 9 + 12»?', 'Сколько участников было в 2024 и 2025 году?',
    'Сколько стоят продукты в 2 и 3 строках?', 'Сколько будет 55 + 12? Верни JSON.',
    'Встреча в 15:10. Сколько минут до 16:20?', 'Сколько стоит акция, если курс валют 50 или 65?',
    'A pass costs $10, the other $15. Pay for the cheaper one.',
    'Compare the $10 and $15 options, then pay off the bill.',
    'How much debt would $12 or $30 pay off?',
    'How much of a $700 loan could $50 pay off?',
    'Рассчитай 2 дозировки лекарства на 65 кг.', '/опрос Сколько стоит? 2 ₽ или 4 ₽',
    'Сравни в 2 потока цену за литр 200 ₽ или 500 ₽', 'Какая сумма со скидкой в прошлом месяце? 30% или 50%?',
    '', null, 'Посчитай 55 + 12 ' + 'x'.repeat(510),
  ]) assert.equal(quantityQuestion(prompt), '', prompt);
});

test('choose low reasoning when available, retaining pinned effort and billing constraints', () => {
  const router = new ModelRouter();
  const ask = (pin, policy = {}) => router.resolveRoute({
    policy: { billingPolicy: 'subscription_first', ...policy, pinnedRoute: pin },
    tier: 'T1_WORKER', taskDomain: 'calculation', prompt: 'Сравни сумму 320 рублей и 340 рублей за штуку.',
  });
  const qwen = { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash' };
  const auto = ask({ ...qwen, reasoningEffort: 'auto' });
  assert.equal(auto.selected?.model, qwen.model);
  assert.equal(auto.selected?.reasoningEffort, 'low');
  for (const reasoningEffort of ['off', 'high']) {
    assert.equal(ask({ ...qwen, reasoningEffort }).selected?.reasoningEffort, reasoningEffort);
  }
  assert.notEqual(ask(null).selected?.billingTier, 'cash_api');
  assert.equal(ask(qwen, { billingPolicy: 'free_only' }).selected, null);
});

test('direct chat isolates the inputs, stores the concise answer and allows a contextual follow-up', async t => {
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['qwen-token-plan-individual'],
    listModels: () => [{ id: 'qwen3.8-flash' }],
    prepareCall: (config, signal, tune) => ({
      config: tune(config, { reasoning: { efforts: ['off', 'low', 'high'] } }),
      async *stream(body) {
        calls.push(body);
        yield { type: 'text-delta', text: calls.length === 1 ? 'marker_prior_turn' : '600' };
        yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 22, totalTokens: 142 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  } }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null });
  t.after(() => runtime.dispose());
  const botId = 'bot_prime';
  const ask = promptOverride => runtime.primeHandlers.bot_trigger_now({ botId, promptOverride }, { _callerContext: { kind: 'http_owner' } });
  await ask('Как называется столица Италии?');
  const previous = calls.length;
  const r = await ask('Рассчитай 550 рублей минус скидка 20% и прибавь доставку 160 рублей, только итог.');
  assert.equal(r.chatMessage.text, '600');
  assert.equal(calls.length, previous + 1);
  assert.equal(calls.at(-1).tools, undefined);
  const input = JSON.stringify(calls.at(-1));
  assert.match(input, /discount base/);
  assert.doesNotMatch(input, /marker_prior_turn|Италии|recalled_memory|conversation_history/);
  const report = runtime.features.performance.snapshot();
  assert.ok(report.byRole.some(x => x.role === 'calculation' && x.input === 120));
  await ask('А если доставка будет 200 рублей, какая сумма со скидкой 20%?');
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /discount base/);
  assert.match(JSON.stringify(calls.at(-1)), /550 рублей/);
});
