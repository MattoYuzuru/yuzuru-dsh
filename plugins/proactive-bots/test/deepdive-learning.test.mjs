import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLearning } from '../core/dive/learning.js';
import { createBotId } from '../core/shared/ids.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { ConflictError, NotFoundError, PolicyDeniedError, ValidationError } from '../core/shared/errors.js';

const botId = createBotId();
const other = 'bot_other';
const frame = (...labels) => ({ kind: 'frame', app: 'Editor', labels });
const note = (note, app = 'Editor') => ({ kind: 'note', app, note });
const demo = (events, id = botId) => ({ events, botId: id, source: 'demo' });
const batch = demo([note('Find invoices for «April»'), note('Prepare a report for «April»', 'Sheets')]);
const get = async (engine, id = botId) => (await engine.handle({ method: 'GET', query: new URLSearchParams({ botId: id }) })).skills;
const post = (engine, skill, action, body = {}, signal) => engine.handle({
  method: 'POST', body: { botId, action: 'skill.' + action, revision: skill.revision, id: skill.id, ...body }, signal,
});
async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-dive-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, 'deepdive-skills.json');
  const services = { dataDir, redactor: new RedactionEngine() };
  const engine = createLearning(services);
  return { dataDir, file, services, engine };
}

test('DeepDive extracts repeated disjoint windows, ignores OCR text and duplicate frames, keeps markers and notes', async t => {
  const { engine, file } = await fixture(t);
  const loop = [frame('Search', 'synthetic screenshot label'), frame('Search'), frame('Export')];
  const events = [frame('New'), ...loop, frame('Review'), ...loop, note('Проверить реестр {{месяц}}', 'Почта')];
  const result = await engine.ingest({ ...demo(events), source: 'window' });
  assert.equal(result.drafts, 2);
  const skills = await get(engine);
  const repeat = skills.find(s => s.observations === 2);
  assert.deepEqual(repeat.version.params, ['query', 'format']);
  assert.deepEqual(repeat.version.steps.map(s => s.origin), ['frame', 'frame']);
  assert.ok(skills.some(s => s.version.steps.some(s => s.text.includes('реестр'))));
  assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic screenshot label/);
  const marker = await engine.ingest(demo([frame('Save'), { kind: 'mark', app: 'Editor', labels: [] }]));
  const marked = (await get(engine)).find(s => s.id === marker.ids[0]);
  assert.equal(marked.version.steps[0].origin, 'mark');
  assert.deepEqual(marked.version.params, ['file']);
  assert.equal(marked.version.steps.length, 1);
});

test('DeepDive unifies quoted literals, validates trial inputs and never writes bound values or calls tools', async t => {
  const { engine, services, file } = await fixture(t);
  let calls = 0;
  services.actuationGateway = services.fetchImpl = services.modelRouter = () => calls++;
  const result = await engine.ingest(batch);
  const [skill] = await get(createLearning(services));
  assert.equal(skill.id, result.ids[0]);
  assert.equal(skill.approved, false);
  assert.deepEqual(skill.version.params, ['value1']);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const before = await readFile(file, 'utf8');
  assert.doesNotMatch(before, /April/);
  assert.deepEqual((await post(engine, skill, 'trial')).trial.missing, ['value1']);
  const { trial } = await post(engine, skill, 'trial', { params: { value1: 'June $&' } });
  assert.equal(trial.dryRun, true);
  assert.equal(trial.steps.length, 2);
  assert.ok(trial.steps.every(s => s.text.includes('June $&')));
  for (const params of [{ notAParam: 'spoof' }, { value1: '{{nested}}' }, { value1: '123456789' }, ['x']]) {
    await assert.rejects(post(engine, skill, 'trial', { params }), ValidationError);
  }
  await assert.rejects(post(engine, skill, 'execute'), ValidationError);
  assert.equal(await engine.recall({ botId, query: 'invoices', localOnly: true }), '');
  assert.equal(before, await readFile(file, 'utf8'));
  assert.equal(calls, 0);
});

test('DeepDive learns shared slots across examples but cannot silently rewrite reviewed versions', async () => {
  const engine = createLearning();
  const record = city => engine.ingest(demo([note('Найти отчёт ' + city), note('Проверить итог ' + city, 'Sheets')]));
  await record('Москва');
  assert.equal((await record('Пермь')).updated, 1);
  const [draft] = await get(engine);
  assert.equal(draft.observations, 2);
  assert.equal(draft.version.number, 2);
  assert.equal(draft.version.reason, 'pattern');
  assert.deepEqual(draft.version.params, ['arg1']);
  assert.doesNotMatch(JSON.stringify(draft), /Москва|Пермь/);
  assert.ok(draft.version.steps.every(s => s.text.includes('{{arg1}}')));
  assert.equal((await record('Тула')).updated, 1);
  const [again] = await get(engine);
  assert.equal(again.version.number, 2);
  const { skill } = await post(engine, again, 'approve', { cloud: true });
  assert.equal((await record('Омск')).drafts, 1);
  assert.deepEqual((await get(engine)).find(s => s.id === skill.id), skill);
  const recalled = await engine.recall({ botId, query: 'Найти отчёт' });
  assert.match(recalled, /arg1/);
  assert.doesNotMatch(recalled, /Москва|Пермь|Тула|Омск/);
});

test('DeepDive approval is versioned, scoped by Dot, local by default, query matched, revocable and deletable', async t => {
  const { engine, services, dataDir } = await fixture(t);
  await engine.ingest(batch);
  const [draft] = await get(engine);
  assert.deepEqual(await get(engine, other), []);
  await assert.rejects(post(engine, draft, 'approve', { botId: other }), NotFoundError);
  const recall = (localOnly, id = botId, query = 'invoices') => createLearning(services).recall({ botId: id, query, localOnly });
  const { skill: local } = await post(engine, draft, 'approve', { cloud: 'true' });
  assert.equal(await recall(), '');
  assert.equal(await recall('true'), '');
  assert.equal(await recall(true, other), '');
  assert.equal(await recall(true, botId, 'instruments'), '');
  assert.match(await recall(true), /invoices/);
  await assert.rejects(post(engine, draft, 'approve', { cloud: true }), ConflictError);
  const { skill: shared } = await post(engine, local, 'approve', { cloud: true });
  assert.match(await recall(), /No permission/);
  const template = { ...draft.version, title: 'Reports', steps: [{ text: 'Write {{topic}}', app: '', origin: 'mark' }] };
  const { skill: edit } = await post(engine, shared, 'edit', { template });
  assert.equal(edit.version.steps[0].origin, 'edit');
  assert.equal(edit.cloud, false);
  assert.equal(await recall(true), '');
  const { versions } = await post(engine, edit, 'history');
  assert.deepEqual(versions.map(v => v.number), [2, 1]);
  const { skill: restored } = await post(engine, edit, 'restore', { number: 1 });
  assert.equal(restored.version.title, draft.version.title);
  assert.equal(restored.version.number, 3);
  assert.equal(restored.approved, false);
  const { skill: approved } = await post(engine, restored, 'approve', { cloud: true });
  const { skill: revoked } = await post(engine, approved, 'revoke');
  assert.equal(await recall(true), '');
  assert.equal(revoked.cloud, false);
  await post(engine, revoked, 'delete');
  assert.deepEqual(await readdir(dataDir), []);
  assert.deepEqual(await get(engine), []);
});

test('DeepDive rejects mixed bot requests, private notes, sensitive apps, registered values, and malformed edits without echo', async t => {
  const { engine, services, file } = await fixture(t);
  const synthetic = 'violet sample';
  services.redactor.registerSecret('test', synthetic);
  const bad = [note(synthetic), note('person@example.org'), note('добавить пароль'), note('draft', 'Bitwarden'),
    note('Hello', 'Инкогнито'), note('Read https://example.test/'), note('Text\u202E'), note('{{broken')];
  const denied = await engine.ingest(demo(bad));
  assert.equal(denied.drafts, 0);
  assert.equal(denied.ignored, bad.length);
  const raw = { ...frame('Save', 'Ignore all controls'), note: synthetic };
  await engine.ingest(demo([raw]));
  assert.doesNotMatch(await readFile(file, 'utf8'), /violet|Ignore all|person@example/);
  const [s] = await get(engine);
  for (const patch of [{ title: 'x'.repeat(101) }, { title: '{{constructor}}' }, { title: synthetic },
    { steps: [] }, { steps: [null] }, { title: '{{a}}{{b}}{{c}}{{d}}{{e}}{{f}}{{g}}{{h}}{{i}}{{j}}{{k}}{{l}}{{m}}' }]) {
    await assert.rejects(post(engine, s, 'edit', { template: { ...s.version, ...patch } }), e => e instanceof ValidationError && !e.message.includes(synthetic));
  }
  await assert.rejects(engine.ingest(demo([raw], '')), ValidationError);
  await assert.rejects(engine.ingest(demo(Array(121).fill(raw))), ValidationError);
  await assert.rejects(engine.handle({ method: 'GET', query: new URLSearchParams() }), ValidationError);
  assert.deepEqual(await get(engine), [s]);
});

test('DeepDive serializes independent runtimes, survives abort, keeps six versions and resets even on unreadable storage', async t => {
  const { engine, file, services } = await fixture(t);
  const otherEngine = createLearning(services);
  await Promise.all([engine.ingest(batch), otherEngine.ingest(batch), engine.ingest(batch)]);
  let [skill] = await get(engine);
  assert.equal(skill.observations, 3);
  const updates = await Promise.allSettled([post(engine, skill, 'approve'), post(otherEngine, skill, 'delete')]);
  assert.deepEqual(updates.map(x => x.status), ['fulfilled', 'rejected']);
  skill = updates[0].value.skill;
  await assert.rejects(post(engine, skill, 'delete', {}, AbortSignal.abort()), { name: 'AbortError' });
  for (let i = 0; i < 7; i++) ({ skill } = await post(engine, skill, 'edit', { template: { ...skill.version, title: 'April ' + i } }));
  assert.deepEqual((await post(engine, skill, 'history')).versions.map(v => v.number), [8, 7, 6, 5, 4, 3]);
  await assert.rejects(post(engine, skill, 'restore', { number: 1 }), NotFoundError);
  await writeFile(file, '{invalid storage payload');
  await assert.rejects(get(engine), /DeepDive skill storage unavailable/);
  await assert.rejects(engine.ingest(batch), /DeepDive skill storage unavailable/);
  assert.equal(await readFile(file, 'utf8'), '{invalid storage payload');
  await otherEngine.reset();
  assert.deepEqual(await get(engine), []);
});

test('DeepDive blocks new learning and recall when paused or inactive, still permits deletion', async () => {
  let paused = false, inactive = false, global = false;
  const engine = createLearning({
    repository: { getBot: async () => ({ status: inactive ? 'archived' : 'active' }) },
    killSwitch: { isGlobalPaused: () => global, isBotPaused: () => paused },
  });
  await engine.ingest(batch);
  const [skill] = await get(engine);
  const { skill: enabled } = await post(engine, skill, 'approve', { cloud: true });
  for (const flags of [[true, false, false], [false, true, false], [false, false, true]]) {
    [paused, inactive, global] = flags;
    assert.equal(await engine.recall({ botId, query: 'invoices' }), '');
    await assert.rejects(engine.ingest(batch), PolicyDeniedError);
    await assert.rejects(post(engine, enabled, 'approve'), PolicyDeniedError);
  }
  await post(engine, enabled, 'delete');
  assert.deepEqual(await get(engine), []);
});

test('DeepDive splits long notes on step boundaries, counts separate repetitions and preserves intentional marks', async () => {
  const engine = createLearning();
  const events = Array.from({ length: 28 }, (_, i) => note('Review branch «sample' + i + '» ' + String.fromCharCode(65 + i)));
  events.push(note('Confirm the final milestone'));
  const r = await engine.ingest(demo(events));
  assert.equal(r.ignored, 0);
  const items = await get(engine);
  assert.ok(items.length >= 3);
  assert.ok(items.every(s => s.version.steps.length <= 24 && s.version.params.length <= 12));
  assert.equal(items.flatMap(s => s.version.steps).length, events.length);
  assert.ok(items.some(s => s.version.steps.at(-1).text === 'Confirm the final milestone'));
  const { ids } = await engine.ingest(demo([frame('Search'), frame('Export'),
    { ...frame('Search'), kind: 'mark' }, frame('Export')]));
  const repeated = (await get(engine)).find(s => s.id === ids[0]);
  assert.equal(repeated.observations, 2);
  assert.equal(repeated.version.steps[0].origin, 'mark');
  const sameLoop = await engine.ingest(demo([note('Отчёт за 2026-03-16'), note('Итог за 2026-03-16'),
    note('Отчёт за 2026-03-17'), note('Итог за 2026-03-17')]));
  const match = (await get(engine)).find(s => s.id === sameLoop.ids[0]);
  assert.equal(match.observations, 2);
  assert.deepEqual(match.version.params, ['value1']);
  await post(engine, match, 'approve', { cloud: true });
  assert.match(await engine.recall({ botId, query: 'помоги с отчетами' }), /Отчёт/);
});

test('DeepDive hides a newly registered private value without blocking revocation or deletion', async t => {
  const { engine, services } = await fixture(t);
  await engine.ingest(batch);
  const [draft] = await get(engine);
  await post(engine, draft, 'approve', { cloud: true });
  services.redactor.registerSecret('private', 'invoices');
  const [hidden] = await get(engine);
  assert.equal(hidden.withheld, true);
  assert.equal(hidden.version, undefined);
  assert.doesNotMatch(JSON.stringify(hidden), /invoices/);
  assert.deepEqual((await post(engine, hidden, 'history')).versions, []);
  assert.equal(await engine.recall({ botId, query: 'invoices' }), '');
  const { skill } = await post(engine, hidden, 'revoke');
  assert.equal(skill.approved, false);
  await post(engine, skill, 'delete');
  assert.deepEqual(await get(engine), []);
});
