import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateMortgage, evaluateCalculator, mountWidget, validateWidget } from '../src/widgets.js';

const mortgage = {
  v: 1, template: 'mortgage', priceRub: 8_000_000, downRub: 2_000_000, annualPct: 12, years: 20,
};
const seats = {
  v: 1, template: 'seats', title: 'Северный ветер', session: '19:30 · Зал 2',
  priceRub: 550, limit: 2, rows: ['........', '..xx....', '....x...'], source: 'Демонстрационные данные',
};
const calculator = {
  v: 1, template: 'calculator', title: 'План поездки',
  inputs: [
    { id: 'days', label: 'Дни', min: 1, max: 30, step: 1, value: 7 },
    { id: 'daily', label: 'Расходы в день', min: 0, max: 20_000, step: 100, value: 2400, unit: '₽' },
  ],
  result: { label: 'Бюджет поездки', unit: '₽', expression: ['+', ['*', 'days', 'daily'], 1000] },
};
const compare = {
  v: 1, template: 'compare', title: 'Выбор ноутбука',
  criteria: [{ id: 'battery', label: 'Автономность' }, { id: 'weight', label: 'Лёгкость' }],
  options: [
    { label: 'Модель A', scores: { battery: 5, weight: 3 } },
    { label: 'Модель B', scores: { battery: 3, weight: 5 } },
  ],
};

test('validates the four version 1 widget contracts', () => {
  for (const widget of [mortgage, seats, calculator, compare]) {
    assert.equal(validateWidget(widget), widget);
  }
  for (const widget of [null, [], { ...mortgage, v: 2 }, { ...seats, template: 'unknown' }]) {
    assert.throws(() => validateWidget(widget), TypeError);
  }
  assert.throws(() => validateWidget({ ...seats, checkoutUrl: 'https://example.com' }), TypeError);
});

test('cinema accepts only its version and template', () => {
  const cinema = { v: 1, template: 'cinema' };
  assert.equal(validateWidget(cinema), cinema);
  for (const change of [{ v: '1' }, { title: 'Премьера' }, { source: 'Демо' }, { url: 'https://example.com' }]) {
    assert.throws(() => validateWidget({ ...cinema, ...change }), TypeError);
  }
});

test('mortgage uses rounded cents and settles the remaining balance on the last month', () => {
  const { balances, monthly, lastPayment, principal, interest } = calculateMortgage(mortgage);
  assert.equal(monthly, 66_065.17);
  assert.equal(principal, 6_000_000);
  assert.equal(balances.length, 20 * 12 + 1);
  assert.equal(balances[0], principal);
  assert.equal(balances.at(-1), 0);
  assert.ok(balances.every((balance, i) => i === 0 || balance <= balances[i - 1]));
  assert.ok(lastPayment < monthly);
  assert.equal(Math.round((monthly * 239 + lastPayment - principal) * 100), Math.round(interest * 100));
});

test('mortgage handles zero rate, full down payment and unrepresentable inputs', () => {
  const interestFree = calculateMortgage({ ...mortgage, annualPct: 0 });
  assert.equal(interestFree.monthly, 25_000);
  assert.equal(interestFree.interest, 0);
  assert.equal(interestFree.lastPayment, 25_000);
  const prepaid = calculateMortgage({ ...mortgage, downRub: mortgage.priceRub });
  assert.equal(prepaid.monthly, 0);
  assert.equal(prepaid.interest, 0);
  assert.equal(prepaid.lastPayment, 0);
  assert.ok(prepaid.balances.every(balance => balance === 0));
  for (const change of [{ annualPct: Infinity }, { downRub: mortgage.priceRub + 1 }, { years: 1.5 }]) {
    assert.throws(() => validateWidget({ ...mortgage, ...change }), TypeError);
  }
  const onlyOneRuble = calculateMortgage({ ...mortgage, priceRub: 1, downRub: 0, annualPct: 0, years: 1 });
  assert.equal(onlyOneRuble.monthly, .08);
  assert.equal(onlyOneRuble.lastPayment, .12);
  assert.equal(onlyOneRuble.balances.at(-1), 0);
});

test('mortgage subtracts exact decimal amounts before rounding the loan principal', () => {
  const inputs = { ...mortgage, priceRub: 9_600_000.075, downRub: 2_400_000 };
  const { balances, principal } = calculateMortgage(inputs);
  assert.equal(principal, 7_200_000.08);
  assert.equal(balances[0], principal);
  assert.equal(calculateMortgage({ ...inputs, priceRub: .0050001, downRub: 1e-7 }).principal, .01);
  assert.equal(calculateMortgage({ ...inputs, priceRub: .005, downRub: .004 }).principal, 0);
});

test('mortgage rounds exact half-kopeck monthly interest upward', () => {
  const inputs = { ...mortgage, priceRub: 1_000_020, downRub: 0, annualPct: 11.5 };
  const { balances, monthly, lastPayment } = calculateMortgage(inputs);
  assert.equal(monthly, 10_664.51);
  assert.equal(balances[1], 998_939.02);
  assert.equal(lastPayment, 10_664.48);
  assert.equal(balances.at(-1), 0);
});

test('seat maps allow sold-out sessions and reject irregular or invalid rows', () => {
  assert.doesNotThrow(() => validateWidget({ ...seats, rows: ['xx', 'xx'] }));
  for (const rows of [['...','xx'], ['..x\n'], ['..0'], [], Array(9).fill('xx'), ['x'.repeat(11)]]) {
    assert.throws(() => validateWidget({ ...seats, rows }), TypeError);
  }
  assert.throws(() => validateWidget({ ...seats, limit: -1 }), TypeError);
});

test('general calculator evaluates local binary arithmetic with bounded inputs and intermediate values', () => {
  assert.equal(evaluateCalculator(calculator, { days: 7, daily: 2400 }), 17_800);
  assert.equal(evaluateCalculator(calculator, { days: 31, daily: 2400 }), null);
  assert.equal(evaluateCalculator(calculator, { days: 7 }), null);
  const withExpression = expression => ({ ...calculator, result: { ...calculator.result, expression } });
  const values = { days: 7, daily: 0 };
  assert.equal(evaluateCalculator(withExpression(['max', ['pow', 'days', 2], 40]), values), 49);
  assert.equal(evaluateCalculator(withExpression(['/', 'days', 'daily']), values), null);
  assert.equal(evaluateCalculator(withExpression(['/', 1, ['/', 1, 'daily']]), values), null);
});

test('formula validation rejects unknown leaves, arbitrary operators and trees over the depth limit', () => {
  let tooDeep = 0;
  for (let i = 0; i < 10; i++) tooDeep = ['+', tooDeep, 0];
  const cyclic = ['+', 1];
  cyclic.push(cyclic);
  for (const expression of [
    'window.location', ['constructor', 1, 2], ['+', 'missing', 0], ['+', 1, 2, 3], tooDeep, cyclic,
  ]) {
    assert.throws(() => validateWidget({ ...calculator, result: { label: 'Результат', expression } }), TypeError);
  }
  const input = calculator.inputs[0];
  for (const inputs of [[input, input], [{ ...input, step: 0 }], [{ ...input, id: 'constructor' }], [{ ...input, id: 'days\n' }]]) {
    assert.throws(() => validateWidget({ ...calculator, inputs }), TypeError);
  }
});

test('comparison requires one bounded score per criterion for every option', () => {
  for (const scores of [{ battery: 5 }, { battery: 5, weight: -3 }, { battery: 5, weight: 3, unknown: 2 }]) {
    const options = [compare.options[0], { ...compare.options[1], scores }];
    assert.throws(() => validateWidget({ ...compare, options }), TypeError);
  }
});

// Model native input value sanitization so the tests detect a range rounding typed values.
class WidgetNode extends EventTarget {
  childNodes = [];
  attributes = new Map();
  style = { setProperty() {} };
  textContent = '';
  #value = '';

  constructor(tagName, ownerDocument) {
    super();
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
  }

  append(node) { this.childNodes.push(node); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  get value() { return this.#value; }
  get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }

  set value(raw) {
    let value = String(raw);
    if (this.type === 'range') {
      const min = Number(this.min);
      const max = Number(this.max);
      let next = Math.min(max, Math.max(min, Number(value)));
      if (this.step !== 'any') {
        const step = Number(this.step);
        const index = Math.min(Math.floor((max - min) / step), Math.round((next - min) / step));
        next = Number((min + step * index).toPrecision(15));
      }
      value = String(next);
    }
    this.#value = value;
  }

  stepUp() { this.value = this.valueAsNumber + Number(this.step); }
  stepDown() { this.value = this.valueAsNumber - Number(this.step); }
}

function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.childNodes) {
    const result = find(child, predicate);
    if (result) return result;
  }
}

function mounted(widget, ctx) {
  const document = {
    createElement: tag => new WidgetNode(tag, document),
    createDocumentFragment: () => new WidgetNode('fragment', document),
  };
  const root = document.createElement('root');
  mountWidget(root, widget, ctx);
  return {
    control: (type, label) => find(root, node => node.type === type && node.attributes.get('aria-label') === label),
    button: label => find(root, node => node.tagName === 'button' && (node.textContent === label || node.attributes.get('aria-label') === label)),
    result: () => find(root, node => node.tagName === 'dd').textContent,
    status: () => find(root, node => node.attributes.get('role') === 'status').textContent,
    shows: text => Boolean(find(root, node => typeof node.textContent === 'string' && node.textContent.includes(text))),
  };
}

function dispatch(node, event) {
  node.dispatchEvent(new Event(event));
}

function type(node, value) {
  node.value = value;
  dispatch(node, 'input');
}

const rubles = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', minimumFractionDigits: 0, maximumFractionDigits: 2 });

test('typing a new mortgage price keeps the requested down payment through partial prices', () => {
  const saved = [];
  const ui = mounted(mortgage, { save: value => saved.push(value) });
  const price = ui.control('number', 'Стоимость жилья, ₽');
  const down = ui.control('number', 'Первоначальный взнос, ₽');
  const downRange = ui.control('range', 'Первоначальный взнос');
  type(price, '');
  assert.equal(down.valueAsNumber, 2_000_000);
  type(price, '9');
  assert.equal(down.valueAsNumber, 9);
  assert.equal(downRange.valueAsNumber, 9);
  assert.equal(downRange.attributes.get('aria-valuetext'), rubles.format(9));
  assert.equal(ui.result(), rubles.format(0));
  type(price, '9000000');
  dispatch(price, 'change');
  assert.equal(down.valueAsNumber, 2_000_000);
  assert.equal(downRange.valueAsNumber, 2_000_000);
  dispatch(ui.button('Запомнить для сравнения'), 'click');
  assert.deepEqual(saved, [{ scenario: { priceRub: 9_000_000, downRub: 2_000_000, annualPct: 12, years: 20 } }]);

  type(price, '1000000');
  dispatch(price, 'change');
  type(price, '9000000');
  dispatch(price, 'change');
  assert.equal(down.valueAsNumber, 1_000_000);
  assert.equal(downRange.valueAsNumber, 1_000_000);
});

test('mortgage sliders reflect precise typed prices and rates used to calculate the payment', () => {
  const ui = mounted(mortgage);
  const price = ui.control('number', 'Стоимость жилья, ₽');
  const priceRange = ui.control('range', 'Стоимость жилья');
  type(price, '8012345');
  assert.equal(priceRange.valueAsNumber, 8_012_345);
  assert.equal(priceRange.attributes.get('aria-valuetext'), rubles.format(8_012_345));
  dispatch(price, 'change');

  const rate = ui.control('number', 'Годовая ставка, %');
  const rateRange = ui.control('range', 'Годовая ставка');
  type(rate, '11.55');
  assert.equal(rateRange.valueAsNumber, 11.55);
  assert.equal(rateRange.attributes.get('aria-valuetext'), '11,55 %');
  dispatch(rate, 'change');
  assert.equal(ui.result(), rubles.format(calculateMortgage({ ...mortgage, priceRub: 8_012_345, annualPct: 11.55 }).monthly));
  type(price, '8012345.001');
  assert.equal(priceRange.valueAsNumber, 8_012_345.001);
  assert.equal(priceRange.attributes.get('aria-valuetext'), '8\u00a0012\u00a0345,001\u00a0₽');
});

test('calculator sliders stay in sync with typed decimals and resume configured steps when moved', () => {
  const ui = mounted(calculator);
  const slider = ui.control('range', 'Дни');
  assert.equal(slider.step, '1');
  // This field has no unit and uses the surrounding native label.
  const input = ui.control('number', undefined);
  type(input, '1.5');
  assert.equal(slider.valueAsNumber, 1.5);
  assert.equal(slider.attributes.get('aria-valuetext'), '1,5');
  assert.equal(ui.result(), rubles.format(4600));
  dispatch(input, 'change');
  assert.equal(slider.valueAsNumber, 1.5);
  slider.value = '1.6';
  dispatch(slider, 'input');
  assert.equal(slider.step, '1');
  assert.equal(input.valueAsNumber, 2);
  assert.equal(slider.valueAsNumber, 2);
  assert.equal(ui.result(), rubles.format(5800));
});

test('seats identifies the demo independently of the source and waits for persistence feedback', async () => {
  const requests = [];
  const ui = mounted({ ...seats, source: 'Название кинотеатра' }, {
    save: value => new Promise(resolve => requests.push({ value, resolve })),
  });
  assert.ok(ui.shows('Демонстрационная схема мест'));
  assert.ok(ui.shows('Название кинотеатра'));
  dispatch(ui.button('Ряд 1, место 1'), 'click');
  const save = ui.button('Запомнить выбор');
  dispatch(save, 'click');
  assert.deepEqual(requests[0].value, { selected: [0] });
  assert.equal(save.disabled, true);
  assert.equal(ui.status(), '');
  dispatch(ui.button('Ряд 1, место 2'), 'click');
  requests[0].resolve(true);
  await Promise.resolve();
  assert.equal(save.disabled, false);
  assert.equal(ui.status(), '');

  dispatch(save, 'click');
  assert.deepEqual(requests[1].value, { selected: [0, 1] });
  requests[1].resolve(false);
  await Promise.resolve();
  assert.equal(ui.status(), 'Сохранить выбор не удалось.');

  dispatch(save, 'click');
  requests[2].resolve(true);
  await Promise.resolve();
  assert.equal(ui.status(), 'Выбор запомнен для этой схемы.');
});
