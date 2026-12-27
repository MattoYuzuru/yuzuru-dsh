import { bindOptionalService, getOptionalService } from './core/shared/cordis-utils.js';
import { NativeBridge } from './core/native-bridge.js';
import { WorldState } from './core/world-state.js';
import { PolicyDaemon } from './core/policy-daemon.js';
import { InputArbiter } from './core/input-arbiter.js';
import { VisionAgent } from './core/vision-agent.js';
import { VoicePipeline } from './core/voice-pipeline.js';
import { DeepDiveHttpController } from './core/transport/http-controller.js';

export const name = 'deep-dive';
export const inject = [];

export function createDeepDiveRuntime(ctx = {}, config = {}, overrides = {}) {
  const disposers = [];
  const bridge = overrides.bridge ?? new NativeBridge(overrides.bridgeOptions);
  const worldState = new WorldState();
  const policyDaemon = new PolicyDaemon({ exclusions: config.exclusions || [] });
  const inputArbiter = new InputArbiter({ bridge, worldState, policyDaemon });

  let llmSvc = overrides.llm ?? getOptionalService(ctx, 'llm') ?? null;
  let dotsMemorySvc = overrides.dotsMemory ?? getOptionalService(ctx, 'dotsMemory') ?? null;
  let localVoiceSvc = overrides.localVoice ?? getOptionalService(ctx, 'localVoice') ?? null;
  let mcpScopeSvc = overrides.localMcpScope ?? getOptionalService(ctx, 'localMcpScope') ?? null;

  worldState.patch({ memoryConnected: Boolean(dotsMemorySvc?.isAvailable?.()) });

  const visionAgent = new VisionAgent({
    bridge,
    worldState,
    policyDaemon,
    inputArbiter,
    getLlm: () => llmSvc,
    getDotsMemory: () => dotsMemorySvc,
    getMcpScope: () => mcpScopeSvc,
    maxSteps: config.maxSteps || 14,
  });

  const voicePipeline = new VoicePipeline({
    bridge,
    worldState,
    visionAgent,
    getLocalVoice: () => localVoiceSvc,
  });
  voicePipeline.attach();

  // Wire native agent events
  bridge.on('takeover', (msg) => {
    visionAgent.stopActive(msg?.reason || 'human_mouse');
    worldState.recordTimeline({ tier: 'Safety', kind: 'takeover', text: `Human takeover (${msg?.reason || 'mouse'})` });
  });
  bridge.on('capsule.command', (msg) => {
    if (msg?.text) void visionAgent.handleCommand(msg.text, { source: 'capsule' });
  });
  bridge.on('capsule.mode', (msg) => {
    if (msg?.mode) worldState.patch({ mode: msg.mode });
  });
  bridge.on('overlay.stroke', (msg) => {
    if (msg?.primitive) worldState.addUserAnnotation(msg.primitive);
  });
  bridge.on('overlay.state', (msg) => {
    const patch = {};
    if (typeof msg?.drawActive === 'boolean') patch.drawActive = msg.drawActive;
    if (typeof msg?.clickThrough === 'boolean') patch.clickThrough = msg.clickThrough;
    if (typeof msg?.color === 'string') patch.accentColor = msg.color;
    worldState.patch(patch);
  });
  bridge.on('overlay.cleared', () => {
    worldState.applyOverlayOps([{ op: 'clear' }]);
  });
  bridge.on('approval.decision', (msg) => {
    visionAgent.resolveApproval(msg?.id, msg?.decision);
  });
  bridge.on('displays', (msg) => {
    if (Array.isArray(msg?.displays)) worldState.patch({ displays: msg.displays });
  });
  bridge.on('close', () => {
    if (worldState.state.sessionActive) {
      visionAgent.stopActive('native_closed');
      worldState.patch({ sessionActive: false, status: 'stopped', micActive: false });
    }
  });

  bindOptionalService(ctx, 'llm', disposers, (_, svc) => {
    llmSvc = svc;
    return () => { if (llmSvc === svc) llmSvc = null; };
  });
  bindOptionalService(ctx, 'dotsMemory', disposers, (_, svc) => {
    dotsMemorySvc = svc;
    worldState.patch({ memoryConnected: Boolean(svc?.isAvailable?.()) });
    return () => {
      if (dotsMemorySvc === svc) {
        dotsMemorySvc = null;
        worldState.patch({ memoryConnected: false });
      }
    };
  });
  bindOptionalService(ctx, 'localVoice', disposers, (_, svc) => {
    localVoiceSvc = svc;
    return () => { if (localVoiceSvc === svc) localVoiceSvc = null; };
  });
  bindOptionalService(ctx, 'localMcpScope', disposers, (_, svc) => {
    mcpScopeSvc = svc;
    return () => { if (mcpScopeSvc === svc) mcpScopeSvc = null; };
  });

  const runtime = {
    bridge,
    worldState,
    policyDaemon,
    inputArbiter,
    visionAgent,
    voicePipeline,

    async startSession(opts = {}) {
      worldState.patch({ status: 'starting', lastError: '' });
      const ready = await bridge.start();
      if (ready?.permissions) worldState.patch({ permissions: ready.permissions });
      if (Array.isArray(ready?.displays)) worldState.patch({ displays: ready.displays });
      const s = worldState.state;
      const res = await bridge.call('session.start', {
        displayId: opts.displayId ?? s.selectedDisplayId,
        displayMode: opts.displayMode ?? s.displayMode,
        actionSpeed: opts.actionSpeed ?? s.actionSpeed,
        hotkey: opts.hotkey ?? s.hotkey,
        exclusions: s.exclusions,
        language: s.language,
      });
      await bridge.call('capsule.update', {
        execMode: s.mode,
        capsuleMode: s.capsuleMode,
        accentColor: s.accentColor,
      }).catch(() => {});
      worldState.patch({
        sessionActive: true,
        status: res?.ok ? 'ready' : 'error',
        lastError: res?.ok ? '' : (res?.error || 'screen_recording_required'),
      });
      return res;
    },

    async stopSession() {
      visionAgent.stopActive('user_stop');
      await bridge.call('session.stop', {}).catch(() => {});
      bridge.stop();
      worldState.patch({ sessionActive: false, status: 'stopped', micActive: false, drawActive: false });
    },

    async handleOverlayRequest(body = {}) {
      if (!worldState.state.sessionActive) {
        await this.startSession();
      }
      if (body.action === 'clear') {
        worldState.applyOverlayOps([{ op: 'clear' }]);
        return bridge.call('overlay.clear', {});
      }
      const ops = Array.isArray(body.operations) ? body.operations : [];
      if (ops.length) worldState.applyOverlayOps(ops);
      const patch = {};
      if (typeof body.drawActive === 'boolean') patch.drawActive = body.drawActive;
      if (typeof body.clickThrough === 'boolean') patch.clickThrough = body.clickThrough;
      if (typeof body.color === 'string') patch.accentColor = body.color;
      if (typeof body.layer === 'string') patch.defaultLayer = body.layer;
      if (Object.keys(patch).length) worldState.patch(patch);
      await bridge.call('capsule.update', {
        drawActive: worldState.state.drawActive,
        clickThrough: worldState.state.clickThrough,
        accentColor: worldState.state.accentColor,
      }).catch(() => {});
      return bridge.call('overlay.render', {
        operations: ops,
        clickThrough: worldState.state.clickThrough,
        drawTool: body.drawTool,
        color: body.color || worldState.state.accentColor,
        layer: body.layer || worldState.state.defaultLayer,
      });
    },

    async refreshPermissions() {
      try {
        const res = await bridge.call('permissions', {});
        if (res?.permissions) {
          worldState.patch({ permissions: res.permissions });
          return res.permissions;
        }
      } catch {}
      return worldState.state.permissions;
    },

    async refreshDisplays() {
      try {
        const res = await bridge.call('list_displays', {});
        if (Array.isArray(res?.displays)) {
          worldState.patch({ displays: res.displays });
          return res.displays;
        }
      } catch {}
      return worldState.state.displays;
    },

    dispose() {
      visionAgent.stopActive('disposed');
      bridge.stop();
      for (const d of disposers.splice(0)) {
        try { d?.(); } catch {}
      }
    },
  };

  const http = new DeepDiveHttpController(runtime);
  disposers.push(http.register(ctx));

  // Optional `/dive` slash command in DSH chat
  const cmds = getOptionalService(ctx, 'commands');
  if (cmds && typeof cmds.register === 'function') {
    try {
      const d = cmds.register({
        name: 'dive',
        description: 'Launch DeepDive full-screen assistant or run a desktop command',
        async execute(args) {
          const text = String(args || '').trim();
          if (!runtime.worldState.state.sessionActive) await runtime.startSession();
          if (!text) return { ok: true, message: 'DeepDive floating capsule launched.' };
          return runtime.visionAgent.handleCommand(text, { source: 'slash' });
        },
      });
      if (typeof d === 'function') disposers.push(d);
    } catch {}
  }

  return runtime;
}

export async function apply(ctx, config = {}) {
  const runtime = createDeepDiveRuntime(ctx, config);
  ctx.effect(() => () => runtime.dispose(), 'deep-dive: lifecycle');
  try {
    const [{ install }, { TypertRemoteService }] = await Promise.all([
      import('./core/transport/follow.js'),
      import('@deepseek-ai/dsh-typert-protocol'),
    ]);
    const stopFollow = install(ctx, runtime.worldState, 'localDeepDive', TypertRemoteService);
    ctx.effect(() => stopFollow, 'deep-dive: follow');
  } catch {
    // Standalone test runtime without typert protocol
  }
}
