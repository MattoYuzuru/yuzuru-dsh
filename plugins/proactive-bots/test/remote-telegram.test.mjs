import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { createFeature } from '../core/features/remote.js';
import { TelegramRemote } from '../core/remote/shared/telegram.js';
import { answers, commands } from '../core/remote/shared/panels.js';

const ownerId = 777000111;
const bot = { id: 88001122, is_bot: true, username: 'test_dots_bot' };
const token = String(bot.id) + ':' + randomBytes(27).toString('base64url');

async function until(predicate, note = 'expected state') {
  for (let i = 0; i < 250; i++) {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  }
  assert.fail('Timed out waiting for ' + note);
}

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'telegram-remote-'));
  const api = { log: [], out: [], queue: [], commands: [], files: new Map(), webhook: '', code: null };
  let uid = 0, mid = 5000;
  let time = Date.now();
  const server = createServer(async (req, res) => {
    const method = req.url.slice(1);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    api.log.push({ method, data });
    const send = result => res.end(JSON.stringify({ ok: true, result }));
    if (options.respond?.({ method, data, res, send })) return;
    if (api.code?.method === method) {
      const code = api.code.status;
      api.code = null;
      res.writeHead(code);
      return res.end(JSON.stringify({ ok: false, error_code: code, description: 'MUST NOT ESCAPE ' + token, parameters: { retry_after: 1 } }));
    }
    switch (method) {
      case 'getMe': return send(bot);
      case 'getWebhookInfo': return send({ url: api.webhook });
      case 'getMyCommands': return send(api.commands);
      case 'setMyCommands': api.commands = data.commands; return send(true);
      case 'deleteMyCommands': api.commands = []; return send(true);
      case 'getUpdates': return send(api.queue.splice(0));
      case 'getFile': return send({ file_path: api.files.get(data.file_id)?.path });
      case 'answerCallbackQuery':
      case 'sendChatAction': return send(true);
      case 'sendMessage':
      case 'editMessageText': {
        const card = { ...data, message_id: data.message_id ?? ++mid };
        api.out.push(card);
        return send({ message_id: card.message_id });
      }
      default: {
        const file = [...api.files.values()].find(f => f.path === method);
        if (file) return res.end(file.bytes);
        res.writeHead(400); return res.end();
      }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.telegram.org');
    assert.equal(init.redirect, 'error');
    const prefix = parsed.pathname.startsWith('/file/') ? '/file/bot' : '/bot';
    if (!parsed.pathname.startsWith(prefix + token + '/')) throw new Error('unexpected path');
    const path = parsed.pathname.slice(prefix.length + token.length);
    if (options.intercept) {
      const response = options.intercept(path, init);
      if (response) return response;
    }
    return fetch('http://127.0.0.1:' + server.address().port + path, init);
  };
  const make = (text, extra = {}) => ({
    update_id: ++uid, message: { date: Math.floor(time / 1000), message_id: uid,
      chat: { id: ownerId, type: 'private' }, from: { id: ownerId, is_bot: false }, text, ...extra },
  });
  const click = (card, label) => {
    const button = card.reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(button, 'button ' + label);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64);
    return { update_id: ++uid, callback_query: {
      id: String(uid), data: button.callback_data, from: { id: ownerId, is_bot: false },
      message: { from: bot, chat: { type: 'private', id: ownerId }, message_id: card.message_id },
    } };
  };
  const responses = [];
  const models = [{ id: 'glm-5.3-flash', inputModalities: ['text', 'image'], reasoning: { efforts: ['medium', 'high'] } }];
  const services = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai'], listModels: () => models,
    prepareCall: (config, signal, tune) => ({
      config: tune(config, models[0]), inputModalities: models[0].inputModalities,
      async *stream(input) {
        responses.push(input);
        await options.beforeReply?.(input);
        yield { type: 'text-delta', text: 'Привет **мир** <опасно> & ' + token };
      },
    }),
  } }, { dataDir }, { dbPath: ':memory:', env: {}, forensicJsonlPath: null });
  const create = () => createFeature(services, { dataDir, fetchImpl, nowFn: () => time, claimDelayMs: 1, ...options });
  let feature = create();
  const get = async () => (await feature.handle({ method: 'GET' })).status;
  const post = (action, values = {}) => feature.handle({ method: 'POST', body: { action, ...values } });
  const connect = async () => {
    await post('connect', { token, ownerId });
    await until(async () => (await get()).connected, 'connection');
  };
  const next = async (update, expected = /./) => {
    const before = api.out.length;
    api.queue.push(update);
    return until(() => api.out.slice(before).find(card => expected.test(card.text)), 'matching message');
  };
  const restart = async () => {
    await feature.dispose();
    feature = create();
    await feature.start();
  };
  t.after(async () => {
    await feature.dispose();
    await services.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await feature.start();
  return { api, dataDir, services, responses, make, next, get, post, click, connect, restart, create, fetchImpl,
    tick: ms => { time += ms; }, reset: () => feature.reset() };
}

test('loopback Telegram → paired owner → inline model + effort → real isolated Dots chat → restart and revocation', async t => {
  const { api, dataDir, get, post, make, next, click, responses, services, restart } = await fixture(t);
  assert.equal((await get()).enabled, false);
  assert.equal(api.log.length, 0);
  const started = await post('connect', { token });
  assert.equal(started.pairingCode.length, 24);
  await until(async () => (await get()).connected);
  assert.deepEqual(api.commands, commands('local'));
  api.queue.push(make('/start ' + started.pairingCode, { chat: { type: 'group', id: ownerId } }),
    make('/start invalid'), make('this is not yet a trusted message'), make('/start ' + started.pairingCode));
  await until(async () => (await get()).pendingOwnerId);
  assert.equal(api.out.length, 0);
  assert.equal(responses.length, 0);
  await assert.rejects(post('confirm', { ownerId: ownerId + 1 }), /telegram_pair/);
  await post('confirm', { ownerId });
  await until(async () => (await get()).connected);
  const home = await next(make('/start'));
  assert.ok(home.protect_content);
  assert.equal(home.chat_id, String(ownerId));
  const models = await next(click(home, 'Модель'), /Модель ответа/);
  const chosen = await next(click(models, 'glm-5.3-flash'), /glm-5\.3-flash/);
  const levels = await next(click(chosen, 'Глубина'), /Глубина/);
  await next(click(levels, 'Высокая'), /Высокая/);
  assert.equal((await get()).effort, 'high');
  const ask = make('Дай ответ');
  const reply = await next(ask, /Привет/);
  assert.match(reply.text, /<b>мир<\/b> &lt;опасно&gt; &amp;/);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].reasoningEffort, 'high');
  assert.equal(responses[0].tools, undefined);
  assert.equal(JSON.stringify([...responses, ...api.log, await get(), await services.repository.getSettings()]).includes(token), false);
  const privateDir = join(dataDir, 'telegram-remote');
  for (const name of await readdir(privateDir)) {
    const file = join(privateDir, name);
    if (process.getuid) assert.equal((await stat(file)).mode & 0o077, 0);
    const raw = await readFile(file);
    for (const item of [token, String(ownerId), started.pairingCode, 'Дай ответ']) assert.equal(raw.includes(item), false);
  }
  await restart();
  await until(async () => (await get()).connected);
  assert.equal((await get()).effort, 'high');
  api.queue.push(ask);
  await next(make('/history'), /Дай ответ/);
  assert.equal(responses.length, 1);
  assert.ok(api.log.some(row => row.method === 'getUpdates' && row.data.offset === ask.update_id + 1));
  assert.equal((await post('revoke')).released, true);
  assert.deepEqual(api.commands, []);
  assert.equal((await readdir(privateDir)).includes('remote.key'), false);
  await restart();
  assert.equal((await get()).enabled, false);
  assert.equal((await get()).ownerId, null);
});

test('rejects sender/chat mismatches, business and forwarded messages, stale callbacks and crossed mode before execution', async t => {
  const { api, connect, get, make, click, next, responses } = await fixture(t);
  await connect();
  const home = await next(make('/start'));
  const stale = click(home, 'Модель');
  const tampered = structuredClone(stale);
  tampered.callback_query.message.message_id++;
  api.queue.push(tampered, make('foreign', { from: { id: 12, is_bot: false } }),
    make('group', { chat: { type: 'group', id: ownerId } }),
    make('foreign-private', { chat: { type: 'private', id: 13 }, from: { id: 13, is_bot: false } }),
    make('bot', { from: { id: ownerId, is_bot: true } }),
    make('forward', { forward_origin: { type: 'hidden_user' } }),
    make('business', { business_connection_id: 'connected' }),
    make('pre-connect', { date: 1 }));
  await next(make('/status'));
  assert.equal(responses.length, 0);
  assert.equal(api.out.length, 2);
  assert.ok(api.log.find(row => row.method === 'answerCallbackQuery').data.text);
  api.commands = commands('cloud');
  api.queue.push(make('should not execute'));
  await until(async () => (await get()).error === 'conflict');
  assert.equal(responses.length, 0);
  assert.equal((await get()).connected, false);
});

test('preflight leaves third-party webhook or command menus untouched and masks Telegram errors', async t => {
  const { api, post, get } = await fixture(t);
  api.webhook = 'https://example.invalid/in-use';
  await assert.rejects(post('connect', { token, ownerId }), /telegram_webhook/);
  api.webhook = '';
  api.commands = [{ command: 'my_command', description: 'mine' }];
  await assert.rejects(post('connect', { token, ownerId }), /telegram_menu/);
  api.commands = commands('cloud');
  await assert.rejects(post('connect', { token, ownerId }), /telegram_conflict/);
  api.code = { method: 'getMe', status: 401 };
  await assert.rejects(post('connect', { token, ownerId }), err => err.message === 'telegram_token' && !JSON.stringify(err).includes(token));
  await assert.rejects(post('connect', { token, ownerId: 'everyone' }), /telegram_owner/);
  await assert.rejects(post('connect', { token: 'bad' }), /telegram_token/);
  assert.equal(api.log.some(r => !r.method.startsWith('get')), false);
  assert.equal((await get()).enabled, false);
});

function adapter(ask) {
  return {
    describe: async () => ({ bots: [{ id: 'a', title: 'Dot' }], models: [{ id: 'm', efforts: [] }],
      botId: 'a', modelId: 'm', paused: false, effort: '' }),
    ask,
  };
}

test('only private media is fetched; select bounded photo size, check paths, transcribe Ogg and video notes', async t => {
  const received = [];
  const { api, make, next, connect, get } = await fixture(t, { adapter: adapter(async ({ media, text }) => {
    received.push({ media, text });
    return { text: 'готово', transcript: media.kind === 'photo' ? undefined : 'распознано' };
  }) });
  await connect();
  api.files.set('photo', { path: 'photos/one.jpg', bytes: Buffer.from([255, 216, 255, 42]) });
  api.files.set('audio', { path: 'voice/abc.oga', bytes: Buffer.from('OggS-voice') });
  api.files.set('video', { path: 'video_notes/one.mp4', bytes: Buffer.from('0000ftypmp4') });
  api.files.set('escape', { path: '../outside', bytes: Buffer.from('OggS') });
  api.queue.push(make(undefined, { from: { id: 12, is_bot: false }, voice: { file_id: 'audio', duration: 1 } }));
  for (const contents of [
    { photo: [{ file_id: 'large', file_size: 5000000, width: 999, height: 999 },
      { file_id: 'oversized', width: 8192, height: 8192 }, { width: 600, height: 600 },
      { file_id: 'thumbnail', width: 100, height: 100 }, { file_id: 'photo', width: 400, height: 400 }], caption: 'опиши' },
    { voice: { file_id: 'audio', duration: 1 } },
    { video_note: { file_id: 'video', duration: 6 } },
  ]) {
    const response = await next(make(undefined, contents), /готово/);
    if (!contents.photo) assert.match(response.text, /распознано/);
    await until(async () => !(await get()).running);
  }
  for (const voice of [{ file_id: 'escape', duration: 1 }, { file_id: 'audio', duration: 181 }, { file_id: 'audio', file_size: 13000000, duration: 1 }]) {
    await next(make(undefined, { voice }), /12 МБ/);
    await until(async () => !(await get()).running);
  }
  for (const invalid of [{ voice: { file_id: 'audio', duration: '5' } },
    { video_note: { file_id: 'video', duration: 2 }, photo: [{ file_id: 'photo' }] },
    { photo: { file_id: 'photo' } }, { photo: [{ file_id: 'photo', file_size: -1 }] }]) {
    await next(make(undefined, invalid), /12 МБ/);
    await until(async () => !(await get()).running);
  }
  assert.deepEqual(received.map(r => [r.media.kind, r.media.mime, r.text]), [
    ['photo', 'image/jpeg', 'опиши'], ['voice', 'audio/ogg', ''], ['video_note', 'video/mp4', ''],
  ]);
  assert.deepEqual(api.log.filter(row => row.method === 'getFile').map(row => row.data.file_id), ['photo', 'audio', 'video', 'escape']);
});

test('concurrent cancellation and revocation fence retries, including commands already queued', async t => {
  let interrupted = 0;
  const { api, make, next, connect, get, click, restart } = await fixture(t, { adapter: adapter(async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    interrupted++;
    return { text: 'must not escape' };
  }) });
  await connect();
  const progress = await next(make('long task'));
  await next(click(progress, 'Остановить'), /остановлен/);
  await until(async () => !(await get()).running);
  assert.equal(interrupted, 1);
  const confirm = await next(make('/disconnect'), /Отключить Telegram/);
  assert.doesNotMatch(confirm.text, /напоминания|проект|\/desktop/);
  api.queue.push(click(confirm, 'Отключить'), make('forbidden'));
  await until(async () => !(await get()).enabled);
  await restart();
  assert.equal((await get()).enabled, false);
  assert.ok(!JSON.stringify(api.out).includes('must not escape'));
});

test('a concurrent local runtime cannot read or replace an active binding; reset purges the persisted key', async t => {
  const { connect, create, reset, restart, get } = await fixture(t);
  await connect();
  const other = create();
  await other.start();
  const status = (await other.handle({ method: 'GET' })).status;
  assert.equal(status.enabled, false);
  assert.equal(status.error, 'storage');
  await other.dispose();
  await reset();
  await restart();
  assert.equal((await get()).enabled, false);
});

test('commands, state and responses never contain raw transport secrets; standalone copies stay in sync', async () => {
  for (const file of ['telegram.js', 'bot-api.js', 'delivery.js', 'panels.js', 'video-frames.js', 'public-web.js', 'answer-links.js']) {
    const local = new URL('../core/remote/shared/' + file, import.meta.url);
    const cloud = new URL('../../dots-cloud/src/remote-shared/' + file, import.meta.url);
    const packaged = await readFile(cloud, 'utf8').catch(err => { if (err.code !== 'ENOENT') throw err; });
    if (packaged !== undefined) assert.equal(await readFile(local, 'utf8'), packaged);
  }
  assert.throws(() => new TelegramRemote({ token, mode: 'cloud', ownerId: '-1' }), /owner/);
  const pieces = answers({ text: '💬'.repeat(5000), transcript: 'text'.repeat(1000), title: 'a' });
  assert.ok(pieces.length > 1);
  assert.ok(pieces.every(s => s.length < 4096 && s.isWellFormed()));
})

test('renewal invalidates the first code, expiration prevents binding, and one-time codes stay out of public status', async t => {
  const { get, post, api, make, tick, restart } = await fixture(t)
  const old = await post('connect', { token })
  const fresh = await post('renew')
  assert.notEqual(fresh.pairingCode, old.pairingCode)
  const wrong = make('/start ' + old.pairingCode)
  api.queue.push(wrong)
  await until(() => api.log.some(r => r.method === 'getUpdates' && r.data.offset === wrong.update_id + 1))
  assert.equal((await get()).pendingOwnerId, null)
  assert.ok(!JSON.stringify(await get()).includes(fresh.pairingCode))
  await restart()
  api.queue.push(make('/start ' + fresh.pairingCode))
  await until(async () => (await get()).pendingOwnerId)
  tick(600001)
  await assert.rejects(post('confirm', { ownerId }), /telegram_pair/)
  await restart()
  assert.equal((await get()).enabled, false)
  assert.equal((await get()).error, 'expired')
})

test('Telegram cooldown is respected and a second poller conflict stops new calls', async t => {
  const { api, get, connect, next, make } = await fixture(t)
  await connect()
  api.code = { method: 'sendMessage', status: 429 }
  const before = Date.now()
  await next(make('/start'))
  assert.ok(Date.now() - before > 900)
  api.code = { method: 'getUpdates', status: 409 }
  await until(async () => (await get()).error === 'conflict')
  const count = api.log.length
  await sleep(220)
  assert.equal(api.log.length, count)
  assert.equal((await get()).connected, false)
})

test('user frame consent is explicit, persistent and revocable independently of the connection', async t => {
  const flags = []
  const { api, make, next, connect, get, post, restart } = await fixture(t, { adapter: adapter(async ({ videoFrames }) => {
    flags.push(videoFrames)
    return { text: 'processed', mediaNote: videoFrames ? 'frames sent' : 'audio only' }
  }) })
  await connect()
  assert.equal((await get()).videoFrames, false)
  await post('frames', { enabled: true })
  await restart()
  assert.equal((await get()).videoFrames, true)
  api.files.set('v', { path: 'video/video.mp4', bytes: Buffer.from('0000ftypmp4') })
  const video = () => make(undefined, { video_note: { file_id: 'v', duration: 1 } })
  await next(video(), /frames sent/)
  await until(async () => !(await get()).running)
  await post('frames', { enabled: false })
  await next(video(), /audio only/)
  assert.deepEqual(flags, [true, false])
})

test('cold STT has a hard deadline; queued photo and next question run once; retry requires a fresh owner click', async t => {
  const calls = [];
  let active = 0, peak = 0, interrupted = false;
  const { api, connect, make, next, get, click } = await fixture(t, {
    progressMs: 120, speechTimeoutMs: 1300,
    adapter: adapter(async ({ text, media, signal, onProgress, onStage }) => {
      active++;
      peak = Math.max(peak, active);
      const item = media?.kind || text;
      calls.push(item);
      try {
        if (item === 'voice' && calls.length === 1) {
          await new Promise(resolve => signal.addEventListener('abort', () => { interrupted = true; resolve(); }, { once: true }));
          return { text: 'late result' };
        }
        onStage('prepared');
        await onProgress('Запрос модели…');
        await sleep(180);
        return { text: 'done ' + item };
      } finally { active--; }
    }),
  });
  await connect();
  api.files.set('v', { path: 'voice/abc.oga', bytes: Buffer.from('OggS-example') });
  api.files.set('p', { path: 'photo/example.jpg', bytes: Buffer.from([255, 216, 255, 0]) });
  const first = make(undefined, { voice: { file_id: 'v', duration: 5 } });
  const photo = make(undefined, { photo: [{ file_id: 'p' }] });
  api.queue.push(first, photo, photo, make('reply'));
  const repeated = make('duplicate', { message_id: photo.message.message_id });
  api.queue.push(repeated);
  await until(async () => (await get()).queued === 2 && calls[0] === 'voice');
  assert.equal(api.log.filter(row => row.method === 'getFile').length, 1);
  const retry = await until(() => api.out.find(m => m.text.includes('Распознавание заняло')));
  assert.ok(interrupted);
  assert.ok(api.out.some(m => /Распознаю речь.*1 с/.test(m.text)));
  assert.ok(api.out.some(m => /В очереди · 2/.test(m.text)));
  await until(() => api.out.some(m => m.text.includes('done reply')));
  await until(async () => !(await get()).running);
  assert.deepEqual(calls, ['voice', 'photo', 'reply']);
  assert.equal(peak, 1);
  assert.ok(!JSON.stringify(api.out).includes('late result'));
  const q = api.out.find(m => m.reply_parameters?.message_id === photo.message.message_id);
  assert.ok(api.out.some(m => m.message_id === q.message_id && m.text.includes('done photo')));
  const wrong = click(retry, 'Повторить');
  wrong.callback_query.from.id++;
  api.queue.push(wrong);
  await next(make('/status'));
  assert.equal(calls.length, 3);
  const repeat = click(retry, 'Повторить');
  api.queue.push(repeat, click(retry, 'Повторить'));
  await until(() => api.out.some(m => m.text.includes('done voice')));
  await until(async () => !(await get()).running);
  assert.deepEqual(calls, ['voice', 'photo', 'reply', 'voice']);
  assert.ok(api.out.some(m => m.text.includes('Запрос модели')));
});

test('queue is bounded and individually removable. /cancel stops everything and restart never replays requests', async t => {
  const calls = [], stops = [];
  const { api, connect, make, next, get, click, restart } = await fixture(t, {
    adapter: adapter(async ({ text, signal }) => {
      calls.push(text);
      if (text.startsWith('long')) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        stops.push(text);
      }
      return { text: 'done ' + text };
    }),
  });
  await connect();
  await next(make('long one'));
  await until(() => calls.length === 1);
  api.queue.push(make('a'), make('b'), make('c'), make('overflow'));
  const full = await until(() => api.out.find(m => m.text.includes('Очередь заполнена')));
  assert.equal((await get()).queued, 3);
  const queued = api.out.find(m => m.text.includes('В очереди · 2'));
  await next(click(queued, 'Убрать'), /убрано/);
  assert.equal((await get()).queued, 2);
  await next(make('/cancel'), /остановлен/);
  await until(async () => !(await get()).running);
  assert.equal((await get()).queued, 0);
  assert.deepEqual(calls, ['long one']);
  await next(click(full, 'Повторить'), /устарел/);
  const running = make('long two');
  const pending = make('not after restart');
  api.queue.push(running, pending);
  await until(async () => calls.length === 2 && (await get()).queued === 1);
  await restart();
  await until(async () => (await get()).connected);
  api.queue.push(running, pending, make('duplicate', { message_id: pending.message.message_id }));
  await next(make('/status'), /не повторяю прерванные запросы \(2\)/);
  assert.deepEqual(calls, ['long one', 'long two']);
  assert.deepEqual(stops, ['long one', 'long two']);
  assert.equal((await get()).queued, 0);
});

test('queued media is blocked before download when permissions change. Retry cannot cross a different model selection', async t => {
  let paused = false;
  let modelId = 'm';
  const gate = Promise.withResolvers();
  let called = 0;
  const worker = adapter(async ({ text }) => {
    called++;
    if (text === 'bad') throw Object.assign(new Error('invalid'), { code: 'unavailable' });
    await gate.promise;
    return { text: 'late' };
  });
  const original = worker.describe;
  worker.describe = async () => ({ ...await original(), paused, modelId });
  const { api, connect, make, next, get, click } = await fixture(t, { adapter: worker });
  await connect();
  const fail = await next(make('bad'), /Повтор может/);
  modelId = 'different';
  await next(click(fail, 'Повторить'), /устарел/);
  assert.equal(called, 1);
  modelId = 'm';
  api.queue.push(make('long'), make(undefined, { voice: { file_id: 'secret', duration: 1 } }));
  await until(async () => called === 2 && (await get()).queued === 1);
  paused = true;
  gate.resolve();
  await until(async () => !(await get()).running);
  assert.equal(called, 2);
  assert.ok(!api.log.some(row => row.method === 'getFile'));
  assert.equal(api.out.filter(m => m.text.includes('Сейчас пауза')).length, 2);
  assert.ok(!api.out.some(m => m.text.includes('late')));
});

test('three messages use the same Dots channel sequentially and keep each earlier answer', async t => {
  const block = Promise.withResolvers();
  let first = true;
  const { connect, make, api, responses, get } = await fixture(t, {
    beforeReply: () => { if (first) { first = false; return block.promise; } },
  });
  await connect();
  api.queue.push(make('/model zai/glm-5.3-flash'), make('first-7'), make('second-8'), make('third-9'));
  await until(async () => (await get()).queued === 2 && responses.length === 1);
  assert.equal(responses.length, 1);
  block.resolve();
  await until(async () => (await get()).running === false);
  assert.equal(responses.length, 3);
  assert.doesNotMatch(JSON.stringify(responses[0]), /second-8|third-9/);
  assert.match(JSON.stringify(responses[1]), /first-7/);
  assert.match(JSON.stringify(responses[2]), /second-8/);
  assert.equal(api.out.filter(m => m.text.includes('Привет')).length, 3);
});

test('Telegram leaves punctuation inside machine-readable JSON untouched', () => {
  const expected = JSON.stringify({ pattern: '**literal**', code: '`42`', tags: '<ok> & <b>' });
  const [presented] = answers({ text: expected, title: 'Test' });
  assert.equal(presented, '<b>Test</b>\n\n' + expected.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  const long = JSON.stringify(['x'.repeat(3000), '**literal**', '`42`']);
  assert.equal(answers({ text: long, title: 'Test' }).join(''), '<b>Test</b>\n\n' + long);
});

for (const stage of ['describe', 'history']) {
  test('Restart cancels pending ' + stage + ' even when the adapter ignores the signal', { timeout: 4000 }, async t => {
    const entered = Promise.withResolvers();
    const stalled = Promise.withResolvers();
    const apiAdapter = adapter(async () => ({ text: 'Не должен появляться' }));
    apiAdapter[stage] = () => { entered.resolve(); return stalled.promise; };
    const { api, connect, make, restart } = await fixture(t, { adapter: apiAdapter });
    await connect();
    api.queue.push(make('/history'));
    await entered.promise;
    await restart();
    stalled.resolve(stage === 'history' ? [] : {});
    await sleep(20);
    assert.equal(api.out.length, 0);
  });
}

for (const mode of ['local', 'cloud']) {
  test(mode + ' upgrades only the exact old private command list, preserving other owners and modes', async t => {
    const { api, fetchImpl } = await fixture(t);
    const previous = commands(mode, { legacy: true });
    assert.equal(previous.length, 9);
    const remote = new TelegramRemote({ token, mode, ownerId, fetchImpl, claimDelayMs: 1,
      adapter: adapter(), state: { read() {}, write() {} } });
    t.after(() => remote.dispose());
    api.commands = commands(mode === 'cloud' ? 'local' : 'cloud', { legacy: true });
    await assert.rejects(remote.verify(), { code: 'conflict' });
    api.commands = [...previous.slice(0, -1), { ...previous.at(-1), description: 'Custom menu' }];
    await assert.rejects(remote.verify(), { code: 'menu' });
    api.commands = previous;
    await remote.verify();
    assert.equal(api.log.some(row => row.method === 'setMyCommands'), false);
    await remote.start();
    await until(() => remote.status().connected);
    assert.deepEqual(api.commands, commands(mode));
    assert.deepEqual(api.commands.filter(row => !['search', 'read', 'carry', 'new'].includes(row.command)), previous);
    assert.deepEqual(api.commands.filter(row => !['carry', 'new'].includes(row.command)), commands(mode, { carry: false }));
    assert.deepEqual(api.commands.filter(row => row.command !== 'new'), commands(mode, { newChat: false }));
    assert.equal(api.commands.some(row => row.command === 'new'), mode === 'cloud');
    const writes = api.log.filter(row => row.method === 'setMyCommands');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].data.scope, { type: 'all_private_chats' });
    await remote.dispose();
  });
}

test('Full Telegram dispatch gates explicit web actions and links only public results', async t => {
  const calls = [];
  const { api, connect, make, next, get } = await fixture(t, { adapter: adapter(async ({ text, web }) => {
    calls.push({ text, web });
    if (!web) return { text: 'Обычный ответ' };
    return {
      text: 'Проверено [1]. https://model.invalid/made-up',
      sources: [
        { url: 'https://example.org/article?lang=ru&page=2', title: '<Отчёт> & выводы' },
        { url: 'javascript:alert(1)', title: 'Bad' },
        { url: 'https://127.0.0.1/', title: 'Bad' },
      ],
    };
  }) });
  await connect();
  api.queue.push(make('/search@OtherBot не наш запрос'), make('/search отправлено', { forward_origin: { type: 'user' } }));
  for (const text of ['/read https://localhost/', '/search', '/read https://example.com/a?token=x', '/search ' + 'x'.repeat(513)]) {
    await next(make(text), /После \/search/);
  }
  assert.equal(calls.length, 0);
  for (const [command, kind, value] of [
    ['/search Пример', 'search', 'Пример'],
    ['Найди в интернете: Пример', 'search', 'Пример'],
    ['/read@test_dots_bot https://example.org/page', 'read', 'https://example.org/page'],
    ['прочитай страницу https://example.org/page', 'read', 'https://example.org/page'],
  ]) {
    const reply = await next(make(command), /Проверено/);
    await until(async () => !(await get()).running);
    assert.deepEqual(calls.at(-1), { text: value, web: { kind, value } });
    assert.match(reply.text, /<a href="https:\/\/example.org\/article\?lang=ru&amp;page=2">&lt;Отчёт&gt; &amp; выводы<\/a>/);
    assert.doesNotMatch(reply.text, /Bad|model\.invalid|javascript:|127\.0\.0\.1/);
    assert.equal(reply.link_preview_options.is_disabled, true);
  }
  await next(make('Что значит «найди в интернете»?'), /Обычный ответ/);
  assert.equal(calls.at(-1).web, null);
  api.files.set('photo', { path: 'photo/example.jpg', bytes: Buffer.from([255, 216, 255, 0]) });
  await next(make(undefined, { caption: '/search запрос', photo: [{ file_id: 'photo' }] }), /Обычный ответ/);
  assert.deepEqual(calls.at(-1), { text: '/search запрос', web: null });
  assert.equal(calls.length, 6);
});

test('Three voice messages, explicit 429 and a lost final receipt deliver once without repeating speech or leaking diagnostics', async t => {
  const events = [], calls = [], edits = [];
  const f = await fixture(t, {
    onDelivery: row => events.push(row),
    adapter: adapter(async ({ media, onStage }) => {
      calls.push(media.kind);
      onStage('prepared');
      return { text: 'Приватный ответ ' + calls.length, transcript: 'Контрольная расшифровка' };
    }),
    respond({ method, data, res }) {
      if (method !== 'editMessageText' || !data.text.includes('Приватный ответ 3')) return;
      edits.push({ at: Date.now(), data });
      if (edits.length === 1) {
        res.writeHead(429).end(JSON.stringify({ error_code: 429, parameters: { retry_after: 1 }, description: token }));
      } else if (edits.length === 2) {
        res.destroy();
      } else {
        res.writeHead(400).end(JSON.stringify({ error_code: 400, description: 'Bad Request: message is not modified' }));
      }
      return true;
    },
  });
  const { api, connect, make, next, get, click } = f;
  await connect();
  api.files.set('v', { path: 'voice/abc.oga', bytes: Buffer.from('OggS-example') });
  const voice = () => make(undefined, { voice: { file_id: 'v', duration: 1 } });
  api.queue.push(voice(), voice(), voice());
  await until(() => edits.length === 3);
  const state = await until(async () => { const s = await get(); return !s.running && s; });
  assert.equal(state.delivery.totals.delivered, 3);
  assert.equal(state.delivery.totals.limited, 1);
  assert.equal(state.delivery.totals.retries, 2);
  assert.deepEqual(calls, ['voice', 'voice', 'voice']);
  assert.ok(edits[1].at - edits[0].at >= 980);
  assert.deepEqual(edits[0].data, edits[1].data);
  assert.deepEqual(edits[1].data, edits[2].data);
  assert.ok(events.some(e => e.stage === 'answer' && e.code === 'rate' && e.retryMs === 1000));
  assert.ok(events.some(e => e.stage === 'speech'));
  assert.ok(events.some(e => e.stage === 'answer' && e.outcome === 'recovered'));
  const diagnostics = JSON.stringify([state.delivery, events]);
  for (const value of ['Приватный', 'расшифровка', 'voice/abc', String(ownerId), token, bot.username]) {
    assert.ok(!diagnostics.includes(value));
  }
  await next(click(edits.at(-1).data, 'Модель'), /Модель ответа/);
});

test('Slow progress and interrupted media download do not repeat or suppress an answer', async t => {
  let fileAttempts = 0, pulses = 0, calls = 0;
  const { api, make, connect, next, get } = await fixture(t, {
    progressMs: 65, requestTimeoutMs: 350,
    respond({ method, data, res }) {
      if (method === 'getFile' && !fileAttempts++) { res.destroy(); return true; }
      if (method === 'editMessageText' && /Смотрю фото|Готовлю ответ/.test(data.text)) { pulses++; return true; }
    },
    adapter: adapter(async ({ onProgress }) => {
      calls++;
      await onProgress('Готовлю ответ…');
      await sleep(100);
      return { text: 'Описание фотографии' };
    }),
  });
  await connect();
  api.files.set('photo', { path: 'photo/example.jpg', bytes: Buffer.from([255, 216, 255, 0]) });
  await next(make(undefined, { photo: [{ file_id: 'photo' }] }), /Описание фотографии/);
  await until(async () => !(await get()).running);
  assert.equal(fileAttempts, 2);
  assert.equal(calls, 1);
  assert.ok(pulses >= 1);
  assert.equal(api.out.filter(m => m.text.includes('Описание фотографии')).length, 1);
  assert.equal(api.out.at(-1).text.includes('Описание фотографии'), true);
});

test('A single poller recovers after a stuck response body, and a real 409 remains terminal', async t => {
  const events = [];
  let hang = true, transportSignal, released = false;
  const { api, make, connect, next, get } = await fixture(t, {
    requestTimeoutMs: 250,
    onDelivery: row => events.push(row),
    intercept(path, init) {
      if (path === '/getUpdates' && hang) {
        hang = false;
        transportSignal = init.signal;
        return new Response(new ReadableStream({
          start(c) { c.enqueue(new Uint8Array([91])); },
          cancel() { released = true; },
        }));
      }
    },
  });
  await connect();
  await until(() => events.some(r => r.stage === 'poll' && r.code === 'timeout'));
  assert.ok(transportSignal.aborted);
  assert.ok(released);
  await next(make('/start'), /Напишите вопрос/);
  assert.ok(events.some(r => r.stage === 'poll' && r.outcome === 'resumed'));
  api.code = { method: 'getUpdates', status: 409 };
  await until(async () => (await get()).error === 'conflict');
  assert.equal((await get()).delivery.poll.stopped, true);
  assert.ok(events.some(r => r.stage === 'poll' && r.code === 'conflict'));
  const count = api.log.length;
  await sleep(200);
  assert.equal(api.log.length, count);
});

test('A stalled callback toast cannot delay Stop or reissue a paid answer under Telegram backpressure', async t => {
  let attempts = 0, calls = 0, ack;
  const { api, connect, next, get, make, click } = await fixture(t, {
    adapter: adapter(async () => { calls++; return { text: 'Нельзя повторять ответ' }; }),
    respond({ method, data, res }) {
      if (method === 'answerCallbackQuery') { ack = res; return true; }
      if (method === 'editMessageText' && data.text.includes('Нельзя повторять')) {
        attempts++;
        res.writeHead(429).end(JSON.stringify({ error_code: 429, parameters: { retry_after: 1 } }));
        return true;
      }
    },
  });
  await connect();
  const progress = await next(make('Вопрос'), /Готовлю ответ/);
  await until(async () => (await get()).delivery.waitMs > 0);
  const stopped = await next(click(progress, 'Остановить'), /Ответ остановлен/);
  assert.equal(stopped.message_id, progress.message_id);
  assert.ok(ack && !ack.destroyed);
  ack.end(JSON.stringify({ ok: true, result: true }));
  assert.equal((await get()).running, false);
  assert.equal(attempts, 1);
  assert.equal(calls, 1);
  assert.ok(!api.out.some(m => m.text.includes('Нельзя повторять')));
  await next(make('/model'), /Модель ответа/);
});

test('A rate-limited video note download respects the delay and reports separate speech, frame and model work', async t => {
  const events = [], starts = [];
  let runs = 0;
  const { api, connect, make, next, get } = await fixture(t, {
    onDelivery: row => events.push(row),
    adapter: adapter(async ({ media, onStage }) => {
      runs++;
      assert.equal(media.kind, 'video_note');
      onStage('frames');
      onStage('prepared');
      return { text: 'В кадре есть окно', transcript: 'Что рядом?' };
    }),
    respond({ method, res }) {
      if (method !== 'getFile') return;
      starts.push(Date.now());
      if (starts.length === 1) {
        res.writeHead(429).end(JSON.stringify({ error_code: 429, parameters: { retry_after: 1 } }));
        return true;
      }
    },
  });
  await connect();
  api.files.set('v', { path: 'video_notes/one.mp4', bytes: Buffer.from('0000ftypmp4') });
  await next(make(undefined, { video_note: { file_id: 'v', duration: 1 } }), /В кадре есть окно/);
  await until(async () => !(await get()).running);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 980);
  assert.equal(runs, 1);
  assert.deepEqual(events.filter(e => e.outcome === 'complete').map(e => e.stage), ['prepare', 'download', 'speech', 'frames', 'model']);
  assert.ok(events.some(e => e.stage === 'download' && e.code === 'rate'));
});

test('Stop during a blocked final edit survives a restart and repairs only the cancelled status after retry_after', async t => {
  let blockedAt, edits = 0, calls = 0;
  const { api, connect, next, get, make, restart } = await fixture(t, {
    adapter: adapter(async () => { calls++; return { text: 'Невручённый ответ' }; }),
    respond({ method, data, res }) {
      if (method === 'editMessageText' && data.text.includes('Невручённый')) {
        edits++;
        blockedAt = Date.now();
        res.writeHead(429).end(JSON.stringify({ error_code: 429, parameters: { retry_after: 2 } }));
        return true;
      }
    },
  });
  await connect();
  const original = await next(make('Вопрос'), /Готовлю ответ/);
  await until(async () => (await get()).delivery.waitMs > 0);
  api.queue.push(make('/stop'));
  await until(async () => (await get()).delivery.last?.code === 'cancelled');
  await restart();
  const reconnected = await until(async () => { const s = await get(); return s.connected && s; });
  assert.ok(reconnected.delivery.waitMs > 0);
  const repaired = await until(() => api.out.find(m => m.text.includes('Запрос отменён')));
  assert.ok(Date.now() - blockedAt >= 1980);
  assert.equal(repaired.message_id, original.message_id);
  assert.ok(!api.out.some(m => m.text.includes('Невручённый')));
  assert.equal(calls, 1);
  assert.equal(edits, 1);
  await until(async () => !(await get()).delivery.unresolved);
});
