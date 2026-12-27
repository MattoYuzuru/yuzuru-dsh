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
    setTimeout:extra.setTimeout || setTimeout, clearTimeout,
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

test('cloud frame inspection does not opt in, approval is invalidated on selection changes', async t => {
  const requests = [];
  const first = { kind:'mark', app:'Reports', labels:['Export'], atMs:73000, jpeg:'/9j/AAAA' };
  const events = [first, ...Array.from({ length:24 }, () => ({ app:'Reports', kind:'frame', labels:['Review'] }))];
  const { render, find, click, settle } = controls(t, 'DotsDiveReview', {
    session:{ id:'review', mode:'cloud', botId:'bot_fixture' },
    store:{ api:async (_path, { body }) => {
      requests.push(structuredClone(body));
      return body.action === 'review' ? { route:'fixture/vision', events } : { notes:['Review sample'] };
    } },
  });
  await settle();
  const inputs = () => render().filter(item => item.type === 'input').map(item => item.props);
  const suggest = 'Предложить шаги с помощью модели';
  assert.equal(inputs().some(item => item.checked), false);
  assert.equal(inputs().at(-1).disabled, true);
  await click('Посмотреть кадр целиком');
  assert.equal(find('dialog')['aria-label'], 'Кадр выбранного окна');
  assert.ok(render().includes('01:13'));
  await click('Закрыть просмотр');
  assert.equal(inputs()[0].checked, false);
  await click('Выбрать всё');
  assert.equal(inputs().at(-1).disabled, true);
  assert.ok(render().includes('Для модели выберите до 24 коротких шагов.'));
  await click('Снять выбор');
  const check = (idx, checked = true) => inputs().at(idx).onChange({ target:{ checked } });
  check(1);
  assert.equal(inputs().at(-1).disabled, true);
  check(0);
  check(-1);
  assert.equal(find('button',suggest).disabled, false);
  check(1, false);
  assert.equal(find('button',suggest).disabled, true);
  assert.equal(requests.length, 1);
  check(-1);
  await click(suggest);
  assert.deepEqual(requests[1], { action:'analyze', botId:'bot_fixture', id:'review', selected:[0], route:'fixture/vision', consent:true });
  assert.equal(inputs().at(-1).checked, false);
  assert.equal(find('textarea').value, 'Review sample');
});

test('expired review clears a visible picture and typed notes even when polling stops', async t => {
  let expire;
  const { render, settle, click, find } = controls(t, 'DotsDiveReview', {
    setTimeout:callback => { expire = callback; },
    session:{ id:'review', mode:'cloud', botId:'bot_fixture', expiresAt:Date.now() + 600000 },
    store:{ api:async () => ({ route:'fixture/vision', events:[{ kind:'mark', app:'Reports', labels:['Export'], jpeg:'/9j/AAAA' }] }) },
  });
  await settle();
  find('textarea').onChange({ target:{ value:'Test only' } });
  await click('Посмотреть кадр целиком');
  assert.equal(render().filter(el => el.type === 'img').length, 2);
  expire();
  const expired = render();
  assert.ok(expired.every(el => !['img','textarea','dialog'].includes(el.type)));
  assert.ok(expired.includes('Время проверки истекло. Начните новую запись.'));
});

test('review reports note and selection limits before save, and lets the owner trim in place', async t => {
  const events = Array.from({ length:120 }, () => ({ app:'Reports', kind:'frame', labels:['Export'] }));
  const { render, find, click, settle } = controls(t, 'DotsDiveReview', {
    session:{ id:'review', mode:'local', botId:'bot_fixture' },
    store:{ api:async () => ({ events }) },
  });
  await settle();
  const enter = value => find('textarea').onChange({ target:{ value } });
  const canSave = () => !find('button','Создать локальный черновик').disabled;
  const message = () => render().filter(s => typeof s === 'string').join(' ');
  assert.ok(canSave());
  enter('Дополнительный шаг');
  assert.ok(!canSave());
  assert.match(message(), /Сверх лимита 1/);
  await click('Снять выбор');
  assert.ok(canSave());
  enter('Шаг\n' + 'я'.repeat(301));
  assert.ok(!canSave());
  assert.match(message(), /пояснение №2 до 300/);
  enter('Шаг\n'.repeat(25));
  assert.ok(!canSave());
  assert.match(message(), /до 24 пояснений/);
  enter('Шаг\n'.repeat(24));
  assert.ok(canSave());
});
