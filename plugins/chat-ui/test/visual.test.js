import assert from 'node:assert/strict';
import test from 'node:test';
import {
  validateVisual, mountVisual, normalizeVoteState, voteTotals, voteRemaining, voteLeader,
  voteLeaders, normalizeChecklistState,
} from '../src/visual.js';

const svg = `<svg viewBox="0 0 360 220" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#EAF2FC"/><stop offset="1" stop-color="#C9DDF6"/></linearGradient></defs>
  <rect x="0" y="110" width="360" height="110" fill="url(#sea)"/>
  <path d="M10 20 L50 20 L30 50 Z" fill="#7554B5"/>
  <text x="20" y="200" fill="currentColor" font-size="12" aria-label="C = a=b">C = n(n-1)/2 &amp; R&amp;D</text>
</svg>`;

const full = () => ({
  v: 1,
  title: 'Agile Week 14',
  subtitle: 'Visual notes',
  footer: 'Demo data',
  blocks: [
    { type: 'heading', text: '1. Team', level: 2 },
    { type: 'text', text: '**Measure** and `learn`. Second line.' },
    { type: 'note', text: 'A small note' },
    { type: 'grid', columns: 2, children: [
      { type: 'card', tone: 'blue', icon: 'target', title: 'PDCA', text: 'Plan → Do → Check → Act' },
      { type: 'card', tone: 'green', title: '5 Whys', children: [
        { type: 'process', items: [
          { title: 'Ask why', text: 'Find a testable cause', tone: 'green' },
          { title: 'Check facts', label: 'Verification' },
        ] },
      ] },
    ] },
    { type: 'callout', tone: 'amber', icon: 'bulb', title: 'Remember', text: 'MECE = no overlaps, no gaps' },
    { type: 'metrics', columns: 2, items: [
      { label: 'Cycle Time', value: '12', unit: 'days', tone: 'blue' },
      { label: 'Waiting', value: 58.3, unit: '%', tone: 'amber', caption: 'Seven of twelve days' },
    ] },
    { type: 'bars', title: 'Where time goes', items: [
      { label: 'Build', value: 3, display: '3d', tone: 'green' },
      { label: 'Queue', value: 4, display: '4d', tone: 'amber' },
    ] },
    { type: 'segments', total: 10, items: [
      { label: 'Work', value: 5, display: '5d', tone: 'green' },
      { label: 'Wait', value: 5, display: '5d', tone: 'amber' },
    ] },
    { type: 'table', caption: 'LeSS vs SAFe', columns: ['Criterion', 'LeSS', 'SAFe'], rows: [
      ['Center', 'One product', 'Value streams'],
      ['Sync', 'One Sprint', 'PI'],
    ] },
    { type: 'quote', text: 'Outcome over output', by: 'Facilitator', tone: 'purple' },
    { type: 'checklist', title: 'Try next', items: ['Review rotation', { text: 'WIP limit 3', done: true }] },
    { type: 'vote', title: 'Pick one', maxVotes: 3, options: [
      { label: 'Review queue', votes: 6, tone: 'blue' },
      { label: 'Staging', votes: 4, tone: 'amber' },
    ] },
    { type: 'card', children: [{ type: 'svg', label: 'Sailboat diagram', svg, caption: 'Vector metaphor' }] },
    { type: 'divider' },
  ],
});

test('accepts the complete editorial visual language and preserves its values', () => {
  const value = full();
  assert.equal(validateVisual(value), value);
  assert.doesNotThrow(() => validateVisual({ v: 1, blocks: [{ type: 'text', text: 'Short' }] }));
});

test('rejects unsupported versions, block types, tones, icons and malformed limits', () => {
  const cases = [
    null, [], { v: 2, blocks: [] }, { v: 1, blocks: [] },
    { v: 1, blocks: [{ type: 'html', text: 'x' }] },
    { v: 1, blocks: [{ type: 'card', title: 'x', tone: 'neon' }] },
    { v: 1, blocks: [{ type: 'card', title: 'x', icon: 'skull' }] },
    { v: 1, blocks: [{ type: 'grid', columns: 1, children: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] },
    { v: 1, blocks: [{ type: 'grid', columns: 2, children: [{ type: 'text', text: 'a' }] }] },
    { v: 1, blocks: [{ type: 'metrics', items: [{ label: 'x', value: NaN }] }] },
    { v: 1, blocks: [{ type: 'bars', items: [{ label: 'x', value: -1 }] }] },
    { v: 1, blocks: [{ type: 'bars', items: [{ label: 'x', value: 0 }] }] },
    { v: 1, blocks: [{ type: 'bars', items: [{ label: 'x', value: 5 }], max: 4 }] },
    { v: 1, blocks: [{ type: 'segments', items: [{ label: 'a', value: 5 }, { label: 'b', value: 5 }], total: 9 }] },
    { v: 1, blocks: [{ type: 'table', columns: ['a', 'b'], rows: [['one']] }] },
    { v: 1, blocks: [{ type: 'vote', options: [{ label: 'a' }, { label: 'b' }], maxVotes: 0 }] },
    { v: 1, blocks: [{ type: 'vote', options: [{ label: 'a', votes: -1 }, { label: 'b' }] }] },
    { v: 1, blocks: [{ type: 'process', items: [{ title: 'one' }] }] },
    { v: 1, title: 'x'.repeat(181), blocks: [{ type: 'divider' }] },
    { v: 1, blocks: Array.from({ length: 65 }, () => ({ type: 'divider' })) },
    JSON.parse('{"v":1,"__proto__":{},"blocks":[{"type":"divider"}]}'),
    JSON.parse('{"v":1,"blocks":[{"type":"card","constructor":{},"title":"x"}]}'),
  ];
  for (const value of cases) assert.throws(() => validateVisual(value));
});

test('caps recursive depth and total block count', () => {
  let node = { type: 'text', text: 'bottom' };
  for (let i = 0; i < 8; i++) node = { type: 'card', children: [node] };
  assert.throws(() => validateVisual({ v: 1, blocks: [node] }), /глубокая/);
  const cards = Array.from({ length: 64 }, (_, index) => ({
    type: 'card', text: `card ${index}`,
    children: [{ type: 'text', text: `nested ${index} a` }, { type: 'text', text: `nested ${index} b` }],
  }));
  assert.throws(() => validateVisual({ v: 1, blocks: cards }), /много блоков/);
});

test('allows safe SVG illustrations and rejects active content, external references and malformed SVG', () => {
  const wrap = source => ({ v: 1, blocks: [{ type: 'svg', label: 'Diagram', svg: source }] });
  assert.doesNotThrow(() => validateVisual(wrap(svg)));
  const bad = [
    `<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>`,
    `<svg viewBox="0 0 10 10"><foreignObject><div>hi</div></foreignObject></svg>`,
    `<svg viewBox="0 0 10 10"><a href="javascript:alert(1)"><text x="1" y="5">x</text></a></svg>`,
    `<svg viewBox="0 0 10 10"><image href="https://example.com/a.png"/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="url(https://example.com/x)"/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" onload="alert(1)"/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width=10 height=10 fill="red"/></svg>`,
    `<!DOCTYPE svg><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`,
    `<svg><rect width="10" height="10"/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" style="fill:red"/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill=silver/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" style=stroke:red/></svg>`,
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="\\75rl(//evil.example/x)"/></svg>`,
    `<svg xmlns="https://example.com/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`,
    `<svg viewBox="0 0 10 10"><svg viewBox="0 0 5 5"><rect width="5" height="5"/></svg><rect width="10" height="10" fill="http://x"/></svg>`,
    `<svg viewBox="0 0 10 10" width="100%" height="10"><rect width="10" height="10"/></svg>`,
    `<svg viewBox="0 0 10 10">${'<rect width="10" height="10"/>'.repeat(320)}</svg>`,
  ];
  for (const source of bad) assert.throws(() => validateVisual(wrap(source)));
});

test('vote and checklist helpers keep state bounded and deterministic', () => {
  const block = { options: [{ label: 'A', votes: 6 }, { label: 'B', votes: 4 }, { label: 'C', votes: 0 }] };
  assert.deepEqual(normalizeVoteState(undefined, 3), [0, 0, 0]);
  assert.deepEqual(normalizeVoteState([2, 'x', 1], 3), [2, 0, 1]);
  assert.deepEqual(normalizeVoteState([9, 9, 9], 3, 3), [3, 0, 0]);
  assert.deepEqual(voteTotals(block, [2, 0, 1]), [8, 4, 1]);
  assert.equal(voteRemaining(3, [2, 0, 1]), 0);
  assert.equal(voteRemaining(3, [1, 1, 0]), 1);
  assert.equal(voteLeader([8, 4, 1]), 0);
  assert.equal(voteLeader([4, 4, 1]), 0);
  assert.equal(voteLeader([0, 0, 0]), -1);
  assert.deepEqual(voteLeaders([4, 4, 1]), [0, 1]);
  assert.deepEqual(voteLeaders([0, 0, 0]), []);
  assert.deepEqual(normalizeChecklistState(undefined, ['a', { text: 'b', done: true }]), [false, true]);
  assert.deepEqual(normalizeChecklistState([true], ['a', 'b']), [false, false]);
  assert.deepEqual(normalizeChecklistState([false, true], ['a', 'b']), [false, true]);
});

class Node {
  constructor(tag, document, namespace = null) {
    this.tagName = tag;
    this.ownerDocument = document;
    this.namespace = namespace;
    this.children = [];
    this.parent = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = { setProperty: (key, value) => { this.style[key] = value; } };
    this.listeners = new Map();
    this._text = '';
    this.checked = false;
    this.disabled = false;
    this.type = '';
    this.tabIndex = 0;
  }
  get className() { return this.attributes.get('class') ?? ''; }
  set className(value) { this.attributes.set('class', String(value)); }
  get childNodes() { return this.children; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.tagName === '#fragment') {
        this.append(...node.children);
        node.children = [];
        continue;
      }
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  set textContent(value) { this.children = []; this._text = String(value); }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatch(type) {
    for (const listener of this.listeners.get(type) ?? []) listener({ target: this });
  }
  click() {
    if (this.disabled) return;
    this.dispatch('click');
  }
}

function dom() {
  const document = {
    defaultView: {},
    createElement: tag => new Node(tag, document),
    createElementNS: (namespace, tag) => new Node(tag, document, namespace),
    createTextNode: text => {
      const node = new Node('#text', document);
      node._text = String(text);
      return node;
    },
  };
  const root = new Node('div', document);
  return { root, document };
}

function findAll(node, predicate, result = []) {
  if (predicate(node)) result.push(node);
  for (const child of node.children) findAll(child, predicate, result);
  return result;
}

const byClass = (root, className) => findAll(root, node => node.className.split(/\s+/).includes(className));
const byText = (root, tag, text) => findAll(root, node => node.tagName === tag && node.textContent === text);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('mounts inline text, visible table captions, zero segments and interactive state', async () => {
  const { root } = dom();
  const saves = [];
  const cleanup = mountVisual(root, {
    v: 1,
    title: 'Interactive fixture',
    blocks: [
      { type: 'text', text: '2 * 3 * 4 and **bold** and `x*y`' },
      { type: 'table', caption: 'Visible caption', columns: ['A', 'B'], rows: [['1', '2']] },
      { type: 'segments', items: [
        { label: 'Zero', value: 0 }, { label: 'One', value: 1, display: '1' }, { label: 'Two', value: 2, display: '2' },
      ] },
      { type: 'vote', title: 'Pick', maxVotes: 2, options: [{ label: 'A', votes: 1 }, { label: 'B', votes: 1 }] },
      { type: 'checklist', title: 'Tasks', items: ['One', { text: 'Two', done: true }] },
    ],
  }, { save: state => { saves.push(state); return Promise.resolve(true); } });

  const paragraph = byClass(root, 'vg-text')[0];
  assert.equal(findAll(paragraph, node => node.tagName === 'em').length, 0);
  assert.equal(findAll(paragraph, node => node.tagName === 'strong').length, 1);
  assert.equal(findAll(paragraph, node => node.tagName === 'code')[0].textContent, 'x*y');
  assert.equal(byClass(root, 'vg-table-caption')[0].textContent, 'Visible caption');
  assert.equal(byClass(root, 'vg-segment').length, 2);
  assert.equal(byClass(root, 'vg-legend-item').length, 3);

  const vote = byClass(root, 'vg-vote')[0];
  assert.equal(byClass(vote, 'vg-vote-remaining')[0].textContent, 'Осталось голосов: 2');
  assert.equal(byClass(vote, 'vg-vote-result')[0].textContent, 'Ничья: A, B');
  const voteButtons = byClass(vote, 'vg-btn');
  voteButtons[0].click();
  assert.equal(byClass(vote, 'vg-vote-remaining')[0].textContent, 'Осталось голосов: 1');
  assert.equal(byClass(vote, 'vg-vote-result')[0].textContent, 'Лидер: A');
  voteButtons[0].click();
  assert.equal(voteButtons[0].getAttribute('aria-disabled'), 'true');
  assert.equal(voteButtons[0].disabled, false);
  voteButtons[0].click();
  assert.equal(byClass(vote, 'vg-vote-count')[0].textContent, '3');
  await flush();
  assert.equal(saves.length, 2);
  const resetVote = byText(vote, 'button', 'Сбросить голоса')[0];
  assert.equal(resetVote.disabled, false);
  resetVote.click();
  assert.equal(byClass(vote, 'vg-vote-remaining')[0].textContent, 'Осталось голосов: 2');
  assert.equal(byClass(vote, 'vg-vote-result')[0].textContent, 'Ничья: A, B');
  assert.equal(resetVote.disabled, true);

  const checklist = byClass(root, 'vg-checklist')[0];
  const checks = byClass(checklist, 'vg-check').map(label => label.children[0]);
  const resetList = byText(checklist, 'button', 'Сбросить отметки')[0];
  assert.deepEqual(checks.map(node => node.checked), [false, true]);
  assert.equal(resetList.disabled, true);
  checks[1].checked = false;
  checks[1].dispatch('change');
  assert.equal(resetList.disabled, false);
  resetList.click();
  assert.deepEqual(checks.map(node => node.checked), [false, true]);
  assert.equal(resetList.disabled, true);
  cleanup();
});

test('failed saves roll the visual UI back, and local reset works without persistence', async () => {
  const value = {
    v: 1,
    blocks: [{ type: 'vote', title: 'Pick', maxVotes: 2, options: [{ label: 'A', votes: 1 }, { label: 'B' }] }],
  };
  const failed = dom();
  mountVisual(failed.root, value, { save: () => Promise.resolve(false) });
  const vote = byClass(failed.root, 'vg-vote')[0];
  const button = byClass(vote, 'vg-btn')[0];
  button.click();
  assert.equal(byClass(vote, 'vg-vote-count')[0].textContent, '2');
  await flush();
  assert.equal(byClass(vote, 'vg-vote-count')[0].textContent, '1');
  assert.equal(byClass(vote, 'vg-vote-remaining')[0].textContent, 'Осталось голосов: 2');

  const local = dom();
  mountVisual(local.root, value, {});
  const localVote = byClass(local.root, 'vg-vote')[0];
  const localButton = byClass(localVote, 'vg-btn')[0];
  localButton.click();
  assert.equal(byClass(localVote, 'vg-vote-count')[0].textContent, '2');
  byText(localVote, 'button', 'Сбросить голоса')[0].click();
  assert.equal(byClass(localVote, 'vg-vote-count')[0].textContent, '1');
});
