import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveObjectURL } from 'node:buffer';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const MiB = 1024 * 1024;
const file = (name, type = 'image/png') => new File(['mock-' + name], name, { type });

function loadPlugin(globals = {}) {
  let plugin;
  const loader = { load(spec) { plugin = spec.factory(() => ({})); } };
  runInNewContext(client, {
    window: { __ModuleLoader__: loader }, File, Blob, URL, btoa, setTimeout, clearTimeout, ...globals,
  }, { filename: 'client.js' });
  return plugin;
}

test('photo preparation preserves aspect ratio, retries compression and releases every bitmap', async () => {
  const renders = [];
  let closed = 0;
  let width = 4096;
  let height = 2048;
  const canvas = {
    getContext: () => ({ drawImage(bitmap, x, y, w, h) { renders.push({ w, h }); } }),
    toBlob(done, type, quality) {
      Object.assign(renders.at(-1), { quality, type });
      const size = renders.length === 1 ? 2 * MiB : 4096;
      done(new Blob([new Uint8Array(size)], { type }));
    },
  };
  const { prepareDotsAttachment: prepare } = loadPlugin({
    document: { createElement: tag => tag === 'canvas' ? canvas : null },
    createImageBitmap: async () => ({ width, height, close() { closed++; } }),
  });

  const converted = await prepare(file('summer.trip.png'), []);
  assert.equal(converted.name, 'summer.trip.webp');
  assert.equal(converted.type, 'image/webp');
  assert.equal(converted.size, 4096);
  assert.equal(renders.length, 2);
  assert.equal(renders[0].w, 2048);
  assert.equal(renders[0].h, 1024);
  assert.ok(renders[1].quality < renders[0].quality);
  assert.ok(renders[1].w < renders[0].w);
  assert.ok(Math.abs(renders[1].w / 2 - renders[1].h) <= 1);

  width = 512;
  height = 1024;
  const small = file('small.jpg', 'image/jpeg');
  assert.equal(await prepare(small, []), small);
  assert.equal(renders.length, 2);
  const still = await prepare(file('moving.gif', 'image/gif'), []);
  assert.equal(still.type, 'image/webp');
  canvas.toBlob = done => done(null);
  await assert.rejects(prepare(file('broken.gif', 'image/gif'), []));
  assert.equal(closed, 4);
});

test('without a decoder, preserve small raster files and enforce byte, type and count limits', async () => {
  const { prepareDotsAttachment: prepare } = loadPlugin();
  const photo = file('photo.png');
  assert.equal(await prepare(photo, []), photo);
  const pdf = file('doc.pdf', 'application/pdf');
  assert.equal(await prepare(pdf, Array(4).fill(photo)), pdf);
  await assert.rejects(prepare(photo, Array(4).fill(photo)));
  await assert.rejects(prepare(pdf, Array(8).fill(pdf)));
  await assert.rejects(prepare(photo, [{ mediaType: 'image/png', sizeBytes: 5 * MiB - 1 }]));
  await assert.rejects(prepare({ type: 'image/jpeg', size: 2 * MiB }, []));
  await assert.rejects(prepare({ type: 'application/pdf', size: 15 * MiB + 1 }, []));
  await assert.rejects(prepare(new File([], 'empty.jpg', { type: 'image/jpeg' }), []));
  await assert.rejects(prepare(file('motion.gif', 'image/gif'), []));
  await assert.rejects(prepare(file('vector.svg', 'image/svg+xml'), []));
});

test('photo links use only the selected owner and encoded local IDs, never message URLs', () => {
  const { scopedPhotoUrl, API } = loadPlugin();
  const external = 'https://example.invalid/photo.png';
  const att = {
    id: 'a&botId=other#b', botId: 'owner +1', mediaType: 'image/png',
    url: external, previewDataUrl: external, downloadUrl: external,
  };
  const path = scopedPhotoUrl(att, att.botId);
  assert.equal(path, API.ATTACHMENTS + '?id=a%26botId%3Dother%23b&botId=owner%20%2B1');
  assert.equal(scopedPhotoUrl(att, 'other'), null);
  assert.equal(scopedPhotoUrl(att, ''), null);
  assert.equal(scopedPhotoUrl({ ...att, id: null }, att.botId), null);
  assert.equal(scopedPhotoUrl({ ...att, mediaType: 'image/svg+xml' }, att.botId), null);
  const legacy = { mimeType: 'image/png', previewDataUrl: 'data:image/png;base64,AA==' };
  assert.equal(scopedPhotoUrl(legacy, att.botId), legacy.previewDataUrl);
  assert.equal(scopedPhotoUrl({ ...legacy, mimeType: 'image/jpeg' }, att.botId), null);
});

test('photo loading rejects redirects, external links, errors, invalid types and oversized blobs', async () => {
  const { scopedPhotoUrl, loadDotsPhoto } = loadPlugin();
  const path = scopedPhotoUrl({ id: 'upload_1', mediaType: 'image/png' }, 'a');
  const signal = new AbortController().signal;
  const photo = file('a.png');
  let response = { ok: true, blob: async () => photo };
  const calls = [];
  const store = { fetchImpl: async (url, opts) => { calls.push({ url, opts }); return response; } };
  await assert.rejects(loadDotsPhoto(store, 'https://example.invalid' + path, signal));
  assert.equal(calls.length, 0);
  const src = await loadDotsPhoto(store, path, signal);
  try {
    assert.equal(await resolveObjectURL(src).text(), await photo.text());
    assert.equal(calls[0].url, path);
    assert.equal(calls[0].opts.method, 'GET');
    assert.equal(calls[0].opts.signal, signal);
    assert.equal(calls[0].opts.credentials, 'same-origin');
    assert.equal(calls[0].opts.redirect, 'error');
  } finally {
    URL.revokeObjectURL(src);
  }
  response = { ok: false, blob: async () => photo };
  await assert.rejects(loadDotsPhoto(store, path, signal));
  for (const blob of [file('page.html', 'text/html'), { type: 'image/png', size: 0 }, { type: 'image/png', size: 16 * MiB }]) {
    response = { ok: true, blob: async () => blob };
    await assert.rejects(loadDotsPhoto(store, path, signal));
  }
});

test('simultaneous drops and pastes serialize per bot, preserve draft edits and trigger with IDs only', async t => {
  const { DotsClientStore, API } = loadPlugin();
  const uploads = [];
  const triggers = [];
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const store = new DotsClientStore({ fetchImpl: async (path, opts) => {
    const body = JSON.parse(opts.body);
    if (path === API.BOTS) {
      assert.equal(opts.method, 'POST');
      triggers.push(body);
      return Response.json({ accepted: true, runId: 'test-run' });
    }
    uploads.push({ path, method: opts.method, body });
    if (body.name === '1.png') {
      first.resolve();
      await release.promise;
    }
    // Even an overbroad server response must never end up in the draft.
    return Response.json({ attachment: {
      ...body, id: 'id-' + body.name, sizeBytes: body.size,
      previewDataUrl: 'data:image/png;base64,AA==', url: 'https://example.invalid/untrusted',
      botId: body.name === 'foreign.png' ? 'b' : body.botId,
    } });
  } });
  t.after(() => store.dispose());
  store.setState(prev => ({ ...prev, selectedBotId: 'a', bots: [{ id: 'a' }, { id: 'b' }] }));
  const files = names => names.map(name => file(name, name.endsWith('.txt') ? 'text/plain' : 'image/png'));
  const one = store.queueAttachments('a', files(['1.png', 'foreign.png', '2.png', 'a.txt']));
  await first.promise;
  const two = store.queueAttachments('a', files(['3.png', '4.png', '5.png', 'b.txt']));
  assert.equal(store.state.uploadsByBot.a, 8);
  store.setState(prev => ({ ...prev, selectedBotId: 'b' }));
  store.setBotDraft('a', { text: 'edited during upload' });
  await store.queueAttachments('b', files(['independent.png']));
  assert.deepEqual(uploads.map(u => u.body.name), ['1.png', 'independent.png']);
  assert.equal(store.state.draftByBot.b.attachments[0].botId, 'b');
  release.resolve();
  await Promise.all([one, two]);
  await store.queueAttachments('a', files(['6.png', 'c.txt', 'd.txt', 'overflow.txt']));
  assert.deepEqual(Object.keys(store.state.uploadsByBot), []);

  const { attachments, text } = store.state.draftByBot.a;
  const names = ['1.png', '2.png', 'a.txt', '3.png', '4.png', 'b.txt', 'c.txt', 'd.txt'];
  assert.equal(text, 'edited during upload');
  assert.deepEqual(Array.from(attachments, a => a.name), names);
  assert.ok(attachments.every(a => a.botId === 'a'));
  assert.doesNotMatch(JSON.stringify(store.state.draftByBot), /dataBase64|previewDataUrl|base64,|example\.invalid/);
  assert.deepEqual(uploads.map(u => u.body.name), ['1.png', 'independent.png', 'foreign.png', ...names.slice(1)]);
  for (const { path, method, body } of uploads) {
    assert.equal(method, 'POST');
    assert.equal(path, API.ATTACHMENTS + '?botId=' + body.botId);
    assert.equal(Buffer.from(body.dataBase64, 'base64').toString(), 'mock-' + body.name);
  }

  await store.triggerBot('a', { attachments });
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].botId, 'a');
  assert.equal(triggers[0].action, 'trigger');
  assert.deepEqual(triggers[0].attachments, names.map(name => ({ id: 'id-' + name })));
  assert.doesNotMatch(JSON.stringify(triggers), /dataBase64|previewDataUrl|base64,|example\.invalid/);
});

test('archiving a bot drops a late upload and prevents further files from leaving the queue', async t => {
  const { DotsClientStore } = loadPlugin();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  const store = new DotsClientStore({ fetchImpl: async () => {
    requests++;
    started.resolve();
    await release.promise;
    return Response.json({ attachment: { id: 'late', botId: 'old', mediaType: 'image/png' } });
  } });
  t.after(() => store.dispose());
  store.setState(prev => ({ ...prev, bots: [{ id: 'old', status: 'active' }] }));
  const pending = store.queueAttachments('old', [file('one.png'), file('two.png')]);
  await started.promise;
  store.setState(prev => ({ ...prev, bots: [{ id: 'old', status: 'archived' }] }));
  release.resolve();
  await pending;
  assert.equal(requests, 1);
  assert.equal(store.state.draftByBot.old, undefined);
  assert.equal(store.state.uploadsByBot.old, undefined);
});
