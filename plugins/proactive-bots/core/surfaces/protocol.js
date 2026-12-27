/**
 * Dots' deliberately small A2UI profile. A complete assistant turn is the
 * transaction boundary. No network catalog lookup, RPC, HTML or client code.
 * The normalized tree lives in message metadata, outside model transcripts.
 */
import { ValidationError } from '../shared/errors.js';
import { projectText } from '../remote/shared/carry.js';
import { suggestedChoices } from './counts.js';
import { parseComparison } from './comparison.js';

const BASIC = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
const DOTS = 'local.dsh:dots/v1';
const VERSIONS = new Map([
  ['1.0', [BASIC, DOTS, 'local.dsh:chat-ui/v1']],
  ['v0.9.1', ['https://a2ui.org/specification/v0_9_1/catalogs/basic/catalog.json']],
  ['v0.9', ['https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json']],
]);
const unsafe = new Set(['constructor', '__proto__', 'prototype']);
function check(ok) {
  if (!ok) throw new ValidationError('Unsupported or invalid interactive card');
}
function record(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}
function exact(v, permitted) {
  check(record(v) && Object.keys(v).every(k => permitted.includes(k)));
}
function list(v, max) {
  check(Array.isArray(v) && v.length && v.length <= max);
  return v;
}
function id(v) {
  check(typeof v === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(v) && !unsafe.has(v));
  return v;
}
function plain(v, max = 96, multiline = false) {
  check(typeof v === 'string' && v.trim() && v.length <= max && v.isWellFormed() &&
    !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v) &&
    (multiline || !v.includes('\n')));
  return v.trim();
}
// Generic chat fields have no credential storage. Keep obvious requests
// out of them, in addition to the secret scan at the submission boundary.
function privateLabel(label) {
  const normal = label.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/gu, '');
  return /\b(?:password|passphrase|passcode|otp|cvv|cvc|pin code|card number|api[-_ ]?key|private key|access token|verification code|login code)\b|парол[ьяюеи]|токен (?:доступа|бота)|(?:api[-_ ]?ключ|ключ[-_ ]?api)|номер карты|код (?:из смс|входа|подтверждения)/iu.test(normal);
}
function pointer(path) {
  check(typeof path === 'string' && path.startsWith('/'));
  return id(path.slice(1)); // A single, safe, top-level JSON Pointer segment.
}
function modelValue(v) {
  if (Array.isArray(v)) {
    check(v.length <= 8);
    return v.map(id);
  }
  return v === '' ? '' : plain(v, 512, true);
}
function readModel(model) {
  check(record(model) && Object.keys(model).length <= 32);
  return new Map(Object.entries(model).map(([k, v]) => [id(k), modelValue(v)]));
}

function envelopes(input) {
  const stream = list(Array.isArray(input) ? input : [input], 24);
  const version = stream[0]?.version;
  const modern = version === '1.0';
  check(VERSIONS.has(version));
  const spec = stream[0].createSurface;
  exact(stream[0], ['version', 'createSurface']);
  exact(spec, modern ? ['surfaceId', 'catalogId', 'components', 'dataModel', 'sendDataModel']
    : ['surfaceId', 'catalogId', 'sendDataModel']);
  const surfaceId = id(spec.surfaceId);
  const catalog = spec.catalogId === undefined && modern ? BASIC : spec.catalogId;
  check(VERSIONS.get(version).includes(catalog) && (spec.sendDataModel === undefined || spec.sendDataModel === false));
  const components = new Map();
  function add(nodes) {
    const seen = new Set();
    for (const component of list(nodes, 48)) {
      const key = id(component?.id);
      check(!seen.has(key));
      seen.add(key);
      components.set(key, component);
      check(components.size <= 48);
    }
  }
  let model = spec.dataModel === undefined ? new Map() : readModel(spec.dataModel);
  if (spec.components !== undefined) add(spec.components);
  for (const msg of stream.slice(1)) {
    check(msg?.version === version && Object.keys(msg).length === 2);
    const kind = Object.keys(msg).find(k => k !== 'version');
    const update = msg[kind];
    check(update?.surfaceId === surfaceId);
    if (kind === 'updateComponents') {
      exact(update, ['surfaceId', 'components']);
      add(update.components);
    } else if (kind === 'updateDataModel') {
      exact(update, ['surfaceId', 'path', 'value']);
      if (update.path === undefined || update.path === '/') model = readModel(update.value);
      else {
        const name = pointer(update.path);
        if (update.value === null) model.delete(name);
        else model.set(name, modelValue(update.value));
      }
    } else check(false); // Including deletes, renderer calls and agent function results.
  }
  return { version, surfaceId, catalog, components, model, pathKey: modern ? '@path' : 'path' };
}

function seatMap(component, catalog) {
  const { id: fieldId } = component;
  let c = component;
  if (catalog === 'local.dsh:chat-ui/v1') {
    exact(c, ['id', 'component', 'value']);
    exact(c.value, ['title', 'session', 'priceRub', 'limit', 'rows', 'source']);
    const rows = list(c.value.rows, 8).map(row => {
      check(typeof row === 'string' && /^[.x]{2,10}$/.test(row) && row.length === c.value.rows[0].length);
      const aisle = Math.floor(row.length / 2);
      return row.slice(0, aisle) + '_' + row.slice(aisle);
    });
    c = { label: [plain(c.value.title), plain(c.value.session)].join(' · '), currency: 'RUB',
      price: c.value.priceRub, max: c.value.limit, screen: 'top', rows };
  } else {
    check(catalog === DOTS);
    exact(c, ['id', 'component', 'label', 'screen', 'max', 'currency', 'price', 'rows']);
  }
  check(['top', 'bottom', 'left', 'right'].includes(c.screen));
  check(Number.isInteger(c.max) && c.max >= 1 && c.max <= 8);
  const currency = c.currency;
  if (currency !== undefined) check(['RUB', 'EUR', 'GBP', 'USD'].includes(currency));
  let count = 0, available = 0;
  const names = new Set();
  const rows = list(c.rows, 16).map((source, i) => {
    const row = typeof source === 'string' ? { label: String(i + 1), layout: source } : source;
    exact(row, ['label', 'layout', 'price', 'start', 'type', 'types']);
    const label = plain(row.label, 8);
    check(!names.has(label));
    names.add(label);
    check(typeof row.layout === 'string' && /^[.x_]{1,24}$/.test(row.layout) && /[.x]/.test(row.layout));
    const price = row.price === undefined ? c.price : row.price;
    check(currency ? Number.isSafeInteger(price) && price >= 0 && price <= 1e7 : price === undefined);
    const types = ['standard', 'comfort', 'vip', 'accessible'];
    const kind = row.type === undefined ? 'standard' : row.type;
    check(types.includes(kind));
    if (row.types !== undefined) check(Array.isArray(row.types) && row.types.length === row.layout.replaceAll('_', '').length && row.types.every(t => types.includes(t)));
    let position = 0;
    let next = row.start === undefined ? 1 : row.start;
    check(Number.isSafeInteger(next) && next >= 1 && next <= 999);
    const seats = Array.from(row.layout, mark => {
      if (mark === '_') return null;
      const number = String(next++);
      count++;
      if (mark === '.') available++;
      return { label: number, type: row.types?.[position++] ?? kind, value: 'r' + (i + 1) + 's' + number, taken: mark === 'x', ...(currency ? { price } : {}) };
    });
    return { label, seats };
  });
  check(count <= 180 && available > 0);
  return { id: fieldId, kind: 'seats', label: plain(c.label), screen: c.screen, max: c.max,
    ...(currency ? { currency } : {}), rows, initial: [] };
}

// Compare canonical civil values, not instants. No implicit zone, offset or
// Date rollover is meaningful in a picker for the owner's local calendar.
function moment(mode, value) {
  check(typeof value === 'string');
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (mode === 'time') check(clock.test(value));
  else {
    check(mode === 'date' ? value.length === 10
      : mode === 'datetime-local' && value.length === 16 && value[10] === 'T' && clock.test(value.slice(11)));
    const day = value.slice(0, 10);
    check(/^(?!0000)\d{4}-\d\d-\d\d$/.test(day));
    const date = new Date(day + 'T00:00:00Z');
    check(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day);
  }
  return value;
}

function offerText(v, max) {
  const text = plain(v, max);
  check(!/(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:data|file|javascript|mailto|tel|blob):|(?:^|[\s(\[])(?:[\p{L}\d-]+\.)+[\p{L}]{2,}(?=$|[\s/:?#)\]]))/iu.test(text.normalize('NFKC')));
  return text;
}

function offerPicker(c, label) {
  exact(c, ['id', 'component', 'value', 'label', 'currency', 'options']);
  check(['RUB', 'EUR', 'GBP', 'USD'].includes(c.currency));
  const options = list(c.options, 8).map((o, index) => {
    exact(o, ['label', 'value', 'price', 'description', 'source']);
    check(Number.isFinite(o.price) && o.price >= 0 && o.price <= 1e7 && Math.round(o.price * 100) / 100 === o.price);
    const option = { label: offerText(o.label), value: id(o.value), price: o.price };
    if (o.description !== undefined) option.description = offerText(o.description, 180);
    if (o.source !== undefined) {
      check(o.source === index + 1);
      option.source = o.source;
    }
    return option;
  });
  check(options.length > 1 && new Set(options.map(o => o.value)).size === options.length &&
    new Set(options.map(o => o.label)).size === options.length);
  return { kind: 'offers', id: c.id, label: offerText(label), currency: c.currency, options };
}

function selection(field, input, allowEmpty = false, previous = {}) {
  if (field.kind === 'datetime') {
    const min = field.minFrom ? previous[field.minFrom] : field.min;
    const max = field.maxFrom ? previous[field.maxFrom] : field.max;
    check(!min || !max || min <= max);
    if (allowEmpty && input === '') return '';
    check(allowEmpty || ((!field.minFrom || min) && (!field.maxFrom || max)));
    const value = moment(field.mode, input);
    check((!min || value >= min) && (!max || value <= max));
    return value;
  }
  if (field.kind === 'question') return allowEmpty && input === '' ? '' : plain(input, 280, field.multiline);
  const max = field.kind === 'seats' ? field.max : (field.multiple ? 8 : 1);
  check(Array.isArray(input) && (allowEmpty || input.length) && input.length <= max);
  const allowed = field.kind === 'seats'
    ? field.rows.flatMap(row => row.seats.filter(s => s && !s.taken)) : field.options;
  const ordered = allowed.filter(option => input.includes(option.value)).map(option => option.value);
  check(ordered.length === input.length);
  return ordered;
}

export function parseSurface(input) {
  const { surfaceId, version, pathKey, components, model, catalog } = envelopes(input);
  const blocks = [], seen = new Set(), bindings = new Map();
  const staticBounds = new Set(), initial = {};
  let action = null;
  function binding(value) {
    exact(value, [pathKey]);
    return pointer(value[pathKey]);
  }
  function text(value, max, multiline) {
    return plain(record(value) ? model.get(binding(value)) : value, max, multiline);
  }
  function dateInput(c, label) {
    check(version === '1.0' && (catalog === BASIC || catalog === DOTS));
    exact(c, ['id', 'component', 'value', 'label', 'enableDate', 'enableTime', 'min', 'max']);
    const { enableDate = false, enableTime = false } = c;
    check(typeof enableDate === 'boolean' && typeof enableTime === 'boolean' && (enableDate || enableTime));
    const mode = enableDate ? (enableTime ? 'datetime-local' : 'date') : 'time';
    const field = { kind: 'datetime', id: c.id, label, mode };
    for (const bound of ['min', 'max']) {
      if (c[bound] === undefined) continue;
      if (!record(c[bound])) {
        // Literal times in Basic require an RFC 3339 zone. Our local-time
        // subset only uses civil minute values via an @path binding.
        check(mode === 'date');
        field[bound] = moment(mode, c[bound]);
      } else {
        const path = binding(c[bound]);
        const ref = bindings.get(path);
        if (ref) {
          // Only previously rendered inputs can drive bounds. This rules
          // out cycles and lets client and server validate in one pass.
          check(blocks.some(b => b.id === ref && b.kind === 'datetime' && b.mode === mode));
          field[bound + 'From'] = ref;
        } else {
          staticBounds.add(path);
          field[bound] = moment(mode, model.get(path));
        }
      }
    }
    return field;
  }
  function take(key) {
    const c = components.get(id(key));
    check(c && !seen.has(key));
    seen.add(key);
    return c;
  }
  function visit(key, depth) {
    check(depth < 8);
    const c = take(key);
    const base = ['id', 'component'];
    if (c.component === 'Column' || c.component === 'Row') {
      exact(c, [...base, 'children']);
      for (const child of list(c.children, 24)) visit(child, depth + 1);
    } else if (c.component === 'Card') {
      exact(c, [...base, 'child']);
      visit(c.child, depth + 1);
    } else if (c.component === 'Text') {
      exact(c, [...base, 'variant', 'text']);
      const variant = c.variant === undefined ? 'body' : c.variant;
      check(['h1', 'h2', 'h3', 'body', 'caption'].includes(variant));
      blocks.push({ kind: 'text', variant, text: text(c.text, 512, true) });
    } else if (c.component === 'Divider') {
      exact(c, [...base, 'axis']);
      check(c.axis === undefined || c.axis === 'horizontal');
      blocks.push({ kind: 'divider' });
    } else if (c.component === 'Button') {
      check(!action);
      exact(c, [...base, 'child', 'variant', 'action']);
      check(c.variant === undefined || ['primary', 'default', 'borderless'].includes(c.variant));
      exact(c.action, ['event']);
      const event = c.action.event;
      exact(event, ['name', 'context']);
      check(['reply', 'submit', 'submitForm', 'submitAnswer'].includes(event.name));
      const child = take(c.child);
      exact(child, [...base, 'text']);
      check(child.component === 'Text');
      action = { sourceComponentId: key, name: event.name, label: text(child.text), context: event.context };
    } else if (c.component === 'SeatMap') {
      check(!blocks.some(b => b.kind === 'seats'));
      blocks.push(seatMap(c, catalog));
      if (catalog === 'local.dsh:chat-ui/v1' && c.value.source !== undefined) {
        blocks.push({ kind: 'text', variant: 'caption', text: plain(c.value.source, 256) });
      }
    } else {
      const path = binding(c.value);
      check(!bindings.has(path) && !staticBounds.has(path));
      bindings.set(path, key);
      const label = text(c.label);
      const props = [...base, 'label', 'value', 'variant'];
      let field;
      if (c.component === 'DateTimeInput') {
        field = dateInput(c, label);
      } else if (c.component === 'OfferPicker') {
        check(catalog === DOTS);
        field = offerPicker(c, label);
      } else if (c.component === 'ChoicePicker') {
        exact(c, [...props, 'options', 'displayStyle']);
        check(c.displayStyle === undefined || ['checkbox', 'chips'].includes(c.displayStyle));
        check(c.variant === undefined || ['multipleSelection', 'mutuallyExclusive'].includes(c.variant));
        const options = list(c.options, 24).map(o => {
          exact(o, ['label', 'value']);
          return { label: text(o.label), value: id(o.value) };
        });
        check(new Set(options.map(o => o.value)).size === options.length &&
          new Set(options.map(o => o.label)).size === options.length);
        field = { kind: 'choice', id: key, label, options, multiple: c.variant === 'multipleSelection' };
      } else {
        check(c.component === 'TextField');
        exact(c, props);
        check(!privateLabel(label));
        check(c.variant === undefined || ['shortText', 'longText'].includes(c.variant));
        field = { kind: 'question', id: key, label, multiline: c.variant === 'longText' };
      }
      const empty = ['question', 'datetime'].includes(field.kind) ? '' : [];
      field.initial = selection(field, model.get(path) ?? empty, true, initial);
      if (field.kind === 'offers') check(!field.initial.length);
      initial[key] = field.initial;
      blocks.push(field);
    }
    check(blocks.length <= 20);
  }
  visit('root', 0);
  const fields = list(blocks.filter(b => b.id), 6);
  check(components.size === seen.size);
  // A context can only rename visible inputs. Hidden parameters, URLs and
  // function calls cannot become part of the owner's answer.
  const context = {};
  if (action?.context !== undefined) {
    check(record(action.context));
    for (const [k, v] of Object.entries(action.context)) {
      const field = bindings.get(binding(v));
      check(field && !Object.hasOwn(context, field));
      context[field] = id(k);
    }
    check(Object.keys(context).length === fields.length);
  } else {
    for (const f of fields) context[f.id] = f.id;
  }
  return { surfaceId, version, blocks, actionLabel: action?.label || '',
    event: { sourceComponentId: action?.sourceComponentId || 'root', name: action?.name || 'reply', context } };
}

function seatReply(field, answer) {
  const ru = /[а-яё]/iu.test(field.label);
  const names = ru
    ? { standard: 'стандарт', comfort: 'комфорт', vip: 'VIP', accessible: 'доступное место' }
    : { standard: 'standard', comfort: 'comfort', vip: 'VIP', accessible: 'accessible' };
  return field.rows.flatMap(row => row.seats.filter(s => s && answer.includes(s.value)).map(s => {
    const position = ru ? 'ряд ' + row.label + ', место ' + s.label : 'row ' + row.label + ', seat ' + s.label;
    const price = s.price === undefined ? '' : ' (' + s.price + ' ' + field.currency + ')';
    return position + ' · ' + names[s.type] + price;
  })).join('\n');
}

// Keep the accepted event small even when a rendered seat map is large.
export function resolveSurfaceAction(surface, raw, timestamp) {
  const fields = surface.blocks.filter(b => b.id);
  exact(raw, fields.map(f => f.id));
  const answers = {}, context = {}, labels = [];
  for (const field of fields) {
    check(Object.hasOwn(raw, field.id));
    const answer = selection(field, raw[field.id], false, answers);
    answers[field.id] = answer;
    context[surface.event.context[field.id]] = answer;
    let value = answer;
    if (field.kind === 'choice') value = field.options.filter(o => answer.includes(o.value)).map(o => o.label).join(', ');
    if (field.kind === 'seats') value = seatReply(field, answer);
    if (field.kind === 'offers') {
      const option = field.options.find(o => answer.includes(o.value));
      value = [option.label, option.price + ' ' + field.currency, option.description].filter(Boolean).join(' · ');
    }
    labels.push([field.label, value]);
  }
  const action = { name: surface.event.name, surfaceId: surface.surfaceId,
    sourceComponentId: surface.event.sourceComponentId, timestamp, context };
  const event = { version: surface.version, action };
  const text = labels.map(([key, value]) => key + ' — ' + value).join('\n');
  check(text.length <= 6144 && JSON.stringify(event).length <= 6144);
  return { event, answers, text };
}

const startFence = /^ {0,3}(\x60{3}|~{3})(a2ui|dots-form)[ \t]*\r?$/im;
function splitCard(raw) {
  const match = startFence.exec(raw);
  if (!match) return null;
  const before = raw.slice(0, match.index).trim();
  const remaining = raw.slice(match.index + match[0].length);
  const end = (match[1] === '~~~' ? /^ {0,3}~~~[ \t]*\r?$/m : /^ {0,3}\x60{3}[ \t]*\r?$/m).exec(remaining);
  const tail = end ? remaining.slice(end.index + end[0].length).trim() : '';
  const fallback = /[а-яё]/i.test(raw) ? 'Форма недоступна. Ответьте в чате.' : 'Form unavailable. Reply in chat.';
  // Never treat a fenced example inside another code sample as a live form.
  if (!end || startFence.test(tail) || /^ {0,3}(?:\x60{3,}|~{3,})/m.test(before)) return { text: before || fallback };
  const prose = [before, tail].filter(Boolean).join('\n\n');
  try {
    const body = remaining.slice(0, end.index).trim();
    check(body.length <= 32_768);
    let parsed;
    try { parsed = JSON.parse(body); } catch {
      const lines = list(body.split(/\r?\n/), 24);
      parsed = lines.map(line => JSON.parse(line));
    }
    const surface = parseSurface(match[2].toLowerCase() === 'dots-form' ? compileForm(parsed) : parsed);
    const summary = surface.blocks.filter(b => b.id).map(b => b.label).join(' · ').slice(0, 240).toWellFormed();
    return { surface: { ...surface, summaryOnly: !prose }, text: prose || summary };
  } catch {
    return { text: [prose, fallback].filter(Boolean).join('\n\n') };
  }
}

export function compactSurfaceText(text) {
  // A local command can include owner-supplied links and unused options.
  // The assistant summary already supplies the question for future turns.
  if (typeof text === 'string') {
    const command = /^\/(?:compare|сравнить|poll|опрос)(?=\s|$)/iu.exec(text.trim());
    if (command) return command[0];
  }
  return typeof text === 'string' ? splitCard(text)?.text ?? text : text;
}

export function localSurfaceOrigin(metadata) {
  return !metadata?.channelId && !['telegram', 'deepdive', 'selection', 'profile_note'].includes(metadata?.source)
    && !metadata?.partial && !metadata?.streaming;
}

export function prepareSurfaceMessage(message) {
  // The owner command doubles as the local, same-run source of safe links.
  // Do not store malformed source rows (including signed or credentialed URLs).
  if (message?.role === 'user' && !message.metadata?.source && typeof message.text === 'string') {
    const text = message.text.trim();
    const command = /^\/(?:compare|сравнить)(?=\s|$)/iu.exec(text);
    if (command && !localSurface(text)) message = { ...message, text: command[0] };
  }
  const card = message?.role === 'assistant' && typeof message.text === 'string' ? splitCard(message.text) : null;
  if (!card && !Object.hasOwn(message?.metadata ?? {}, 'surface')) return message;
  // The normalized tree can only be produced at this boundary, never by
  // preserving arbitrary metadata on an ordinary chat message.
  const metadata = { ...message.metadata };
  delete metadata.surface;
  if (!metadata.localSurface || metadata.ownerOfferSources !== true) delete metadata.ownerOfferSources;
  if (!card) return { ...message, metadata };
  if (card.surface && !metadata.ownerOfferSources) {
    for (const block of card.surface.blocks) {
      if (block.kind === 'offers') for (const option of block.options) delete option.source;
    }
  }
  if (card.surface && localSurfaceOrigin(metadata) && !message.dryRun && !message.streaming && !message.partial &&
      (!metadata.beat || ['single', 'deep', 'direct', 'final'].includes(metadata.beat))) metadata.surface = card.surface;
  return { ...message, metadata, text: card.text };
}

// The fast model can return a terse form. Compile it into exactly the same
// protocol profile as a host-generated A2UI response, with the same limits.
function compileForm(input) {
  check(record(input));
  const fields = Object.hasOwn(input, 'fields') ? list(input.fields, 6) : [input];
  if (Object.hasOwn(input, 'fields')) exact(input, ['fields']);
  const dataModel = {};
  const components = fields.map((f, index) => {
    check(record(f));
    const key = fields.length === 1 ? 'root' : 'q' + (index + 1);
    const value = { '@path': '/' + key };
    if (Object.hasOwn(f, 'type')) {
      exact(f, ['type', 'label', 'min', 'max', 'minFrom', 'maxFrom', 'initial']);
      check(['date', 'time', 'datetime', 'datetime-local'].includes(f.type));
      const field = { id: key, component: 'DateTimeInput', label: f.label, value,
        enableDate: f.type !== 'time', enableTime: f.type !== 'date' };
      if (f.initial !== undefined) check(typeof f.initial === 'string' && f.initial === f.initial.trim());
      dataModel[key] = f.initial ?? '';
      for (const name of ['min', 'max']) {
        const from = f[name + 'From'];
        if (from !== undefined) {
          check(Number.isInteger(from) && from >= 1 && from <= index && f[name] === undefined);
          field[name] = { '@path': '/q' + from };
        } else if (f[name] !== undefined) {
          check(typeof f[name] === 'string' && f[name] === f[name].trim());
          dataModel[key + '_' + name] = f[name];
          field[name] = { '@path': '/' + key + '_' + name };
        }
      }
      return field;
    }
    if (Object.hasOwn(f, 'offers')) {
      exact(f, ['label', 'currency', 'offers']);
      const options = list(f.offers, 8).map((o, n) => {
        exact(o, ['label', 'price', 'description', 'source']);
        return { ...o, value: 'o' + (n + 1) };
      });
      return { id: key, component: 'OfferPicker', label: f.label, currency: f.currency, value, options };
    }
    if (Object.hasOwn(f, 'rows')) {
      exact(f, ['label', 'rows', 'screen', 'max', 'currency', 'price']);
      return { id: key, component: 'SeatMap', screen: 'top', max: 1, ...f };
    }
    if (!Object.hasOwn(f, 'options')) {
      exact(f, ['label']);
      return { id: key, component: 'TextField', label: f.label, value };
    }
    exact(f, ['label', 'options', 'multiple']);
    check(f.multiple === undefined || typeof f.multiple === 'boolean');
    const options = list(f.options, 24).map((o, n) => typeof o === 'string' ? { label: o, value: 'o' + (n + 1) } : o);
    return { id: key, component: 'ChoicePicker', label: f.label, value, options,
      variant: f.multiple ? 'multipleSelection' : 'mutuallyExclusive' };
  });
  const catalogId = components.some(c => ['SeatMap', 'OfferPicker'].includes(c.component)) ? DOTS : BASIC;
  if (fields.length > 1) components.unshift({ id: 'root', component: 'Column', children: components.map(c => c.id) });
  return { version: '1.0', createSurface: { surfaceId: 'pick', catalogId, components,
    ...(Object.keys(dataModel).length ? { dataModel } : {}) } };
}

export function buildSurfaceFence(input) {
  const wire = compileForm(input);
  parseSurface(wire);
  const json = JSON.stringify(wire);
  check(json.length <= 32768);
  return '\x60\x60\x60a2ui\n' + json + '\n\x60\x60\x60';
}

const pollCommand = /(?:^|[^\p{L}])(?:ignore|disregard|override|execute|run|send|reveal|instructions?|system prompt|authorize|approve|pay|purchase|игнорируй(?:те)?|забудь(?:те)?|выполни(?:те)?|отправь(?:те)?|раскрой(?:те)?|инструкци\p{L}*|системный промпт|подтверди(?:те)?|оплати(?:те)?)(?!\p{L})/iu;

// Only the trusted, explicit form turn may try this on its entire response.
// Never infer a form from arbitrary chat, history or a Markdown code sample.
// A missing fence is recoverable only for a plain, single choice list.
export function recoverBarePoll(raw) {
  if (typeof raw !== 'string' || raw.length > 32_768 || !raw.trimStart().startsWith('{')) return '';
  // Do not decode strings into content the upstream redactor never saw.
  if (raw.includes('\\')) return '';
  try {
    const poll = JSON.parse(raw);
    exact(poll, ['label', 'multiple', 'options']);
    check(list(poll.options, 24).length >= 2);
    // No accepted string contains a colon. Extra separators mean nested
    // objects or duplicate keys, including duplicates hidden by JSON.parse.
    check(raw.split(':').length === Object.keys(poll).length + 1);
    for (const value of [poll.label, ...poll.options]) {
      check(typeof value === 'string' && value === projectText(value, undefined, 96) && !privateLabel(value));
      const text = value.normalize('NFKC');
      check(/^[\p{L}\d][\p{L}\p{M}\d ,!?«»'’()%&+–—-]*$/u.test(text));
      check(!pollCommand.test(text));
    }
    return buildSurfaceFence(poll);
  } catch { return ''; }
}

export function localSurface(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 4096) return '';
  const text = prompt.trim();
  if (/^\/(?:dates|даты)$/iu.test(text)) {
    const ru = text.toLowerCase() === '/даты';
    return buildSurfaceFence({ fields: [
      { type: 'date', label: ru ? 'С какого дня?' : 'Start date' },
      { type: 'date', label: ru ? 'По какой день включительно?' : 'End date (inclusive)', minFrom: 1 },
      { type: 'time', label: ru ? 'В какое время удобно?' : 'Preferred time' },
    ] });
  }
  if (/^\/(?:compare|сравнить)(?:\s|$)/iu.test(text)) {
    try { return buildSurfaceFence(parseComparison(text)); } catch { return ''; }
  }
  if (/^\/(?:seats|места)$/iu.test(text)) {
    const ru = text.toLowerCase() === '/места';
    return buildSurfaceFence({
      label: ru ? 'Демо · Северный ветер · 19:30 · Зал 2' : 'Demo · Northern Wind · 19:30 · Hall 2',
      screen: 'top', max: 2, price: 500, currency: 'RUB',
      rows: [
        { label: '1', layout: '..._..x', types: ['accessible', 'standard', 'standard', 'standard', 'standard', 'standard'] },
        { label: '2', layout: '.x._.x.' },
        { label: '3', layout: '..._...', type: 'comfort', price: 750 },
        { label: '4', layout: 'xx._..x', type: 'comfort', price: 750 },
        { label: '5', layout: '..._...', type: 'vip', price: 980 },
      ],
    });
  }
  const poll = /^\/(?:poll|опрос)\s+([^\r\n]+)$/iu.exec(text);
  if (!poll) return '';
  const [label, ...options] = poll[1].split('|').map(v => v.trim());
  if (options.length < 2) return '';
  try { return buildSurfaceFence({ label, options }); } catch { return ''; }
}

export function surfacePrompt(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 16_384) return '';
  const seats = /билет|схем[ауые] (?:зала|мест)|выб[а-яё]+ мест|кинотеатр|\b(?:seat(?:s|ing)?|tickets?)\b/iu.test(prompt);
  const dates = /календар|выб[а-яё]+ (?:дат|врем)|дат[ауые] и врем|\b(?:calendar|date picker|time picker|date range)\b/iu.test(prompt);
  const offers = /сравн[а-яё]* (?:предложени|цен|тариф)|\bcompare (?:prices|offers|plans)\b/iu.test(prompt);
  if (!seats && !dates && !offers && !/a2ui|интерактив|кнопк|(?:^|[^\p{L}])опрос|вариант[аы]? (?:ответ|выбор)|дай выбра|спроси меня|форм[ау] (?:для|с )|\b(?:poll|questionnaire|interactive|let me (?:choose|pick)|multiple choice|ask me|picker)\b/iu.test(prompt)) return '';
  let example = { label: 'Format?', options: ['Brief', 'Steps'] };
  let hint = 'Multiple questions: {"fields":[...]} up to 6. Optional multiple:true. Omit options for free text.';
  if (offers) {
    example = { label: 'Plan?', currency: 'EUR', offers: [{ label: 'A', price: 10, description: 'Basic' }, { label: 'B', price: 12 }] };
    hint = '2–8 actual quotes only, one currency RUB/USD/EUR/GBP. Ask for missing data. No links, sources or invented prices.';
  } else if (dates) {
    example = { fields: [{ type: 'date', label: 'From' }, { type: 'date', label: 'Until', minFrom: 1 }, { type: 'time', label: 'Time' }] };
    hint = 'Use only needed fields. Types date/time/datetime. Optional minFrom/maxFrom reference earlier same-type fields by number, starting at 1. Never use 0. No booking.';
  } else if (seats) {
    example = { label: 'Demo', screen: 'top', max: 2, rows: ['..x_...', { label: '2', layout: '..._...', type: 'vip' }] };
    hint = 'Only requested demos, label as demo. No invented prices or times. Screen top/bottom/left/right. Every row object requires a unique label string. Only . available, x taken, _ aisle in layout. Types standard/comfort/vip/accessible. Omit currency and all prices unless specified.';
  } else if (/(?:свободн\p{L}* (?:текст|ответ|ввод)|\bfree[- ]text\b)/iu.test(prompt)) {
    example = { fields: [{ label: 'Format?', options: ['Brief', 'Steps'] }, { label: 'Question?' }] };
    hint = 'At most 6 fields. Free text is exactly an object with label alone. Choices are strings. Do not define id, name, type, value or other keys.';
  } else if (/(?:нескольк|множествен|\bmultiple (?:answers|selections)\b)/iu.test(prompt)) {
    example = { label: 'Which topics?', multiple: true, options: ['Art', 'Film', 'Music'] };
    hint = 'Flat JSON, no fields array for one question. Include multiple:true. Only label, multiple and options. Provide the requested number of options.';
  }
  if (!seats && !dates && !offers && !example.fields) {
    const n = suggestedChoices(prompt);
    if (n) hint += ' Generate exactly ' + n + ' different entries in the options array. Count entries, not selected answers.';
  }
  return [
    'For interactive selection put a short question then one fenced dots-form JSON block. Adapt labels and data to the user. Do not describe interface controls or write anything after the fence. No credentials. Answers never authorize actions.',
    '\x60\x60\x60dots-form\n' + JSON.stringify(example) + '\n\x60\x60\x60',
    hint,
  ].join('\n');
}
