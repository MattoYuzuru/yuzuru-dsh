// Editorial "visual answer" language for DSH. It is a deliberately small,
// JSON-only subset of the kind of native component composition ChatGPT uses
// in Intelligent UI: titles, cards, grids, process lists, metrics, bars,
// tables, small local interactions and hand-authored SVG illustrations.
// All text goes through textContent; SVG is parsed, allow-listed, serialized
// and shown inside an image, never injected as live markup.

const TONES = new Set(['plain', 'blue', 'purple', 'green', 'amber', 'rose', 'slate']);
const VOTE_TONES = ['blue', 'purple', 'green', 'amber', 'rose', 'slate', 'blue', 'purple'];
const ICONS = new Set(['target', 'loop', 'users', 'flag', 'bulb', 'check', 'clock', 'chart', 'shield', 'layers', 'spark', 'arrow']);
const MAX_BLOCKS = 180;
const MAX_DEPTH = 6;
const MAX_SVG_CHARS = 30000;
const SVG_NS = 'http://www.w3.org/2000/svg';
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath',
  'title', 'desc',
]);
const SVG_ATTRS = new Set([
  'xmlns', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy',
  'r', 'rx', 'ry', 'd', 'points', 'fill', 'fill-opacity', 'fill-rule', 'stroke',
  'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
  'stroke-dashoffset', 'opacity', 'transform', 'text-anchor', 'dominant-baseline', 'font-size',
  'font-weight', 'font-family', 'font-style', 'letter-spacing', 'dx', 'dy', 'id', 'role',
  'aria-label', 'clip-path', 'clip-rule', 'offset', 'stop-color', 'stop-opacity',
  'gradientUnits', 'gradientTransform', 'clipPathUnits', 'shape-rendering', 'vector-effect',
  'paint-order',
]);

const check = (condition, message) => {
  if (!condition) throw new TypeError(message);
};
const record = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).every(key => typeof key === 'string' && !UNSAFE_KEYS.has(key)
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
};

function text(value, max, label, { empty = false } = {}) {
  check(typeof value === 'string' && value.length <= max && !UNSAFE.test(value)
    && (empty || value.trim().length > 0), `${label}: строка до ${max} знаков.`);
  return value;
}

function optionalText(value, max, label, options) {
  if (value === undefined) return undefined;
  return text(value, max, label, options);
}

function scalar(value, max, label) {
  if (typeof value === 'number') {
    check(Number.isFinite(value) && Math.abs(value) <= 1e15, `${label}: недопустимое число.`);
    return String(value);
  }
  return text(value, max, label);
}

function tone(value, fallback = 'plain') {
  if (value === undefined) return fallback;
  check(typeof value === 'string' && TONES.has(value), 'Неизвестный тон визуализации.');
  return value;
}

function icon(value) {
  if (value === undefined) return undefined;
  check(typeof value === 'string' && ICONS.has(value), 'Неизвестный значок визуализации.');
  return value;
}

function list(value, min, max, label) {
  check(Array.isArray(value) && value.length >= min && value.length <= max,
    `${label}: нужно от ${min} до ${max} элементов.`);
  return value;
}

function nonNegative(value, max, label) {
  check(typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max,
    `${label}: нужно неотрицательное число.`);
  return value;
}

function scanSvgTokens(source) {
  const tokens = []
  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    check(!/^(?:<!|<\?)/.test(source.slice(lt, lt + 2)), 'В SVG нельзя использовать DOCTYPE, сущности и инструкции.')
    let pos = lt + 1
    let closing = false
    if (source[pos] === '/') {
      closing = true
      pos++
    }
    while (pos < source.length && /\s/.test(source[pos])) pos++
    const tagMatch = /^[A-Za-z][A-Za-z0-9:-]*/.exec(source.slice(pos))
    check(Boolean(tagMatch), 'В SVG обнаружен некорректный тег.')
    const tag = tagMatch[0]
    pos += tag.length
    const attrs = []
    let selfClosing = false
    let quote = null
    while (pos < source.length) {
      while (!quote && pos < source.length && /\s/.test(source[pos])) pos++
      check(pos < source.length, 'В SVG обнаружен незакрытый тег.')
      const ch = source[pos]
      if (!quote && ch === '>') {
        pos++
        break
      }
      if (!quote && ch === '/' && source[pos + 1] === '>') {
        selfClosing = true
        pos += 2
        break
      }
      if (!quote && ch === '<') {
        check(false, 'В SVG обнаружен некорректный символ < внутри тега.')
      }
      check(!closing, 'В закрывающем теге SVG не должно быть атрибутов.')
      const nameMatch = /^[A-Za-z_:][A-Za-z0-9_:.-]*/.exec(source.slice(pos))
      check(Boolean(nameMatch), 'В SVG обнаружен недопустимый атрибут.')
      const attrName = nameMatch[0]
      pos += attrName.length
      while (pos < source.length && /\s/.test(source[pos])) pos++
      check(source[pos] === '=', 'Заключайте значения атрибутов SVG в кавычки.')
      pos++
      while (pos < source.length && /\s/.test(source[pos])) pos++
      const q = source[pos]
      check(q === '"' || q === "'", 'Заключайте значения атрибутов SVG в кавычки.')
      quote = q
      pos++
      const valStart = pos
      while (pos < source.length && source[pos] !== quote) pos++
      check(pos < source.length, 'В SVG обнаружено незакрытое значение атрибута.')
      const attrVal = source.slice(valStart, pos)
      pos++
      quote = null
      attrs.push({ name: attrName, value: attrVal, quote: q })
    }
    tokens.push({ tag, closing, selfClosing, attrs, start: lt, end: pos })
    i = pos
  }
  return tokens
}

function validateSvgAttr(name, value, isRoot) {
  check(!/^on[a-z]+$/i.test(name), 'В SVG нельзя использовать обработчики событий.')
  check(SVG_ATTRS.has(name), `Атрибут SVG ${name} недоступен.`)
  check(value.length <= 600 && !UNSAFE.test(value), `Недопустимое значение SVG ${name}.`)
  if (name === 'xmlns') {
    check(value === SVG_NS, 'У SVG должен быть стандартный xmlns.')
  } else {
    check(!/[\\]/.test(value) && !value.includes('//'), `CSS-экранирование и протокол-относительные ссылки в SVG ${name} недоступны.`)
    check(!/(?:javascript|vbscript|file|data|https?):/i.test(value), `Внешние ссылки в SVG ${name} недоступны.`)
    for (const url of value.matchAll(/url\(([^)]*)\)/gi)) {
      check(/^\s*['"]?#[A-Za-z_][\w-]*['"]?\s*$/.test(url[1]), 'В SVG допустимы только внутренние ссылки url(#id).')
    }
  }
  if (isRoot && name === 'viewBox') {
    const box = value.trim().split(/[,\s]+/).map(Number)
    check(box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0
      && box[2] <= 4000 && box[3] <= 4000, 'SVG: нужен viewBox с положительной шириной и высотой до 4000.')
  }
  if (isRoot && (name === 'width' || name === 'height')) {
    const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value.trim())
    const number = match ? Number(match[1]) : NaN
    check(Number.isFinite(number) && number > 0 && number <= 4000, `SVG: недопустимый ${name}.`)
  }
}

export function sanitizeSvgAttributes(input) {
  if (typeof input !== 'string') return null
  const source = input.trim()
  if (source.length < 20 || source.length > MAX_SVG_CHARS) return null
  let tokens
  try {
    tokens = scanSvgTokens(source)
  } catch {
    return null
  }
  let out = ''
  let last = 0
  let changed = false
  let openingIndex = 0
  for (const token of tokens) {
    out += source.slice(last, token.start)
    if (!SVG_TAGS.has(token.tag)) return null
    if (token.closing) {
      out += `</${token.tag}>`
    } else {
      openingIndex++
      const isRoot = openingIndex === 1 && token.tag === 'svg'
      const kept = []
      for (const attr of token.attrs) {
        try {
          validateSvgAttr(attr.name, attr.value, isRoot)
          kept.push(`${attr.name}=${attr.quote}${attr.value}${attr.quote}`)
        } catch {
          changed = true
        }
      }
      const attrStr = kept.length ? ` ${kept.join(' ')}` : ''
      out += `<${token.tag}${attrStr}${token.selfClosing ? '/>' : '>'}`
    }
    last = token.end
  }
  out += source.slice(last)
  try {
    validateSvgSource(out)
    return { svg: out, changed }
  } catch {
    return null
  }
}

function validateSvgSource(input) {
  check(typeof input === 'string', 'SVG должен быть строкой.');
  const source = input.trim();
  check(source.length >= 20 && source.length <= MAX_SVG_CHARS,
    `SVG должен быть короче ${MAX_SVG_CHARS} знаков.`);
  check(/^<svg(?:\s|>)/i.test(source), 'SVG должен начинаться с тега <svg>.');
  check(!/<!|<\?/i.test(source), 'В SVG нельзя использовать DOCTYPE, сущности и инструкции.');
  const tokens = scanSvgTokens(source);
  const opening = tokens.filter(token => !token.closing);
  check(opening.length >= 2 && opening.length <= 320, 'SVG: не более 320 элементов.');
  let root = false;
  let seesViewBox = false;
  let width = false;
  let height = false;
  let openingIndex = 0;
  for (const token of tokens) {
    check(SVG_TAGS.has(token.tag), `Элемент SVG <${token.tag}> недоступен.`);
    if (token.closing) continue;
    openingIndex++;
    const isRoot = openingIndex === 1 && token.tag === 'svg';
    if (isRoot) root = true;
    for (const { name, value } of token.attrs) {
      validateSvgAttr(name, value, isRoot);
      if (isRoot && name === 'viewBox') seesViewBox = true;
      if (isRoot && name === 'width') width = true;
      if (isRoot && name === 'height') height = true;
    }
  }
  check(root, 'В SVG нужен корневой тег <svg>.');
  check(seesViewBox || (width && height), 'Укажите у SVG атрибут viewBox.');
  return source;
}

function validateBlocks(value, depth, budget, min = 0, max = 64) {
  list(value, min, max, 'Блоки');
  for (const block of value) validateBlock(block, depth, budget);
  return value;
}

export function validateBlock(block, depth = 0, budget = { count: 0 }) {
  check(record(block) && typeof block.type === 'string', 'Блок визуализации должен содержать type.');
  check(depth <= MAX_DEPTH, 'Слишком глубокая вложенность блоков.');
  check(++budget.count <= MAX_BLOCKS, 'Слишком много блоков визуализации.');
  const type = block.type;
  switch (type) {
    case 'heading':
      text(block.text, 240, 'Заголовок');
      if (block.level !== undefined) check(block.level === 2 || block.level === 3, 'Уровень заголовка: 2 или 3.');
      break;
    case 'text':
      text(block.text, 4000, 'Текст');
      break;
    case 'note':
      text(block.text, 2000, 'Примечание');
      break;
    case 'divider':
      break;
    case 'card': {
      const hasChildren = block.children !== undefined;
      const hasText = block.text !== undefined;
      const hasTitle = block.title !== undefined;
      check(hasChildren || hasText || hasTitle, 'Карточка должна содержать title, text или children.');
      optionalText(block.title, 240, 'Заголовок карточки');
      optionalText(block.text, 4000, 'Текст карточки');
      tone(block.tone);
      icon(block.icon);
      if (hasChildren) validateBlocks(block.children, depth + 1, budget, 1, 12);
      break;
    }
    case 'callout':
      text(block.text, 2000, 'Текст выноски');
      optionalText(block.title, 200, 'Заголовок выноски');
      tone(block.tone, 'amber');
      icon(block.icon);
      break;
    case 'grid':
      check(block.columns === undefined || (Number.isInteger(block.columns) && block.columns >= 2 && block.columns <= 4),
        'Число колонок: от 2 до 4.');
      validateBlocks(block.children, depth + 1, budget, 2, 12);
      break;
    case 'metrics': {
      list(block.items, 1, 6, 'Показатели');
      if (block.columns !== undefined) {
        check(Number.isInteger(block.columns) && block.columns >= 1 && block.columns <= 4, 'Число колонок показателей: от 1 до 4.');
      }
      for (const item of block.items) {
        check(record(item), 'Показатель должен быть объектом.');
        scalar(item.value, 40, 'Значение показателя');
        text(item.label, 120, 'Подпись показателя');
        optionalText(item.unit, 24, 'Единица показателя');
        optionalText(item.caption, 180, 'Пояснение показателя');
        tone(item.tone);
      }
      break;
    }
    case 'process':
      list(block.items, 2, 12, 'Шаги процесса');
      if (block.numbered !== undefined) check(typeof block.numbered === 'boolean', 'numbered должен быть true или false.');
      for (const item of block.items) {
        check(record(item), 'Шаг процесса должен быть объектом.');
        text(item.title, 200, 'Название шага');
        optionalText(item.text, 1000, 'Текст шага');
        optionalText(item.label, 80, 'Надпись шага');
        optionalText(item.caption, 80, 'Надпись шага');
        tone(item.tone, 'slate');
        icon(item.icon);
      }
      break;
    case 'bars': {
      list(block.items, 1, 12, 'Столбцы');
      optionalText(block.title, 200, 'Заголовок диаграммы');
      optionalText(block.caption, 300, 'Подпись диаграммы');
      let top = 0;
      for (const item of block.items) {
        check(record(item), 'Столбец должен быть объектом.');
        text(item.label, 160, 'Подпись столбца');
        nonNegative(item.value, 1e15, 'Значение столбца');
        top = Math.max(top, item.value);
        optionalText(item.display, 80, 'Отображение значения');
        tone(item.tone, 'blue');
      }
      check(top > 0, 'Для диаграммы нужно хотя бы одно значение больше нуля.');
      if (block.max !== undefined) {
        check(typeof block.max === 'number' && Number.isFinite(block.max) && block.max >= top,
          'Максимум диаграммы должен быть не меньше значений.');
      }
      break;
    }
    case 'segments': {
      list(block.items, 2, 10, 'Сегменты');
      optionalText(block.title, 200, 'Заголовок диаграммы');
      optionalText(block.caption, 300, 'Подпись диаграммы');
      let sum = 0;
      for (const item of block.items) {
        check(record(item), 'Сегмент должен быть объектом.');
        text(item.label, 160, 'Подпись сегмента');
        nonNegative(item.value, 1e15, 'Значение сегмента');
        sum += item.value;
        optionalText(item.display, 80, 'Отображение значения');
        tone(item.tone, 'blue');
      }
      check(sum > 0, 'Для диаграммы нужны значения больше нуля.');
      if (block.total !== undefined) {
        check(typeof block.total === 'number' && Number.isFinite(block.total) && block.total >= sum,
          'Целое должно быть не меньше суммы сегментов.');
      }
      break;
    }
    case 'table': {
      list(block.columns, 1, 6, 'Колонки таблицы');
      for (const column of block.columns) text(column, 120, 'Название колонки');
      list(block.rows, 1, 40, 'Строки таблицы');
      for (const row of block.rows) {
        check(Array.isArray(row) && row.length === block.columns.length, 'В каждой строке таблицы должно быть по одной ячейке на колонку.');
        for (const cell of row) scalar(cell, 240, 'Ячейка таблицы');
      }
      optionalText(block.caption, 300, 'Подпись таблицы');
      break;
    }
    case 'quote':
      text(block.text, 1500, 'Цитата');
      optionalText(block.by, 120, 'Автор цитаты');
      tone(block.tone, 'blue');
      break;
    case 'checklist': {
      optionalText(block.title, 200, 'Заголовок чек-листа');
      list(block.items, 1, 16, 'Пункты чек-листа');
      for (const item of block.items) {
        if (typeof item === 'string') text(item, 600, 'Пункт чек-листа');
        else {
          check(record(item), 'Пункт чек-листа должен быть строкой или объектом.');
          text(item.text, 600, 'Пункт чек-листа');
          if (item.done !== undefined) check(typeof item.done === 'boolean', 'done должен быть true или false.');
        }
      }
      break;
    }
    case 'vote': {
      optionalText(block.title, 200, 'Заголовок голосования');
      optionalText(block.caption, 300, 'Подпись голосования');
      if (block.maxVotes !== undefined) {
        check(Number.isInteger(block.maxVotes) && block.maxVotes >= 1 && block.maxVotes <= 10, 'Число голосов: от 1 до 10.');
      }
      list(block.options, 2, 8, 'Варианты голосования');
      for (const option of block.options) {
        check(record(option), 'Вариант голосования должен быть объектом.');
        text(option.label, 160, 'Название варианта');
        if (option.votes !== undefined) {
          check(Number.isInteger(option.votes) && option.votes >= 0 && option.votes <= 100000,
            'Начальные голоса должны быть целым неотрицательным числом.');
        }
        tone(option.tone, 'blue');
      }
      break;
    }
    case 'svg':
      text(block.label, 240, 'Подпись SVG');
      validateSvgSource(block.svg);
      optionalText(block.caption, 300, 'Подпись к иллюстрации');
      break;
    default:
      throw new TypeError(`Неизвестный тип блока визуализации: ${type}.`);
  }
}

export function validateVisual(value) {
  check(record(value) && value.v === 1, 'Визуализация должна быть объектом с v: 1.');
  if (value.title !== undefined) text(value.title, 180, 'Заголовок');
  if (value.subtitle !== undefined) text(value.subtitle, 600, 'Подзаголовок');
  if (value.footer !== undefined) text(value.footer, 600, 'Нижняя подпись');
  validateBlocks(value.blocks, 0, { count: 0 }, 1, 64);
  return value;
}

export function normalizeVoteState(raw, count, limit = Infinity) {
  if (!Array.isArray(raw) || raw.length !== count) return Array(count).fill(0);
  let remaining = Number.isInteger(limit) && limit >= 0 ? limit : Infinity;
  return raw.map(value => {
    if (!Number.isInteger(value) || value < 0) return 0;
    const accepted = Math.min(value, remaining);
    remaining -= accepted;
    return accepted;
  });
}

export function voteTotals(block, userVotes) {
  return block.options.map((option, index) => (Number.isInteger(option.votes) ? option.votes : 0)
    + (Number.isInteger(userVotes[index]) ? userVotes[index] : 0));
}

export function voteRemaining(maxVotes, userVotes) {
  return Math.max(0, maxVotes - userVotes.reduce((sum, value) => sum + (Number.isInteger(value) ? value : 0), 0));
}

export function voteLeader(totals) {
  return voteLeaders(totals)[0] ?? -1;
}

export function voteLeaders(totals) {
  const top = Math.max(0, ...totals);
  if (!(top > 0)) return [];
  return totals.flatMap((value, index) => value === top ? [index] : []);
}

export function normalizeChecklistState(raw, items) {
  const defaults = items.map(item => typeof item === 'object' && item !== null ? Boolean(item.done) : false);
  if (!Array.isArray(raw) || raw.length !== defaults.length) return defaults;
  return raw.map(value => typeof value === 'boolean' ? value : false);
}

const STYLES = `
.vg, .vg * { box-sizing: border-box; }
.vg {
  --vg-text: #1f2328; --vg-muted: #60666f; --vg-surface: #ffffff; --vg-surface-2: #f5f6f7;
  --vg-border: #e2e3e1; --vg-hair: #ececea; --vg-focus: #2f6fed;
  --vg-font: var(--dsw-font-family, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif);
  --tone-bg: #eef1f5; --tone-accent: #6a788c; --tone-strong: #4a596e; --tone-ink: #1f2328; --tone-fill: #616f82;
  width: 100%; min-width: 0; padding: 6px 2px 2px; color: var(--vg-text);
  font: 14.5px/1.55 var(--vg-font); text-align: left; container-type: inline-size;
}
.vg[data-dark] {
  color-scheme: dark; --vg-text: #f0f2f5; --vg-muted: #a9b0bc; --vg-surface: #191c21;
  --vg-surface-2: #23272e; --vg-border: #343a43; --vg-hair: #2d323b; --vg-focus: #9cbcff;
  --tone-bg: #262c35; --tone-accent: #aab7c9; --tone-strong: #d4dcea; --tone-ink: #eef1f6; --tone-fill: #66778a;
}
.vg [data-tone="blue"] { --tone-bg: #e4edfc; --tone-accent: #6484bc; --tone-strong: #2c5a94; --tone-ink: #172d49; --tone-fill: #4f70a8; }
.vg [data-tone="purple"] { --tone-bg: #efe8fb; --tone-accent: #8067bc; --tone-strong: #61429f; --tone-ink: #2c1e4c; --tone-fill: #6d4dab; }
.vg [data-tone="green"] { --tone-bg: #e2f2ea; --tone-accent: #4a9a80; --tone-strong: #246d57; --tone-ink: #15372c; --tone-fill: #2f7660; }
.vg [data-tone="amber"] { --tone-bg: #faf0d9; --tone-accent: #c28a2f; --tone-strong: #80540f; --tone-ink: #3c2b10; --tone-fill: #966414; }
.vg [data-tone="rose"] { --tone-bg: #fce8e7; --tone-accent: #c97c7a; --tone-strong: #9c4848; --tone-ink: #421d1d; --tone-fill: #aa5452; }
.vg [data-tone="slate"] { --tone-bg: #eef1f5; --tone-accent: #8796a8; --tone-strong: #4d5b6d; --tone-ink: #222a35; --tone-fill: #66778a; }
.vg[data-dark] [data-tone="blue"] { --tone-bg: #1a2a42; --tone-accent: #8eb4f2; --tone-strong: #bfd5ff; --tone-ink: #e9f1ff; --tone-fill: #4d6fa9; }
.vg[data-dark] [data-tone="purple"] { --tone-bg: #2a2140; --tone-accent: #b7a0ea; --tone-strong: #d6c3ff; --tone-ink: #f1ecff; --tone-fill: #6b4ca8; }
.vg[data-dark] [data-tone="green"] { --tone-bg: #173329; --tone-accent: #74c3a8; --tone-strong: #9be0c3; --tone-ink: #e9fff6; --tone-fill: #2f7460; }
.vg[data-dark] [data-tone="amber"] { --tone-bg: #382e19; --tone-accent: #dfb559; --tone-strong: #f1d17c; --tone-ink: #fff7df; --tone-fill: #8e5e18; }
.vg[data-dark] [data-tone="rose"] { --tone-bg: #3b2222; --tone-accent: #df9b9b; --tone-strong: #f5adad; --tone-ink: #fff0f0; --tone-fill: #9b4d4d; }
.vg[data-dark] [data-tone="slate"] { --tone-bg: #252b33; --tone-accent: #9eacbd; --tone-strong: #c4cedd; --tone-ink: #f0f3f8; --tone-fill: #66778a; }
.vg [data-tone="plain"] { --tone-bg: var(--vg-surface-2); --tone-accent: var(--vg-muted); --tone-strong: var(--vg-text); --tone-ink: var(--vg-text); --tone-fill: var(--vg-muted); }
.vg-title { margin: 0 0 5px; font-size: 23px; line-height: 1.22; font-weight: 680; letter-spacing: -.018em; }
.vg-subtitle { margin: 0 0 13px; color: var(--vg-muted); font-size: 14.5px; line-height: 1.52; max-width: 76ch; }
.vg-flow { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.vg-flow[data-nested] { gap: 10px; }
.vg-heading { margin: 8px 0 -4px; font-size: 19px; line-height: 1.25; font-weight: 660; letter-spacing: -.01em; }
.vg-heading[data-level="3"] { margin-top: 4px; font-size: 16px; }
.vg-text { margin: 0; max-width: 78ch; line-height: 1.58; }
.vg strong { font-weight: 650; }
.vg code { padding: 1px 4px; border: 1px solid var(--vg-hair); border-radius: 5px; background: var(--vg-surface-2); font: .88em/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
.vg-note { margin: 0; color: var(--vg-muted); font-size: 12.5px; line-height: 1.5; }
.vg-card { display: flex; flex-direction: column; gap: 11px; min-width: 0; padding: 16px 18px; overflow-wrap: anywhere; border: 1px solid var(--vg-border); border-radius: 16px; background: var(--vg-surface); }
.vg-card[data-tone]:not([data-tone="plain"]) { border-color: transparent; background: var(--tone-bg); color: var(--tone-ink); }
.vg-card-head { display: flex; align-items: flex-start; gap: 11px; }
.vg-card-title { margin: 0; font-size: 16.5px; line-height: 1.3; font-weight: 650; letter-spacing: -.01em; }
.vg-icon { display: inline-grid; place-items: center; flex: 0 0 auto; width: 32px; height: 32px; border-radius: 10px; background: color-mix(in srgb, var(--tone-accent) 15%, transparent); color: var(--tone-accent); }
.vg-icon svg { width: 18px; height: 18px; display: block; }
.vg-callout { display: flex; align-items: flex-start; gap: 12px; padding: 13px 15px; border: 1px solid transparent; border-left: 3px solid var(--tone-accent); border-radius: 13px; background: var(--tone-bg); color: var(--tone-ink); }
.vg-callout .vg-icon { background: color-mix(in srgb, var(--vg-surface) 55%, transparent); }
.vg-callout-title { margin: 0 0 3px; font-size: 14px; line-height: 1.35; font-weight: 650; }
.vg-callout-text { margin: 0; line-height: 1.5; }
.vg-grid { display: grid; grid-template-columns: repeat(var(--vg-cols, 2), minmax(0, 1fr)); gap: 12px; align-items: stretch; }
.vg-grid > * { min-width: 0; }
.vg-metrics { display: grid; grid-template-columns: repeat(var(--vg-cols, 2), minmax(0, 1fr)); gap: 14px 20px; }
.vg-metric { min-width: 0; }
.vg-metric-label { display: block; color: var(--vg-muted); font-size: 12px; line-height: 1.38; }
.vg-metric-value { margin: 4px 0 0; color: var(--tone-strong); font-size: 26px; line-height: 1.14; font-weight: 680; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.vg-metric-unit { margin-left: 4px; color: var(--vg-muted); font-size: .55em; font-weight: 520; letter-spacing: 0; }
.vg-metric-caption { display: block; margin-top: 4px; color: var(--vg-muted); font-size: 12px; line-height: 1.4; }
.vg-process { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
.vg-step { position: relative; display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 12px; align-items: start; }
.vg-step:not(:last-child)::before { content: ""; position: absolute; left: 13px; top: 28px; bottom: -10px; width: 1.5px; background: var(--vg-border); }
.vg-step-marker { position: relative; z-index: 1; display: grid; place-items: center; width: 28px; height: 28px; border: 1.5px solid var(--tone-accent); border-radius: 999px; background: var(--vg-surface); color: var(--tone-strong); font-size: 12px; font-weight: 660; font-variant-numeric: tabular-nums; }
.vg-step[data-with-icon] .vg-step-marker { border-color: transparent; background: var(--tone-bg); }
.vg-step-marker .vg-icon { width: 28px; height: 28px; border-radius: 999px; background: transparent; }
.vg-step-marker .vg-icon svg { width: 15px; height: 15px; }
.vg-step-body { min-width: 0; padding: 10px 13px 11px; border-radius: 11px; background: var(--tone-bg); color: var(--tone-ink); }
.vg-card[data-tone]:not([data-tone="plain"]) .vg-step-body { border: 1px solid color-mix(in srgb, var(--tone-accent) 20%, transparent); background: color-mix(in srgb, var(--vg-surface) 55%, var(--tone-bg)); }
.vg-step-label { display: block; margin-bottom: 2px; color: var(--tone-strong); font-size: 11.5px; font-weight: 600; }
.vg-step-title { margin: 0; font-size: 14px; line-height: 1.4; font-weight: 650; }
.vg-step-text { margin: 4px 0 0; font-size: 13px; line-height: 1.52; opacity: .9; }
.vg-bars { display: flex; flex-direction: column; gap: 11px; }
.vg-bar-label, .vg-bar-value { display: block; }
.vg-bars[data-has-title] { padding-top: 1px; }
.vg-bar-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; font-size: 13px; line-height: 1.38; }
.vg-bar-label { min-width: 0; color: inherit; font-weight: 520; }
.vg-bar-value { flex: 0 0 auto; color: inherit; font-size: 12.5px; font-weight: 620; font-variant-numeric: tabular-nums; white-space: nowrap; }
.vg-bar-track { height: 8px; margin-top: 5px; overflow: hidden; border-radius: 999px; background: var(--vg-surface-2); }
.vg-bar-fill { display: block; height: 100%; border-radius: inherit; background: var(--tone-fill); }
.vg-card[data-tone]:not([data-tone="plain"]) .vg-bar-track { background: color-mix(in srgb, currentColor 12%, transparent); }
.vg-segments-bar { display: flex; gap: 2px; height: 32px; overflow: hidden; border-radius: 9px; background: var(--vg-surface-2); }
.vg-segment { display: grid; place-items: center; min-width: 0; overflow: hidden; background: var(--tone-fill); color: #fff; font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums; white-space: nowrap; }
.vg-segment-legend { display: flex; flex-wrap: wrap; gap: 7px 15px; margin-top: 9px; color: var(--vg-muted); font-size: 12.5px; }
.vg-legend-item { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.vg-legend-dot { width: 8px; height: 8px; flex: 0 0 auto; border-radius: 99px; background: var(--tone-fill); }
.vg-legend-value { color: inherit; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.vg-table-wrap { max-width: 100%; overflow: auto; border: 1px solid var(--vg-border); border-radius: 12px; background: var(--vg-surface); color: var(--vg-text); }
.vg-table { width: 100%; border-collapse: collapse; font-size: 13px; line-height: 1.45; }
.vg-table-caption { padding: 9px 12px; border-bottom: 1px solid var(--vg-hair); color: var(--vg-muted); font-size: 12px; line-height: 1.45; text-align: left; }
.vg-table th, .vg-table td { padding: 9px 12px; text-align: left; vertical-align: top; border-top: 1px solid var(--vg-hair); white-space: normal; }
.vg-table thead th { border-top: 0; background: var(--vg-surface-2); color: var(--vg-muted); font-size: 12px; font-weight: 620; white-space: nowrap; }
.vg-table tbody th { color: inherit; font-weight: 580; }
.vg-quote { margin: 0; padding: 3px 0 3px 15px; border-left: 3px solid var(--tone-accent); }
.vg-quote-text { margin: 0; color: inherit; font-size: 16px; line-height: 1.5; }
.vg-quote-by { display: block; margin-top: 6px; color: var(--vg-muted); font-size: 12px; }
.vg-checklist { display: flex; flex-direction: column; gap: 9px; }
.vg-checklist-title, .vg-vote-title { margin: 0; font-size: 16px; line-height: 1.3; font-weight: 650; }
.vg-check { display: flex; align-items: flex-start; gap: 9px; line-height: 1.45; cursor: pointer; min-width: 0; }
.vg-check input { width: 16px; height: 16px; margin: 2px 0 0; flex: 0 0 auto; accent-color: var(--tone-fill); }
.vg-check span { min-width: 0; overflow-wrap: anywhere; }
.vg-check input:checked + span { color: var(--vg-muted); text-decoration: line-through; text-decoration-thickness: 1px; }
.vg-vote { display: flex; flex-direction: column; gap: 13px; }
.vg-vote-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.vg-vote-remaining { color: var(--vg-muted); font-size: 12.5px; white-space: nowrap; }
.vg-vote-list { display: flex; flex-direction: column; gap: 11px; }
.vg-vote-option { display: flex; flex-direction: column; gap: 7px; padding-top: 10px; border-top: 1px solid var(--vg-hair); }
.vg-vote-option:first-child { padding-top: 0; border-top: 0; }
.vg-vote-option-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.vg-vote-label { min-width: 0; font-weight: 520; }
.vg-vote-dots { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-height: 18px; }
.vg-vote-dot { width: 9px; height: 9px; border-radius: 99px; background: var(--tone-accent); }
.vg-vote-count { margin-left: 4px; color: var(--vg-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.vg-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 29px; padding: 3px 11px; border: 1px solid var(--vg-border); border-radius: 9px; background: var(--vg-surface); color: var(--vg-text); font: inherit; font-size: 12px; font-weight: 600; line-height: 1.2; cursor: pointer; }
.vg-btn:hover { background: var(--vg-surface-2); }
.vg-btn:disabled, .vg-btn[aria-disabled="true"] { opacity: .45; cursor: default; }
.vg-btn:focus-visible, .vg-check input:focus-visible { outline: 2px solid var(--vg-focus); outline-offset: 2px; }
.vg-reset { padding: 2px 0; border: 0; background: transparent; color: var(--vg-muted); font: inherit; font-size: 12px; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
.vg-reset:disabled { opacity: .55; cursor: default; text-decoration: none; }
.vg-reset:focus-visible { outline: 2px solid var(--vg-focus); outline-offset: 2px; }
.vg-vote-result { margin: 0; color: var(--vg-muted); font-size: 12.5px; }
.vg-vote-result strong { color: var(--vg-text); font-weight: 620; }
.vg-vote-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
.vg-figure { margin: 0; display: flex; flex-direction: column; gap: 8px; }
.vg-figure img { display: block; width: auto; max-width: min(100%, 560px); max-height: 520px; height: auto; margin-inline: auto; }
.vg-figure figcaption { color: var(--vg-muted); font-size: 12px; line-height: 1.45; }
.vg-figure-error { margin: 0; padding: 12px 14px; border: 1px dashed var(--vg-border); border-radius: 11px; color: var(--vg-muted); font-size: 12.5px; }
.vg-divider { height: 1px; margin: 3px 0; background: var(--vg-border); }
.vg-footer { margin-top: 16px; padding-top: 10px; border-top: 1px solid var(--vg-hair); color: var(--vg-muted); font-size: 12px; line-height: 1.5; }
.vg-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@container (max-width: 560px) {
  .vg-grid[data-cols="3"], .vg-grid[data-cols="4"], .vg-metrics[data-cols="3"], .vg-metrics[data-cols="4"] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .vg-card { padding: 14px 15px; }
  .vg-title { font-size: 21px; }
}
@container (max-width: 360px) {
  .vg-grid, .vg-metrics { grid-template-columns: 1fr !important; }
  .vg-card { padding: 13px; border-radius: 14px; }
}
`;

const ICON_SHAPES = {
  arrow: [['path', { d: 'M5 12h14M13 6l6 6-6 6' }]],
  check: [['path', { d: 'M5 12l4 4L19 7' }]],
  flag: [['path', { d: 'M5 21V4M5 5h11l-2 4 2 4H5' }]],
  bulb: [['path', { d: 'M9 18h6M10 21h4M8 14a6 6 0 1 1 8 0c-1 1-1 2-1 2H9s0-1-1-2' }]],
  target: [
    ['circle', { cx: 12, cy: 12, r: 9 }], ['circle', { cx: 12, cy: 12, r: 5 }],
    ['circle', { cx: 12, cy: 12, r: 1, fill: 'currentColor', stroke: 'none' }],
  ],
  users: [
    ['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }],
    ['circle', { cx: 9, cy: 7, r: 4 }],
    ['path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75' }],
  ],
  clock: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3 2' }]],
  chart: [['path', { d: 'M4 20V10M10 20V4M16 20v-7M22 20H2' }]],
  shield: [['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }]],
  layers: [['path', { d: 'M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5' }]],
  loop: [['path', { d: 'M17 1l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3' }]],
  spark: [['path', { d: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z' }]],
};

function element(document, tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function appendInline(parent, value, document) {
  const pattern = /`([^`\n]+)`|\*\*(?!\s)([^*\n]*?[^\s*])\*\*|\*(?!\s)([^*\n]*?[^\s*])\*|\n/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > last) parent.append(document.createTextNode(value.slice(last, match.index)));
    if (match[1] !== undefined) {
      const code = document.createElement('code');
      code.textContent = match[1];
      parent.append(code);
    } else if (match[2] !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = match[2];
      parent.append(strong);
    } else if (match[3] !== undefined) {
      const em = document.createElement('em');
      em.textContent = match[3];
      parent.append(em);
    } else {
      parent.append(document.createElement('br'));
    }
    last = match.index + match[0].length;
  }
  if (last < value.length) parent.append(document.createTextNode(value.slice(last)));
}

function makeIcon(document, name) {
  const wrap = element(document, 'span', 'vg-icon');
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const [tag, attributes] of ICON_SHAPES[name] ?? []) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) shape.setAttribute(key, String(value));
    svg.append(shape);
  }
  wrap.append(svg);
  return wrap;
}

function safeSvgValue(value) {
  if (value.length > 600 || UNSAFE.test(value)) return false;
  if (value.includes('\\') || value.includes('//')) return false;
  if (/(?:javascript|vbscript|file|data|https?):/i.test(value)) return false;
  for (const match of value.matchAll(/url\(([^)]*)\)/gi)) {
    if (!/^\s*['"]?#[A-Za-z_][\w-]*['"]?\s*$/.test(match[1])) return false;
  }
  return true;
}

function copySvg(doc, view, source, { dark, label }) {
  const parsed = new view.DOMParser().parseFromString(source, 'image/svg+xml');
  if (parsed.getElementsByTagName('parsererror').length) throw new Error('SVG не удалось разобрать.');
  const sourceRoot = parsed.documentElement;
  if (!sourceRoot || sourceRoot.localName !== 'svg') throw new Error('В блоке svg нужен корневой тег <svg>.');
  const output = doc.createElementNS(SVG_NS, 'svg');
  let count = 0;
  const copy = (from, to, depth) => {
    if (++count > 320 || depth > 64) throw new Error('SVG превышает лимит вложенности или элементов.');
    for (const attribute of [...from.attributes]) {
      if (attribute.name === 'xmlns' || attribute.name.startsWith('xmlns:')) continue;
      if (!SVG_ATTRS.has(attribute.name) || !safeSvgValue(attribute.value)) {
        throw new Error('SVG содержит недопустимый атрибут.');
      }
      to.setAttribute(attribute.name, attribute.value);
    }
    for (const child of [...from.childNodes]) {
      if (child.nodeType === 3) to.append(doc.createTextNode(child.nodeValue ?? ''));
      else if (child.nodeType === 1) {
        if (!SVG_TAGS.has(child.localName)) throw new Error('SVG содержит недопустимый элемент.');
        const next = doc.createElementNS(SVG_NS, child.localName);
        copy(child, next, depth + 1);
        to.append(next);
      }
    }
  };
  copy(sourceRoot, output, 0);
  if (!output.hasAttribute('font-family')) output.setAttribute('font-family', 'system-ui, -apple-system, sans-serif');
  if (!output.hasAttribute('color')) output.setAttribute('color', dark ? '#f0f2f5' : '#1f2328');
  if (!output.hasAttribute('role')) output.setAttribute('role', 'img');
  if (!output.hasAttribute('aria-label')) output.setAttribute('aria-label', label);
  return new view.XMLSerializer().serializeToString(output);
}

function makeSvgFigure(document, view, block, ctx, cleanupUrls) {
  const figure = element(document, 'figure', 'vg-figure');
  const svg = copySvg(document, view, block.svg, { dark: Boolean(ctx.dark), label: block.label });
  const image = element(document, 'img');
  image.alt = block.label;
  image.decoding = 'async';
  image.loading = 'lazy';
  if (view.URL?.createObjectURL && view.Blob) {
    const url = view.URL.createObjectURL(new view.Blob([svg], { type: 'image/svg+xml' }));
    cleanupUrls.push(url);
    image.src = url;
  } else {
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  figure.append(image);
  if (block.caption) figure.append(element(document, 'figcaption', '', block.caption));
  return figure;
}

function toneAttrs(node, toneName) {
  node.dataset.tone = toneName || 'plain';
  return node;
}

function renderBlocks(container, blocks, context, parentPath = '', nested = false) {
  const { doc } = context;
  const flow = element(doc, 'div', 'vg-flow');
  if (nested) flow.dataset.nested = '';
  blocks.forEach((block, index) => {
    const path = parentPath ? `${parentPath}.${index}` : String(index);
    flow.append(renderBlock(block, path, context));
  });
  container.append(flow);
}

function renderBlock(block, path, context) {
  const { doc, view, ctx, urls, state, anonymousPath } = context;
  switch (block.type) {
    case 'heading': {
      const heading = element(doc, block.level === 3 ? 'h4' : 'h3', 'vg-heading', block.text);
      heading.dataset.level = String(block.level ?? 2);
      return heading;
    }
    case 'text': {
      const paragraph = element(doc, 'p', 'vg-text');
      appendInline(paragraph, block.text, doc);
      return paragraph;
    }
    case 'note':
      return element(doc, 'p', 'vg-note', block.text);
    case 'divider':
      return element(doc, 'div', 'vg-divider');
    case 'card': {
      const card = element(doc, 'section', 'vg-card');
      toneAttrs(card, block.tone);
      if (block.icon || block.title) {
        const head = element(doc, 'div', 'vg-card-head');
        if (block.icon) head.append(makeIcon(doc, block.icon));
        if (block.title) head.append(element(doc, 'h3', 'vg-card-title', block.title));
        card.append(head);
      }
      if (block.text) {
        const paragraph = element(doc, 'p', 'vg-text');
        appendInline(paragraph, block.text, doc);
        card.append(paragraph);
      }
      if (Array.isArray(block.children) && block.children.length) {
        const holder = element(doc, 'div');
        renderBlocks(holder, block.children, context, path, true);
        card.append(...holder.childNodes);
      }
      return card;
    }
    case 'callout': {
      const callout = element(doc, 'aside', 'vg-callout');
      toneAttrs(callout, block.tone ?? 'amber');
      if (block.icon) callout.append(makeIcon(doc, block.icon));
      const body = element(doc, 'div');
      if (block.title) body.append(element(doc, 'p', 'vg-callout-title', block.title));
      const paragraph = element(doc, 'p', 'vg-callout-text');
      appendInline(paragraph, block.text, doc);
      body.append(paragraph);
      callout.append(body);
      return callout;
    }
    case 'grid': {
      const grid = element(doc, 'div', 'vg-grid');
      const columns = block.columns ?? 2;
      grid.dataset.cols = String(columns);
      grid.style.setProperty('--vg-cols', String(columns));
      block.children.forEach((child, index) => {
        const holder = element(doc, 'div');
        holder.append(renderBlock(child, `${path}.${index}`, context));
        grid.append(holder);
      });
      return grid;
    }
    case 'metrics': {
      const metrics = element(doc, 'div', 'vg-metrics');
      const columns = block.columns ?? Math.min(block.items.length, 4);
      metrics.dataset.cols = String(columns);
      metrics.style.setProperty('--vg-cols', String(columns));
      block.items.forEach(item => {
        const cell = element(doc, 'div', 'vg-metric');
        toneAttrs(cell, item.tone);
        cell.append(element(doc, 'span', 'vg-metric-label', item.label));
        const value = element(doc, 'p', 'vg-metric-value', scalarValue(item.value));
        if (item.unit) value.append(element(doc, 'span', 'vg-metric-unit', item.unit));
        cell.append(value);
        if (item.caption) cell.append(element(doc, 'span', 'vg-metric-caption', item.caption));
        metrics.append(cell);
      });
      return metrics;
    }
    case 'process': {
      const list = element(doc, 'ol', 'vg-process');
      block.items.forEach((item, index) => {
        const step = element(doc, 'li', 'vg-step');
        toneAttrs(step, item.tone ?? 'slate');
        const marker = element(doc, 'span', 'vg-step-marker');
        if (block.numbered === false && item.icon) {
          step.dataset.withIcon = '';
          marker.append(makeIcon(doc, item.icon));
        } else if (block.numbered === false) {
          marker.textContent = '•';
        } else {
          marker.textContent = String(index + 1);
        }
        const body = element(doc, 'div', 'vg-step-body');
        const label = item.label ?? item.caption;
        if (label) body.append(element(doc, 'span', 'vg-step-label', label));
        if (item.icon && !(block.numbered === false)) {
          const head = element(doc, 'div', 'vg-card-head');
          head.append(makeIcon(doc, item.icon), element(doc, 'h3', 'vg-step-title', item.title));
          body.append(head);
        } else {
          body.append(element(doc, 'h3', 'vg-step-title', item.title));
        }
        if (item.text) {
          const paragraph = element(doc, 'p', 'vg-step-text');
          appendInline(paragraph, item.text, doc);
          body.append(paragraph);
        }
        step.append(marker, body);
        list.append(step);
      });
      return list;
    }
    case 'bars': {
      const wrap = element(doc, 'div');
      if (block.title) wrap.append(element(doc, 'h3', 'vg-card-title', block.title));
      const max = block.max ?? Math.max(...block.items.map(item => item.value));
      const bars = element(doc, 'div', 'vg-bars');
      if (block.title) bars.dataset.hasTitle = '';
      if (block.title) bars.style.marginTop = '9px';
      block.items.forEach(item => {
        const row = element(doc, 'div', 'vg-bar');
        toneAttrs(row, item.tone ?? 'blue');
        const head = element(doc, 'div', 'vg-bar-head');
        head.append(element(doc, 'span', 'vg-bar-label', item.label),
          element(doc, 'span', 'vg-bar-value', item.display ?? String(item.value)));
        const track = element(doc, 'div', 'vg-bar-track');
        const fill = element(doc, 'div', 'vg-bar-fill');
        fill.style.width = `${Math.min(100, Math.max(0, item.value / max * 100))}%`;
        track.append(fill);
        row.append(head, track);
        bars.append(row);
      });
      wrap.append(bars);
      if (block.caption) {
        const caption = element(doc, 'p', 'vg-note', block.caption);
        caption.style.marginTop = '8px';
        wrap.append(caption);
      }
      return wrap;
    }
    case 'segments': {
      const wrap = element(doc, 'div');
      if (block.title) wrap.append(element(doc, 'h3', 'vg-card-title', block.title));
      const sum = block.items.reduce((total, item) => total + item.value, 0);
      const total = block.total ?? sum;
      const bar = element(doc, 'div', 'vg-segments-bar');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', block.title ?? 'Структура');
      if (block.title) bar.style.marginTop = '9px';
      const legend = element(doc, 'div', 'vg-segment-legend');
      block.items.forEach(item => {
        const segment = toneAttrs(element(doc, 'span', 'vg-segment'), item.tone ?? 'blue');
        const share = item.value / total;
        segment.style.width = `${share * 100}%`;
        if (item.display && share >= 0.08) segment.textContent = item.display;
        if (item.value > 0) bar.append(segment);
        const legendItem = toneAttrs(element(doc, 'span', 'vg-legend-item'), item.tone ?? 'blue');
        legendItem.append(element(doc, 'span', 'vg-legend-dot'), element(doc, 'span', '', item.label),
          element(doc, 'span', 'vg-legend-value', item.display ?? String(item.value)));
        legend.append(legendItem);
      });
      wrap.append(bar, legend);
      if (block.caption) {
        const caption = element(doc, 'p', 'vg-note', block.caption);
        caption.style.marginTop = '8px';
        wrap.append(caption);
      }
      return wrap;
    }
    case 'table': {
      const wrap = element(doc, 'div', 'vg-table-wrap');
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('aria-label', block.caption ?? 'Таблица');
      const table = element(doc, 'table', 'vg-table');
      if (block.caption) {
        const caption = element(doc, 'caption', 'vg-table-caption', block.caption);
        table.append(caption);
      }
      const thead = element(doc, 'thead');
      const headRow = element(doc, 'tr');
      block.columns.forEach(column => {
        const cell = element(doc, 'th', '', column);
        cell.scope = 'col';
        headRow.append(cell);
      });
      thead.append(headRow);
      const tbody = element(doc, 'tbody');
      block.rows.forEach(row => {
        const tr = element(doc, 'tr');
        row.forEach((value, index) => {
          const cell = element(doc, index === 0 ? 'th' : 'td', '', scalarValue(value));
          if (index === 0) cell.scope = 'row';
          tr.append(cell);
        });
        tbody.append(tr);
      });
      table.append(thead, tbody);
      wrap.append(table);
      return wrap;
    }
    case 'quote': {
      const quote = toneAttrs(element(doc, 'figure', 'vg-quote'), block.tone ?? 'blue');
      quote.append(element(doc, 'blockquote', 'vg-quote-text', block.text));
      if (block.by) quote.append(element(doc, 'figcaption', 'vg-quote-by', block.by));
      return quote;
    }
    case 'checklist': {
      const wrap = element(doc, 'section', 'vg-checklist');
      if (block.title) wrap.append(element(doc, 'h3', 'vg-checklist-title', block.title));
      const items = block.items.map(item => typeof item === 'string' ? item : item.text);
      const defaults = normalizeChecklistState(undefined, block.items);
      const key = anonymousPath(path);
      const read = () => normalizeChecklistState(
        Object.hasOwn(state.checklists, key) ? state.checklists[key] : undefined, block.items);
      let values = read();
      const group = element(doc, 'div', 'vg-checklist');
      group.style.gap = '9px';
      const inputs = items.map((item, index) => {
        const label = element(doc, 'label', 'vg-check');
        const input = element(doc, 'input');
        input.type = 'checkbox';
        input.checked = values[index];
        input.addEventListener('change', () => {
          values = [...values];
          values[index] = input.checked;
          const checklists = { ...state.checklists, [key]: values };
          context.commit({ checklists });
          sync();
        });
        label.append(input, element(doc, 'span', '', item));
        group.append(label);
        return input;
      });
      const reset = element(doc, 'button', 'vg-reset', 'Сбросить отметки');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        values = [...defaults];
        inputs.forEach((input, index) => { input.checked = values[index]; });
        const checklists = { ...state.checklists };
        delete checklists[key];
        context.commit({ checklists });
        sync();
      });
      function sync() {
        values = read();
        inputs.forEach((input, index) => { input.checked = values[index]; });
        reset.disabled = values.every((value, index) => value === defaults[index]);
      }
      context.reverters.add(sync);
      sync();
      wrap.append(group, reset);
      return wrap;
    }
    case 'vote': {
      const maxVotes = block.maxVotes ?? 3;
      const wrap = element(doc, 'section', 'vg-vote');
      const key = anonymousPath(path);
      const read = () => normalizeVoteState(
        Object.hasOwn(state.votes, key) ? state.votes[key] : undefined, block.options.length, maxVotes);
      let userVotes = read();
      let totals = voteTotals(block, userVotes);
      const head = element(doc, 'div', 'vg-vote-head');
      head.append(element(doc, 'h3', 'vg-vote-title', block.title ?? 'Голосование'));
      const remaining = element(doc, 'span', 'vg-vote-remaining');
      head.append(remaining);
      const list = element(doc, 'div', 'vg-vote-list');
      const rows = block.options.map((option, index) => {
        const toneName = option.tone ?? VOTE_TONES[index % VOTE_TONES.length];
        const row = toneAttrs(element(doc, 'div', 'vg-vote-option'), toneName);
        row.setAttribute('role', 'group');
        const optionHead = element(doc, 'div', 'vg-vote-option-head');
        optionHead.append(element(doc, 'span', 'vg-vote-label', option.label));
        const button = element(doc, 'button', 'vg-btn', 'Голос');
        button.type = 'button';
        button.setAttribute('aria-label', `Голос за «${option.label}»`);
        button.addEventListener('click', () => {
          if (voteRemaining(maxVotes, userVotes) <= 0) return;
          userVotes = userVotes.map((value, i) => i === index ? value + 1 : value);
          totals = voteTotals(block, userVotes);
          update();
          context.commit({ votes: { ...state.votes, [key]: userVotes } });
          sync();
        });
        optionHead.append(button);
        const dots = element(doc, 'div', 'vg-vote-dots');
        dots.setAttribute('aria-hidden', 'true');
        const count = element(doc, 'span', 'vg-vote-count');
        dots.append(count);
        row.append(optionHead, dots);
        list.append(row);
        return { row, dots, count, button };
      });
      const result = element(doc, 'p', 'vg-vote-result');
      const reset = element(doc, 'button', 'vg-reset', 'Сбросить голоса');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        const votes = { ...state.votes };
        delete votes[key];
        userVotes = Array(block.options.length).fill(0);
        totals = voteTotals(block, userVotes);
        update();
        context.commit({ votes });
        sync();
      });
      const foot = element(doc, 'div', 'vg-vote-foot');
      foot.append(result, reset);
      const live = element(doc, 'p', 'vg-sr');
      live.setAttribute('role', 'status');
      live.setAttribute('aria-live', 'polite');
      wrap.append(head, list, foot);
      if (block.caption) wrap.append(element(doc, 'p', 'vg-note', block.caption));
      wrap.append(live);

      function sync() {
        userVotes = read();
        totals = voteTotals(block, userVotes);
        update();
      }
      function update() {
        const left = voteRemaining(maxVotes, userVotes);
        remaining.textContent = `Осталось голосов: ${left}`;
        rows.forEach(({ row, dots, count, button }, index) => {
          const total = totals[index];
          dots.replaceChildren();
          const dotsCount = Math.min(total, 18);
          for (let i = 0; i < dotsCount; i++) {
            const dot = element(doc, 'span', 'vg-vote-dot');
            dot.setAttribute('aria-hidden', 'true');
            dots.append(dot);
          }
          count.textContent = String(total);
          dots.append(count);
          row.setAttribute('aria-label', `${block.options[index].label}, голосов: ${total}`);
          button.setAttribute('aria-disabled', String(left <= 0));
        });
        const leaders = voteLeaders(totals);
        result.replaceChildren();
        let spoken = '';
        if (leaders.length === 1) {
          result.append(doc.createTextNode('Лидер: '));
          result.append(element(doc, 'strong', '', block.options[leaders[0]].label));
          spoken = `Лидер: ${block.options[leaders[0]].label}`;
        } else if (leaders.length > 1) {
          result.textContent = `Ничья: ${leaders.map(index => block.options[index].label).join(', ')}`;
          spoken = result.textContent;
        } else {
          result.textContent = 'Пока нет голосов';
        }
        live.textContent = `Осталось голосов: ${left}.${spoken ? ' ' + spoken : ''}`;
        reset.disabled = userVotes.every(value => !value);
      }
      context.reverters.add(sync);
      update();
      return wrap;
    }
    case 'svg':
      try {
        return makeSvgFigure(doc, view, block, ctx, urls);
      } catch {
        return element(doc, 'p', 'vg-figure-error', `Иллюстрация «${block.label}» недоступна: проверьте SVG.`);
      }
    default:
      throw new Error('Неизвестный блок визуализации.');
  }
}

function scalarValue(value) {
  return typeof value === 'number' ? String(value) : value;
}

export function mountVisual(root, value, ctx = {}) {
  if (!ctx.prevalidated) validateVisual(value);
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const urls = [];
  const baseState = record(ctx.state) ? ctx.state : {};
  const state = {
    ...baseState,
    votes: record(baseState.votes) ? { ...baseState.votes } : {},
    checklists: record(baseState.checklists) ? { ...baseState.checklists } : {},
  };
  const reverters = new Set();
  let confirmed = { votes: state.votes, checklists: state.checklists };
  let latestCommit = 0;
  let saveQueue = Promise.resolve();
  const commit = patch => {
    const token = ++latestCommit;
    for (const key of Object.keys(patch)) state[key] = patch[key];
    const snapshot = { ...state };
    if (typeof ctx.save !== 'function') {
      confirmed = { votes: snapshot.votes, checklists: snapshot.checklists };
      return;
    }
    const run = async () => {
      let ok = false;
      try { ok = (await ctx.save(snapshot)) !== false; } catch {}
      if (ok) {
        confirmed = { votes: snapshot.votes, checklists: snapshot.checklists };
        return;
      }
      if (token !== latestCommit) return;
      state.votes = confirmed.votes;
      state.checklists = confirmed.checklists;
      for (const revert of reverters) {
        try { revert(); } catch {}
      }
    };
    saveQueue = saveQueue.then(run, run);
  };
  const context = {
    doc, view, ctx, urls, state, commit, reverters,
    anonymousPath: path => path,
  };
  const style = element(doc, 'style', '', STYLES);
  const article = element(doc, 'article', 'vg');
  if (ctx.dark) article.dataset.dark = '';
  if (value.title) article.append(element(doc, 'h2', 'vg-title', value.title));
  if (value.subtitle) {
    const subtitle = element(doc, 'p', 'vg-subtitle');
    appendInline(subtitle, value.subtitle, doc);
    article.append(subtitle);
  }
  try {
    renderBlocks(article, value.blocks, context);
    if (value.footer) article.append(element(doc, 'p', 'vg-footer', value.footer));
    root.append(style, article);
  } catch (error) {
    for (const url of urls) {
      try { view?.URL?.revokeObjectURL?.(url); } catch {}
    }
    throw error;
  }
  return () => {
    for (const url of urls) {
      try { view?.URL?.revokeObjectURL?.(url); } catch {}
    }
    article.remove();
    style.remove();
  };
}
