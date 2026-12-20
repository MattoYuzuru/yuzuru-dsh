const mortgageKeys = ['priceRub', 'downRub', 'annualPct', 'years'];
const maxRub = 10_000_000_000;
const maxResult = 1e15;
const operators = Object.freeze({
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
});

function check(condition, message) {
  if (!condition) throw new TypeError(message);
}

function record(value) {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function fields(value, required, optional = []) {
  check(record(value), 'Ожидался объект');
  check(required.every(key => Object.hasOwn(value, key)), 'Пропущено обязательное поле');
  check(Object.keys(value).every(key => required.includes(key) || optional.includes(key)), 'Неизвестное поле виджета');
}

function bounded(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function text(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function list(value, min, max) {
  return Array.isArray(value) && value.length >= min && value.length <= max;
}

function id(value, seen) {
  check(typeof value === 'string' && /^[a-z]/i.test(value) && value.length <= 32 && !/[^a-z\d_-]/i.test(value)
    && !['constructor', 'prototype'].includes(value) && !seen.has(value), 'Недопустимый или повторный идентификатор');
  seen.add(value);
}

function mortgageInputs(value) {
  check(bounded(value.priceRub, 0, maxRub), 'Недопустимая стоимость жилья');
  check(bounded(value.downRub, 0, value.priceRub), 'Недопустимый первоначальный взнос');
  check(bounded(value.annualPct, 0, 100), 'Недопустимая годовая ставка');
  check(Number.isInteger(value.years) && bounded(value.years, 1, 50), 'Недопустимый срок ипотеки');
}

function validateSeats(value) {
  fields(value, ['v', 'template', 'title', 'session', 'priceRub', 'limit', 'rows'], ['source']);
  check(text(value.title, 120) && text(value.session, 150), 'Укажите фильм и сеанс');
  check(bounded(value.priceRub, 0, 100_000), 'Недопустимая цена места');
  check(list(value.rows, 1, 8), 'Схема должна содержать от одного до восьми рядов');
  const width = value.rows[0]?.length;
  for (const row of value.rows) {
    check(typeof row === 'string' && bounded(row.length, 2, 10)
      && row.length === width && !/[^.x]/.test(row), 'Неверная ширина или символы ряда');
  }
  check(Number.isInteger(value.limit) && bounded(value.limit, 1, 10), 'Недопустимое число мест для выбора');
}

function validateExpression(expression, ids, depth = 0) {
  check(depth <= 8, 'Слишком глубокая формула калькулятора');
  if (typeof expression === 'number') {
    check(bounded(expression, -maxResult, maxResult), 'Недопустимая константа формулы');
    return;
  }
  if (typeof expression === 'string') {
    check(ids.has(expression), 'Неизвестная переменная формулы');
    return;
  }
  check(list(expression, 3, 3) && typeof expression[0] === 'string'
    && Object.hasOwn(operators, expression[0]), 'Недопустимая операция формулы');
  validateExpression(expression[1], ids, depth + 1);
  validateExpression(expression[2], ids, depth + 1);
}

function validateCalculator(value) {
  fields(value, ['v', 'template', 'title', 'inputs', 'result'], ['source']);
  check(text(value.title, 120) && list(value.inputs, 1, 5), 'Укажите название и от одного до пяти параметров');
  const ids = new Set();
  for (const input of value.inputs) {
    fields(input, ['id', 'label', 'min', 'max', 'step', 'value'], ['unit']);
    id(input.id, ids);
    check(text(input.label, 80) && (!Object.hasOwn(input, 'unit') || text(input.unit, 24)), 'Неверная подпись параметра');
    check(bounded(input.min, -1e12, 1e12) && bounded(input.max, -1e12, 1e12) && input.max > input.min
      && bounded(input.step, 1e-8, input.max - input.min) && input.min + input.step > input.min
      && bounded(input.value, input.min, input.max), 'Неверные пределы или значение параметра');
  }
  fields(value.result, ['label', 'expression'], ['unit']);
  check(text(value.result.label, 80) && (!Object.hasOwn(value.result, 'unit') || text(value.result.unit, 24)), 'Неверная подпись результата');
  validateExpression(value.result.expression, ids);
}

function validateCompare(value) {
  fields(value, ['v', 'template', 'title', 'criteria', 'options'], ['source']);
  check(text(value.title, 120) && list(value.criteria, 1, 6) && list(value.options, 2, 8), 'Укажите название, критерии и варианты');
  const ids = new Set();
  for (const criterion of value.criteria) {
    fields(criterion, ['id', 'label']);
    id(criterion.id, ids);
    check(text(criterion.label, 80), 'Неверная подпись критерия');
  }
  for (const option of value.options) {
    fields(option, ['label', 'scores']);
    fields(option.scores, [...ids]);
    check(text(option.label, 100) && Object.values(option.scores).every(score => bounded(score, 0, 5)), 'Оценка должна быть от 0 до 5');
  }
}

export function validateWidget(value) {
  check(record(value) && value.v === 1, 'Неподдерживаемая версия виджета');
  if (Object.hasOwn(value, 'source')) check(text(value.source, 200), 'Недопустимая подпись источника');
  switch (value.template) {
    case 'mortgage':
      fields(value, ['v', 'template', ...mortgageKeys]);
      mortgageInputs(value);
      break;
    case 'seats':
      validateSeats(value);
      break;
    case 'calculator':
      validateCalculator(value);
      break;
    case 'compare':
      validateCompare(value);
      break;
    case 'cinema':
      fields(value, ['v', 'template']);
      break;
    default:
      throw new TypeError('Неизвестный шаблон виджета');
  }
  return value;
}

function decimalFraction(value) {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return {
    numerator: BigInt(whole + fraction),
    denominator: 10n ** BigInt(fraction.length - Number(exponent)),
  };
}

function principalInKopecks(priceRub, downRub) {
  const price = decimalFraction(priceRub);
  const down = decimalFraction(downRub);
  const denominator = price.denominator * down.denominator;
  const difference = price.numerator * down.denominator - down.numerator * price.denominator;
  return Number((100n * difference + denominator / 2n) / denominator);
}

export function calculateMortgage(inputs) {
  mortgageInputs(inputs);
  const principal = principalInKopecks(inputs.priceRub, inputs.downRub);
  const months = inputs.years * 12;
  const rate = inputs.annualPct / 1200;
  const annuity = rate ? principal * rate / -Math.expm1(-months * Math.log1p(rate)) : principal / months;
  const payment = principal ? Math.max(1, Math.round(annuity)) : 0;
  // Use the decimal rate to round exact half-kopeck interest upward.
  const annualRate = decimalFraction(inputs.annualPct);
  const rateDenominator = 1200n * annualRate.denominator;
  const halfDenominator = rateDenominator / 2n;
  const balances = [principal / 100];
  let balance = principal;
  let interest = 0;
  let lastPayment = 0;
  for (let month = 1; month <= months; month++) {
    const monthlyInterest = Number((BigInt(balance) * annualRate.numerator + halfDenominator) / rateDenominator);
    const due = balance + monthlyInterest;
    const paid = month === months ? due : Math.min(payment, due);
    interest += monthlyInterest;
    if (paid > 0) lastPayment = paid;
    balance = due - paid;
    balances.push(balance / 100);
  }
  return { principal: principal / 100, monthly: payment / 100, interest: interest / 100, lastPayment: lastPayment / 100, balances };
}

function compute(expression, values) {
  if (typeof expression === 'number') return expression;
  if (typeof expression === 'string') return values[expression];
  const [op, left, right] = expression;
  const a = compute(left, values);
  const b = compute(right, values);
  if (!bounded(a, -maxResult, maxResult) || !bounded(b, -maxResult, maxResult)) return NaN;
  return operators[op](a, b);
}

export function evaluateCalculator(widget, values) {
  validateWidget(widget);
  check(widget.template === 'calculator', 'Ожидался шаблон калькулятора');
  return calculatorResult(widget, values);
}

function calculatorResult(widget, values) {
  if (!record(values) || !widget.inputs.every(input => Object.hasOwn(values, input.id)
    && bounded(values[input.id], input.min, input.max))) return null;
  const result = compute(widget.result.expression, values);
  return bounded(result, -maxResult, maxResult) ? result : null;
}

const styles = `
.wg {
  --w-bg: var(--dsw-alias-bg-layer-1, #fff);
  --w-ink: var(--dsw-alias-label-primary, #202536);
  --w-muted: var(--dsw-alias-label-secondary, #4f5b70);
  --w-border: var(--dsw-alias-border-l2, #dce2ed);
  --w-soft: #f3f6fb;
  --w-accent: #3055a8;
  --w-on-accent: #fff;
  --w-accent-soft: #edf2ff;
  --w-outline: #74839b;
  box-sizing: border-box;
  display: grid;
  gap: 16px;
  min-width: 0;
  width: 100%;
  container-type: inline-size;
  padding: clamp(12px, 3%, 20px);
  border: 1px solid var(--w-border);
  border-radius: var(--dsw-radius-lg, 14px);
  background: var(--w-bg);
  color: var(--w-ink);
  color-scheme: light;
  font: inherit;
  font-size: .875em;
  line-height: 1.4;
  text-align: start;
  overflow-wrap: anywhere;
}
.wg[data-dark] {
  --w-bg: var(--dsw-alias-bg-layer-1, #23252b);
  --w-ink: var(--dsw-alias-label-primary, #f8f8fc);
  --w-muted: var(--dsw-alias-label-secondary, #bbc4d7);
  --w-border: var(--dsw-alias-border-l2, #464e5f);
  --w-soft: #2b303c;
  --w-accent: #b6c8fe;
  --w-on-accent: #131d37;
  --w-accent-soft: #303e61;
  --w-outline: #8798b9;
  color-scheme: dark;
}
.wg *, .wg *::before, .wg *::after { box-sizing: border-box; }
.wg :where(h3, p, dl, dd, ul, figure) { margin: 0; }
.wg [hidden] { display: none; }
.wg h3 { font-size: 1.18em; line-height: 1.25; font-weight: 650; color: var(--w-ink); }
.wg small, .wg .muted { font-size: .9em; color: var(--w-muted); }
.wg .heading { display: grid; gap: 6px; }
.wg .metrics, .wg .controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  gap: 9px;
  min-width: 0;
}
.wg .metric { padding: 11px 13px; border-radius: 9px; background: var(--w-soft); }
.wg .metric.primary { background: var(--w-accent-soft); }
.wg .metric dt { font-size: .88em; color: var(--w-muted); }
.wg .metric dd {
  margin-top: 2px;
  color: var(--w-ink);
  font-size: clamp(1.13em, 6cqi, 1.55em);
  font-weight: 700;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.wg .primary dd { color: var(--w-accent); }
.wg .control { display: grid; gap: 5px; padding: 9px 10px 6px; border: 1px solid var(--w-border); border-radius: 8px; min-width: 0; }
.wg .control label { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 8em); align-items: center; gap: 5px; }
.wg .control label > span:first-child { font-weight: 550; }
.wg .numeric { display: flex; align-items: center; justify-content: end; gap: 4px; min-width: 0; }
.wg .numeric small { flex: 0 0 auto; max-width: 45%; }
.wg input, .wg button { font: inherit; color: var(--w-ink); accent-color: var(--w-accent); }
.wg input[type=number] {
  width: 100%;
  min-width: 0;
  padding: 4px;
  border-radius: 5px;
  border: 1px solid var(--w-outline);
  background: var(--w-bg);
  text-align: end;
  font-variant-numeric: tabular-nums;
  appearance: textfield;
  -moz-appearance: textfield;
}
.wg input[type=number]::-webkit-inner-spin-button { appearance: none; }
.wg input[type=range] { width: 100%; min-width: 0; height: 24px; margin: 0; cursor: pointer; }
.wg input:disabled { cursor: default; }
.wg :is(button,input):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
.wg button {
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid var(--w-outline);
  border-radius: 7px;
  background: var(--w-bg);
  font-weight: 550;
  cursor: pointer;
  line-height: 1.2;
}
.wg button:hover:not(:disabled) { background: var(--w-soft); }
.wg button:disabled { cursor: default; opacity: .63; }
.wg button.action { color: var(--w-accent); }
.wg .actions, .wg .axis, .wg .summary { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 7px; }
.wg .actions > div { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.wg .plot {
  display: flex;
  align-items: end;
  gap: 1px;
  height: 58px;
  margin-top: 8px;
  padding: 4px 0 0;
  border-bottom: 1px solid var(--w-outline);
  background: linear-gradient(transparent 49%, var(--w-border) 50%, transparent 52%);
}
.wg .plot i { flex: 1; height: var(--w-progress); background: var(--w-accent); opacity: .58; border-radius: 2px 2px 0 0; }
.wg .axis { align-items: start; padding-top: 3px; }
.wg .status { color: var(--w-accent); font-weight: 550; }
.wg .status:empty { position: absolute; }
.wg .screen {
  width: min(80%, 24rem);
  justify-self: center;
  border-top: 3px solid var(--w-outline);
  border-radius: 50%;
  padding-top: 3px;
  text-align: center;
  letter-spacing: .12em;
}
.wg .hall { display: grid; gap: 4px; max-width: 30rem; width: 100%; justify-self: center; }
.wg .seat-row {
  display: grid;
  grid-template-columns: 1.15em repeat(var(--w-left), minmax(0, 1fr)) .35em repeat(var(--w-right), minmax(0, 1fr));
  gap: clamp(2px, 1cqi, 5px);
  align-items: center;
  text-align: center;
}
.wg button.seat { min-height: 30px; padding: 0; border-radius: 6px 6px 4px 4px; font-size: .89em; }
.wg button.seat:disabled { border-color: transparent; background: var(--w-soft); color: var(--w-muted); opacity: 1; }
.wg button.seat[aria-pressed=true] { border-color: var(--w-accent); background: var(--w-accent); color: var(--w-on-accent); }
.wg .legend, .wg .criteria { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.wg .legend { justify-content: center; }
.wg .criteria label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.wg .criteria input { margin: 0; width: 15px; height: 15px; flex: none; }
.wg .ranks { display: grid; gap: 7px; padding: 0; list-style: none; }
.wg .rank { display: grid; gap: 5px; padding: 9px 11px; border-radius: 8px; background: var(--w-soft); }
.wg .rank strong { color: var(--w-accent); }
.wg .rank-track { height: 4px; border-radius: 2px; background: var(--w-bg); }
.wg .rank-fill { display: block; width: var(--w-progress); height: 100%; border-radius: 2px; background: var(--w-accent); }
@container (max-width: 320px) {
  .wg .controls { grid-template-columns: minmax(0, 1fr); }
}
`;

const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 8 });
const controlNumber = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: 17 });
const scientificControlNumber = new Intl.NumberFormat('ru-RU', { notation: 'scientific', maximumSignificantDigits: 17 });
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const signedRub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', signDisplay: 'exceptZero', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const score = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

function element(parent, tag, className = '', content = '') {
  const node = parent.ownerDocument.createElement(tag);
  if (className) node.className = className;
  if (content !== '') node.textContent = content;
  parent.append(node);
  return node;
}

function button(parent, label, action, className = '') {
  const node = element(parent, 'button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function status(parent) {
  const node = element(parent, 'p', 'status');
  node.setAttribute('role', 'status');
  return node;
}

function heading(panel, title, caption) {
  panel.setAttribute('aria-label', title);
  const row = element(panel, 'header', 'heading');
  element(row, 'h3', '', title);
  if (caption) element(row, 'small', '', caption);
  return row;
}

function metric(container, label, main = false) {
  const card = element(container, 'div', main ? 'metric primary' : 'metric');
  element(card, 'dt', '', label);
  return element(card, 'dd');
}

function formatUnit(value, unit) {
  if (unit === '₽') return rub.format(value);
  return `${number.format(value)}${unit ? ` ${unit}` : ''}`;
}

function formatControlValue(value, unit) {
  const formatter = value !== 0 && Math.abs(value) < 1e-8 ? scientificControlNumber : controlNumber;
  const suffix = unit === '₽' ? '\u00a0₽' : unit ? ` ${unit}` : '';
  return formatter.format(value) + suffix;
}

function numericField(parent, spec, onChange) {
  const control = element(parent, 'div', 'control');
  const label = element(control, 'label');
  element(label, 'span', '', spec.label);
  const group = element(label, 'span', 'numeric');
  const input = element(group, 'input');
  input.type = 'number';
  input.min = spec.min;
  input.step = 'any';
  input.inputMode = spec.integer ? 'numeric' : 'decimal';
  if (spec.unit) {
    const unit = element(group, 'small', '', spec.unit);
    unit.setAttribute('aria-hidden', 'true');
  }
  if (spec.unit) input.setAttribute('aria-label', `${spec.label}, ${spec.unit}`);
  const range = element(control, 'input');
  range.type = 'range';
  range.min = spec.min;
  range.setAttribute('aria-label', spec.label);
  let value;
  let max;

  function writeRange(next) {
    range.step = String(spec.step);
    range.value = String(next);
  }

  function write(next, nextMax = spec.max, rangeMax = nextMax, fromInput = false) {
    value = next;
    max = nextMax;
    input.max = max;
    if (!fromInput) input.value = value;
    range.max = Math.min(max, Math.max(value, rangeMax));
    writeRange(value);
    if (range.valueAsNumber !== value) {
      range.step = 'any';
      range.value = String(value);
    }
    range.disabled = Number(range.max) === spec.min;
    range.setAttribute('aria-valuetext', formatControlValue(range.valueAsNumber, spec.unit));
  }

  input.addEventListener('input', () => {
    const next = input.valueAsNumber;
    if (!bounded(next, spec.min, max) || (spec.integer && !Number.isInteger(next))) return;
    onChange(next, true);
  });
  input.addEventListener('change', () => {
    let next = input.valueAsNumber;
    if (!Number.isFinite(next)) next = value;
    if (spec.integer) next = Math.round(next);
    onChange(Math.min(max, Math.max(spec.min, next)));
  });
  range.addEventListener('input', () => {
    const next = range.valueAsNumber;
    if (range.step !== 'any') {
      onChange(next);
      return;
    }
    // Resume stepped slider movement after displaying a typed value between steps.
    writeRange(next);
    if (next > value && range.valueAsNumber < value) range.stepUp();
    if (next < value && range.valueAsNumber > value) range.stepDown();
    const stepped = range.valueAsNumber;
    onChange(Math.sign(next - value) === Math.sign(stepped - value) ? stepped : value);
  });
  return { write };
}

function guardedReply(parent, ctx, message, feedback) {
  if (typeof ctx.reply !== 'function') return;
  const reply = button(parent, 'Обсудить в чате', async () => {
    reply.disabled = true;
    try {
      const placed = await ctx.reply(message());
      feedback.textContent = placed === false
        ? 'Передать параметры в чат не удалось.'
        : 'Черновик с параметрами готов.';
    } catch {
      feedback.textContent = 'Передать параметры в чат не удалось.';
    } finally {
      reply.disabled = false;
    }
  }, 'action');
  reply.title = 'Передать стоимость, взнос, годовую ставку и срок в поле ввода чата';
}

function renderMortgage(panel, widget, ctx) {
  const values = Object.fromEntries(mortgageKeys.map(key => [key, widget[key]]));
  let baseline = null;
  if (record(ctx.state?.scenario)) {
    try {
      const restored = Object.fromEntries(mortgageKeys.map(key => [key, ctx.state.scenario[key]]));
      baseline = calculateMortgage(restored).monthly;
      Object.assign(values, restored);
    } catch { /* malformed or stale local snapshot */ }
  }
  let requestedDownRub = values.downRub;
  heading(panel, 'Ипотечный калькулятор', 'Аннуитетный платёж без комиссий и страховки');
  const metrics = element(panel, 'dl', 'metrics');
  const payment = metric(metrics, 'Платёж в месяц', true);
  const interest = metric(metrics, 'Проценты за весь срок');
  payment.setAttribute('aria-live', 'polite');
  const controls = element(panel, 'div', 'controls');
  const figure = element(panel, 'figure');
  element(figure, 'figcaption', '', 'Остаток основного долга');
  const plot = element(figure, 'div', 'plot');
  plot.setAttribute('aria-hidden', 'true');
  const bars = Array.from({ length: 37 }, () => element(plot, 'i'));
  const axis = element(figure, 'div', 'axis');
  const principal = element(axis, 'small');
  const end = element(axis, 'small');
  const footer = element(panel, 'div', 'actions');
  const last = element(footer, 'small');
  const actions = element(footer, 'div');
  const delta = status(panel);
  const feedback = status(panel);
  let result;

  function showDelta() {
    delta.hidden = baseline === null;
    if (baseline === null) return;
    const difference = Math.round((result.monthly - baseline) * 100) / 100;
    delta.textContent = difference === 0
      ? `Сценарий для сравнения · ${rub.format(baseline)} в месяц`
      : `${signedRub.format(difference)} в месяц к сценарию с платежом ${rub.format(baseline)}`;
  }

  button(actions, 'Запомнить для сравнения', () => {
    baseline = result.monthly;
    ctx.save?.({ scenario: { ...values } });
    showDelta();
  });
  guardedReply(actions, ctx, () => `Помоги оценить ипотечный сценарий. Стоимость жилья ${values.priceRub} ₽, первоначальный взнос ${values.downRub} ₽, годовая ставка ${values.annualPct}%, срок ${values.years} лет.`, feedback);

  const specs = {
    priceRub: { label: 'Стоимость жилья', unit: '₽', min: 0, max: maxRub, step: 50_000 },
    downRub: { label: 'Первоначальный взнос', unit: '₽', min: 0, max: maxRub, step: 10_000 },
    annualPct: { label: 'Годовая ставка', unit: '%', min: 0, max: 100, step: .1 },
    years: { label: 'Срок', unit: 'лет', min: 1, max: 50, step: 1, integer: true },
  };
  const fields = Object.fromEntries(Object.entries(specs).map(([key, spec]) => [key, numericField(controls, spec, (next, fromInput) => {
    values[key] = next;
    if (key === 'downRub') requestedDownRub = next;
    values.downRub = Math.min(requestedDownRub, values.priceRub);
    if (key === 'priceRub' && !fromInput) requestedDownRub = values.downRub;
    update(key, fromInput);
  })]));
  const sliderPrice = Math.max(15_000_000, widget.priceRub * 2);

  function update(activeKey, fromInput) {
    fields.priceRub.write(values.priceRub, maxRub, sliderPrice, fromInput && activeKey === 'priceRub');
    fields.downRub.write(values.downRub, values.priceRub, values.priceRub, fromInput && activeKey === 'downRub');
    fields.annualPct.write(values.annualPct, 100, 100, fromInput && activeKey === 'annualPct');
    fields.years.write(values.years, 50, 50, fromInput && activeKey === 'years');
    result = calculateMortgage(values);
    payment.textContent = rub.format(result.monthly);
    interest.textContent = rub.format(result.interest);
    principal.textContent = `${rub.format(result.principal)} · начало`;
    end.textContent = `0 ₽ · через ${values.years} г.`;
    last.textContent = `Последний платёж ${rub.format(result.lastPayment)}`;
    for (const [i, bar] of bars.entries()) {
      const month = Math.round(i * (result.balances.length - 1) / (bars.length - 1));
      const fraction = result.principal ? result.balances[month] / result.principal : 0;
      bar.style.setProperty('--w-progress', `${fraction * 100}%`);
    }
    showDelta();
  }

  update();
}

function renderSeats(panel, widget, ctx) {
  const caption = `${widget.session} · ${rub.format(widget.priceRub)} за место`;
  heading(panel, widget.title, caption);
  element(panel, 'small', '', widget.source ? `Демонстрационная схема мест · ${widget.source}` : 'Демонстрационная схема мест');
  const screen = element(panel, 'small', 'screen', 'ЭКРАН');
  screen.setAttribute('aria-hidden', 'true');
  const hall = element(panel, 'div', 'hall');
  hall.setAttribute('role', 'group');
  hall.setAttribute('aria-label', 'Места в зале');
  const width = widget.rows[0].length;
  const aisle = Math.floor(width / 2);
  hall.style.setProperty('--w-left', aisle);
  hall.style.setProperty('--w-right', width - aisle);
  const free = new Map();
  const selected = new Set();
  let selectionRevision = 0;
  for (const [rowIndex, seats] of widget.rows.entries()) {
    const row = element(hall, 'div', 'seat-row');
    const rowLabel = element(row, 'small', '', rowIndex + 1);
    rowLabel.setAttribute('aria-hidden', 'true');
    for (const [seatIndex, seat] of [...seats].entries()) {
      if (seatIndex === aisle) element(row, 'span');
      const key = rowIndex * width + seatIndex;
      const label = `Ряд ${rowIndex + 1}, место ${seatIndex + 1}`;
      const node = button(row, String(seatIndex + 1), () => {
        if (selected.has(key)) {
          selected.delete(key);
        } else if (selected.size < widget.limit) {
          selected.add(key);
        } else {
          selectionRevision++;
          feedback.textContent = `За один раз можно выбрать до ${widget.limit} мест.`;
          return;
        }
        selectionChanged();
      }, 'seat');
      node.title = label;
      if (seat === 'x') {
        node.textContent = '×';
        node.disabled = true;
        node.setAttribute('aria-label', `${label}, занято`);
      } else {
        node.setAttribute('aria-label', label);
        free.set(key, { node, label, number: seatIndex + 1 });
      }
    }
  }
  const saved = Array.isArray(ctx.state?.selected) ? ctx.state.selected.slice(0, widget.limit) : [];
  for (const key of saved) {
    if (free.has(key)) selected.add(key);
  }
  let hasSaved = selected.size > 0;
  let saving = false;
  const legend = element(panel, 'div', 'legend');
  for (const label of ['Номер — свободно', '× — занято', '✓ — выбрано']) element(legend, 'small', '', label);
  const footer = element(panel, 'div', 'actions');
  const summary = element(footer, 'div');
  summary.setAttribute('aria-live', 'polite');
  const actions = element(footer, 'div');
  const feedback = status(panel);
  const reset = button(actions, 'Очистить', () => {
    selected.clear();
    selectionChanged();
  });
  const save = typeof ctx.save === 'function' ? button(actions, 'Запомнить выбор', async () => {
    if (saving) return;
    const selection = [...selected];
    const revision = selectionRevision;
    saving = true;
    feedback.textContent = '';
    update();
    let saved = false;
    try {
      saved = await ctx.save({ selected: selection }) !== false;
    } catch { /* show persistence failure below */ }
    if (saved) hasSaved = selection.length > 0;
    if (revision === selectionRevision) {
      if (!saved) feedback.textContent = 'Сохранить выбор не удалось.';
      else feedback.textContent = hasSaved ? 'Выбор запомнен для этой схемы.' : 'Сохранённый выбор очищен.';
    }
    saving = false;
    update();
  }, 'action') : null;

  function selectionChanged() {
    selectionRevision++;
    feedback.textContent = '';
    update();
  }

  function update() {
    for (const [key, { node, number: seatNumber }] of free) {
      const picked = selected.has(key);
      node.setAttribute('aria-pressed', String(picked));
      node.textContent = picked ? '✓' : seatNumber;
    }
    const labels = [...selected].sort((a, b) => a - b).map(key => free.get(key).label);
    summary.textContent = selected.size
      ? `${labels.join(' · ')} · ${rub.format(selected.size * widget.priceRub)}`
      : free.size ? `Выберите места · до ${widget.limit}` : 'Свободных мест на схеме нет';
    reset.disabled = selected.size === 0;
    if (save) save.disabled = saving || (selected.size === 0 && !hasSaved);
  }

  update();
}

function renderCalculator(panel, widget, ctx) {
  heading(panel, widget.title, widget.source);
  const metrics = element(panel, 'dl', 'metrics');
  const result = metric(metrics, widget.result.label, true);
  result.setAttribute('aria-live', 'polite');
  const controls = element(panel, 'div', 'controls');
  const values = Object.fromEntries(widget.inputs.map(input => [input.id, input.value]));
  for (const spec of widget.inputs) {
    const control = numericField(controls, spec, (next, fromInput) => {
      values[spec.id] = next;
      control.write(next, spec.max, spec.max, fromInput);
      update();
    });
    const saved = ctx.state?.inputs?.[spec.id];
    if (bounded(saved, spec.min, spec.max)) values[spec.id] = saved;
    control.write(values[spec.id]);
  }

  if (ctx.save) button(element(panel, 'div', 'actions'), 'Сохранить параметры', () => ctx.save({inputs:{...values}}), 'action');
  function update() {
    const next = calculatorResult(widget, values);
    result.textContent = next === null ? 'При этих значениях расчёт недоступен' : formatUnit(next, widget.result.unit);
  }

  update();
}

function renderCompare(panel, widget, ctx) {
  heading(panel, widget.title, widget.source);
  const criteria = element(panel, 'div', 'criteria');
  criteria.setAttribute('role', 'group');
  criteria.setAttribute('aria-label', 'Критерии для расчёта средней оценки');
  const active = new Set(widget.criteria.map(criterion => criterion.id));
  if (Array.isArray(ctx.state?.criteria)) {
    for (const id of active) if (!ctx.state.criteria.includes(id)) active.delete(id);
  }
  for (const item of widget.criteria) {
    const label = element(criteria, 'label');
    const input = element(label, 'input');
    input.type = 'checkbox';
    input.checked = active.has(item.id);
    input.addEventListener('change', () => {
      if (input.checked) active.add(item.id);
      else active.delete(item.id);
      update();
    });
    element(label, 'span', '', item.label);
  }
  const feedback = status(panel);
  const ranking = element(panel, 'ul', 'ranks');
  ranking.setAttribute('aria-label', 'Варианты по средней оценке');
  if (ctx.save) button(element(panel, 'div', 'actions'), 'Сохранить критерии', () => ctx.save({criteria:[...active]}), 'action');

  function update() {
    const selected = widget.criteria.filter(criterion => active.has(criterion.id));
    const entries = widget.options.map(option => ({
      ...option,
      total: selected.reduce((sum, criterion) => sum + option.scores[criterion.id], 0),
    })).sort((a, b) => b.total - a.total);
    feedback.textContent = selected.length ? 'Средняя оценка по выбранным критериям' : 'Выберите критерий для сравнения';
    ranking.replaceChildren();
    for (const option of entries) {
      const row = element(ranking, 'li', 'rank');
      const header = element(row, 'div', 'summary');
      element(header, 'b', '', option.label);
      if (!selected.length) continue;
      const average = option.total / selected.length;
      element(header, 'strong', '', `${score.format(average)} / 5`);
      const track = element(row, 'div', 'rank-track');
      track.setAttribute('aria-hidden', 'true');
      element(track, 'span', 'rank-fill').style.setProperty('--w-progress', `${average * 20}%`);
      element(row, 'small', '', selected.map(criterion => `${criterion.label} ${score.format(option.scores[criterion.id])}`).join(' · '));
    }
  }

  update();
}

const renderers = Object.freeze({
  mortgage: renderMortgage,
  seats: renderSeats,
  calculator: renderCalculator,
  compare: renderCompare,
});

export function mountWidget(root, value, ctx = {}) {
  validateWidget(value);
  const container = root.ownerDocument.createDocumentFragment();
  element(container, 'style', '', styles);
  const panel = element(container, 'section', 'wg');
  if (ctx.dark) panel.setAttribute('data-dark', '');
  renderers[value.template](panel, value, ctx);
  const nodes = [...container.childNodes];
  root.append(container);
  return () => nodes.forEach(node => node.remove());
}
