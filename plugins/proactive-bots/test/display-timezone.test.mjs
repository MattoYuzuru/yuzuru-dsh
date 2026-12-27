import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';

const source = ['02-helpers', '05x-today', '05x-autonomy-assignments', '06-bot-workspace']
  .map(name => readFileSync(new URL('../client/src/' + name + '.js', import.meta.url), 'utf8')).join('\n');
const ui = runInNewContext(source + '\n({ dotsTodayData, formatShortTime, formatDateTime, dayBucketLabel, dotsCivilMinute, dotsAssignmentInstant })',
  { dotsText: (_, en) => en });
const t = name => name;

test('one timezone drives the day boundary, chat time and assignment display after preferences change', () => {
  const event = '2026-12-26T23:14:00Z';
  const snap = { settings: {}, bots: [], missions: [], approvals: [], deliveries: [{ id: 'item', createdAt: event }] };
  for (const [zone, day, clock] of [['UTC', '2026-12-26', '23:14'], ['Asia/Kathmandu', '2026-12-27', '04:59'],
    ['Europe/Berlin', '2026-12-27', '00:14'], ['not/a_zone', '2026-12-26', '23:14']]) {
    snap.settings.defaultTimezone = zone;
    const board = ui.dotsTodayData(snap, t, Date.parse(event) + 60000);
    assert.equal(board.changes[0].time, clock);
    assert.equal(ui.formatShortTime(event, zone), clock);
    assert.equal(ui.dotsCivilMinute(event, zone), day + 'T' + clock);
    for (const lang of ['en', 'ru']) assert.ok(ui.formatDateTime(event, () => lang, zone).endsWith(clock));
  }
});

test('yesterday is a civil day across spring and autumn clock changes', () => {
  const zone = 'America/New_York';
  assert.equal(ui.dayBucketLabel('2026-03-08T09:00:00Z', t, zone, Date.parse('2026-03-09T04:30:00Z')), 'panel.activityYesterday');
  assert.equal(ui.dayBucketLabel('2026-10-31T13:00:00Z', t, zone, Date.parse('2026-11-02T04:30:00Z')), 'panel.activityYesterday');
  assert.equal(ui.dayBucketLabel('2026-11-01T04:30:00Z', t, zone, Date.parse('2026-11-02T04:30:00Z')), 'panel.activityToday');
});

test('new deadlines reject skipped and repeated civil minutes and preserve unchanged stored instants', () => {
  const zone = 'America/New_York';
  const instant = ui.dotsAssignmentInstant;
  assert.equal(instant('2026-03-08T02:05', zone), undefined);
  assert.equal(instant('2026-11-01T01:15', zone), undefined);
  assert.equal(instant('2026-02-29T14:00', zone), undefined);
  assert.equal(instant('2026-03-08T03:05', zone), '2026-03-08T07:05:00.000Z');
  assert.equal(instant('2026-11-01T02:15', zone), '2026-11-01T07:15:00.000Z');
  assert.equal(instant('2026-11-01T03:25', 'Asia/Kathmandu'), '2026-10-31T21:40:00.000Z');
  assert.equal(instant('', zone), null);
  for (const original of ['2026-11-01T05:15:29.643Z', '2026-11-01T06:15:49.213Z']) {
    assert.equal(instant('2026-11-01T01:15', zone, original), original);
  }
});
