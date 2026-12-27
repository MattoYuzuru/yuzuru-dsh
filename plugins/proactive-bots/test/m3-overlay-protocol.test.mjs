import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeature } from '../core/features/dive.js';
import { FrameTransform } from '../core/dive/overlay-protocol.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { buildPrimeManifest } from '../core/domain/prime-bootstrap.js';

function makeBridgeHarness(t) {
  const repository = new MemoryProactiveRepository();
  const redactor = new RedactionEngine();
  const eventBus = new ProactiveEventBus();
  const sqliteStore = new SqliteDendremStore();
  const botMemory = new BotMemoryService(sqliteStore);
  const events = [];
  eventBus.subscribe(evt => events.push(evt));

  let onMessage = null;
  const sent = [];
  const bridge = {
    send(msg) { sent.push(msg); },
    close() {},
  };

  const bot = buildPrimeManifest();
  bot.locality = 'HybridPreferLocal';
  bot.capabilities.computerUse = {
    enabled: true,
    allowedBundleIds: ['com.apple.Numbers'],
    deniedBundleIds: [],
  };

  const services = { repository, redactor, eventBus, sqliteStore, botMemory, dataDir: ':memory:' };
  let feature;

  t.after(async () => {
    await feature?.dispose();
    sqliteStore.close();
  });

  return {
    async init(extraOverrides = {}) {
      await repository.saveBot(bot);
      feature = createFeature(services, {
        available: true,
        launchNative: async opts => {
          onMessage = opts.onMessage;
          return bridge;
        },
        ...extraOverrides,
      });
      return {
        feature,
        events,
        sent,
        bot,
        botMemory,
        redactor,
        post: body => feature.handle({ method: 'POST', body: { botId: bot.id, ...body } }),
        get: () => feature.handle({ method: 'GET' }),
        emitNative: msg => onMessage?.(msg),
      };
    },
  };
}

test('FrameTransform accurately maps multi-monitor, negative-origin, and HiDPI coordinates', () => {
  const ft = new FrameTransform({
    displays: [
      { id: 'left', originX: -1920, originY: 0, width: 1920, height: 1080, scaleFactor: 1 },
      { id: 'retina', originX: 0, originY: 0, width: 1512, height: 982, scaleFactor: 2 },
    ],
  });

  const leftScreen = ft.toScreenCoords({ x: 0.5, y: 0.5, w: 0.25, h: 0.1, normalized: true, displayId: 'left' });
  assert.equal(leftScreen.x, -960);
  assert.equal(leftScreen.y, 540);
  assert.equal(leftScreen.pixelX, -960);

  const backNorm = ft.toNormalizedCoords({ x: -960, y: 540, w: 480, h: 108 });
  assert.equal(backNorm.displayId, 'left');
  assert.equal(backNorm.x, 0.5);
  assert.equal(backNorm.y, 0.5);

  const retinaPx = ft.toNormalizedCoords({ x: 1512, y: 982, w: 302, h: 196, displayId: 'retina', fromPixels: true });
  assert.equal(retinaPx.x, 0.5);
  assert.equal(retinaPx.y, 0.5);

  const clamped = ft.clampToViewport({ x: -2100, y: 2000, w: 300, h: 200, displayId: 'left', margin: 16 });
  assert.equal(clamped.x, -1904);
  assert.equal(clamped.y, 864);

  // Virtual screen coords with normalized: false must not double-add originX
  const virtualScreen = ft.toScreenCoords({ x: -960, y: 540, w: 200, h: 100, normalized: false, displayId: 'left' });
  assert.equal(virtualScreen.x, -960);
  assert.equal(virtualScreen.y, 540);
});

test('overlay.configure and overlay.draw support modes, primitives, palette, layers, undo/redo/clear, and coexistence', async t => {
  const h = await makeBridgeHarness(t).init();

  const initial = await h.get();
  assert.equal(initial.supported, true);
  assert.equal(initial.capabilities.supported, true);
  assert.equal(initial.overlay.capsuleMode, 'normal');
  assert.equal(initial.overlay.clickThrough, true);

  // Configure compact mode, dragged position, expanded actions, draw mode, layer, and palette color
  const cfg = await h.post({
    action: 'overlay.configure',
    capsuleMode: 'compact',
    position: { x: 420, y: 120, quadrant: 'custom', displayId: 'retina' },
    expandedActions: true,
    clickThrough: false,
    activeLayer: 'hud_top',
    paletteColor: '#A78BFA',
  });
  assert.equal(cfg.overlay.capsuleMode, 'compact');
  assert.equal(cfg.overlay.position.x, 420);
  assert.equal(cfg.overlay.expandedActions, true);
  assert.equal(cfg.overlay.clickThrough, false);
  assert.equal(cfg.overlay.activeLayer, 'hud_top');
  assert.equal(cfg.overlay.paletteColor, '#A78BFA');

  // Draw pen, arrow, box, callout, spotlight across depth layers
  await h.post({
    action: 'overlay.draw',
    op: 'upsert',
    layerDepth: 'spotlight_backdrop',
    primitive: { id: 'spot1', type: 'spotlight', anchor: { mode: 'screen', x: 0.2, y: 0.2, w: 0.3, h: 0.2 } },
  });
  await h.post({
    action: 'overlay.draw',
    op: 'upsert',
    layerDepth: 'above_content',
    style: { color: '#4ADE80', strokeWidth: 4, opacity: 0.9, variant: 'hand_drawn' },
    primitive: { id: 'pen1', type: 'pen', points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] },
  });
  const drawn = await h.post({
    action: 'overlay.draw',
    op: 'upsert',
    primitive: { id: 'call1', type: 'callout', anchor: { x: 0.2, y: 0.2, w: 0.1, h: 0.1 }, text: 'Click Export' },
  });
  assert.equal(drawn.overlay.strokeCount, 3);

  // Undo & Redo
  const undone = await h.post({ action: 'overlay.draw', op: 'undo' });
  assert.equal(undone.overlay.strokeCount, 2);
  const redone = await h.post({ action: 'overlay.draw', op: 'redo' });
  assert.equal(redone.overlay.strokeCount, 3);

  // Coexists with window recording session & syncs over bridge
  await h.post({ action: 'window', mode: 'local', language: 'en' });
  h.emitNative({ kind: 'state', phase: 'picking', source: 'window' });
  h.emitNative({ kind: 'state', phase: 'recording', source: 'window' });
  assert.ok(h.sent.some(m => m.cmd === 'island.configure' && m.capsuleMode === 'compact'));
  assert.ok(h.sent.some(m => m.cmd === 'overlay.render' && m.primitives.length === 3));

  // Verify dive/state and dive/overlay EventBus frames are strictly metadata-only
  const stateEvt = h.events.find(e => e.type === 'dive/state');
  const overlayEvt = h.events.filter(e => e.type === 'dive/overlay').at(-1);
  assert.ok(stateEvt);
  assert.equal(stateEvt.payload.events, undefined);
  assert.equal(stateEvt.payload.pictures, undefined);
  assert.equal(overlayEvt.payload.strokeCount, 3);

  // Clear overlay
  const cleared = await h.post({ action: 'overlay.draw', op: 'clear' });
  assert.equal(cleared.overlay.strokeCount, 0);
});

test('content.interact enforces FrameTransform grounding, privacy scrubbing, localOnly gating, and T3 artifact_trail', async t => {
  const h = await makeBridgeHarness(t).init();

  // Cloud without cloudConsent denied
  await assert.rejects(() => h.post({
    action: 'content.interact',
    mode: 'cloud',
    region: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 },
    prompt: 'What is in this box?',
  }), /dive_denied/);

  // Sensitive OCR content denied
  await assert.rejects(() => h.post({
    action: 'content.interact',
    mode: 'local',
    region: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 },
    prompt: 'Summarize',
    extractedText: 'My password is secret-123',
  }), /dive_denied/);

  // Valid local interaction grounds overlay + stores T3_EXTERNAL_UNTRUSTED artifact_trail
  const res = await h.post({
    action: 'content.interact',
    mode: 'local',
    region: { x: 0.2, y: 0.1, w: 0.6, h: 0.3 },
    prompt: 'Where is the Filter button?',
    ocrRows: [
      { x: 0.5, y: 0.2, text: 'Filter' },
      { x: 0.9, y: 0.9, text: 'Save' }, // outside region
    ],
  });
  assert.equal(res.localOnly, true);
  assert.equal(res.tainted, true);
  assert.equal(res.cues.length, 1);
  assert.equal(res.cues[0].control, 'filter');
  assert.ok(res.overlay.primitives.some(p => p.id === 'content_region_box'));
  assert.ok(res.overlay.primitives.some(p => p.id === 'content_region_callout'));

  const episodes = h.botMemory.list(h.bot.id, { layer: 'episodic_run' });
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(episodes[0].tainted, true);
  assert.equal(episodes[0].syncPolicy, 'mac_only');
});
