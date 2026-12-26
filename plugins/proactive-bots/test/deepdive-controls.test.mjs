import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createFeature } from '../core/features/dive.js';

// Hook harness for UI events, including cleanup and dependency changes. Sends
// the same serialized JSON as the owner controller and never opens a browser.
function controls(t, component, extra = {}) {
  const handles = [], calls = [], shares = [], slots = new Map(), currentBot = { id:'bot_fixture', status:'active', name:'Demo' };
  const runtime = createFeature({ dataDir:':memory:' }, { available:true,
    async launchNative({ onMessage }) {
      const bridge = {
        send(msg) {
          calls.push(msg.cmd);
          if (msg.cmd !== 'snapshot') return;
          const state = phase => onMessage({ kind:'state', phase, source:'snapshot' });
          state('picking'); state('recording');
          onMessage({ kind:'frame', app:'Reports', labels:['Export', 'Annual report'], marked:true });
          state('review');
        }, close() {},
      };
      handles.push(bridge);
      return bridge;
    },
  });
  const api = async (target, options = {}) => {
    const query = new URL(target, 'http://localhost').searchParams;
    if (options.body) calls.push(options.body.action);
    const result = await runtime.handle({ method:options.method || 'GET', body:structuredClone(options.body), query });
    return structuredClone({ ok:true, ...result });
  };
  const props = { store:{ api }, snap:{ selectedBotId:currentBot.id, bots:[currentBot] }, botId:currentBot.id, t:'ru',
    onShare:async (prompt, {shareId}) => {
      const grant = runtime.authorizeShare({ botId:currentBot.id, body:{prompt,shareId}, destination:props.destination || 'chat' });
      shares.push({ prompt,...grant });
      return true;
    }, ...extra };
  let active, index;
  const scope = {
    h:(type, props, ...children) => ({type, props:props || {}, children}),
    Fragment:'Fragment', StatusDot:'StatusDot', Switch:'Switch', Segmented:'Segmented', SmallIcon:'SmallIcon',
    BotMascotAvatar:'BotMascotAvatar', DotsDiveLearning:'DotsDiveLearning',
    dotsText:(t,en,ru) => t === 'ru' ? ru : en,
    resolveMascotConfig:() => ({style:'whale', palette:{id:'sapphire'}}),
    setTimeout, clearTimeout,
    useState(value) {
      const n = index++, ref = active;
      if (!(n in ref)) ref[n] = value;
      return [ref[n], v => { ref[n] = typeof v === 'function' ? v(ref[n]) : v; }];
    },
    useRef(value) { return scope.useState({ current:value })[0]; },
    useEffect(effect,deps) {
      const n = index++;
      if (active[n] && active[n].deps.every((d,i) => deps[i] === d)) return;
      active[n]?.cleanup?.();
      active[n] = { cleanup:effect(),deps };
    },
  };
  runInNewContext(readFileSync(new URL('../client/src/05x-dive.js',import.meta.url), 'utf8'),scope);
  function visit(node) {
    if (node == null || node === false) return [];
    if (typeof node.type === 'function') {
      const key = node.type.name + node.props.key;
      if (!slots.has(key)) slots.set(key,[]);
      active = slots.get(key); index = 0;
      return visit(node.type(node.props));
    }
    return [node, ...(node.children || []).flatMap(visit)];
  }
  const render = () => visit(scope.h(scope[component],props));
  const settle = async () => { for (let i=0; i<3; i++) { render(); await new Promise(resolve => setImmediate(resolve)); } };
  const find = (type,label) => {
    const found = render().find(node => node.type === type && (!label || node.children.includes(label) || node.props['aria-label'] === label));
    assert.ok(found, 'Missing ' + (label || type));
    return found.props;
  };
  const click = async label => {
    const b = find('button',label);
    assert.ok(!b.disabled, 'Disabled ' + label);
    await b.onClick();
    await settle();
  };
  t.after(async () => {
    for (const refs of slots.values()) refs.forEach(ref => ref?.cleanup?.());
    await runtime.dispose();
  });
  return { calls, shares, render, click, settle, find, api };
}

test('settings sample can be inspected, trimmed, annotated and saved as a real local skill', async t => {
  const { settle, click, render, find, api, calls } = controls(t,'DotsDiveSettings');
  await settle();
  await click('Открыть пример');
  assert.ok(render().includes('Открыть отчёт «Поставки»'));
  await click('Снять выбор');
  assert.equal(find('button','Создать локальный черновик').disabled,true);
  find('textarea').onChange({target:{value:'Проверить поставки за «май»'}});
  await click('Создать локальный черновик');
  assert.deepEqual(calls,['demo','review','save']);
  const list = await api('/api/proactive-bots/dive?skills=1&botId=bot_fixture');
  assert.equal(list.skills.length,1);
  assert.equal(list.skills[0].approved,false);
  assert.equal(list.skills[0].version.steps[0].text,'Проверить поставки за {{value1}}');
});

for (const destination of ['chat','voice']) {
  test('window picker in ' + destination + ' sends only the edited excerpt after confirmation',async t => {
    const { click, find, shares, calls } = controls(t,'DotsDiveShare',{destination});
    if (destination === 'chat') await click('Показать одно окно');
    await click('Выбрать окно');
    assert.equal(find('textarea').value,'Export\nAnnual report');
    assert.equal(shares.length,0);
    const action = destination === 'voice' ? 'Отправить в звонок' : 'Отправить в чат';
    find('input').onChange({target:{checked:true}});
    find('textarea').onChange({target:{value:'Only the total'}});
    assert.equal(find('input').checked,false);
    if (destination === 'voice') {
      assert.equal(find('button',action).disabled,true);
      find('input').onChange({target:{checked:true}});
    }
    await click(action);
    assert.deepEqual(calls,['snapshot','configure','snapshot','review','share']);
    assert.deepEqual(shares,[{ prompt:'Only the total', localOnly:destination === 'chat' }]);
  });
}
