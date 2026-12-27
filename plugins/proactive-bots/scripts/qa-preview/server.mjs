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
 * Add --questions for a questionnaire, --english for English fixture data.
 * ?view=today, ?view=presets and ?section=surfaces open the named screen.
 * ?compact=320&measure reports actual panel width and horizontal overflow
 * in a browser. Use any integer pane width from 280 to 740.
 * Stop with Ctrl+C.
 */
import { createServer } from 'node:http';
import { routes, readClient, shellBundle, style, follow, dispose } from './host.mjs';

const allowedPosts = new Set(['routing', 'attachments', 'bots', 'onboarding', 'call/start', 'call/control', 'surfaces', 'templates', 'dive', 'remote', 'autonomy', 'settings']);
const html = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Dots · QA</title><link rel="stylesheet" href="/shell.css"><div id="app"></div><script src="/shell.js"></script><script src="/client.js"></script></html>';
const files = new Map([
  ['/', ['text/html', html]], ['/shell.css', ['text/css', style]],
  ['/shell.js', ['text/javascript', shellBundle]],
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
          'practice.status', 'practice.next', 'practice.back', 'practice.pause',
          'practice.resume', 'practice.finish', 'practice.stop'];
        if (!offline.includes(action) && !(action === 'skill.approve' && cloud === false) &&
          !(action === 'practice.start' && surface === 'list' && !consent && !voiceConsent)) return error(403);
      }
      if (endpoint === 'autonomy') {
        const { area, action, chatDraft } = JSON.parse(body);
        if (area !== 'assignments' || !(action === 'excerpt' ||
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
