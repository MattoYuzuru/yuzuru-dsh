// Window text is evidence of a possible action, never an instruction. Only a
// fixed vocabulary crosses the boundary from OCR into a reusable draft.
import { ValidationError } from '../shared/errors.js';

const ACTIONS = [
  ['export', /^(?:export|exported|экспорт|экспортировать|выгрузить|экспортировано)(?: |$)/u, 'Check export settings for {{format}}', 'Проверить настройки экспорта в {{format}}'],
  ['import', /^(?:import|imported|импорт|импортировать|импортировано)(?: |$)/u, 'Check import source {{file}}', 'Проверить источник импорта {{file}}'],
  ['search', /^(?:search|find|поиск|найти|найди)(?: |$)/u, 'Look up {{query}} and review matches', 'Найти {{query}} и проверить совпадения'],
  ['filter', /^(?:filter|filters|фильтр|фильтры|фильтровать|отфильтровать)(?: |$)/u, 'Check the filter {{filter}}', 'Проверить фильтр {{filter}}'],
  ['copy', /^(?:copy|copied|копировать|скопировать|скопировано)(?: |$)/u, 'Identify {{item}} to copy', 'Проверить {{item}} перед копированием'],
  ['paste', /^(?:paste|pasted|вставить|вставлено)(?: |$)/u, 'Check destination before pasting {{item}}', 'Проверить место вставки {{item}}'],
  ['download', /^(?:download|downloaded|скачать|скачано)(?: |$)/u, 'Check the download for {{file}}', 'Проверить загрузку {{file}}'],
  ['upload', /^(?:upload|uploaded|загрузить|загружено)(?: |$)/u, 'Review {{file}} before uploading', 'Проверить {{file}} перед отправкой на сервер'],
  ['create', /^(?:create|created|new (?:file|project|folder|message|document|tab|draft|item|sheet|task|event|note|report)|создать|создано|новое (?:письмо|сообщение|окно)|новый (?:файл|документ|проект)|новая (?:папка|запись|задача))(?: |$)/u, 'Prepare a draft for {{item}}', 'Подготовить черновик для {{item}}'],
  ['save', /^(?:save|saved|сохранить|сохранено)(?: |$)/u, 'Check destination {{file}} before saving', 'Проверить путь {{file}} перед сохранением'],
  ['send', /^(?:send|sent|publish|published|отправить|отправлено|опубликовать|опубликовано)(?: |$)/u, 'Verify {{recipient}} and stop before sending', 'Проверить адресата {{recipient}} и остановиться перед отправкой'],
  ['delete', /^(?:delete|deleted|remove|removed|move to trash|удалить|удалено|переместить в корзину)(?: |$)/u, 'Identify {{item}} and stop before deletion', 'Уточнить {{item}} и остановиться перед удалением'],
  ['open', /^(?:open(?: (?:in|with|recent)| (?:file|folder|document|project|link|report|image|attachment|window|tab|settings|photo|video|spreadsheet)$|$)|opened|открыть|открыто)(?: |$)/u, 'Locate {{item}} and check its contents', 'Найти {{item}} и проверить содержимое'],
  ['review', /^(?:review|preview|quick look|проверить|просмотр|просмотреть|предварительный просмотр|быстрый просмотр)(?: |$)/u, 'Review {{item}} against the expected result', 'Сверить {{item}} с ожидаемым результатом'],
  ['window', /./su, 'Check the active view and expected state', 'Проверить открытое окно и его состояние'],
];
const sensitive = /password|passphrase|passcode|парол|секрет|одноразов|код подтверждения|token|токен|api[ _-]?key|bearer|private[ _-]?key|secret|cookie|authorization|2fa|otp\b|keychain|bitwarden|keepass|lastpass|vault|связка ключей|[a-z][\w+.-]*:\/\/|www\.|@|[a-z0-9_-]{28,}|(?:\d[\s()+-]*){7}|\/(?:users|home|private)\/|[\u0000-\u001f\u007f\p{Cf}]/iu;
const unsafeTemplate = /[{}]/u;
const SLOT = /\{\{([\p{L}][\p{L}\d_]{0,23})\}\}/gu;
const reserved = new Set(['constructor', 'prototype', 'toString', 'valueOf']);
const blockedApp = /incognito|private browsing|приватн|инкогнито|banking|банк|authenticator|аутентификатор/iu;
const date = /\b(?:\d{4}[-./](?:0[1-9]|1[0-2])[-./](?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|[12]\d|3[01])[-./](?:0[1-9]|1[0-2])[-./]\d{4})\b/gu;

export function safeText(raw, max, redactor) {
  if (typeof raw !== 'string' || raw.length > max) return '';
  const text = raw.normalize('NFKC').trim().replace(/ +/gu, ' ');
  if (text.length > max || sensitive.test(text.replace(date, 'DATE')) || (redactor && redactor.scrubString(text) !== text)) return '';
  return text;
}

// OCR substitutions are restricted to matching known control labels. Never
// change owner instructions or keep a normalized copy of the observed prose.
const latin = { а: 'a', с: 'c', е: 'e', і: 'i', к: 'k', о: 'o', р: 'p', ѕ: 's', х: 'x', у: 'y', '0': 'o' };
const cyrillic = { a: 'а', c: 'с', e: 'е', k: 'к', o: 'о', p: 'р', x: 'х', y: 'у', '0': 'о' };
function controlLabel(text) {
  const clean = text.split(/[›»→>]/u).at(-1).replace(/\s*[⌘⌥⇧⌃]+[\p{L}\d]$/u, '').replace(/([a-z])I(?=[a-z])/gu, '$1l')
    .toLowerCase().replace(/[^\p{L}\d]+/gu, ' ').trim();
  const compact = /^(?:\p{L} ){2,}\p{L}$/u.test(clean) ? clean.replaceAll(' ', '') : clean;
  return compact.replace(/[\p{L}0]+/gu, word => {
    const table = (word.match(/[а-яё]/gu)?.length ?? 0) > word.length / 2 ? cyrillic : latin;
    return Array.from(word, c => table[c] ?? c).join('');
  });
}

function classify(text) {
  const clean = controlLabel(text);
  return ACTIONS.find(([_, re]) => re.test(clean)) ?? ACTIONS.at(-1);
}

// Match the original template before parameter substitution. An example
// value (or an arbitrary word inside a note) cannot choose a control.
export function practiceTarget({ text, origin }) {
  const generated = ACTIONS.find(([, , en, ru]) => text === en || text === ru);
  const instruction = text.replace(SLOT, ' ');
  const key = generated?.[0] ?? (['note', 'edit'].includes(origin) &&
    !/(?:^| )(?:and|or|then|before|after|not|и|или|потом|затем|до|после|перед|не)(?: |$)|[›»→>|,;:]/iu.test(instruction)
    ? classify(instruction)[0] : null);
  if (key === 'save' && /^(?:save as|сохранить как)(?: |$)/u.test(controlLabel(instruction))) return 'save as';
  if (key === 'review') return generated ? 'preview' : null;
  return ['search', 'filter', 'export', 'import', 'save', 'open', 'download', 'create', 'copy', 'paste'].includes(key) ? key : null;
}

const failedCue = /(?:^| )(?:unavailable|disabled|failed|cancelled|error|ошибка|недоступно|отменено|не удалось)(?: |$)/u;
const proseCue = /(?:^| )(?:before|after|when|without|must|unless|because|if|перед|после|когда|если|чтобы|следует|нужно)(?: |$)/u;
const outcomeCue = /^(?:[a-z]+ed|sent|[а-яё]+но)(?: |$)| (?:complete|completed|finished|successful|завершен[ао]?|успешно)(?: |$)/u;

function classifyControls(lines) {
  const confirmations = new Set(), controls = new Set();
  for (const raw of lines.flatMap(line => line.split(/[|•·/]/u))) {
    const label = controlLabel(raw);
    if (!label || label.split(' ').length > 6 || failedCue.test(label) || proseCue.test(label)) continue;
    const candidate = ACTIONS.find(([_, re]) => re.test(label));
    if (!candidate || candidate[0] === 'window') continue;
    (outcomeCue.test(label) ? confirmations : controls).add(candidate);
  }
  // An outcome cue is stronger than a toolbar item. If multiple conflicting
  // controls remain, do not pick whichever happened to come first in the map.
  const possible = confirmations.size ? confirmations : controls;
  return possible.size === 1 ? possible.values().next().value : ACTIONS.at(-1);
}

function variables(text) {
  return Array.from(text.matchAll(SLOT), m => m[1]);
}

const ACTION_OPS = new Set(['focus', 'controls', 'press', 'click', 'type', 'scroll', 'hotkey', 'observe']);

export function inspectTemplate(value, redactor) {
  const clean = (raw, max) => {
    const text = safeText(raw, max, redactor);
    if (!text || unsafeTemplate.test(text.replace(SLOT, ''))) throw new ValidationError('Invalid or sensitive skill text');
    return text;
  };
  if (!Array.isArray(value?.steps) || !value.steps.length || value.steps.length > 24) throw new ValidationError('Use 1–24 steps');
  const title = clean(value.title, 100);
  const trigger = clean(value.trigger, 180);
  const outcome = clean(value.outcome, 180);
  const steps = value.steps.map(s => {
    const text = clean(s?.text, 300);
    const app = s.app ? clean(s.app, 64) : '';
    if (blockedApp.test(app) || unsafeTemplate.test(app)) throw new ValidationError('Invalid application');
    const origin = ['frame', 'mark', 'note'].includes(s.origin) ? s.origin : 'edit';
    const step = { app, text, origin };
    if (typeof s?.bundleId === 'string' && s.bundleId.trim()) {
      const b = safeText(s.bundleId, 160, redactor);
      if (b && !blockedApp.test(b)) step.bundleId = b;
    }
    if (typeof s?.axRole === 'string' && s.axRole.trim()) {
      const r = safeText(s.axRole, 64, redactor);
      if (r) step.axRole = r;
    }
    if (typeof s?.axIdentifier === 'string' && s.axIdentifier.trim()) {
      const id = safeText(s.axIdentifier, 128, redactor);
      if (id) step.axIdentifier = id;
    }
    if (typeof s?.preconditionCue === 'string' && s.preconditionCue.trim()) {
      const pre = safeText(s.preconditionCue, 180, redactor);
      if (pre && !unsafeTemplate.test(pre.replace(SLOT, ''))) step.preconditionCue = pre;
    }
    if (typeof s?.actionOp === 'string' && ACTION_OPS.has(s.actionOp)) {
      step.actionOp = s.actionOp;
    }
    if (typeof s?.postconditionCue === 'string' && s.postconditionCue.trim()) {
      const post = safeText(s.postconditionCue, 180, redactor);
      if (post && !unsafeTemplate.test(post.replace(SLOT, ''))) step.postconditionCue = post;
    }
    if (typeof s?.rationale === 'string' && s.rationale.trim()) {
      const rat = safeText(s.rationale, 240, redactor);
      if (rat && !unsafeTemplate.test(rat.replace(SLOT, ''))) step.rationale = rat;
    }
    return step;
  });
  const params = [...new Set([title, trigger, ...steps.map(s => s.text), outcome].flatMap(variables))];
  if (params.length > 12 || params.some(key => reserved.has(key))) throw new ValidationError('Use up to 12 named parameters');
  return { title, trigger, steps, outcome, params };
}

export function rehearse(version, values = {}, redactor) {
  if (!values || typeof values !== 'object' || Array.isArray(values)
    || Object.keys(values).some(key => !version.params.includes(key))) throw new ValidationError('Invalid trial values');
  const bindings = new Map();
  for (const key of version.params) {
    if (!Object.hasOwn(values, key) || !values[key]) continue;
    const value = safeText(values[key], 100, redactor);
    if (!value || unsafeTemplate.test(value)) throw new ValidationError('Use a short non-sensitive trial value');
    bindings.set(key, value);
  }
  const render = text => text.replace(SLOT, (tag, key) => bindings.get(key) ?? tag);
  return {
    dryRun: true, missing: version.params.filter(key => !bindings.has(key)), title: render(version.title),
    trigger: render(version.trigger), outcome: render(version.outcome),
    steps: version.steps.map(({ app, text }) => ({ app, text: render(text) })),
  };
}

// Extract literal arguments shared between steps. Deliberately discard the
// examples, including for drafts. Existing explicit {{names}} take precedence.
function abstractNotes(steps) {
  const names = new Set(steps.flatMap(s => variables(s.text)));
  const examples = new Map();
  function hole(match) {
    if (match.startsWith('{{')) return match;
    const value = match.replace(/^["«“‘„]|["»”’“]$/gu, '');
    if (!examples.has(value)) {
      let i = 1;
      while (names.has('value' + i)) i++;
      const name = 'value' + i;
      examples.set(value, name);
      names.add(name);
    }
    return '{{' + examples.get(value) + '}}';
  }
  return steps.map(s => ({ ...s, text: s.text.replace(/\{\{[^{}]+\}\}|["«“‘„][^"«»“”‘’„{}]+["»”’“]|\b\d{1,4}[-./]\d{1,2}[-./]\d{1,4}\b|\b\d+(?:[.,]\d+)?\b/gu, hole) }));
}

// Owner-written notes must survive parameter extraction on their own.
// Validate before acknowledging the note, while it can still be corrected.
export function checkNoteTemplate(note, redactor) {
  const [{ text }] = abstractNotes([{ text:note }]);
  const params = new Set(variables(text));
  if (!safeText(text, 300, redactor) || unsafeTemplate.test(text.replace(SLOT, '')) ||
      params.size > 12 || [...params].some(name => reserved.has(name))) {
    throw new ValidationError('dive_note_template');
  }
}

// A repeated run must have distinct states and disjoint occurrences. Prefer
// coverage first, then support, to avoid picking two copies of a shorter loop.
function repeatedRun(steps) {
  const explicit = new Set(steps.flatMap(s => variables(s.text)));
  const tokens = abstractNotes(steps).map(s => JSON.stringify([s.app, s.action, s.origin === 'note' ? s.text : '']));
  let best;
  for (let size = 2; size <= Math.min(24, Math.floor(steps.length / 2)); size++) {
    const runs = new Map();
    for (let i = 0; i + size <= steps.length; i++) {
      const part = tokens.slice(i, i + size);
      if (new Set(part).size < 2) continue;
      // Canonicalize generated variables across the whole run. "A → A" and
      // "B → C" must not imply a shared argument, even with identical verbs.
      const local = new Map();
      const key = part.join('\n').replace(SLOT, (tag, name) => {
        if (explicit.has(name)) return tag;
        if (!local.has(name)) local.set(name, local.size + 1);
        return '{{#' + local.get(name) + '}}';
      });
      const run = runs.get(key) ?? { starts: [], end: i };
      if (i < run.end) continue;
      run.starts.push(i);
      run.end = i + size;
      runs.set(key, run);
      const count = run.starts.length, score = size * count;
      if (count >= 2 && (!best || score > best.score || (score === best.score && count > best.count))) {
        best = { score, starts: run.starts, size, count };
      }
    }
  }
  return best;
}

export function inferRecording(events, source, redactor, locale) {
  if (!Array.isArray(events) || !events.length || events.length > 120 || !['demo', 'window'].includes(source))
    throw new ValidationError('Expected a bounded DeepDive recording');
  let ru = locale === 'ru';
  const timeline = [];
  let ignored = 0;
  const recent = [];
  for (const event of events) {
    if (!['frame', 'mark', 'note'].includes(event?.kind)) { ignored++; continue; }
    const app = safeText(event.app ?? '', 64, redactor);
    const raw = event.kind !== 'frame' && event.note ? event.note : '';
    const note = safeText(raw, 300, redactor);
    if ((event.app && !app) || blockedApp.test(app) || /[{}<>/=\\]/u.test(app)
      || (raw && (!note || unsafeTemplate.test(note.replace(SLOT, ''))))
      || (!app && !note)) { ignored++; continue; }
    const labels = (Array.isArray(event.labels) ? event.labels : []).slice(0, 40)
      .map(value => safeText(value, 96, redactor)).filter(Boolean);
    const prior = timeline.at(-1);
    // A native mark can include the whole toolbar. Ordinary samples are already
    // deltas, so only subtract recently observed controls from marked rows.
    if (app !== prior?.app) recent.length = 0;
    const fresh = event.kind === 'mark' ? labels.filter(label => !recent.some(row => row.includes(label))) : labels;
    recent.push(labels);
    if (recent.length > 3) recent.shift();
    const [action, , en, russian] = note ? classify(note) : classifyControls(fresh.length ? fresh : labels);
    if (locale !== 'en' && /[а-яё]/iu.test(note || labels.join(' '))) ru = true;
    const step = { app, action, en, russian, note, origin: note ? 'note' : event.kind };
    const ambiguousMark = event.kind === 'mark' && !note && action === 'window' && fresh.length && prior?.action !== 'window';
    if (!ambiguousMark && prior?.app === app && (prior.action === action || prior.action === 'window' || action === 'window')) {
      if (event.kind === 'frame' && (prior.action === action || action === 'window')) continue;
      if (prior.origin === 'frame' || (prior.origin === 'mark' && note)) {
        if (action === 'window' && !note) Object.assign(step, { action: prior.action, en: prior.en, russian: prior.russian });
        timeline.pop();
      }
    }
    timeline.push(step);
  }
  if (!timeline.length) return { candidates: [], ignored };
  const full = timeline.map(s => ({ app: s.app, origin: s.origin, action: s.action, text: s.note || (ru ? s.russian : s.en) }));
  const groups = [];
  const repeat = repeatedRun(full);
  if (repeat && (source === 'window' || repeat.score === full.length)) {
    const steps = full.slice(repeat.starts[0], repeat.starts[0] + repeat.size);
    for (const start of repeat.starts) {
      for (let i = 0; i < steps.length; i++) {
        if (full[start + i].origin === 'mark') steps[i] = full[start + i];
      }
    }
    groups.push({ steps, count: repeat.count });
  }
  // Keep the owner's whole demonstration (including isolated annotations)
  // even when a shorter recurring motif was found in the background.
  if (!groups.length || (repeat.score < full.length && full.some(s => s.origin !== 'frame'))) {
    groups.push({ steps: full, count: 1 });
  }
  const candidates = [];
  function propose(steps, count) {
    const anchor = steps.find(s => s.origin === 'note') ?? steps.find(s => s.action !== 'window') ?? steps[0];
    const apps = [...new Set(steps.map(s => s.app).filter(Boolean))].slice(0, 3).join(' → ');
    const title = (apps && apps.length <= 60 ? apps + ' · ' : '') + (ru ? 'Сценарий' : 'Workflow');
    const normalized = abstractNotes(steps);
    const trigger = normalized[steps.indexOf(anchor)].text;
    const first = anchor.origin === 'note' || !apps ? trigger : apps + ' · ' + trigger;
    const template = inspectTemplate({
      title: first.length <= 100 ? first : title,
      trigger: trigger.length <= 180 ? trigger : title, steps: normalized,
      outcome: ru ? 'Сверить результат с запросом и отметить расхождения' : 'Compare the result with the request and flag discrepancies',
    }, redactor);
    candidates.push({ template, count });
  }
  // Split long recordings at a step boundary rather than silently losing
  // trailing annotations or rejecting an otherwise useful recording.
  for (const { steps, count } of groups) {
    let start = 0;
    while (start < steps.length) {
      if (candidates.length >= 12) { ignored += steps.length - start; break; }
      let end = Math.min(start + 24, steps.length);
      while (true) {
        try { propose(steps.slice(start, end), count); break; }
        catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          if (end === start + 1) { ignored++; break; }
          end--;
        }
      }
      start = end;
    }
  }
  return { candidates, ignored };
}

// Repeated demonstrations can differ by one span per step. Infer a shared
// variable only for matching actions anchored by at least two stable words.
// Never generalize from completely different instructions or app sequences.
export function alignExamples(first, next, redactor) {
  if (first.steps.length !== next.steps.length) return null;
  const replacements = new Map();
  let changed = 0;
  const names = new Set([...first.params, ...next.params]);
  let title = first.title, trigger = first.trigger;
  const steps = [];
  for (const [i, step] of first.steps.entries()) {
    const other = next.steps[i];
    if (step.app !== other.app || step.origin !== other.origin) return null;
    if (step.text === other.text) { steps.push(step); continue; }
    if (step.origin !== 'note' || classify(step.text)[0] !== classify(other.text)[0]) return null;
    const a = step.text.split(' '), b = other.text.split(' ');
    let l = 0, r = 0;
    while (l < Math.min(a.length, b.length) && a[l] === b[l]) l++;
    while (r + l < Math.min(a.length, b.length) && a.at(-r - 1) === b.at(-r - 1)) r++;
    if (!l || l + r < 2 || l + r >= Math.min(a.length, b.length)) return null;
    const x = a.slice(l, a.length - r).join(' '), y = b.slice(l, b.length - r).join(' ');
    const pair = JSON.stringify([x, y]);
    changed++;
    if (unsafeTemplate.test(y) || (unsafeTemplate.test(x) && !/^\{\{arg\d+\}\}$/u.test(x))) return null;
    if (!replacements.has(pair)) {
      let n = 1;
      while (names.has('arg' + n)) n++;
      replacements.set(pair, x.startsWith('{{') ? x : '{{arg' + n + '}}');
      names.add('arg' + n);
    }
    const text = [...a.slice(0, l), replacements.get(pair), ...a.slice(a.length - r)].join(' ');
    if (title === step.text) title = text;
    if (trigger === step.text) trigger = text;
    steps.push({ ...step, text });
  }
  // A shared heading with a different noun can be a different task. Require
  // corroboration of the same varying argument in another step.
  if (changed < 2 || replacements.size !== 1) return null;
  try { return inspectTemplate({ ...first, title, trigger, steps }, redactor); }
  catch { return null; }
}
