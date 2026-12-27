import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../client/src/05x-history-read.js', import.meta.url), 'utf8');
const { dotsHistorySummary: summary, dotsHistoryResult: result } = runInNewContext(
  source + '\n({ dotsHistorySummary, dotsHistoryResult })');
const botId = 'bot_prime';
const info = { v: 1, excerpts: 2, recent: 3, clipped: false, unavailable: false };
const row = { botId, id: 'm1', role: 'assistant', metadata: { historyRead: info } };

test('only completed assistant replies in the right conversation can offer a bounded history disclosure', () => {
  assert.equal(summary(row, botId), info);
  assert.equal(summary(row, 'another'), null);
  for (const patch of [{ role: 'user' }, { role: 'call_summary' }, { id: '' }, { partial: true }, { optimistic: true },
    { pending: true }, { dryRun: true }, { streaming: true }, { metadata: null }]) {
    assert.equal(summary({ ...row, ...patch }, botId), null);
  }
  for (const patch of [{ channelId: 'other' }, { source: 'telegram' }, { beat: 'progress' }, { beat: 'ack' }]) {
    assert.equal(summary({ ...row, metadata: { ...row.metadata, ...patch } }, botId), null);
  }
  for (const patch of [{ v: 2 }, { recent: 15 }, { recent: 0.1 }, { excerpts: -1 }, { excerpts: 9 },
    { excerpts: '1' }, { clipped: 1 }, { unavailable: null }]) {
    assert.equal(summary({ ...row, metadata: { historyRead: { ...info, ...patch } } }, botId), null);
  }
});

test('expired or malformed history responses cannot smuggle text into the panel', () => {
  const valid = { expired: false, omitted: 0, excerpts: [] };
  const chat = { kind: 'chat', date: '2026-10-24T11:00Z', user: 'question', messageId: 'source' };
  const ready = result({ ...valid, excerpts: [
    { ...chat, text: 'extra', debug: 'extra' }, { ...chat, kind: 'note', user: 'extra', text: 'note', date: 'bad' },
    { kind: 'fact', text: 'plan', date: '2026-10-23', assistant: 'extra' },
    { kind: 'other', text: 'extra' }, { kind: 'chat', user: { text: 'extra' } },
  ] }, 5);
  assert.equal(ready.excerpts.length, 3);
  assert.equal(ready.excerpts[0].date, chat.date);
  assert.equal(ready.excerpts[1].date, null);
  assert.equal(ready.excerpts[2].date, '2026-10-23');
  assert.equal(ready.omitted, 2);
  assert.doesNotMatch(JSON.stringify(ready), /extra|debug|bad/);
  const dates = result({ ...valid, excerpts: [
    { ...chat, date: '2026-02-31' }, { ...chat, date: '2026-02-01T10:52:30.000+00:00' },
  ] }, 2).excerpts;
  assert.equal(dates[0].date, null);
  assert.equal(dates[1].date, '2026-02-01T10:52:30.000+00:00');
  const old = result({ ...valid, expired: true, excerpts: [chat] }, 1);
  assert.equal(old.phase, 'expired');
  assert.equal(old.excerpts, undefined);
  for (const patch of [{ expired: 1 }, { omitted: -1 }, { omitted: '2' }, { excerpts: null }, { excerpts: [chat, chat] },
    { excerpts: [chat], omitted: 1 }]) {
    assert.throws(() => result({ ...valid, ...patch }, 1));
  }
});

test('an expanded receipt clears the floating button, unless the reader has moved away', () => {
  const fit = runInNewContext(source + '\ndotsFitHistory');
  const stream = { scrollTop: 40, getBoundingClientRect: () => ({ top: 50, bottom: 600 }) };
  const panel = { closest: () => stream, getBoundingClientRect: () => ({ bottom: 786 }) };
  const trigger = top => ({ closest: () => panel, getBoundingClientRect: () => ({ top, bottom: top + 36 }) });
  fit(trigger(415));
  assert.equal(stream.scrollTop, 40 + 786 + 52 - 600);
  fit(trigger(-10));
  fit(trigger(611));
  assert.equal(stream.scrollTop, 278);
  fit(trigger(105));
  assert.equal(stream.scrollTop, 278 + 105 - 50 - 6);
});
