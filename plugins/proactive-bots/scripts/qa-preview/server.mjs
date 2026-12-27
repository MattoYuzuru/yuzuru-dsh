#!/usr/bin/env node
/**
 * Local UI QA. Run after npm run build:client. Supply a directory containing
 * node_modules/{esbuild,react,react-dom} as argv[2], or install them outside
 * the repo with npm install --prefix "$qa" esbuild react react-dom.
 *
 * Real client.js, React, plugin HTTP routes, follow frames & disposable store.
 * Simulated model and DSH shell. No model credentials, devices or live tools.
 * ?settings opens the settings slot; ?lang=en, ?dark, ?compact change the shell.
 * ?photo adds a demo PNG picker. ?devices enables two silent virtual microphones.
 * --empty starts at onboarding. --gallery seeds a seat map and Today.
 * --voices copies the optional synthetic Russian MP3 samples into the
 * disposable store. It simulates engine availability, never calls TTS.
 * --commitments permits local draft suggestions for the fixture bot.
 * Add --questions for a questionnaire, --english for English fixture data.
 * --web-evidence seeds synthetic source receipts and partial web timings.
 * --history-proof seeds a picnic chat and simulates its local excerpt lookup.
 * --selection seeds saved messages for /excerpts or /выдержки. Both the
 * picker and What the bot saw use real routes, with the offline QA model.
 * --alert-preview seeds one scheduling conflict at a frozen time. Open the
 * chat, then switch Dots to check the anonymous Today indicator. Restart
 * the preview to replay a warning after dismissing it.
 * ?view=today, ?view=presets and ?section=surfaces open the named screen.
 * ?compact=320&measure reports actual panel width and horizontal overflow
 * in a browser. Use any integer pane width from 280 to 740.
 * Stop with Ctrl+C.
 */
import { createServer } from 'node:http';
import { routes, readClient, shellBundle, style, follow, dispose, runtime } from './host.mjs';

// Only this synthetic answer can use the preview lookup. No provider or
// memory index is involved. All excerpts come from the disposable chat.
async function seedHistory() {
  const botId = 'bot_prime';
  const english = process.argv.includes('--english');
  const tr = (en, ru) => english ? en : ru;
  const now = Date.now();
  const append = (role, text, minutes, metadata) => runtime.repository.appendChatMessage({
    botId, role, text, createdAt: new Date(now - minutes * 60_000).toISOString(), metadata,
  });
  if (!await runtime.repository.getBot(botId)) throw Error('Use --history-proof without --empty');
  const pair = async (before, question, reply) => {
    const user = await append('user', question, before);
    const assistant = await append('assistant', reply, before - 1);
    return { kind: 'chat', date: user.createdAt, messageId: user.id, user: user.text, assistant: assistant.text };
  };
  const excerpts = [
    await pair(92, tr('I’ll bring a blanket and a thermos to the picnic.', 'Я возьму на пикник плед и термос.'),
      tr('What about something to eat?', 'А что возьмём к чаю?')),
    await pair(34, tr('I’ll bake a cherry pie. Anna will bring tea.', 'Испеку вишнёвый пирог. Чай привезёт Аня.'),
      tr('Sounds good. The pie is yours, the tea is Anna’s.', 'Тогда с тебя пирог, с Ани чай.')),
  ];
  await append('user', tr('Search our chat history. What am I bringing to the picnic?',
    'Поищи в нашей переписке. Что я беру на пикник?'), 1);
  const answer = await append('assistant', tr('Bring **a blanket, a thermos and a cherry pie**. Anna is bringing tea.',
    'Возьми **плед, термос и вишнёвый пирог**. Чай привезёт Аня.'), 0,
    { beat: 'single', historyRead: { v: 1, excerpts: excerpts.length, recent: 4, clipped: false, unavailable: false } });
  return { botId, messageId: answer.id, excerpts, expires: now + 20 * 60_000 };
}
const history = process.argv.includes('--history-proof') ? await seedHistory() : null;

const selectionPreview = process.argv.includes('--selection');
if (selectionPreview) {
  const botId = 'bot_prime';
  const bot = await runtime.repository.getBot(botId);
  if (!bot) throw Error('Use --selection without --empty');
  const tr = (en, ru) => process.argv.includes('--english') ? en : ru;
  const messages = [
    tr('For the lighthouse exhibition I have two tickets for Saturday at noon.',
      'У меня два билета на выставку маяков в субботу в полдень.'),
    tr('I want to take a camera and a spare memory card to the park.',
      'В парк хочу взять фотоаппарат и запасную карту памяти.'),
    tr('For the picnic I can bake a cherry pie and bring a blanket.',
      'На пикник могу испечь вишнёвый пирог и захватить плед.'),
    tr('My notes for the book club are ready. I will print three copies on Friday.',
      'Заметки для книжного клуба готовы. В пятницу распечатаю три экземпляра.'),
    tr('I moved the lighthouse exhibition to Sunday. The new entry time is 14:30.',
      'Я перенёс выставку маяков на воскресенье. Новое время входа — 14:30.'),
    tr('I plan to walk from the museum to the park along the river. It takes half an hour.',
      'От музея до парка планирую пройти пешком вдоль реки. Дорога займёт полчаса.'),
    tr('I can bring tea to the picnic too. We meet on Sunday at four by the pond.',
      'На пикник ещё могу взять чай. Встречаемся в воскресенье в четыре у пруда.'),
  ];
  if (process.argv.includes('--older')) {
    messages.unshift(
      tr('I booked the rowing club cabin for Tuesday.', 'Я забронировал домик у лодочной станции на вторник.'),
      ...Array.from({ length: 42 }, (_, i) => tr('I marked a rest stop on the itinerary map, number ',
        'Отметил на карте маршрута ещё одну остановку для отдыха, номер ') + (i + 1) + '.'),
    );
  }
  for (const [i, userText] of messages.entries()) {
    const now = new Date(+runtime.clock() - (messages.length - i) * 7 * 3_600_000);
    const runId = 'preview_selection_' + i;
    await runtime.repository.appendChatMessage({ botId, role: 'user', text: userText, runId, createdAt: now.toISOString() });
    const result = await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
      tainted: false, userText, runId, now });
    if (!result?.episodicId) throw Error('Could not seed selection preview');
  }
}

const alertPreview = process.argv.includes('--alert-preview');
const commitmentPreview = process.argv.includes('--commitments');
const initiativePosts = new Set(['set_style', 'set_alerts', 'claim_alert', 'snooze_alert', 'hide_alert', 'hide', 'restore']);
if (alertPreview) {
  const botId = 'bot_prime';
  const tr = (en, ru) => process.argv.includes('--english') ? en : ru;
  if (!await runtime.repository.getBot(botId)) throw Error('Use --alert-preview without --empty');
  await runtime.repository.saveBot({ id: 'preview_other', status: 'active', name: tr('Notes', 'Заметки') });
  const after = hours => new Date(+runtime.clock() + hours * 3_600_000).toISOString();
  const post = body => runtime.features.autonomy.handle({ method: 'POST', body: { botId, ...body } });
  // The clock never reaches the first scheduled run. This exercises the
  // actual assignment and alert handlers without contacting any provider.
  await post({
    area: 'assignments', action: 'create', activate: true,
    title: tr('Plan a day trip', 'Подготовиться к поездке'),
    objective: tr('Prepare a packing list and a plan for the day.', 'Составить список вещей и план на день.'),
    successCriteria: [tr('Packing list', 'Список вещей'), tr('Route', 'Маршрут'), tr('Plan for the day', 'План на день')],
    startAt: after(1), deadlineAt: after(4.5), cadenceMinutes: 120,
  });
  for (const change of [{ action: 'set_style', style: 'balanced' }, { action: 'set_alerts', enabled: true }]) {
    const result = await runtime.features.autonomy.handle({ method: 'GET', query: new URLSearchParams({ area: 'initiative', botId }) });
    await post({ area: 'initiative', version: result.profiles[0].version, ...change });
  }
}

const allowedPosts = new Set(['routing', 'attachments', 'bots', 'onboarding', 'call/start', 'call/control', 'surfaces', 'templates', 'dive', 'remote', 'autonomy', 'settings']);
const html = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Dots · QA</title><link rel="stylesheet" href="/shell.css"><div id="app"></div><script src="/shell.js"></script><script src="/client.js"></script></html>';
const files = new Map([
  ['/', ['text/html', html]], ['/shell.css', ['text/css', style]],
  ['/shell.js', ['text/javascript', (alertPreview ? 'Date.now = () => ' + (+runtime.clock()) + ';\n' : '') + shellBundle]],
]);
const server = createServer(async (req, res) => {
  const end = (status, type, body) => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  };
  const error = status => end(status, 'application/json', '{"ok":false,"error":"Preview request denied"}');
  try {
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)
        || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
      return error(403);
    }
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return error(403);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; worker-src 'self' blob:");
    res.setHeader('Permissions-Policy', 'microphone=(), camera=(), geolocation=()');
    if (req.method === 'GET' && url.pathname === '/client.js') return end(200, 'text/javascript', await readClient());
    if (req.method === 'GET' && files.has(url.pathname)) return end(200, ...files.get(url.pathname));
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const stop = new AbortController();
      res.on('close', () => stop.abort());
      for await (const frame of follow(stop.signal)) {
        res.write('data: ' + JSON.stringify(frame) + '\n\n');
      }
      return res.end();
    }
    const route = routes.get(url.pathname);
    if (!route || !route.methods.includes(req.method)) return error(404);
    let body;
    if (req.method === 'POST') {
      const endpoint = url.pathname.slice('/api/proactive-bots/'.length);
      if (req.headers.origin !== origin || !allowedPosts.has(endpoint)) return error(403);
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) return error(413);
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
      if (endpoint === 'call/start') {
        const { botId, requestId, language } = JSON.parse(body);
        body = JSON.stringify({ botId, requestId, language, ttsEngineId: 'browser-webspeech' });
      }
      if (endpoint === 'settings') {
        // Permit changing the voice in the disposable store, never provider
        // details, filesystem locations, commands or other integration settings.
        const { settings, expectedRevision } = JSON.parse(body);
        if (!settings || Object.keys(settings).some(k => !['defaultTtsEngineId', 'defaultTtsVoice'].includes(k))) return error(403);
        body = JSON.stringify({ settings, expectedRevision });
      }
      if (endpoint === 'call/control' && !['hangup', 'mute', 'unmute', 'hold', 'resume'].includes(JSON.parse(body).action)) return error(403);
      // The walkthrough only uses local example data. Never forward a native
      // launch, screen request, authorization change or cloud analysis.
      if (endpoint === 'dive') {
        const { action, cloud, surface, consent, voiceConsent } = JSON.parse(body);
        const offline = ['demo', 'review', 'save', 'discard', 'skill.trial',
          'skill.correct', 'practice.status', 'practice.next', 'practice.back', 'practice.pause',
          'practice.resume', 'practice.finish', 'practice.stop'];
        if (!offline.includes(action) && !(action === 'skill.approve' && cloud === false) &&
          !(action === 'practice.start' && surface === 'list' && !consent && !voiceConsent)) return error(403);
      }
      if (endpoint === 'autonomy') {
        const input = JSON.parse(body);
        const { area, action, chatDraft } = input;
        if (area === 'history' && history && input.botId === history.botId && input.messageId === history.messageId &&
            Object.keys(input).length === 3) {
          const expired = Date.now() >= history.expires;
          return end(200, 'application/json', JSON.stringify({
            ok: true, excerpts: expired ? [] : history.excerpts, omitted: 0, expired,
          }));
        }
        if (selectionPreview && (area === 'selection' || area === 'history')) {
          if (input.botId !== 'bot_prime' || (area === 'selection' ? !['list', 'expand', 'ask'].includes(action)
            : typeof input.messageId !== 'string' || Object.keys(input).length !== 3)) return error(403);
        } else if (commitmentPreview && area === 'initiative' &&
          ['set_style', 'set_commitments', 'check_commitment'].includes(action)) {
          if (input.botId !== 'bot_prime') return error(403);
        } else if (alertPreview && area === 'initiative') {
          if (input.botId !== 'bot_prime' || !initiativePosts.has(action)) return error(403);
        } else if (area !== 'assignments' || !(action === 'excerpt' ||
          (action === 'create' && chatDraft === true))) return error(403);
      }
      // Exercise temporary transfer through the offline provider only. Never
      // let this development server start polling, link or manage a real bot.
      if (endpoint === 'remote') {
        const { action, op } = JSON.parse(body);
        if (action !== 'transfer' || !['list', 'summary', 'export', 'review', 'accept', 'ask', 'cancel', 'copy', 'clear'].includes(op)) return error(403);
      }
      if (endpoint === 'surfaces' && JSON.parse(body).action !== 'submit') return error(403);
      if (endpoint === 'bots' && JSON.parse(body).action !== 'trigger') return error(403);
      if (endpoint === 'onboarding' && JSON.parse(body).action !== 'complete') return error(403);
    }
    const response = await route.fetch(new Request(url, {
      method: req.method,
      headers: body ? { 'content-type': req.headers['content-type'] || 'application/json' } : {},
      body,
    }));
    end(response.status, response.headers.get('content-type') || 'application/json', Buffer.from(await response.arrayBuffer()));
  } catch {
    if (!res.headersSent) error(400);
    else res.end();
  }
});
async function stop() {
  server.close();
  server.closeAllConnections();
  await dispose();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.on('error', error => {
  console.error('Preview failed:', error.code);
  process.exitCode = 1;
  void stop();
});
server.listen(0, '127.0.0.1', () => {
  console.log('Dots preview (synthetic data, simulated replies) http://127.0.0.1:' + server.address().port);
});
