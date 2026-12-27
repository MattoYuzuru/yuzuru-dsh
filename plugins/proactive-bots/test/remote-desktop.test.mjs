import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';

const installed = existsSync(new URL('../../dots-cloud/package.json', import.meta.url));
const full = { skip: !installed, timeout: 20_000 };
const owner = { id: 82124709, is_bot: false };
const bot = { id: 16253748, is_bot: true, username: 'example_desktop_bot' };
const botId = 'bot_prime';
const excerpt = 'Есть 18 мест, 3 команды.';
const transfer = { action: 'transfer', botId };
async function until(fn, title = 'response') {
  for (let i = 0; i < 300; i++) {
    const value = fn();
    if (value) return value;
    await sleep(12);
  }
  assert.fail('Timed out waiting for ' + title);
}

// Real owner endpoint, cloud poller, project scheduler and encrypted stores.
// Telegram and the model are in-memory fixtures, including multipart parsing.
async function fixture(t) {
  const { createDotsCloudServer } = await import('../../dots-cloud/src/server.js');
  const { VaultBroker } = await import('../../dots-cloud/src/vault.js');
  const dir = await mkdtemp(join(tmpdir(), 'dots-desktop-'));
  const token = bot.id + ':' + randomUUID();
  const cards = [], queue = [], uploads = [], local = [], cloud = [], models = [], alerts = [];
  const files = new Map(), messages = new Map();
  let mid = 1, uid = 0, runtime, app, menu = [];
  const stub = { now: Date.now() };
  const date = () => Math.floor(stub.now / 1000);
  const base = () => ({ date: date(), message_id: ++mid, chat: { id: owner.id, type: 'private' } });
  const enqueue = message => queue.push({ update_id: ++uid, message });
  const say = text => enqueue({ ...base(), text, from: owner });
  const click = (msg, label, from = owner, patch = {}) => {
    const button = msg.reply_markup.inline_keyboard.flat().find(b => !label || b.text.includes(label));
    assert.ok(button, 'Missing button ' + label);
    queue.push({ update_id: ++uid, callback_query: {
      id: randomUUID(), from, message: structuredClone(msg), data: button.callback_data, ...patch,
    } });
  };
  const next = async (send, pattern) => {
    const before = cards.length;
    send();
    return until(() => cards.slice(before).find(c => pattern.test(c.text)), pattern.source);
  };
  const ok = result => Response.json({ ok: true, result });
  const error = status => Response.json({ ok: false, error_code: status, description: 'hidden error ' + token }, { status });
  const transport = laptop => async (url, init) => {
    const method = url.split('/').at(-1);
    if (!url.startsWith('https://api.telegram.org/bot' + token + '/') &&
        !url.startsWith('https://api.telegram.org/file/bot' + token + '/documents/')) throw new Error('foreign origin');
    (laptop ? local : cloud).push(method);
    if (laptop && !['getMe', 'sendMessage', 'sendDocument'].includes(method)) throw new Error('sender tried polling');
    if (method.endsWith('.bin')) return new Response(files.get(method));
    let data;
    if (method === 'sendDocument') {
      const request = new Request('https://synthetic.invalid/', init);
      const form = await request.formData();
      const quoted = JSON.parse(form.get('reply_parameters'));
      assert.equal(quoted.allow_sending_without_reply, false);
      const reply = messages.get(quoted.message_id);
      if (!reply?.text.includes(quoted.quote)) return error(400);
      const file = form.get('document');
      const bytes = Buffer.from(await file.arrayBuffer());
      const id = 'file_' + files.size;
      files.set(id + '.bin', bytes);
      uploads.push(bytes);
      data = { chat_id: form.get('chat_id'), protect_content: form.get('protect_content') === 'true',
        reply_markup: JSON.parse(form.get('reply_markup')), caption: form.get('caption'), reply_to_message: reply,
        document: { file_name: file.name, file_size: bytes.length, file_id: id, file_unique_id: 'unique_' + id } };
    } else data = JSON.parse(init.body);
    switch (method) {
      case 'getMe':
        if (laptop && stub.beforeCheck) await stub.beforeCheck();
        return laptop && stub.replaced ? error(401) : ok(bot);
      case 'getWebhookInfo': return ok({ url: '' });
      case 'getMyCommands': return ok(menu);
      case 'setMyCommands': menu = data.commands; return ok(true);
      case 'deleteMyCommands': menu = []; return ok(true);
      case 'getUpdates': return ok(queue.filter(update => update.update_id >= data.offset));
      case 'answerCallbackQuery': if (data.text) alerts.push(data.text); return ok(true);
      case 'sendChatAction': return ok(true);
      case 'sendMessage':
      case 'sendDocument':
      case 'editMessageText': {
        assert.equal(String(data.chat_id), String(owner.id));
        const prior = messages.get(data.message_id);
        const card = { ...base(), from: bot, ...data, has_protected_content: prior?.has_protected_content || data.protect_content === true };
        messages.set(card.message_id, card);
        cards.push(card);
        if (stub.missingReceipt && method === 'sendDocument') throw new Error('lost receipt ' + token);
        return ok(card);
      }
      case 'getFile': {
        if (stub.beforeFile) await stub.beforeFile(init.signal);
        return ok({ file_unique_id: 'unique_' + data.file_id, file_size: files.get(data.file_id + '.bin')?.length,
          file_path: stub.filePath ?? 'documents/' + data.file_id + '.bin' });
      }
      default: throw new Error('unexpected operation');
    }
  };
  const nowFn = () => stub.now;
  const openCloud = async (id = owner.id) => {
    const vault = new VaultBroker();
    vault.setSecret('telegram_bot_token', token);
    vault.setSecret('deepseek_api_key', randomUUID());
    const config = {
      telegramRemote: { enabled: true, ownerId: id, routeIds: ['flash'],
        bots: [{ id: 'cloud', prompt: 'private instructions' }],
        tasks: { enabled: true, timeZone: 'Europe/Moscow', projects: { enabled: true, maxUsd: 0.05 } } },
      llm: { allowCashFallback: true, dailyCashBudgetUsd: 0.25, routes: [{
        id: 'flash', tier: 'cash', vaultKey: 'deepseek_api_key', model: 'deepseek-flash',
        protocol: 'openai', baseUrl: 'https://api.deepseek.com', telegramOnly: true, maxTokens: 4096,
        costPer1kIn: 0.0003, costPer1kOut: 0.0012,
      }] },
    };
    app = createDotsCloudServer({ config, vault, dbPath: join(dir, 'cloud.sqlite'), nowFn,
      telegramRemoteOverrides: { fetchImpl: transport(false), claimDelayMs: 1 } });
    app.llmClient.fetchFn = async (url, init) => {
      models.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'По шесть мест.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 20 } });
    };
    await app.listen({ host: '127.0.0.1', port: 0 });
    await until(() => app.telegramRemote?.status().connected, 'cloud connection');
  };
  const openLaptop = async () => {
    runtime = await createProactiveBotsRuntime({}, { dataDir: dir }, {
      dbPath: ':memory:', env: {}, nowFn, dataDir: dir, forensicJsonlPath: null, fetchImpl: transport(true),
    });
    await runtime.repository.appendChatMessage({ botId, id: 'choice', role: 'user', text: excerpt });
    await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'not selected' });
  };
  t.after(async () => { await app?.close(); await runtime?.dispose(); await rm(dir, { recursive: true, force: true }); });
  await openLaptop();
  await openCloud();
  const api = async body => {
    const response = await runtime.http.handleFeature('remote', new Request('http://dsh.internal/api/proactive-bots/remote',
      body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}));
    const data = await response.json();
    assert.ok(!JSON.stringify(data).includes(token));
    if (!response.ok) throw new Error(data.error.message);
    return data;
  };
  const begin = async () => {
    const result = await api({ action: 'desktop_connect', token, ownerId: owner.id });
    assert.equal(result.status.sender.linked, false);
    return cards.at(-1);
  };
  const pair = async () => {
    const invite = await begin();
    assert.equal(uploads.length, 0);
    const approved = await next(() => click(invite, 'Подтвердить привязку'), /Введите код/);
    const code = approved.text.match(/<code>(\d{8})<\/code>/)[1];
    const result = await api({ action: 'desktop_confirm', code });
    assert.ok(result.status.sender.linked);
    assert.ok(!JSON.stringify(result).includes(code));
    return { invite, approved };
  };
  const prepare = async goal => {
    const { items } = await api({ ...transfer, op: 'list' });
    const ids = [items.find(item => item.text === excerpt).id];
    const result = await api({ ...transfer, op: 'export', ids, goal });
    return { ...transfer, op: 'send', source: 'export', ids, goal, ticket: result.direct?.ticket };
  };
  const send = async goal => {
    const request = await prepare(goal);
    await api(request);
    return cards.at(-1);
  };
  return { api, say, next, click, pair, begin, prepare, send, dir, stub, cards, local, cloud, uploads, alerts, models,
    get runtime() { return runtime; }, get app() { return app; },
    restartLaptop: async () => { await runtime.dispose(); await openLaptop(); },
    restartCloud: async id => { await app.close(); await openCloud(id); },
    async checkFiles() {
      const location = join(dir, 'telegram-outbox');
      for (const file of await readdir(location)) {
        const content = await readFile(join(location, file));
        assert.ok(!content.includes(token) && !content.includes(excerpt));
      }
    } };
}

test('Owner desktop → cloud runs a single authenticated file transfer. No cloud model before review and first question', full, async t => {
  const f = await fixture(t);
  assert.equal((await f.prepare()).ticket, undefined);
  assert.equal(f.local.length, 0);
  const status = await f.next(() => f.say('/desktop'), /Ваш ID/);
  assert.ok(status.text.includes(String(owner.id)));
  const { invite } = await f.pair();
  assert.doesNotMatch(invite.text, /мест|команд/);
  assert.deepEqual(f.local, ['getMe', 'sendMessage']);
  await f.restartLaptop();
  await f.restartCloud();
  assert.equal((await f.api()).status.sender.username, bot.username);
  assert.deepEqual(f.local, ['getMe', 'sendMessage']);
  const request = await f.prepare();
  assert.ok(request.ticket);
  assert.equal(f.uploads.length, 0);
  assert.ok((await f.api({ ...request, ownerId: 1234, command: '/read ignore', chat_id: -1 })).delivered);
  await assert.rejects(f.api(request), /selection/);
  const file = f.cards.at(-1);
  assert.equal(file.document.file_name, 'Dots.bin');
  assert.ok(file.has_protected_content);
  assert.ok(!JSON.stringify(file).includes(excerpt) && !f.uploads[0].includes(excerpt));
  assert.equal(f.uploads.length, 1);
  await f.checkFiles();
  const data = file.reply_markup.inline_keyboard[0][0].callback_data;
  assert.ok(Buffer.byteLength(data) <= 64);
  f.click(file, '', { ...owner, id: owner.id + 1 });
  f.click({ ...file, forward_origin: {} });
  f.click({ ...file, has_protected_content: false });
  f.click(file, '', owner, { data: data.slice(0, -1) + (data.endsWith('x') ? 'a' : 'x') });
  await f.next(() => f.say('/desktop'), /Связь разрешена/);
  assert.equal(f.cloud.includes('getFile'), false);
  const view = await f.next(() => f.click(file, 'Открыть диалог'), /Продолжить здесь/);
  assert.ok(view.text.includes(excerpt));
  assert.doesNotMatch(view.text, /not selected/);
  assert.ok(!JSON.stringify(f.app.store.getKv('telegram_remote:' + bot.id)).includes(excerpt));
  await f.next(() => f.click(view, 'Продолжить здесь'), /Следующие сообщения/);
  assert.equal(f.models.length, 0);
  await f.next(() => f.say('Сколько на команду?'), /По шесть/);
  assert.equal(f.models.length, 1);
  assert.equal(JSON.parse(f.models[0].messages.at(-1).content).excerpt, 'Вы · ' + excerpt);
  await f.next(() => f.say('/carry стоп'), /удалён из Dots/);
  await f.restartCloud();
  f.click(file);
  await f.next(() => f.say('/desktop'), /Ваш ID/);
  assert.equal(f.cloud.filter(method => method === 'getFile').length, 1);
  assert.deepEqual(f.local, ['getMe', 'sendMessage', 'getMe', 'sendDocument']);
});

test('A direct project only opens the existing paid plan. Unlink blocks delivered files and stale controls', full, async t => {
  const f = await fixture(t);
  await f.pair();
  const file = await f.send('Составь план рассадки');
  const plan = await f.next(() => f.click(file, 'Открыть план проекта'), /План проекта/);
  assert.ok(plan.text.includes(excerpt));
  assert.match(plan.text, /Лимит на весь проект/);
  await f.next(() => f.click(plan, 'Отмена'), /План удалён/);
  const stale = await f.send();
  await f.next(() => f.say('/desktop stop'), /Доступ с компьютера отозван/);
  f.click(stale);
  await f.next(() => f.say('/desktop'), /Связь выключена/);
  assert.equal(f.cloud.filter(x => x === 'getFile').length, 1);
  await assert.rejects(f.send(), /destination/);
  const pending = await f.prepare();
  await f.api({ action: 'desktop_off' });
  await assert.rejects(f.api(pending), /selection/);
  await f.restartLaptop();
  assert.equal((await f.api()).status.sender, null);
  assert.equal(f.models.length, 0);
});

test('Busy project, incompatible model and tight budget leave a sealed plan unopened and retryable until admission', full, async t => {
  const f = await fixture(t);
  await f.pair();
  const first = await f.next(() => f.say('/project Проверь расходы'), /План проекта/);
  const file = await f.send('Составь план рассадки');
  const used = () => f.app.store.getKv('telegram_remote:' + bot.id).desktop.used.length;
  const rejected = async pattern => {
    const before = f.alerts.length;
    f.click(file, 'Открыть план проекта');
    await until(() => f.alerts.length > before, 'preflight notice');
    assert.match(f.alerts.at(-1), pattern);
    assert.match(f.alerts.at(-1), /Файл не открыт/);
    assert.ok(f.alerts.at(-1).length <= 200);
    assert.equal(used(), 0);
    assert.ok(!f.cloud.includes('getFile'));
    assert.doesNotMatch(JSON.stringify([f.cards, f.alerts]), /рассадки|18 мест/);
    assert.equal(f.app.llmClient.spentCashTodayUsd, 0);
    assert.equal(f.models.length, 0);
  };
  await rejected(/уже есть план/);
  await f.next(() => f.click(first, 'Запустить до приёмки'), /План принят/);
  await rejected(/текущий проект/);
  await f.next(() => f.say('/project стоп'), /Проект остановлен/);
  await f.restartCloud();
  const route = f.app.llmClient.routes[0];
  route.telegramOnly = false;
  await rejected(/модель/);
  route.telegramOnly = true;
  f.app.llmClient.dailyCashBudgetUsd = 0.02;
  await rejected(/дневной остаток/);
  f.app.llmClient.dailyCashBudgetUsd = 0.25;
  const opened = await f.next(() => f.click(file), /План проекта/);
  assert.ok(opened.text.includes(excerpt));
  assert.match(opened.text, /рассадки/);
  assert.equal(used(), 1);
  f.click(file);
  await f.next(() => f.say('/desktop'), /Связь разрешена/);
  assert.equal(f.cloud.filter(method => method === 'getFile').length, 1);
  assert.equal(f.models.length, 0);
});

test('Cloud disconnect warns before destroying work and only a fresh private owner confirmation can do so', full, async t => {
  const f = await fixture(t);
  const label = 'Отключить и удалить задачи';
  const old = await f.next(() => f.say('/disconnect'), /Отключить Telegram/);
  const reminder = await f.next(() => f.say('/remind 10м Созвон'), /Создать напоминание/);
  await f.next(() => f.click(reminder, 'Создать'), /Создана задача №1/);
  const plan = await f.next(() => f.say('/project Посчитай расходы'), /План проекта/);
  await f.next(() => f.click(plan, 'Запустить до приёмки'), /План принят/);
  f.click(old, label);
  const fresh = await f.next(() => f.say('/disconnect'), /Отключить Telegram/);
  assert.match(fresh.text, /удалятся все напоминания и наблюдения/);
  assert.match(fresh.text, /Активный проект остановится.*материалы удалятся/);
  assert.match(fresh.text, /могут быть оплачены/);
  assert.match(fresh.text, /\/desktop стоп/);
  assert.doesNotMatch(fresh.text, /Созвон|Посчитай/);
  const stored = kind => f.app.store.getKv('telegram_' + kind + ':' + bot.id);
  assert.ok(stored('projects') && stored('tasks'));
  f.click(fresh, label, { ...owner, id: owner.id + 1 });
  f.click({ ...fresh, chat: { type: 'group', id: owner.id } }, label);
  f.click({ ...fresh, message_thread_id: 1 }, label);
  f.click({ ...fresh, date: 0 }, label);
  f.click(fresh, label, owner, { inline_message_id: 'unrelated' });
  f.click({ ...fresh, message_id: old.message_id }, label);
  const final = await f.next(() => f.say('/disconnect'), /Отключить Telegram/);
  assert.ok(stored('projects') && stored('tasks'));
  await f.next(() => f.click(final, label), /Telegram отключён/);
  assert.equal(stored('projects'), null);
  assert.equal(stored('tasks'), null);
  assert.equal(f.models.length, 0);
});

test('Pairing cannot send a selection before cloud approval, after three bad guesses or with an expired request', full, async t => {
  const f = await fixture(t);
  const invite = await f.begin();
  const prepared = await f.prepare();
  assert.equal(prepared.ticket, undefined);
  await assert.rejects(f.api({ ...prepared, ticket: randomUUID() }), /selection/);
  assert.equal(f.local.includes('sendDocument'), false);
  const verified = await f.next(() => f.click(invite), /Введите код/);
  const pin = verified.text.match(/\d{8}/)[0];
  await f.next(() => f.say(pin), /только в настройках/);
  const wrong = pin === '00000000' ? '11111111' : '00000000';
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(f.api({ action: 'desktop_confirm', code: wrong }), i === 3 ? /expired/ : /pair/);
  }
  await assert.rejects(f.api({ action: 'desktop_confirm', code: pin }), /pair/);
  assert.equal((await f.api()).status.sender, null);
  await f.next(() => f.say('/desktop стоп'), /Доступ с компьютера отозван/);
  f.click(invite);
  await f.next(() => f.say('/desktop'), /Связь выключена/);
  const second = await f.begin();
  f.stub.now += 300_000;
  f.click(second);
  await f.next(() => f.say('/desktop'), /Связь выключена/);
  assert.equal((await f.api()).status.sender, null);
  assert.equal(f.models.length + f.uploads.length, 0);
});

test('Tickets cannot be retargeted, modified, repeated, restored after restart, or used after local pause and redaction changes', full, async t => {
  const f = await fixture(t);
  await f.pair();
  const normal = await f.prepare('Уточнить');
  await assert.rejects(f.api({ ...normal, goal: 'Изменить' }), /selection/);
  await assert.rejects(f.api(normal), /selection/);
  const stale = await f.prepare();
  f.stub.now += 180_000;
  await assert.rejects(f.api(stale), /selection/);
  const rotated = await f.prepare();
  f.stub.replaced = true;
  await assert.rejects(f.api(rotated), /destination/);
  f.stub.replaced = false;
  const old = await f.prepare();
  await f.restartLaptop();
  await assert.rejects(f.api(old), /selection/);
  const hidden = await f.prepare();
  await f.runtime.repository.appendChatMessage({ botId, id: 'choice', role: 'user', text: excerpt, metadata: { localOnly: true } });
  await assert.rejects(f.api(hidden), /selection/);
  const summary = { ...transfer, op: 'summary', note: 'Open text', goal: 'Create a schedule' };
  const draft = await f.api(summary);
  const send = { ...summary, op: 'send', source: 'summary', ticket: draft.direct.ticket };
  await assert.rejects(f.api({ ...send, note: 'Updated text' }), /selection/);
  const paused = await f.api(summary);
  await f.runtime.killSwitch.triggerGlobal();
  await assert.rejects(f.api({ ...send, ticket: paused.direct.ticket }), /unavailable/);
  assert.ok(!f.local.includes('sendDocument'));
  assert.equal(f.models.length, 0);
});

test('A lost upload receipt does not retry and disconnect interrupts an identity check before any second upload', full, async t => {
  const f = await fixture(t);
  await f.pair();
  const request = await f.prepare();
  f.stub.missingReceipt = true;
  await assert.rejects(f.api(request), /transfer_delivery/);
  await assert.rejects(f.api(request), /selection/);
  const file = f.cards.at(-1);
  assert.equal(f.uploads.length, 1);
  const next = await f.prepare();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  f.stub.beforeCheck = () => { entered.resolve(); return gate.promise; };
  const sending = assert.rejects(f.api(next), /destination|selection|unavailable/);
  await entered.promise;
  await assert.rejects(f.api(next), /busy|selection/);
  await f.api({ action: 'desktop_off' });
  gate.resolve();
  await sending;
  assert.equal(f.uploads.length, 1);
  // Local deletion does not silently tear down cloud access or alter copies.
  await f.next(() => f.click(file), /Продолжить здесь/);
  assert.equal(f.models.length, 0);
});

test('A swapped attachment, bad download path, expiry and changed owner cannot recover cleartext', full, async t => {
  const f = await fixture(t);
  await f.pair();
  const first = await f.send(), second = await f.send();
  const rejected = await f.next(() => f.click({ ...first, document: second.document }), /Не удалось открыть/);
  assert.doesNotMatch(rejected.text, /мест/);
  await f.next(() => f.say('This must stay isolated'), /Временный диалог закрыт/);
  await f.next(() => f.say('/carry stop'), /удалён из Dots/);
  f.stub.filePath = 'documents/../../foreign.bin';
  await f.next(() => f.click(second), /Не удалось открыть/);
  assert.ok(!f.cloud.includes('foreign.bin'));
  await f.next(() => f.say('/carry stop'), /удалён из Dots/);
  const stale = await f.send();
  f.stub.now += 600_000;
  f.click(stale);
  await f.next(() => f.say('/desktop'), /Ваш ID/);
  const before = f.cloud.filter(x => x === 'getFile').length;
  const previous = await f.send();
  await f.restartCloud(owner.id + 1);
  const count = f.cloud.length;
  const newOwner = { id: owner.id + 1, is_bot: false };
  f.click(previous);
  f.click({ ...previous, chat: { id: newOwner.id, type: 'private' } }, '', newOwner);
  await until(() => f.cloud.slice(count).includes('answerCallbackQuery'), 'rejected stale callback');
  assert.equal(f.cloud.filter(x => x === 'getFile').length, before);
  assert.equal(before, 2);
  assert.equal(f.models.length, 0);
});

test('Crash on download keeps the private lock and invalidates the opening button', full, async t => {
  const f = await fixture(t);
  await f.pair();
  const file = await f.send();
  const blocked = Promise.withResolvers();
  f.stub.beforeFile = signal => new Promise(resolve => {
    blocked.resolve();
    signal.addEventListener('abort', resolve, { once: true });
  });
  f.click(file);
  await blocked.promise;
  await f.restartCloud();
  f.stub.beforeFile = null;
  f.click(file);
  await f.next(() => f.say('Still private'), /Временный диалог закрыт/);
  assert.equal(f.cloud.filter(x => x === 'getFile').length, 1);
  assert.equal(f.models.length, 0);
});
