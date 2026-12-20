import {createCinemaConnector} from '../cinema/host.js'
const cinema=createCinemaConnector()
import { mount } from '../src/render.js';
import { examples } from './examples.js';

const groups = [
  { id: 'all', name: 'Все' },
  { id: 'mermaid', name: 'Схемы' },
  { id: 'dsh-chart', name: 'Графики' },
  { id: 'dsh-visual', name: 'Визуальные ответы' },
  { id: 'dsh-ui', name: 'Виджеты' },
  { id: 'a2ui', name: 'A2UI' }
];

const byId = (id) => document.getElementById(id);
const search = byId('example-search');
const categories = byId('categories');
const list = byId('example-list');
const renderer = byId('renderer');
const previewPanel = byId('preview-panel');
const sourcePanel = byId('source-panel');
const editor = byId('source-editor');
const replyPanel = byId('reply-panel');
const replyValue = byId('reply-value');
const previous = byId('previous');
const next = byId('next');
const tabs = [byId('preview-tab'), byId('source-tab')];
const themeButton = byId('theme-button');
const workingSources = new Map();

let selected = examples.find((example) => location.hash === '#' + example.id) ?? examples[0];
let group = 'all';
let dark = true;
let needsRender = true;
let cleanup;
let noticeTimer;

function workingCopy() {
  if (!workingSources.has(selected.id)) {
    workingSources.set(selected.id, { draft: selected.source, applied: selected.source });
  }
  return workingSources.get(selected.id);
}

function localRead(key) {
  try {
    return localStorage.getItem('dsh-intelligent-ui:' + key);
  } catch {
    return null;
  }
}

function localWrite(key, value) {
  try {
    localStorage.setItem('dsh-intelligent-ui:' + key, value);
  } catch {
    // The gallery also runs from files where browser storage can be disabled.
  }
}

function setTheme(value, repaint = true) {
  dark = value !== 'light';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#11171e' : '#f7f6f2';
  byId('theme-label').textContent = dark ? 'Светлая тема' : 'Тёмная тема';
  themeButton.querySelector('.theme-icon').textContent = dark ? '☼' : '☾';
  themeButton.setAttribute('aria-pressed', String(!dark));
  needsRender = true;
  if (repaint) renderPreview();
}

function showNotice(message = '') {
  clearTimeout(noticeTimer);
  byId('notice').textContent = message;
  if (message) noticeTimer = setTimeout(() => showNotice(), 3600);
}

function invalidateReply(){
  replyPanel.hidden=true
  replyValue.value=''
}
renderer.addEventListener('input',invalidateReply)
function renderPreview() {
  if (previewPanel.hidden || !needsRender) return;
  needsRender = false;
  invalidateReply();
  cleanup?.();
  cleanup = undefined;
  renderer.replaceChildren();
  const exampleId = selected.id;
  try {
    cleanup = mount(renderer, selected.lang, workingCopy().applied, {
      dark, cinema, invalidate:invalidateReply,
      key: 'gallery:' + exampleId,
      reply(text) {
        if (selected.id !== exampleId) return;
        replyValue.value = String(text);
        replyPanel.hidden = false;
        showNotice('Черновик готов');
      }
    });
  } catch {
    const error = document.createElement('p');
    error.className = 'render-error';
    error.setAttribute('role', 'alert');
    error.textContent = 'Не удалось построить пример. Проверьте код во вкладке «Исходник».';
    renderer.replaceChildren(error);
  }
}

function setTab(tab, focus = false) {
  const viewSource = tab === tabs[1];
  previewPanel.hidden = viewSource;
  sourcePanel.hidden = !viewSource;
  for (const button of tabs) {
    button.setAttribute('aria-selected', String(button === tab));
    button.tabIndex = button === tab ? 0 : -1;
  }
  if (focus) tab.focus();
  if (!viewSource) renderPreview();
}

function getMatches() {
  const terms = search.value.trim().toLocaleLowerCase('ru').split(/\s+/).filter(Boolean);
  return examples.filter((example) => {
    const groupName = groups.find((item) => item.id === example.lang).name;
    const searchable = [example.title, example.type, example.prompt, example.lang, groupName].join(' ').toLocaleLowerCase('ru');
    return terms.every((term) => searchable.includes(term));
  });
}

function getVisible(matches = getMatches()) {
  return group === 'all' ? matches : matches.filter((example) => example.lang === group);
}

function renderLibrary({ keepItemFocus = false } = {}) {
  const matches = getMatches();
  const visible = getVisible(matches);
  for (const button of categories.children) {
    const id = button.dataset.group;
    const count = id === 'all' ? matches.length : matches.filter((example) => example.lang === id).length;
    button.setAttribute('aria-pressed', String(group === id));
    button.querySelector('small').textContent = count;
  }

  const items = visible.map((example) => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    const title = document.createElement('span');
    const type = document.createElement('small');
    button.type = 'button';
    button.className = 'example-option';
    button.dataset.id = example.id;
    button.dataset.language = example.lang;
    if (example === selected) button.setAttribute('aria-current', 'true');
    title.textContent = example.title;
    type.textContent = example.type;
    button.append(title, type);
    row.append(button);
    return row;
  });
  const nav = list.parentElement;
  const scroll = nav.scrollTop;
  const scrollLeft = nav.scrollLeft;
  list.replaceChildren(...items);
  nav.scrollTop = scroll;
  nav.scrollLeft = scrollLeft;
  byId('no-results').hidden = visible.length > 0;
  if (keepItemFocus) list.querySelector('[aria-current=true]')?.focus({ preventScroll: true });

  const index = visible.indexOf(selected);
  previous.disabled = index < 1;
  next.disabled = index >= visible.length - 1;
  byId('position').textContent = visible.length ? (index < 0 ? '—' : index + 1) + ' / ' + visible.length : '0 / 0';
}

function renderEditor() {
  const copy = workingCopy();
  editor.value = copy.draft;
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
  updateEditor();
}

function updateEditor() {
  const copy = workingCopy();
  byId('example-type').textContent=selected.type+(copy.applied===selected.source?'':' · Изменено')
  byId('line-count').textContent = new Intl.NumberFormat('ru').format(copy.draft.split('\n').length) + ' стр.';
  byId('source-tab').classList.toggle('has-draft', copy.draft !== copy.applied);
  byId('reset-button').disabled = copy.draft === selected.source && copy.applied === selected.source;
}

function renderExample() {
  byId('example-title').textContent = selected.title;
  byId('example-group').textContent = groups.find((item) => item.id === selected.lang).name;
  byId('example-type').textContent = selected.type;
  byId('example-prompt').textContent = selected.prompt;
  byId('example-language').textContent = selected.lang;
  replyPanel.hidden = true;
  replyValue.value = '';
  renderEditor();
  needsRender = true;
  setTab(tabs[0]);
}

function select(example, keepItemFocus = false) {
  if (!example || example === selected) return;
  selected = example;
  try {
    history.replaceState(null, '', '#' + example.id);
  } catch {
    // Local file access can prohibit history updates.
  }
  showNotice();
  renderExample();
  renderLibrary({ keepItemFocus });
}

function move(direction) {
  const visible = getVisible();
  select(visible[visible.indexOf(selected) + direction]);
  const option = list.querySelector('[aria-current=true]');
  if (!option) return;
  const nav = list.parentElement;
  const optionBox = option.getBoundingClientRect();
  const navBox = nav.getBoundingClientRect();
  const top = Math.min(0, optionBox.top - navBox.top) + Math.max(0, optionBox.bottom - navBox.bottom);
  const left = Math.min(0, optionBox.left - navBox.left) + Math.max(0, optionBox.right - navBox.right);
  nav.scrollBy({ top, left });
}

function applySource() {
  const copy = workingCopy();
  if (copy.applied !== copy.draft) {
    copy.applied = copy.draft;
    needsRender = true;
    replyPanel.hidden = true;
    replyValue.value = '';
  }
  updateEditor();
  setTab(tabs[0], true);
  showNotice('Исходник применён');
}

function resetSource() {
  const copy = workingCopy();
  if (copy.applied !== selected.source) {
    needsRender = true;
    replyPanel.hidden = true;
    replyValue.value = '';
  }
  copy.draft = selected.source;
  copy.applied = selected.source;
  renderEditor();
  editor.focus();
  showNotice('Восстановлен исходник примера');
}

async function copyText(value, message) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const focused = document.activeElement;
    const field = document.createElement('textarea');
    field.value = value;
    field.className = 'clipboard-capture';
    document.body.append(field);
    field.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    } finally {
      field.remove();
      focused?.focus({ preventScroll: true });
    }
    if (!copied) {
      showNotice('Буфер обмена недоступен');
      return;
    }
  }
  showNotice(message);
}

for (const item of groups) {
  const button = document.createElement('button');
  const label = document.createElement('span');
  const count = document.createElement('small');
  button.type = 'button';
  button.dataset.group = item.id;
  label.textContent = item.name;
  button.append(label, count);
  categories.append(button);
}

categories.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  group = button.dataset.group;
  const visible = getVisible();
  list.parentElement.scrollTop = 0;
  list.parentElement.scrollLeft = 0;
  if (visible.length && !visible.includes(selected)) {
    select(visible[0]);
  } else {
    renderLibrary();
  }
});

search.addEventListener('input', () => {
  list.parentElement.scrollTop = 0;
  list.parentElement.scrollLeft = 0;
  renderLibrary();
});
list.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (button) select(examples.find((example) => example.id === button.dataset.id), true);
});

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => setTab(tab));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    let target = tabs[1 - index];
    if (event.key === 'Home') target = tabs[0];
    if (event.key === 'End') target = tabs[1];
    setTab(target, true);
  });
}

themeButton.addEventListener('click', () => {
  const theme = dark ? 'light' : 'dark';
  localWrite('theme', theme);
  setTheme(theme);
});
editor.addEventListener('input', () => {
  workingCopy().draft = editor.value;
  updateEditor();
});
editor.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return;
  event.preventDefault();
  applySource();
});
byId('apply-button').addEventListener('click', applySource);
byId('reset-button').addEventListener('click', resetSource);
byId('copy-button').addEventListener('click', () => {
  const copy = workingCopy();
  const source = sourcePanel.hidden ? copy.applied : copy.draft;
  const longest = (source.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = '`'.repeat(longest + 1);
  copyText(fence + selected.lang + '\n' + source + '\n' + fence, 'Блок Markdown скопирован');
});
byId('copy-reply').addEventListener('click', () => copyText(replyValue.value, 'Черновик скопирован'));
previous.addEventListener('click', () => move(-1));
next.addEventListener('click', () => move(1));
document.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
  event.preventDefault();
  search.focus();
  search.select();
});
window.addEventListener('hashchange', () => {
  select(examples.find((example) => location.hash === '#' + example.id));
});

byId('search-shortcut').textContent = /Mac|iPad|iPhone/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
byId('total-count').textContent = examples.length;
setTheme(localRead('theme'), false);
renderExample();
renderLibrary();
