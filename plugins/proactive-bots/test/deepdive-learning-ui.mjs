import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Render the two stateful components against the actual owner handler, with
// keyed state and effect cleanup but no browser, profile or live server.
export function library(engine, botId, api = null, call = null) {
  const calls = [], components = new Map();
  let active, index;
  const ui = {
    SmallIcon:'icon', BotMascotAvatar:'avatar', StatusDot:'status', Segmented:'segmented', Switch:'switch',
    resolveMascotConfig:() => ({ style:'whale', palette:{ id:'sapphire' } }),
    // Accelerate only the settings poll. Preserve the review deadline.
    clearTimeout, setTimeout:(fn, ms) => setTimeout(fn, ms === 850 || ms === 2000 ? 25 : ms),
    h: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment', dotsText: (lang, en, ru) => lang === 'ru' ? ru : en,
    useState(value) {
      const current = active, offset = index++;
      if (!(offset in current)) current[offset] = value;
      return [current[offset], next => {
        current[offset] = typeof next === 'function' ? next(current[offset]) : next;
      }];
    },
    useRef(value) { return ui.useState({ current: value })[0]; },
    useEffect(effect, deps) {
      const slot = index++;
      if (!active[slot] || active[slot].deps.some((d, i) => deps[i] !== d)) {
        active[slot]?.cleanup?.();
        active[slot] = { cleanup: effect(), deps };
      }
    },
  };
  runInNewContext(readFileSync(new URL('../client/src/05x-dive-learning.js', import.meta.url), 'utf8'), ui);
  if (api) {
    runInNewContext(readFileSync(new URL('../client/src/05x-dive.js', import.meta.url), 'utf8'), ui);
    runInNewContext(readFileSync(new URL('../client/src/05x-dive-practice.js', import.meta.url), 'utf8'), ui);
  }
  const store = { api: api || (async (target, options = {}) => {
    const url = new URL(target, 'http://localhost');
    assert.equal(url.pathname, '/api/proactive-bots/dive');
    assert.equal(options.body?.botId ?? url.searchParams.get('botId'), botId);
    calls.push(options.body?.action || 'GET');
    return engine.handle({ method: options.method ?? 'GET', query: url.searchParams, body: structuredClone(options.body) });
  }) };
  const walk = node => {
    if (!node) return [];
    if (typeof node.type === 'function') {
      const key = node.type.name + '-' + node.props.key;
      if (!components.has(key)) components.set(key, []);
      active = components.get(key);
      index = 0;
      return walk(node.type(node.props));
    }
    return [node, ...(node.children ?? []).flatMap(walk)];
  };
  const snap = { selectedBotId:botId, bots:[{ id:botId, status:'active' }], call };
  const render = (t = 'ru') => walk(api ? ui.h(ui.DotsDiveSettings, { store, snap, t }) : ui.DotsDiveLearning({ store, t, botId }));
  const find = (type, label) => {
    const hit = render().find(node => node.type === type && !node.props?.disabled
      && (label == null || node.children.includes(label) || node.props?.['aria-label'] === label || node.props?.['data-dive-param'] === label));
    assert.ok(hit, 'missing ' + (label ?? type));
    assert.ok(!hit.props?.disabled);
    return hit;
  };
  return { render, calls, click: label => find('button', label).props.onClick(),
    input: (label, value) => find('input', label).props.onChange({ target: { value } }),
    select: value => render().find(node => node.type === 'select' && !node.props['aria-label']).props.onChange({ target: { value } }), find,
    close: () => { for (const slots of components.values()) for (const slot of slots) slot?.cleanup?.(); } };
}
