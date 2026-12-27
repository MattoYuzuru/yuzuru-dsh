import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = ['05x-presets', '05x-today'].map(name =>
  readFileSync(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')).join('\n');

function fixture(lang = 'ru') {
  const render = runInNewContext(source + '\nDotsTryGuide', {
    h: (type, props, ...children) => ({ type, props, children: children.flat() }),
    dotsText: (_, en, ru) => lang === 'ru' ? ru : en,
    SmallIcon() {},
  });
  const snap = { activeView: 'today', selectedBotId: 'oak',
    bots: [{ id: 'pine', name: 'Pine', role: 'chief_meta' }, { id: 'oak', name: 'Oak' }] };
  const calls = [];
  const store = {
    state: snap,
    setBotDraft: (id, value) => calls.push(['draft', id, structuredClone(value)]),
    setActiveView(view, target) {
      snap.activeView = view;
      calls.push(['view', view, structuredClone(target)]);
    },
  };
  const buttons = () => {
    const visit = node => !node?.type ? [] : node.type === 'button' ? [node] : node.children.flatMap(visit);
    return visit(render({ store, snap }));
  };
  const commands = () => buttons().filter(b => b.props.className.includes('dots-try-command'));
  return { buttons, commands, snap, calls };
}

test('Guide actions fill exactly one draft in the selected chat, even on a double click', () => {
  for (const [lang, prefixes] of [['ru', ['/опрос', '/места', '/даты', '/сравнить']], ['en', ['/poll', '/seats', '/dates', '/compare']]]) {
    for (const prefix of prefixes) {
      const { buttons, commands, snap, calls } = fixture(lang);
      snap.draftByBot = { pine: { text: 'untouched' } };
      assert.deepEqual(buttons().map(b => b.props['data-try']).filter(Boolean), ['presets', 'voice']);
      assert.equal(commands().length, 4);
      const command = commands().find(b => b.props.title.split(' ')[0] === prefix);
      assert.deepEqual(calls, []);
      command.props.onClick();
      command.props.onClick();
      assert.deepEqual(calls, [
        ['draft', 'oak', { text: command.props.title, attachments: [] }],
        ['view', 'bot', { view: 'try-draft', id: 'oak' }],
      ]);
    }
  }
});

test('A pending draft, reply, upload, busy run or pause takes precedence over a stale example click', () => {
  for (const update of [
    { draftByBot: { oak: { text: 'existing' } } }, { draftByBot: { oak: { attachments: [{}] } } },
    { replyTargetByBot: { oak: { messageId: 'x' } } }, { uploadsByBot: { oak: 1 } },
    { botActivityByBot: { oak: {} } }, { runningBotIds: { oak: true } }, { pausedBots: ['oak'] },
    { bots: [{ id: 'oak', status: 'paused' }] }, { globalPaused: true }, { settings: { dotsEnabled: false } },
  ]) {
    const { buttons, commands, snap, calls } = fixture();
    const stale = commands()[0];
    Object.assign(snap, update);
    stale.props.onClick();
    assert.deepEqual(calls, []);
    assert.equal(commands().length, 0);
    buttons().find(b => b.props['data-try'] === 'return').props.onClick();
    assert.deepEqual(calls, [['view', 'bot', undefined]]);
  }
});

test('Changing the active view, archiving a bot or selecting a different chat invalidates a guide action', () => {
  for (const update of [{ activeView: 'settings' }, { bots: [{ id: 'oak', status: 'archived' }] }, { selectedBotId: 'pine' }]) {
    const { commands, snap, calls } = fixture();
    const stale = commands()[0];
    Object.assign(snap, update);
    stale.props.onClick();
    assert.deepEqual(calls, []);
  }
});
