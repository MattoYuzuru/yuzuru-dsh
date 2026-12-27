import { EventEmitter } from 'node:events';

export const MODES = Object.freeze(['guide', 'co_pilot', 'autonomous_drive']);
export const SPEEDS = Object.freeze(['deliberate', 'balanced', 'fast']);
export const LAYERS = Object.freeze(['spotlight_backdrop', 'below_hud', 'above_content', 'hud_top']);
export const PALETTE = Object.freeze([
  '#38BDF8', '#EF4444', '#10B981', '#F59E0B',
  '#A855F7', '#EC4899', '#06B6D4', '#F8FAFC',
]);

export class WorldState extends EventEmitter {
  constructor() {
    super();
    this.seq = 0;
    this.state = {
      status: 'stopped', // stopped | starting | ready | guiding | driving | awaiting_approval | paused_human | error
      sessionActive: false,
      mode: 'guide',
      actionSpeed: 'balanced',
      displayMode: 'primary', // primary | active | specific
      selectedDisplayId: null,
      modelRoute: 'auto', // "auto" or "provider/model"
      hotkey: 'ctrl+space',
      language: 'ru',
      micActive: false,
      drawActive: false,
      clickThrough: true,
      capsuleMode: 'normal',
      accentColor: '#38BDF8',
      textColor: '#F8FAFC',
      bgTint: '#0F172A',
      defaultLayer: 'above_content',
      exclusions: [],
      somVisible: false,
      frameSeq: 0,
      axEpoch: 0,
      focusSignature: '',
      userIntentVersion: 0,
      displays: [],
      permissions: { screenRecording: false, accessibility: false, microphone: false },
      memoryConnected: false,
      lastReply: '',
      lastError: '',
      pendingApproval: null,
      overlayCount: 0,
      timeline: [],
    };
    this.latestFrame = null;
    this.latestAx = { app: '', bundleId: '', windowTitle: '', nodes: [] };
    this.userAnnotations = [];
    this.overlayPrimitives = new Map();
  }

  snapshot() {
    return structuredClone(this.state);
  }

  patch(partial, eventType = 'deepdive/state') {
    Object.assign(this.state, partial);
    const frame = {
      id: ++this.seq,
      type: eventType,
      payload: this.snapshot(),
    };
    this.emit('frame', frame);
    return frame;
  }

  bumpIntent() {
    this.state.userIntentVersion += 1;
    return this.state.userIntentVersion;
  }

  updateFrame(frameObj) {
    if (!frameObj) return;
    this.latestFrame = frameObj;
    this.state.frameSeq = Number(frameObj.frameSeq || this.state.frameSeq + 1);
  }

  updateAx(axSnap) {
    if (!axSnap) return;
    const sig = `${axSnap.bundleId || ''}|${axSnap.windowTitle || ''}|${(axSnap.nodes || []).length}`;
    if (sig !== this.state.focusSignature) {
      this.state.focusSignature = sig;
      this.state.axEpoch += 1;
    }
    this.latestAx = {
      app: axSnap.app || '',
      bundleId: axSnap.bundleId || '',
      windowTitle: axSnap.windowTitle || '',
      nodes: Array.isArray(axSnap.nodes) ? axSnap.nodes : [],
      blocked: Boolean(axSnap.blocked),
    };
  }

  addUserAnnotation(prim) {
    if (!prim) return;
    this.userAnnotations.push(prim);
    if (this.userAnnotations.length > 24) this.userAnnotations.shift();
    if (prim.id) this.overlayPrimitives.set(prim.id, prim);
    this.state.overlayCount = this.overlayPrimitives.size;
    this.patch({}, 'deepdive/overlay');
  }

  applyOverlayOps(ops = []) {
    for (const op of ops) {
      if (op.op === 'clear') {
        this.overlayPrimitives.clear();
        this.userAnnotations = [];
      } else if (op.op === 'erase' && op.id) {
        this.overlayPrimitives.delete(op.id);
      } else {
        const p = op.primitive || op;
        if (p?.id) this.overlayPrimitives.set(p.id, p);
      }
    }
    this.state.overlayCount = this.overlayPrimitives.size;
    this.patch({}, 'deepdive/overlay');
  }

  recordTimeline(entry) {
    const item = {
      id: `tl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      ...entry,
    };
    this.state.timeline = [item, ...this.state.timeline].slice(0, 60);
    this.patch({}, 'deepdive/timeline');
    return item;
  }
}
