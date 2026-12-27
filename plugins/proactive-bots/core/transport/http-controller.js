/**
 * Finite Owner-Only Host HTTP Controller (`/api/proactive-bots/*`) over
 * `ctx.connection.fetch.register`.
 *
 * Uses strictly finite GET / POST endpoints (zero indefinite SSE endpoints so
 * Desktop updater drain never blocks!). Ready for Wave 2 UI + Mobile Sync.
 */

import fs from 'node:fs';
import { matchesIntegrationPlan } from '../domain/integration-grants.js';
import { listContextualReminders } from '../governor/contextual-reminders.js';
import { dictationInput, requireDictationInput } from '../voice-call/input-service.js';
import { isLocalSurfaceCommand } from '../surfaces/local.js';
import { isTaskStatus, answerTaskStatus } from '../execution/chat-progress.js';
import { shouldSkipMemory } from '../memory/fact-extractor.js';
import { changeOwnMemory, grantOwnMemory } from '../memory/own-access.js';
import { resolveChatReply, chatExtras, normalizeChatPrompt, sanitizeAttachmentMeta } from '../shared/chat-reply.js';
import os from 'node:os';
import path from 'node:path';
import { listBotTemplates, instantiateTemplate } from '../domain/templates.js';
import {
  createCompanionFromOnboarding,
  resetDotsToOnboarding,
  resolvePrimaryCompanionBot,
} from '../domain/prime-bootstrap.js';
import { ConflictError, ProactiveBotsError, PolicyDeniedError, SecurityInvariantError, ValidationError } from '../shared/errors.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { applyTwoSpeedEmaFeedback } from '../governor/initiative-governor.js';
import { createPrefixedId, createRunId } from '../shared/ids.js';
import { parseIntegrationsOverrides } from '../domain/integrations-config.js';
import { siteAccess } from '../security/site-access.js';
import { browserUrl, exactSite } from '../security/browser-boundary.js';

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_JSON_BODY_BYTES = 24 * 1024 * 1024; // base64 overhead for one max-size attachment + JSON
const INLINE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const SERVER_ATTACHMENT_ID_RE = /^att_[A-Za-z0-9_-]{4,80}$/;
const SAFE_BOT_ID_RE = /^[A-Za-z0-9_-]{2,80}$/;
const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MEMORY_LAYER_CANONICAL_MAP = Object.freeze({
  working_core: 'working_core',
  episodic: 'episodic_run',
  episodic_run: 'episodic_run',
  procedural: 'procedural_skill',
  procedural_skill: 'procedural_skill',
  semantic: 'semantic_note',
  semantic_note: 'semantic_note',
});

/**
 * Raster image magic-byte sniffer (`H5`). Returns canonical MIME or `null` if not a valid raster image.
 */
export function sniffRasterImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47
    && buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  const sig6 = buffer.subarray(0, 6).toString('ascii');
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
    return 'image/gif';
  }
  // WEBP: RIFF....WEBP
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function sanitizeDownloadFilename(name) {
  const cleaned = String(name ?? 'attachment')
    .replace(/[\r\n"\\/:*?<>|]+/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned || 'attachment';
}

// New uploads have a constant-time lookup. Older versions used the original
// file name, so preserve the directory scan for legacy entries only.
function storedAttachmentName(dir, id) {
  const name = `${id}_data`;
  if (fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })) return name;
  return fs.readdirSync(dir).find(f => f.startsWith(`${id}_`) && !f.endsWith('.meta.json') && !f.endsWith('.tmp'));
}

async function storedAttachmentNameAsync(dir, id) {
  const name = `${id}_data`;
  try {
    await fs.promises.lstat(path.join(dir, name));
    return name;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const entries = await fs.promises.readdir(dir);
  return entries.find(f => f.startsWith(`${id}_`) && !f.endsWith('.meta.json') && !f.endsWith('.tmp'));
}

/**
 * Trusted server-side attachment resolver (`C1`, `H5`, `L2`).
 * NEVER trusts caller-supplied `localPath`, `mediaType`, `mimeType`, or `dshRef`!
 * Enforces per-bot ownership (`botId`), validates server-issued `att_*` IDs, rejects symlinks,
 * verifies `realpathSync` containment, and verifies raster magic bytes.
 */
export function resolveTrustedAttachments(rawAttachments = [], {
  attachmentsDir,
  botId = null,
  allowMockAttachments = false,
  strictOwnership = false,
} = {}) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const out = [];
  let dirReal = null;
  if (attachmentsDir && fs.existsSync(attachmentsDir)) {
    try { dirReal = fs.realpathSync(attachmentsDir); } catch { dirReal = null; }
  }

  for (const item of rawAttachments.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '').trim();
    if (!SERVER_ATTACHMENT_ID_RE.test(id)) {
      if (allowMockAttachments && !item.localPath && !item.dshRef) {
        const mediaType = String(item.mediaType ?? item.mimeType ?? 'application/octet-stream').slice(0, 120);
        out.push({
          id: null,
          botId: botId ?? null,
          kind: mediaType.toLowerCase().startsWith('image/') ? 'image' : 'file',
          name: String(item.name || 'attachment').slice(0, 200),
          mediaType,
          mimeType: mediaType,
          sizeBytes: Number(item.sizeBytes) || 0,
        });
      }
      continue;
    }

    if (!dirReal) continue;
    try {
      // ALWAYS inspect metaPath & targetPath first so symlinks, missing files, and escaped paths are silently skipped!
      const metaPath = path.join(attachmentsDir, `${id}.meta.json`);
      const metaStat = fs.lstatSync(metaPath);
      if (metaStat.isSymbolicLink() || !metaStat.isFile()) continue;
      const metaReal = fs.realpathSync(metaPath);
      if (!metaReal.startsWith(dirReal + path.sep)) continue;

      const fileEntry = storedAttachmentName(attachmentsDir, id);
      if (!fileEntry) continue;
      const targetPath = path.join(attachmentsDir, fileEntry);
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) continue;
      const targetReal = fs.realpathSync(targetPath);
      if (!targetReal.startsWith(dirReal + path.sep)) continue;

      const meta = JSON.parse(fs.readFileSync(metaReal, 'utf8'));

      // C1: Enforce per-bot ownership: cross-bot foreign IDs ALWAYS throw PolicyDeniedError; unbound items are excluded.
      if (!botId || !meta?.botId || meta.botId !== botId) {
        if (botId && meta?.botId && meta.botId !== botId) {
          throw new PolicyDeniedError(`Foreign attachment ID "${id}" denied for bot "${botId}"`);
        }
        continue;
      }

      if (meta.id !== id) continue;
      const declaredMime = String(meta?.mediaType ?? meta?.mimeType ?? 'application/octet-stream').toLowerCase().slice(0, 120);
      const fileBytes = (declaredMime.startsWith('image/') && targetStat.size <= INLINE_PREVIEW_MAX_BYTES)
        ? fs.readFileSync(targetReal)
        : null;
      const sniffedMime = declaredMime.startsWith('image/')
        ? sniffRasterImageMime(fileBytes ?? (() => {
            const fd = fs.openSync(targetReal, 'r');
            try {
              const head = Buffer.alloc(16);
              const n = fs.readSync(fd, head, 0, 16, 0);
              return head.subarray(0, n);
            } finally {
              fs.closeSync(fd);
            }
          })())
        : null;
      const effectiveMime = (declaredMime.startsWith('image/') && (!sniffedMime || sniffedMime !== declaredMime))
        ? 'application/octet-stream'
        : declaredMime;
      const isVerifiedRaster = Boolean(sniffedMime && SAFE_INLINE_IMAGE_MIMES.has(effectiveMime));
      const previewDataUrl = isVerifiedRaster
        ? (fileBytes
            ? `data:${effectiveMime};base64,${fileBytes.toString('base64')}`
            : `/api/proactive-bots/attachments?id=${encodeURIComponent(id)}&botId=${encodeURIComponent(botId)}`)
        : null;

      out.push({
        id,
        botId: meta.botId,
        kind: isVerifiedRaster ? 'image' : 'file',
        name: String(meta?.name ?? fileEntry.slice(id.length + 1) ?? 'attachment').slice(0, 200),
        mediaType: effectiveMime,
        mimeType: effectiveMime,
        sizeBytes: Number(targetStat.size) || Number(meta?.sizeBytes) || 0,
        localPath: targetReal,
        previewDataUrl,
        dshRef: meta?.dshRef ?? null,
      });
    } catch (err) {
      if (err instanceof PolicyDeniedError) throw err;
      // Fail closed: skip any missing, corrupt, symlinked, or escaped attachment
    }
  }
  return out;
}

/**
 * Non-blocking async variant of `resolveTrustedAttachments` (`OPT-2`) using `fs.promises`.
 * Identical validation, symlink rejection, containment, per-bot ownership, and magic-byte rules.
 */
export async function resolveTrustedAttachmentsAsync(rawAttachments = [], {
  attachmentsDir,
  botId = null,
  allowMockAttachments = false,
  strictOwnership = false,
} = {}) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const out = [];
  let dirReal = null;
  if (attachmentsDir) {
    try { dirReal = await fs.promises.realpath(attachmentsDir); } catch { dirReal = null; }
  }

  for (const item of rawAttachments.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '').trim();
    if (!SERVER_ATTACHMENT_ID_RE.test(id)) {
      if (allowMockAttachments && !item.localPath && !item.dshRef) {
        const mediaType = String(item.mediaType ?? item.mimeType ?? 'application/octet-stream').slice(0, 120);
        out.push({
          id: null,
          botId: botId ?? null,
          kind: mediaType.toLowerCase().startsWith('image/') ? 'image' : 'file',
          name: String(item.name || 'attachment').slice(0, 200),
          mediaType,
          mimeType: mediaType,
          sizeBytes: Number(item.sizeBytes) || 0,
        });
      }
      continue;
    }

    if (!dirReal) continue;
    try {
      const metaPath = path.join(attachmentsDir, `${id}.meta.json`);
      const metaStat = await fs.promises.lstat(metaPath);
      if (metaStat.isSymbolicLink() || !metaStat.isFile()) continue;
      const metaReal = await fs.promises.realpath(metaPath);
      if (!metaReal.startsWith(dirReal + path.sep)) continue;

      const fileEntry = await storedAttachmentNameAsync(attachmentsDir, id);
      if (!fileEntry) continue;
      const targetPath = path.join(attachmentsDir, fileEntry);
      const targetStat = await fs.promises.lstat(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) continue;
      const targetReal = await fs.promises.realpath(targetPath);
      if (!targetReal.startsWith(dirReal + path.sep)) continue;

      const meta = JSON.parse(await fs.promises.readFile(metaReal, 'utf8'));

      if (!botId || !meta?.botId || meta.botId !== botId) {
        if (botId && meta?.botId && meta.botId !== botId) {
          throw new PolicyDeniedError(`Foreign attachment ID "${id}" denied for bot "${botId}"`);
        }
        continue;
      }

      if (meta.id !== id) continue;
      const declaredMime = String(meta?.mediaType ?? meta?.mimeType ?? 'application/octet-stream').toLowerCase().slice(0, 120);
      const fileBytes = (declaredMime.startsWith('image/') && targetStat.size <= INLINE_PREVIEW_MAX_BYTES)
        ? await fs.promises.readFile(targetReal)
        : null;
      let sniffedMime = null;
      if (declaredMime.startsWith('image/')) {
        if (fileBytes) {
          sniffedMime = sniffRasterImageMime(fileBytes);
        } else {
          const fh = await fs.promises.open(targetReal, 'r');
          try {
            const head = Buffer.alloc(16);
            const { bytesRead } = await fh.read(head, 0, 16, 0);
            sniffedMime = sniffRasterImageMime(head.subarray(0, bytesRead));
          } finally {
            await fh.close();
          }
        }
      }
      const effectiveMime = (declaredMime.startsWith('image/') && (!sniffedMime || sniffedMime !== declaredMime))
        ? 'application/octet-stream'
        : declaredMime;
      const isVerifiedRaster = Boolean(sniffedMime && SAFE_INLINE_IMAGE_MIMES.has(effectiveMime));
      const previewDataUrl = isVerifiedRaster
        ? (fileBytes
            ? `data:${effectiveMime};base64,${fileBytes.toString('base64')}`
            : `/api/proactive-bots/attachments?id=${encodeURIComponent(id)}&botId=${encodeURIComponent(botId)}`)
        : null;

      out.push({
        id,
        botId: meta.botId,
        kind: isVerifiedRaster ? 'image' : 'file',
        name: String(meta?.name ?? fileEntry.slice(id.length + 1) ?? 'attachment').slice(0, 200),
        mediaType: effectiveMime,
        mimeType: effectiveMime,
        sizeBytes: Number(targetStat.size) || Number(meta?.sizeBytes) || 0,
        localPath: targetReal,
        previewDataUrl,
        dshRef: meta?.dshRef ?? null,
      });
    } catch (err) {
      if (err instanceof PolicyDeniedError) throw err;
    }
  }
  return out;
}

export const API_ROUTES = Object.freeze({
  BOTS: '/api/proactive-bots/bots',
  TEMPLATES: '/api/proactive-bots/templates',
  APPROVALS: '/api/proactive-bots/approvals',
  KILL_SWITCH: '/api/proactive-bots/kill-switch',
  MISSIONS: '/api/proactive-bots/missions',
  MEMORY: '/api/proactive-bots/memory',
  AUDIT: '/api/proactive-bots/audit',
  ROUTING: '/api/proactive-bots/routing',
  DELIVERIES: '/api/proactive-bots/deliveries',
  DELIVERIES_RESPOND: '/api/proactive-bots/deliveries/respond',
  SYNC: '/api/proactive-bots/sync',
  SETTINGS: '/api/proactive-bots/settings',
  CLOUD: '/api/proactive-bots/cloud',
  CHAT: '/api/proactive-bots/chat',
  CALLS: '/api/proactive-bots/calls',
  RUNTIME: '/api/proactive-bots/runtime',
  DICTATION_STATUS: '/api/proactive-bots/dictation/status',
  DICTATION_TRANSCRIBE: '/api/proactive-bots/dictation/transcribe',
  ONBOARDING: '/api/proactive-bots/onboarding',
  ATTACHMENTS: '/api/proactive-bots/attachments',
  LANES: '/api/proactive-bots/lanes',
  VAULT: '/api/proactive-bots/vault',
});

const NO_STORE = { 'cache-control': 'no-store' };

async function applyApprovedGrant(services, decision, op, mutate) {
  const { repository } = services;
  const apply = async bot => {
    // Both repositories clear approvals on deletion. Check inside the same
    // bot write queue in case an id was reused while the decision was in flight.
    // Pre-upgrade requests without a revision require a fresh review.
    const live = await repository.getApproval(decision.id);
    if (live?.status !== 'approved' || live.applicationStatus !== 'pending' ||
        live.botId !== bot.id || bot.id !== op.botId || bot.status === 'archived' ||
        !Number.isInteger(op.expectedRevision) || op.expectedRevision !== bot.revision ||
        !op.expectedCreatedAt || op.expectedCreatedAt !== bot.createdAt) {
      throw new ConflictError('ACCESS_CHANGED');
    }
    if (live.actionType === 'integration.defaults_reconcile') {
      const current = services.resolveIntegrationsFor(await repository.getSettings());
      if (!matchesIntegrationPlan(op, bot, current)) throw new ConflictError('ACCESS_CHANGED');
    }
    return mutate(bot);
  };
  if (typeof repository.patchBot === 'function') return repository.patchBot(op.botId, apply);
  const bot = await repository.getBot(op.botId);
  if (!bot) throw new ConflictError('ACCESS_CHANGED');
  return repository.saveBot(await apply(bot), { expectedRevision: op.expectedRevision });
}

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE });
}

function jsonError(error, redactor = null) {
  if (error instanceof ProactiveBotsError) {
    const payload = redactor ? redactor.scrub(error.toJSON()) : error.toJSON();
    return Response.json({ ok: false, error: payload }, { status: error.status, headers: NO_STORE });
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactor ? redactor.scrubString(rawMessage) : rawMessage;
  return Response.json(
    {
      ok: false,
      error: {
        code: 'proactive_bots/internal',
        message,
        details: {},
      },
    },
    { status: 500, headers: NO_STORE },
  );
}

async function readJsonBody(request) {
  const declaredLength = Number(request.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
    throw new ProactiveBotsError(`Request body exceeds ${MAX_JSON_BODY_BYTES} bytes`, {
      code: 'proactive_bots/body_too_large',
      status: 413,
    });
  }
  let raw;
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.byteLength;
        if (total > MAX_JSON_BODY_BYTES) {
          try { await reader.cancel(); } catch {}
          throw new ProactiveBotsError(`Request body exceeds ${MAX_JSON_BODY_BYTES} bytes`, {
            code: 'proactive_bots/body_too_large',
            status: 413,
          });
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    raw = Buffer.concat(chunks).toString('utf8');
  } else {
    raw = await request.text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_JSON_BODY_BYTES) {
      throw new ProactiveBotsError(`Request body exceeds ${MAX_JSON_BODY_BYTES} bytes`, {
        code: 'proactive_bots/body_too_large',
        status: 413,
      });
    }
  }
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError('Request body must be a JSON object');
    }
    return parsed;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError('Request body must be valid JSON');
  }
}

export class ProactiveBotsHttpController {
  constructor(services) {
    this.services = services;
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch;
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {};
    }

    const routes = [
      { path: API_ROUTES.BOTS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleBots(req) },
      { path: API_ROUTES.TEMPLATES, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleTemplates(req) },
      { path: API_ROUTES.APPROVALS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleApprovals(req) },
      { path: API_ROUTES.KILL_SWITCH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleKillSwitch(req) },
      { path: API_ROUTES.MISSIONS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleMissions(req) },
      { path: API_ROUTES.MEMORY, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleMemory(req) },
      { path: API_ROUTES.AUDIT, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleAudit(req) },
      { path: API_ROUTES.ROUTING, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleRouting(req) },
      { path: API_ROUTES.DELIVERIES, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleDeliveries(req) },
      { path: API_ROUTES.DELIVERIES_RESPOND, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleDeliveryRespond(req) },
      { path: API_ROUTES.SYNC, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleSync(req) },
      { path: API_ROUTES.SETTINGS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleSettings(req) },
      { path: API_ROUTES.CLOUD, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleCloud(req) },
      { path: API_ROUTES.CHAT, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleChat(req) },
      { path: API_ROUTES.CALLS, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleCalls(req) },
      { path: API_ROUTES.RUNTIME, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleRuntime(req) },
      { path: API_ROUTES.DICTATION_STATUS, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleDictationStatus(req) },
      { path: API_ROUTES.DICTATION_TRANSCRIBE, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleDictationTranscribe(req) },
      { path: API_ROUTES.ONBOARDING, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleOnboarding(req) },
      { path: API_ROUTES.ATTACHMENTS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleAttachments(req) },
      { path: API_ROUTES.LANES, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleLanes(req) },
      { path: API_ROUTES.VAULT, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleVault(req) },
    ];

    for (const key of this.services.featureRegistry?.keys() ?? []) {
      routes.push({
        path: '/api/proactive-bots/' + key, methods: ['GET', 'POST'], requestBody: 'buffered',
        fetch: request => this.handleFeature(key, request),
      });
    }
    const disposers = [];
    try {
      for (const route of routes) disposers.push(fetchRegistry.register(route));
    } catch (error) {
      for (const dispose of disposers.reverse()) { try { dispose?.(); } catch {} }
      throw error;
    }
    return () => {
      for (const d of [...disposers].reverse()) {
        try { d?.(); } catch {}
      }
    };
  }

  async handleFeature(key, request) {
    try {
      const { method, signal } = request;
      if (method !== 'GET' && method !== 'POST') throw new ValidationError('Unsupported HTTP method');
      const query = new URL(request.url, 'http://dsh.internal').searchParams;
      const body = method === 'POST' ? await readJsonBody(request) : {};
      const result = await this.services.featureRegistry.invoke(key, { method, body, query, signal });
      return jsonOk(result ?? {});
    } catch (error) {
      // Only public errors cross this boundary. Fetch, OS and provider failures
      // can contain tokens, file paths or copies of a private input.
      const safe = error instanceof ProactiveBotsError ? error :
        new ProactiveBotsError('Dots could not complete this operation');
      return jsonError(safe, this.services.redactor);
    }
  }

  async handleBots(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const botId = url.searchParams.get('botId');
        const slug = url.searchParams.get('slug');
        if (botId || slug) {
          return jsonOk(await this.services.primeHandlers.bot_get({ botId, slug, includeRecentRuns: 20 }));
        }
        return jsonOk(await this.services.primeHandlers.bot_list({
          status: url.searchParams.get('status') ?? undefined,
          horizon: url.searchParams.get('horizon') ?? undefined,
        }));
      }
      const body = await readJsonBody(request);
      const action = body.action ?? 'create';
      if (action === 'create') return jsonOk(await this.services.primeHandlers.bot_create(body), 201);
      if (action === 'update') return jsonOk(await this.services.primeHandlers.bot_update(body));
      if (action === 'clone') return jsonOk(await this.services.primeHandlers.bot_clone(body), 201);
      if (action === 'archive' || action === 'delete') return jsonOk(await this.services.primeHandlers.bot_archive({ ...body, mode: action }));
      if (action === 'plan_submit') return jsonOk(await this.services.factoryBridge.transition(body));
      if (action === 'trigger') {
        const bot = body.botId
          ? await this.services.repository.getBot(body.botId)
          : (body.slug
              ? await this.services.repository.getBotBySlug(body.slug)
              : await resolvePrimaryCompanionBot(this.services.repository).catch(() => null));
        if (!bot) throw new ValidationError(`Bot not found: ${body.botId ?? body.slug ?? 'primary'}`);

        const trustedAttachments = await resolveTrustedAttachmentsAsync(
          Array.isArray(body.attachments) ? body.attachments : [],
          {
            attachmentsDir: await this._getAttachmentsDirAsync(),
            botId: bot.id,
            allowMockAttachments: Boolean(this.services.allowMockAttachments),
            strictOwnership: true,
          },
        );
        const safeAttachments = trustedAttachments.map(sanitizeAttachmentMeta).filter(Boolean);
        body.promptOverride = normalizeChatPrompt(body, trustedAttachments);
        let share = null;
        if (body.contextSource != null || body.shareId != null) {
          if (body.contextSource !== 'deepdive' || !this.services.features?.dive?.authorizeShare
            || !body.promptOverride || trustedAttachments.length || body.replyTo || body.triggerId || body.dryRun) {
            throw new PolicyDeniedError('Invalid DeepDive share');
          }
          this.services.killSwitch?.assertCanRun?.(bot.id);
          share = await this.services.features.dive.authorizeShare({
            botId: bot.id, body: { prompt: body.promptOverride, shareId: body.shareId },
          });
          if (typeof share?.localOnly !== 'boolean') throw new PolicyDeniedError('Invalid DeepDive share');
        }
        const localCommand = isLocalSurfaceCommand(body.promptOverride);
        const scrub = this.services.redactor?.scrubString?.bind(this.services.redactor);
        if (scrub && body.promptOverride && scrub(body.promptOverride) !== body.promptOverride) {
          if (localCommand) body.promptOverride = body.promptOverride.split(/\s/u)[0];
          else throw new PolicyDeniedError(/[А-Яа-яЁё]/u.test(body.promptOverride)
            ? 'В сообщении обнаружен секрет. Уберите его и откройте защищённый ввод в настройках доступа.'
            : 'A secret was detected. Remove it and use the protected input in Access settings.');
        }
        const status = !share && !localCommand && !trustedAttachments.length && isTaskStatus(body.promptOverride);
        const steering = !share && !localCommand && !status && !trustedAttachments.length && body.dryRun !== true && body.promptOverride &&
          await this.services.laneManager?.resolveChatSteering?.(bot.id, body.promptOverride, body.replyTo);
        const replyTo = await resolveChatReply(this.services.repository, bot.id, body.replyTo, {
          memoryIngestor: this.services.memoryIngestor, steeringGroupId: steering?.groupId,
        });
        if (replyTo && scrub && scrub(replyTo.quote) !== replyTo.quote) throw new PolicyDeniedError('Remove secrets from the quote');
        if (status) {
          // Return a synchronous chat pair even for async clients. No typing or idle event
          // from this exchange should replace an unrelated task's running indicator.
          return jsonOk(await answerTaskStatus(this.services.botRunner, {
            bot, promptOverride: body.promptOverride, replyTo, dryRun: body.dryRun === true,
          }));
        }
        if (body.dryRun !== true && bot.status !== 'active') {
          throw new PolicyDeniedError(`Bot "${bot.slug}" is ${bot.status}; only active bots can be triggered.`);
        }
        if (share || body.async === true || steering) {
          this.services.killSwitch?.assertCanRun?.(bot.id);
          const runId = createRunId();
          const now = new Date();
          const promptOverride = body.promptOverride ? String(body.promptOverride) : null;

          let userChatMsg = null;
          if (promptOverride && typeof this.services.repository?.appendChatMessage === 'function') {
            // This branch persists the request before executeTick. Concurrent
            // readers must see the same privacy decision even if startup fails.
            if (shouldSkipMemory(promptOverride)) this.services.sqliteStore?.suppressHistory?.(bot.id, runId);
            const extras = chatExtras(safeAttachments, replyTo);
            if (steering) extras.metadata = { ...extras.metadata, beat: 'lane_steer', groupId: steering.groupId };
            userChatMsg = await this.services.repository.appendChatMessage({
              botId: bot.id,
              role: 'user',
              text: share?.localOnly ? (/[А-Яа-яЁё]/u.test(promptOverride)
                ? 'DeepDive · локальный фрагмент' : 'DeepDive · local excerpt') : promptOverride,
              runId,
              dryRun: body.dryRun === true,
              ...extras,
              ...(share ? { metadata: { source: 'deepdive', tainted: true, localOnly: share.localOnly } } : {}),
              createdAt: now.toISOString(),
            });
            if (userChatMsg) this.services.eventBus?.publish?.('chat/message', userChatMsg);
          }

          // Check mid-flight steering for active multi-lane research WITHOUT blocking independent queries!
          if (steering) {
            const steerAttempt = await this.services.laneManager.tryHandleMidFlightSteering({
              bot,
              groupId: steering.groupId,
              text: promptOverride,
              attachments: trustedAttachments,
            });
            if (!steerAttempt?.handled || steerAttempt.result?.ok === false) {
              throw new ValidationError('Research is no longer active or the requested lane is unavailable');
            }
            if (steerAttempt.handled) {
              return jsonOk({
                accepted: true,
                steered: true,
                kind: steerAttempt.kind,
                runId,
                botId: bot.id,
                userMessage: userChatMsg,
                laneResult: steerAttempt.result ?? null,
                replyMessage: steerAttempt.replyMessage ?? null,
              }, body.async === true ? 202 : 200);
            }
          }

          this.services.eventBus?.publish?.('bot/activity', {
            botId: bot.id,
            runId,
            phase: 'typing',
            label: /[А-Яа-яЁё]/u.test(promptOverride || '') ? 'Печатает…' : 'Typing…',
            startedAtMs: Date.now(),
          });
          const triggers = await this.services.repository.getTriggers(bot.id).catch(() => []);
          const trigger = body.triggerId ? triggers.find(t => t.id === body.triggerId) ?? null : (triggers[0] ?? null);
          const turn = this.services.botRunner.executeTick({
            bot,
            trigger: share ? null : trigger,
            promptOverride,
            triggerKind: promptOverride ? 'user_chat' : 'manual',
            directUserRequest: true,
            trustedUserText: Boolean(!share && promptOverride && !trustedAttachments.length),
            ...(share ? { source: 'deepdive', localOnly: share.localOnly, readOnly: true, noTools: true, tainted: true } : {}),
            dryRun: body.dryRun === true,
            runId,
            skipUserMessagePersist: Boolean(userChatMsg),
            replyTo,
            attachments: trustedAttachments,
            now,
          });
          if (share && body.async !== true) {
            const result = await turn;
            return jsonOk({ ...result, runId, botId: bot.id, userMessage: userChatMsg, delivery: null });
          }
          void turn.then(result => {
            if (result?.skipped || result?.invalidated) {
              this.services.eventBus?.publish?.('bot/activity', { botId: bot.id, runId, phase: 'idle' });
            }
          }).catch(() => {
            this.services.eventBus?.publish?.('bot/activity', { botId: bot.id, runId, phase: 'idle' });
          });
          return jsonOk({ accepted: true, runId, botId: bot.id, userMessage: userChatMsg }, 202);
        }
        const res = await this.services.primeHandlers.bot_trigger_now(
          { ...body, attachments: trustedAttachments },
          { _callerContext: { kind: 'http_owner' } },
        );
        return jsonOk({ ...res, delivery: res?.envelope ?? null });
      }
      if (action === 'abort_run') {
        if (!body.botId) throw new ValidationError('botId required');
        const res = this.services.killSwitch.abortBotRuns(body.botId, { runId: body.runId ?? null });
        for (const runId of res.abortedRuns) {
          this.services.eventBus?.publish?.('bot/activity', { botId: body.botId, runId, phase: 'idle' });
        }
        return jsonOk(res);
      }
      if (action === 'steer_lane' && this.services.laneManager) {
        return jsonOk(await this.services.laneManager.steer({
          ownerInput: true,
          botId: body.botId ?? null,
          groupId: body.groupId ?? null,
          laneId: body.laneId ?? null,
          instruction: body.instruction ?? body.text ?? '',
        }));
      }
      if (action === 'cancel_lane' && this.services.laneManager) {
        return jsonOk(await this.services.laneManager.cancelLane({
          botId: body.botId ?? null,
          groupId: body.groupId ?? null,
          laneId: body.laneId,
        }));
      }
      if (action === 'grant_scope') return jsonOk(await this.services.primeHandlers.bot_grant_scope(body), 202);
      throw new ValidationError(`Unsupported bots action: ${action}`);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleTemplates(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({ templates: listBotTemplates() });
      }
      const body = await readJsonBody(request);
      const settings = (typeof this.services.getEffectiveSettings === 'function'
        ? await this.services.getEffectiveSettings()
        : await this.services.repository.getSettings().catch(() => ({}))) ?? {};
      const bundle = instantiateTemplate(body.templateId, body.overrides ?? {}, {
        timezone: settings?.defaultTimezone || 'UTC',
      });
      const manifest = await this.services.repository.saveBot(bundle.manifest);
      const soul = await this.services.repository.saveSoul(bundle.soul);
      const triggers = await this.services.repository.saveTriggers(manifest.id, bundle.triggers);
      this.services.dendrem?.registerBotAccessProfile?.(manifest.id, manifest.memoryScope);
      this.services.eventBus?.publish?.('bot/created', { bot: manifest });
      return jsonOk({ manifest, soul, triggers }, 201);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleApprovals(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const approvals = await this.services.repository.listApprovals({
          botId: url.searchParams.get('botId') ?? undefined,
          status: url.searchParams.get('status') ?? undefined,
        });
        return jsonOk({ approvals });
      }
      const body = await readJsonBody(request);
      if (body.action === 'request_step_up') {
        const challenge = await this.services.policyGate.issueStepUpChallenge(body.approvalId);
        return jsonOk({ stepUp: challenge });
      }
      const decided = await this.services.policyGate.decideApproval(body.approvalId, {
        decision: body.decision,
        decidedBy: 'user',
        note: body.note ?? '',
        stepUpToken: typeof body.stepUpToken === 'string' ? body.stepUpToken : null,
      });

      // M9: Execute queued pendingOperation on approval for ALL operation types!
      const pendingOp = decided?.pendingOperation ?? decided?.spec?.pendingOperation ?? null;
      if (decided?.status === 'approved' && pendingOp?.kind) {
        try {
          if (pendingOp.kind === 'trust_access') {
            const result = await this.services.features.trust.applyApproved(decided);
            const approval = await this.services.policyGate.recordApplicationOutcome(decided.id, { applied: true });
            return jsonOk({ approval, applied: true, result });
          }
          if (pendingOp.kind === 'browser_actions') {
            const result = await siteAccess(this.services).applyApproved(decided);
            const approval = await this.services.policyGate.recordApplicationOutcome(decided.id, { applied: true });
            return jsonOk({ approval, applied: true, result });
          }
          if (pendingOp.kind === 'own_memory_read') {
            const bot = await applyApprovedGrant(this.services, decided, pendingOp,
              current => grantOwnMemory(this.services, current, decided));
            if (bot?.ownMemoryGrant !== decided.id) throw new ConflictError('ACCESS_CHANGED');
            this.services.dendrem?.registerBotAccessProfile?.(bot.id, bot.memoryScope);
            this.services.eventBus?.publish?.('bot/updated', { bot });
            const approval = await this.services.policyGate.recordApplicationOutcome(decided.id, { applied: true });
            return jsonOk({ approval, applied: true, bot });
          }
          if (pendingOp.kind === 'apply_bot_capabilities' && pendingOp.botId) {
            const applyPatch = (bot) => {
              const nextCaps = pendingOp.capabilitiesPatch
                ? {
                    ...(bot.capabilities ?? {}),
                    ...pendingOp.capabilitiesPatch,
                    ...(pendingOp.capabilitiesPatch.filesystem ? { filesystem: { ...(bot.capabilities?.filesystem ?? {}), ...pendingOp.capabilitiesPatch.filesystem } } : {}),
                    ...(pendingOp.capabilitiesPatch.shell ? { shell: { ...(bot.capabilities?.shell ?? {}), ...pendingOp.capabilitiesPatch.shell } } : {}),
                    ...(pendingOp.capabilitiesPatch.browser ? { browser: { ...(bot.capabilities?.browser ?? {}), ...pendingOp.capabilitiesPatch.browser } } : {}),
                    ...(pendingOp.capabilitiesPatch.computerUse ? { computerUse: { ...(bot.capabilities?.computerUse ?? {}), ...pendingOp.capabilitiesPatch.computerUse } } : {}),
                  }
                : bot.capabilities;
              const nextGov = pendingOp.governancePatch
                ? {
                    ...(bot.governance ?? {}),
                    ...pendingOp.governancePatch,
                    riskOverrides: { ...(bot.governance?.riskOverrides ?? {}), ...(pendingOp.governancePatch.riskOverrides ?? {}) },
                    budgets: { ...(bot.governance?.budgets ?? {}), ...(pendingOp.governancePatch.budgets ?? {}) },
                  }
                : bot.governance;
              const nextMem = pendingOp.memoryScopePatch
                ? { ...(bot.memoryScope ?? {}), ...pendingOp.memoryScopePatch }
                : bot.memoryScope;
              const nextRouting = pendingOp.modelRoutingPatch
                ? { ...(bot.modelRouting ?? {}), ...pendingOp.modelRoutingPatch }
                : bot.modelRouting;
              return {
                ...bot,
                capabilities: nextCaps,
                governance: nextGov,
                memoryScope: nextMem,
                modelRouting: nextRouting,
                ...(pendingOp.activateOnApprove && bot.status === 'draft' ? { status: 'active' } : {}),
              };
            };

            const updatedBot = await applyApprovedGrant(this.services, decided, pendingOp, applyPatch);
            if (!updatedBot) {
              throw new ProactiveBotsError(`Target bot "${pendingOp.botId}" not found for pending operation`, {
                code: 'proactive_bots/not_found',
                status: 404,
              });
            }
            if (pendingOp.memoryScopePatch) {
              this.services.crossBotMemory?.syncBotGrants?.(updatedBot);
            }
            this.services.dendrem?.registerBotAccessProfile?.(updatedBot.id, updatedBot.memoryScope);
            this.services.eventBus?.publish?.('bot/updated', { bot: updatedBot });
            if (typeof this.services.policyGate.recordApplicationOutcome === 'function') {
              await this.services.policyGate.recordApplicationOutcome(decided.id, { applied: true, outcome: 'capabilities_applied' }).catch(() => {});
            }
            return jsonOk({ approval: decided, applied: true, bot: updatedBot });
          }

          if (pendingOp.kind === 'delete_bot' && pendingOp.botId) {
            if (typeof this.services.repository.deleteBot === 'function') {
              await this.services.repository.deleteBot(pendingOp.botId);
            } else {
              const existing = await this.services.repository.getBot(pendingOp.botId);
              if (existing) {
                await this.services.repository.saveBot({ ...existing, status: 'archived' });
              }
            }
            if (!pendingOp.retainLifeGraphFacts && typeof this.services.sqliteStore?.clearBotMemory === 'function') {
              this.services.sqliteStore.clearBotMemory(pendingOp.botId);
            } else if (this.services.memoryIngestor?.clearMemory) {
              await this.services.memoryIngestor.clearMemory({
                botId: pendingOp.botId,
                clearAll: true,
                includeLifeGraph: false,
                reason: 'bot_deleted',
              }).catch(() => {});
            }
            this.services.hotBeliefState?.clear?.(pendingOp.botId);
            this.services.dendrem?._botPolicies?.delete?.(pendingOp.botId);
            const remainingBots = await this.services.repository.listBots({ includeArchived: false }).catch(() => []);
            if (remainingBots.length === 0) {
              await this.services.features?.dive?.reset?.().catch(() => {});
            }
            this.services.eventBus?.publish?.('bot/archived', { botId: pendingOp.botId, deleted: true });
            if (typeof this.services.policyGate.recordApplicationOutcome === 'function') {
              await this.services.policyGate.recordApplicationOutcome(decided.id, { applied: true, outcome: 'bot_deleted' }).catch(() => {});
            }
            return jsonOk({ approval: decided, applied: true, deletedBotId: pendingOp.botId });
          }

          if (pendingOp.kind === 'cross_bot_grant' && pendingOp.botId) {
            const updatedBot = await applyApprovedGrant(this.services, decided, pendingOp, bot => ({
              ...bot,
              memoryScope: {
                ...bot.memoryScope,
                crossBotReadGrants: [...new Set([...(bot.memoryScope?.crossBotReadGrants ?? []), ...(pendingOp.grantBotIds ?? [])])],
              },
            }));
            this.services.crossBotMemory?.syncBotGrants?.(updatedBot);
            this.services.dendrem?.registerBotAccessProfile?.(updatedBot.id, updatedBot.memoryScope);
            this.services.eventBus?.publish?.('bot/updated', { bot: updatedBot });
            if (typeof this.services.policyGate.recordApplicationOutcome === 'function') {
              await this.services.policyGate.recordApplicationOutcome(decided.id, { applied: true, outcome: 'cross_bot_grant_applied' }).catch(() => {});
            }
            return jsonOk({ approval: decided, applied: true, bot: updatedBot });
          }

          if (pendingOp.kind === 'dive_autonomous') {
            const res = await this.services.features?.dive?.handle?.({
              method: 'POST',
              body: {
                action: 'autonomous.confirm',
                botId: decided.botId,
                id: pendingOp.runId,
                stepId: pendingOp.stepId,
                approvalId: decided.id,
                decision: 'approve',
                ...(typeof body.stepUpToken === 'string' ? { stepUpToken: body.stepUpToken } : {}),
              },
            });
            const approval = typeof this.services.policyGate.recordApplicationOutcome === 'function'
              ? await this.services.policyGate.recordApplicationOutcome(decided.id, {
                  applied: true,
                  outcome: 'dive_autonomous_confirmed',
                })
              : decided;
            return jsonOk({ approval, applied: true, autonomous: res?.autonomous ?? null });
          }
        } catch (applyErr) {
          if (typeof this.services.policyGate.recordApplicationOutcome === 'function') {
            await this.services.policyGate.recordApplicationOutcome(decided.id, {
              status: 'apply_failed',
              applied: false,
              error: String(applyErr?.message ?? applyErr).slice(0, 240),
            }).catch(() => {});
          }
          throw applyErr;
        }
      } else if (decided?.status === 'rejected' && pendingOp?.kind === 'dive_autonomous') {
        await this.services.features?.dive?.handle?.({
          method: 'POST',
          body: {
            action: 'autonomous.confirm',
            botId: decided.botId,
            id: pendingOp.runId,
            stepId: pendingOp.stepId,
            approvalId: decided.id,
            decision: 'reject',
          },
        }).catch(() => {});
      }
      return jsonOk({ approval: decided });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleKillSwitch(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({
          globalPaused: this.services.killSwitch.isGlobalPaused(),
          pausedBots: [...this.services.killSwitch.pausedBots],
        });
      }
      const body = await readJsonBody(request);
      if (body.action === 'pause_all') {
        return jsonOk(await this.services.killSwitch.triggerGlobal({ reason: body.reason, actor: 'user' }));
      }
      if (body.action === 'resume_all') {
        return jsonOk(await this.services.killSwitch.resumeGlobal({ actor: 'user' }));
      }
      if (body.action === 'pause_bot' && body.botId) {
        return jsonOk(await this.services.killSwitch.triggerBot(body.botId, { reason: body.reason, actor: 'user' }));
      }
      if (body.action === 'resume_bot' && body.botId) {
        return jsonOk(await this.services.killSwitch.resumeBot(body.botId, { actor: 'user' }));
      }
      throw new ValidationError(`Unsupported kill-switch action: ${body.action}`);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleMissions(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const missions = await this.services.repository.listMissions({
          botId: url.searchParams.get('botId') ?? undefined,
          status: url.searchParams.get('status') ?? undefined,
        });
        return jsonOk({ missions });
      }
      const body = await readJsonBody(request);
      return jsonOk(await this.services.primeHandlers.bot_mission_manage(body));
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async _activeReminders(botId) {
    const { repository, memoryIngestor, sqliteStore, dendrem } = this.services;
    const bot = await repository.getBot(botId);
    return listContextualReminders({ bot, store: sqliteStore, dendrem, now: memoryIngestor?.clock?.() });
  }

  async handleMemory(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const query = (url.searchParams.get('q') ?? '').trim();
        const botId = url.searchParams.get('botId');
        const scope = url.searchParams.get('scope') ?? 'life_graph';
        const promptOnly = url.searchParams.get('promptOnly') === '1';

        let res;
        if (scope === 'life_graph' && !query && this.services.sqliteStore && this.services.dendrem) {
          const requester = botId
            ? ((await this.services.repository.getBot(botId)) ?? botId)
            : 'user';
          const requesterPolicy = requester && typeof requester === 'object' && requester.memoryScope
            ? { botId: requester.id, allowedCompartments: requester.memoryScope.allowedCompartments, lifeGraphReadSlices: requester.memoryScope.lifeGraphReadSlices }
            : requester;
          const allEntities = this.services.sqliteStore.listEntitiesRaw({ includeRevoked: false })
            .filter(e => this.services.dendrem.canRead(requesterPolicy, e))
            .filter(e => !promptOnly || (e.trustTier !== 'T2_PROPOSED' && e.status !== 'proposed'));
          const entityNames = new Map(allEntities.map(e => [e.id, e.canonicalName]));
          const allEdges = this.services.sqliteStore.listEdgesRaw({ includeRevoked: false })
            .filter(e => this.services.dendrem.canRead(requesterPolicy, e))
            .filter(e => !promptOnly || (e.trustTier !== 'T2_PROPOSED' && e.status !== 'proposed'))
            .map(e => ({
              ...e,
              fromLabel: entityNames.get(e.fromEntityId) ?? e.fromEntityId,
              toLabel: entityNames.get(e.toEntityId) ?? e.toEntityId,
            }));
          const linkedIds = new Set(allEdges.flatMap(e => [e.fromEntityId, e.toEntityId]));
          const standaloneEntities = allEntities.filter(e => !linkedIds.has(e.id));
          const hits = [...allEdges, ...standaloneEntities].slice(0, 60);
          res = { scope, count: hits.length, hits };
        } else if (scope === 'life_graph' && !botId && this.services.dendrem) {
          const rawHits = this.services.dendrem.search('user', query, { limit: 60, promptOnly });
          const entityNames = new Map(
            (this.services.sqliteStore?.listEntitiesRaw?.({ includeRevoked: false }) ?? [])
              .map(e => [e.id, e.canonicalName]),
          );
          const hits = rawHits.map((h) => {
            const flat = h?.edge ? { ...h.edge, score: h.score } : h;
            if (flat?.fromEntityId && flat?.toEntityId) {
              return {
                ...flat,
                fromLabel: flat.fromLabel ?? entityNames.get(flat.fromEntityId) ?? flat.fromEntityId,
                toLabel: flat.toLabel ?? entityNames.get(flat.toEntityId) ?? flat.toEntityId,
              };
            }
            return flat;
          });
          res = { scope, count: hits.length, hits };
        } else {
          res = await this.services.primeHandlers.bot_inspect_memory({
            requesterBotId: botId || undefined,
            targetBotId: botId || undefined,
            scope,
            query,
            promptOnly,
          }, { _callerContext: { kind: 'http_owner' } });
          if (scope === 'life_graph' && Array.isArray(res.hits)) {
            const owner = botId ? await this.services.repository.getBot(botId) : null;
            const requester = owner ? { botId: owner.id, ...owner.memoryScope } : 'user';
            const entityNames = new Map(
              (this.services.sqliteStore?.listEntitiesRaw?.({ includeRevoked: false }) ?? [])
                .filter(e => (!botId || owner) && this.services.dendrem.canRead(requester, e))
                .filter(e => !promptOnly || (e.trustTier !== 'T2_PROPOSED' && e.status !== 'proposed'))
                .map(e => [e.id, e.canonicalName]),
            );
            res = {
              ...res,
              hits: res.hits.map((h) => {
                const flat = h?.edge ? { ...h.edge, score: h.score } : h;
                if (flat?.fromEntityId && flat?.toEntityId) {
                  return {
                    ...flat,
                    fromLabel: flat.fromLabel ?? entityNames.get(flat.fromEntityId) ?? flat.fromEntityId,
                    toLabel: flat.toLabel ?? entityNames.get(flat.toEntityId) ?? flat.toEntityId,
                  };
                }
                return flat;
              }),
            };
          }
        }
        // H15: Always strip raw `payload` from HTTP snapshot responses!
        const rawSnapshots = typeof this.services.dreamer?.listSnapshots === 'function'
          ? this.services.dreamer.listSnapshots(16)
          : [];
        const snapshots = rawSnapshots.map((snap) => {
          if (!snap || typeof snap !== 'object') return snap;
          const { payload: _stripped, ...meta } = snap;
          return meta;
        });
        const postcards = typeof this.services.dreamer?.listPostcards === 'function'
          ? this.services.dreamer.listPostcards(16)
          : [];
        if (scope === 'bot_memory' && botId) res.reminders = await this._activeReminders(botId);
        return jsonOk({ ...res, snapshots, postcards });
      }
      const body = await readJsonBody(request);
      if (body.action === 'request_own_memory' || body.action === 'revoke_own_memory') {
        if (request.method !== 'POST') throw new ValidationError('POST required');
        return jsonOk(await changeOwnMemory(this.services, body));
      }
      if (body.action === 'cancel_reminder') {
        const { botId, id, expiresAt } = body;
        if (typeof botId !== 'string' || !SAFE_BOT_ID_RE.test(botId) || typeof id !== 'string' || !expiresAt) {
          throw new ValidationError('Select an active reminder');
        }
        // Rechecking the expiry prevents stale UI from cancelling a re-armed reminder.
        const items = await this._activeReminders(botId);
        const live = this.services.sqliteStore.getProspectiveTrigger(id);
        if (!items.some(item => item.id === id && item.expiresAt === expiresAt)
          || live?.botId !== botId || live.status !== 'armed' || live.expiresAt !== expiresAt) {
          throw new ValidationError('Reminder changed or no longer active');
        }
        this.services.sqliteStore.updateProspectiveTriggerStatus(id, 'cancelled');
        this.services.eventBus?.publish?.('memory/updated', { botId });
        return jsonOk({ cancelled: true });
      }
      if (body.action === 'list_snapshots') {
        const rawSnapshots = typeof this.services.dreamer?.listSnapshots === 'function'
          ? this.services.dreamer.listSnapshots(16)
          : [];
        const snapshots = rawSnapshots.map((snap) => {
          if (!snap || typeof snap !== 'object') return snap;
          const { payload: _stripped, ...meta } = snap;
          return meta;
        });
        return jsonOk({ snapshots });
      }
      if (body.action === 'confirm_t2') {
        const record = this.services.dendrem.confirmT2(body.recordId, { kind: body.kind ?? 'edge' });
        this.services.eventBus?.publish?.('memory/updated', { recordId: body.recordId });
        return jsonOk({ record });
      }
      if (body.action === 'forget') {
        if (typeof body.targetId !== 'string' || !body.targetId.trim()) throw new ValidationError('forget requires targetId');
        const res = this.services.dendrem.hardForget(body.targetId.trim(), {
          botId: body.botId || undefined, reason: body.reason ?? 'ui_forget',
        });
        this.services.eventBus?.publish?.('memory/updated', { targetId: body.targetId });
        return jsonOk(res);
      }
      if (body.action === 'rollback_snapshot' && this.services.dreamer) {
        const rawSnapshot = this.services.dreamer.rollbackSnapshot(body.snapshotId);
        const snapshot = rawSnapshot && typeof rawSnapshot === 'object'
          ? (({ state: _s, payload: _p, ...meta }) => meta)(rawSnapshot)
          : rawSnapshot;
        this.services.eventBus?.publish?.('memory/updated', { snapshotId: body.snapshotId });
        return jsonOk({ snapshot });
      }
      if (body.action === 'clear_layer') {
        // C3: Strictly require non-empty botId AND valid canonical layer!
        const botId = String(body.botId ?? '').trim();
        const rawLayer = String(body.layer ?? '').trim();
        const canonicalLayer = Object.hasOwn(MEMORY_LAYER_CANONICAL_MAP, rawLayer)
          ? MEMORY_LAYER_CANONICAL_MAP[rawLayer]
          : null;
        if (!botId || !canonicalLayer) {
          throw new ValidationError('Both botId and valid layer are required for clear_layer');
        }
        const res = this.services.memoryIngestor?.clearMemory
          ? await this.services.memoryIngestor.clearMemory({ botId, layer: canonicalLayer, includeLifeGraph: false, reason: 'ui_clear_layer' })
          : { cleared: false, reason: 'memory_ingestor_unavailable' };
        this.services.eventBus?.publish?.('memory/updated', { botId, layer: canonicalLayer });
        return jsonOk({ cleared: res });
      }
      if (body.action === 'clear_all') {
        // C3: Clear BOTH botMemory AND dendrem/lifeGraph so bot notes are never retained after clear_all!
        if (Object.hasOwn(body, 'botId') && (typeof body.botId !== 'string' || !body.botId.trim())) {
          throw new ValidationError('Invalid botId for clear_all');
        }
        const targetBotId = body.botId?.trim() ?? null;
        const ingestRes = this.services.memoryIngestor?.clearMemory
          ? await this.services.memoryIngestor.clearMemory({
              botId: targetBotId,
              layer: null,
              clearAll: true,
              includeLifeGraph: !targetBotId,
              reason: 'ui_clear_all',
            })
          : null;
        let graphCleared = Boolean(!targetBotId && ingestRes?.clearedLifeGraph);
        if (targetBotId) {
          if (typeof this.services.dendrem?.clearBotGraph === 'function') {
            await this.services.dendrem.clearBotGraph(targetBotId);
            graphCleared = true;
          }
          this.services.hotBeliefState?.clear?.(targetBotId);
        } else {
          if (typeof this.services.dendrem?.clearAll === 'function') {
            await this.services.dendrem.clearAll();
            graphCleared = true;
          }
          await this.services.features?.dive?.reset?.().catch(() => {});
          this.services.hotBeliefState?.clearAll?.();
        }
        this.services.eventBus?.publish?.('memory/updated', { botId: targetBotId, clearedAll: true });
        return jsonOk({
          cleared: {
            ...(ingestRes && typeof ingestRes === 'object' ? ingestRes : {}),
            botMemCleared: Number(ingestRes?.deletedBotMemories ?? 0),
            graphCleared,
          },
        });
      }
      if (body.action === 'clear_memory') {
        return jsonOk(await this.services.primeHandlers.bot_inspect_memory(
          { ...body, op: 'clear_memory' }, { _callerContext: { kind: 'http_owner' } },
        ));
      }
      if (body.action === 'add_bot_memory' || body.action === 'add_note') {
        const primary = !body.botId ? await resolvePrimaryCompanionBot(this.services.repository).catch(() => null) : null;
        const targetBotId = body.botId ?? primary?.id;
        if (!targetBotId) throw new ValidationError('add_bot_memory requires botId');
        if (body.expectedRevision !== undefined || body.expectedCreatedAt !== undefined) {
          const current = await this.services.repository.getBot(targetBotId);
          if (current?.id !== targetBotId || current.revision !== body.expectedRevision ||
              current.createdAt !== body.expectedCreatedAt) throw new ConflictError('ACCESS_CHANGED');
        }
        const rawRec = body.record ?? {
          layer: body.layer ?? 'working_core',
          title: String(body.title || body.content || 'Note').trim().slice(0, 80),
          content: String(body.content || body.title || '').trim(),
          pinned: Boolean(body.pinned),
          compartment: body.compartment ?? 'PERSONAL_PRIVATE',
        };
        const rec = this.services.botMemory.upsert(
          { ...rawRec, botId: targetBotId, trustTier: rawRec.trustTier ?? 'T0_USER_EXPLICIT' },
          { caller: 'user' },
        );
        this.services.eventBus?.publish?.('memory/updated', { botId: targetBotId });
        return jsonOk({ record: rec }, 201);
      }
      if (body.action === 'pin_bot_memory' || body.action === 'pin') {
        const primary = !body.botId ? await resolvePrimaryCompanionBot(this.services.repository).catch(() => null) : null;
        const targetBotId = body.botId ?? primary?.id ?? null;
        const recordId = body.recordId ?? body.targetId ?? body.id;
        if (!recordId) throw new ValidationError('pin_bot_memory requires recordId');
        let updated = null;
        if (typeof this.services.botMemory.setPinned === 'function') {
          updated = this.services.botMemory.setPinned(recordId, Boolean(body.pinned ?? true), { botId: targetBotId });
        } else {
          const list = targetBotId ? this.services.botMemory.list(targetBotId) : [];
          const found = list.find(r => r.id === recordId);
          if (!found) throw new ValidationError(`Memory record not found: ${recordId}`);
          updated = this.services.botMemory.upsert({ ...found, pinned: Boolean(body.pinned ?? true) }, { caller: 'user' });
        }
        this.services.eventBus?.publish?.('memory/updated', { botId: targetBotId });
        return jsonOk({ record: updated });
      }
      if (body.action === 'add_life_fact' || body.action === 'add_fact') {
        const canonical = String(body.canonicalName ?? '').trim();
        const subjectName = canonical ? 'User' : String(body.fromName ?? body.subject ?? 'User').trim();
        const objectName = canonical || String(body.toName ?? body.object ?? '').trim();
        const relation = String(body.relation ?? (canonical ? 'stated_fact' : 'knows_fact')).trim();
        const summaryText = String(body.summaryText ?? body.summary ?? `${subjectName} ${relation} ${objectName}`.trim());
        if (!summaryText && !objectName) throw new ValidationError('add_life_fact requires summaryText or canonicalName');
        const fromEntity = this.services.dendrem.upsertEntity({
          ...(body.fromEntityId ? { id: body.fromEntityId } : { id: 'ent_user_self' }),
          canonicalName: subjectName,
          kind: body.fromKind ?? 'person',
          entityType: body.fromKind ?? 'person',
          compartment: body.compartment ?? 'PERSONAL_PRIVATE',
          trustTier: 'T0_USER_EXPLICIT',
          status: 'confirmed',
        }, { caller: 'user' });
        const toEntity = this.services.dendrem.upsertEntity({
          ...(body.toEntityId ? { id: body.toEntityId } : {}),
          canonicalName: objectName || summaryText.slice(0, 64),
          kind: body.toKind ?? 'observation',
          entityType: body.toKind ?? 'concept',
          summary: summaryText || objectName,
          compartment: body.compartment ?? 'PERSONAL_PRIVATE',
          trustTier: 'T0_USER_EXPLICIT',
          status: 'confirmed',
        }, { caller: 'user' });
        const edge = this.services.dendrem.upsertEdge({
          fromEntityId: fromEntity.id,
          toEntityId: toEntity.id,
          relation,
          summaryText: summaryText || `${subjectName}: ${objectName}`,
          compartment: body.compartment ?? 'PERSONAL_PRIVATE',
          trustTier: 'T0_USER_EXPLICIT',
          status: 'confirmed',
        }, { caller: 'user' });
        this.services.eventBus?.publish?.('memory/updated', { edgeId: edge?.edge?.id ?? edge?.id ?? null });
        return jsonOk({ fromEntity, toEntity, entity: toEntity, record: toEntity, edge }, 201);
      }
      return jsonOk(await this.services.primeHandlers.bot_inspect_memory(body, { _callerContext: { kind: 'http_owner' } }));
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleAudit(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      return jsonOk(await this.services.primeHandlers.bot_audit_query({
        botId: url.searchParams.get('botId') ?? undefined,
        explainRunId: url.searchParams.get('explainRunId') ?? undefined,
        verifyChain: url.searchParams.get('verify') !== '0',
      }));
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleRouting(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({
          matrix: this.services.modelRouter.buildRoutingMatrixPrompt(),
          responsiveness: this.services.botRunner?.responsiveness?.snapshot?.(),
          dailyCashUsd: this.services.cashGuard.getDailyCashUsd(),
          routes: typeof this.services.modelRouter?.listRouteOptions === 'function'
            ? this.services.modelRouter.listRouteOptions()
            : [],
        });
      }
      const body = await readJsonBody(request);
      return jsonOk(await this.services.primeHandlers.routing_switch_model(body));
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleDeliveries(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const limit = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
      const deliveries = await this.services.repository.listDeliveries({
        botId: url.searchParams.get('botId') ?? undefined,
        level: url.searchParams.get('level') ?? undefined,
        limit,
      });
      return jsonOk({ deliveries });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleDeliveryRespond(request) {
    try {
      const body = await readJsonBody(request);
      const envelope = await this.services.repository.getDelivery(body.envelopeId);
      if (!envelope) throw new ValidationError(`Delivery envelope not found: ${body.envelopeId}`);
      const reaction = body.reaction ?? 'acted';
      const updatedEnv = await this.services.repository.saveDelivery({ ...envelope, userReaction: reaction });

      // Feed 2-Speed EMA feedback back into the bot's initiative engagement state!
      const bot = await this.services.repository.getBot(envelope.botId);
      if (bot) {
        const nextEngagement = applyTwoSpeedEmaFeedback(bot.initiative.engagementState, reaction);
        await this.services.repository.saveBot({
          ...bot,
          initiative: { ...bot.initiative, engagementState: nextEngagement },
        });
      }
      return jsonOk({ delivery: updatedEnv });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleSync(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const sinceSeq = Number.parseInt(url.searchParams.get('sinceSeq') ?? '0', 10) || 0;
      return jsonOk({
        currentSeq: this.services.eventBus.currentSeq,
        events: this.services.eventBus.eventsSince(sinceSeq),
        globalPaused: this.services.killSwitch.isGlobalPaused(),
      });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async _effectiveSettingsView() {
    // Keep the revision and the integration overrides on one snapshot.
    const storedRaw = await this.services.repository.getSettings();
    const effective = typeof this.services.getEffectiveSettings === 'function'
      ? await this.services.getEffectiveSettings(storedRaw)
      : storedRaw;
    const integrations = typeof this.services.resolveIntegrationsFor === 'function'
      ? this.services.resolveIntegrationsFor(storedRaw)
      : (this.services.integrations ?? storedRaw.integrations ?? {});
    return { settings: { ...effective, integrations }, stored: storedRaw };
  }

  async handleSettings(request) {
    try {
      if (request.method === 'GET') {
        const view = await this._effectiveSettingsView();
        return jsonOk({ settings: view.settings });
      }
      const body = await readJsonBody(request);
      const submitted = body.settings ?? body;
      const savePatch = { ...submitted };
      if (submitted && submitted.integrations !== undefined) {
        const submittedIntegrations = parseIntegrationsOverrides(submitted.integrations);
        const inherited = typeof this.services.getInheritedIntegrations === 'function'
          ? this.services.getInheritedIntegrations()
          : {};
        const diff = {};
        for (const [section, values] of Object.entries(submittedIntegrations)) {
          if (!values || typeof values !== 'object') continue;
          const sectionDiff = {};
          for (const [key, value] of Object.entries(values)) {
            const inheritedValue = inherited?.[section]?.[key];
            if (JSON.stringify(value) !== JSON.stringify(inheritedValue)) sectionDiff[key] = value;
          }
          if (Object.keys(sectionDiff).length > 0) diff[section] = sectionDiff;
        }
        savePatch.integrations = diff;
      }
      // Env/host-provided timezone always wins and is never persisted by UI saves.
      if ((this.services.timezoneOverridden || this.services.env?.DSH_DOTS_TIMEZONE) && savePatch && 'defaultTimezone' in savePatch) {
        delete savePatch.defaultTimezone;
      }
      await this.services.repository.saveSettings(savePatch, {
        expectedRevision: body.expectedRevision,
      });
      if (typeof this.services.applyIntegrations === 'function') {
        await this.services.applyIntegrations({ reconcile: true });
      }
      const view = await this._effectiveSettingsView();
      const settings = view.stored;
      this.services.cashGuard?.hydrateFromSettings?.(settings);
      if (this.services.attentionState) {
        if (typeof this.services.attentionState.updateSettings === 'function') {
          this.services.attentionState.updateSettings(settings);
        } else {
          this.services.attentionState.settings = settings;
        }
      }
      this.services.eventBus?.publish?.('settings/updated', { settings: view.settings });
      return jsonOk({ settings: view.settings });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleCloud(request) {
    const identity = this.services.integrations?.identity ?? {};
    const bridgeBase = this.services.cloudBridgeUrl
      ?? identity.cloudBridgeUrl
      ?? '';
    const fetchFn = this.services.fetchImpl ?? globalThis.fetch;
    try {
      if (request.method === 'GET') {
        const missions = await this.services.repository.listMissions({ status: 'waiting_local_bridge' }).catch(() => []);
        if (!bridgeBase) {
          return jsonOk({
            connected: false,
            configured: false,
            transport: 'offline',
            endpoint: identity.cloudEndpoint || '',
            bridgeOnline: false,
            bridgeCapabilities: [],
            waitingLocalBridge: missions,
            waitingLocalBridgeCount: missions.length,
            lastSyncAt: null,
            outboxCount: 0,
            serverSeq: 0,
            telegramMode: null,
          });
        }
        try {
          const res = await fetchFn(`${bridgeBase}/status`, {
            method: 'GET',
            signal: AbortSignal.timeout(1500),
          });
          if (!res.ok) throw new Error(`Bridge status HTTP ${res.status}`);
          const data = await res.json();
          const caps = Array.isArray(data.capabilities)
            ? data.capabilities.map(c => (typeof c === 'string' ? c : c.id)).filter(Boolean)
            : [];
          return jsonOk({
            connected: Boolean(data.connected),
            configured: true,
            transport: data.activeTransport ?? data.transport ?? 'offline',
            endpoint: data.cloudUrl ?? identity.cloudEndpoint ?? '',
            bridgeOnline: true,
            bridgeCapabilities: caps,
            waitingLocalBridge: missions,
            waitingLocalBridgeCount: Number(data.waitingLocalBridgeCount ?? missions.length) || 0,
            lastSyncAt: data.lastSyncAt ?? null,
            outboxCount: Number(data.outboxPending ?? data.pendingOutbox ?? 0) || 0,
            serverSeq: Number(data.serverSeq ?? data.cursorSeq ?? 0) || 0,
            telegramMode: data.telegramMode ?? null,
            nodeId: data.nodeId ?? identity.nodeId ?? os.hostname(),
            uptimeSec: Number(data.uptimeSec ?? 0) || 0,
          });
        } catch {
          return jsonOk({
            connected: false,
            configured: true,
            transport: 'offline',
            endpoint: identity.cloudEndpoint || '',
            bridgeOnline: false,
            bridgeCapabilities: [],
            waitingLocalBridge: missions,
            waitingLocalBridgeCount: missions.length,
            lastSyncAt: null,
            outboxCount: 0,
            serverSeq: 0,
            telegramMode: null,
          });
        }
      }

      const body = await readJsonBody(request);
      if ((body.action ?? 'sync_now') !== 'sync_now') {
        throw new ValidationError(`Unsupported cloud action: ${body.action}`);
      }
      if (!bridgeBase) {
        throw new ValidationError('Cloud bridge is not configured. Set its URL in Dots Settings -> Integrations -> Cloud bridge or via DSH_DOTS_CLOUD_BRIDGE_URL.');
      }
      const res = await fetchFn(`${bridgeBase}/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'dsh_ui_sync_now' }),
        signal: AbortSignal.timeout(10_000),
      });
      const receipt = await res.json().catch(() => ({}));
      if (!res.ok || receipt?.ok === false) {
        throw new ProactiveBotsError(receipt?.error || `Cloud sync failed (HTTP ${res.status})`, {
          code: 'proactive_bots/cloud_sync_failed',
          status: 502,
        });
      }
      const payload = {
        connected: true,
        bridgeOnline: true,
        lastSyncAt: receipt.syncedAt ?? new Date().toISOString(),
        outboxCount: Number(receipt.pendingOutbox ?? 0) || 0,
        serverSeq: Number(receipt.headSeq ?? 0) || 0,
        syncResult: receipt,
      };
      this.services.eventBus?.publish('cloud.synced', payload);
      return jsonOk(payload);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleChat(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      let botId = url.searchParams.get('botId');
      if (!botId) {
        const primary = await resolvePrimaryCompanionBot(this.services.repository).catch(() => null);
        botId = primary?.id ?? null;
      }
      if (!botId) {
        return jsonOk({ botId: null, messages: [], onboardingRequired: true });
      }
      const limit = Math.max(1, Math.min(400, Number.parseInt(url.searchParams.get('limit') ?? '120', 10) || 120));
      const messages = typeof this.services.repository?.listChatMessages === 'function'
        ? await this.services.repository.listChatMessages(botId, { limit })
        : [];
      return jsonOk({ botId, messages });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleCalls(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const callId = url.searchParams.get('callId');
      if (callId) {
        const call = typeof this.services.repository?.getCallRecord === 'function'
          ? await this.services.repository.getCallRecord(callId)
          : null;
        return jsonOk({ call });
      }
      const botId = url.searchParams.get('botId') || undefined;
      const limit = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50));
      const calls = typeof this.services.repository?.listCallRecords === 'function'
        ? await this.services.repository.listCallRecords({ botId, limit })
        : [];
      return jsonOk({ calls });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleRuntime(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        let botId = url.searchParams.get('botId');
        if (!botId) {
          const primary = await resolvePrimaryCompanionBot(this.services.repository).catch(() => null);
          botId = primary?.id ?? null;
        }
        if (!botId) {
          return jsonOk({ runtime: null, onboardingRequired: true });
        }
        const runtime = await this.services.primeHandlers.bot_runtime_status({ botId });
        return jsonOk({ runtime });
      }
      const body = await readJsonBody(request);
      if (body.action === 'self_configure') {
        return jsonOk(await this.services.primeHandlers.bot_self_configure(body));
      }
      if (body.action === 'self_repair') {
        return jsonOk(await this.services.primeHandlers.bot_self_repair(body), 202);
      }
      throw new ValidationError(`Unsupported runtime action: ${body.action}`);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleDictationStatus() {
    try {
      const input = dictationInput(this.services);
      if (!input) return jsonOk({ available: false, provider: 'none', modelId: null, language: 'auto' });
      const { local, provider, providerId, label: providerLabel } = input;
      if (!local) return jsonOk({
        available: true, provider, providerId, providerLabel, modelId: providerId, language: 'auto',
      });
      // Cold local providers are still available. Loading happens on first use.
      let st;
      try {
        st = typeof local.composerStatus === 'function' ? await local.composerStatus({})
          : await local.status?.({ mode: 'composer' });
      } catch {}
      return jsonOk({
        available: true, provider, providerId, providerLabel, engineWarm: Boolean(st?.engine?.ready),
        modelId: st?.settings?.sttModelId ?? st?.engine?.modelId ?? null,
        language: st?.settings?.language ?? 'auto',
      });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  /** Send this recording only to the route selected when capture began. */
  async handleDictationTranscribe(request) {
    try {
      const body = await readJsonBody(request);
      const audioBase64 = String(body.audioBase64 ?? body.audio ?? '').trim();
      if (!audioBase64) throw new ValidationError('audioBase64 is required');
      const language = body.language ? String(body.language).trim() : undefined;
      const previousText = body.previousText ? String(body.previousText).slice(-500) : '';
      const input = dictationInput(this.services);
      if (input || body.expectedProvider != null || body.expectedProviderId != null) {
        requireDictationInput(input, body);
      }
      if (!input) throw new ProactiveBotsError('No host speech-to-text provider is available', {
        code: 'proactive_bots/dictation_unavailable',
        status: 503,
      });
      const { local, host, provider, providerId } = input;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)].filter(Boolean));
      signal.throwIfAborted();
      if (local) {
        const res = await local.transcribeCallChunk({
          audio: audioBase64,
          ...(language && language !== 'auto' ? { language } : {}),
          previousText, isPartial: false,
        }, signal);
        return jsonOk({
          text: String(res?.text ?? '').trim(), filtered: Boolean(res?.filtered), provider, providerId,
          modelId: res?.modelId ?? null, latencyMs: res?.latencyMs ?? 0,
        });
      }
      const spec = { audio: Buffer.from(audioBase64, 'base64'), providerId, language: language || 'auto' };
      const resolved = typeof host.resolve === 'function' ? host.resolve(spec) : spec;
      if (resolved?.provider?.info?.id && resolved.provider.info.id !== providerId) {
        throw new ConflictError('Dictation provider changed.');
      }
      const res = await host.transcribe(resolved, signal);
      return jsonOk({ text: String(res?.text ?? '').trim(), filtered: false, provider, providerId, modelId: providerId });
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleOnboarding(request) {
    try {
      if (request.method === 'GET') {
        const [settings, bots, primaryBot] = await Promise.all([
          this.services.repository.getSettings().catch(() => ({})),
          this.services.repository.listBots().catch(() => []),
          resolvePrimaryCompanionBot(this.services.repository).catch(() => null),
        ]);
        const onboardingCompleted = Boolean(settings?.onboardingCompleted || bots.length > 0);
        return jsonOk({ onboardingCompleted, botCount: bots.length, primaryBot });
      }
      const body = await readJsonBody(request);
      if (body.action === 'complete') {
      const created = await createCompanionFromOnboarding(
        this.services.repository,
        {
          sqliteStore: this.services.sqliteStore ?? null,
          dendrem: this.services.dendrem ?? null,
          botMemory: this.services.botMemory ?? null,
        },
        body.config ?? body,
        {
          now: new Date(),
          integrations: this.services.integrations,
          defaultTimezone: (typeof this.services.getEffectiveSettings === 'function'
            ? await this.services.getEffectiveSettings().catch(() => ({}))
            : await this.services.repository.getSettings().catch(() => ({})))?.defaultTimezone || null,
        },
      );
        this.services.eventBus?.publish?.('onboarding/completed', {
          bot: created.manifest ?? null,
          botId: created.manifest?.id ?? null,
          settings: created.settings ?? null,
        });
        if (created.manifest) {
          this.services.dendrem?.registerBotAccessProfile?.(created.manifest.id, created.manifest.memoryScope);
          this.services.eventBus?.publish?.('bot/created', { bot: created.manifest });
        }
        if (created.welcomeMessage) {
          this.services.eventBus?.publish?.('chat/message', created.welcomeMessage);
        }
        return jsonOk({ ...created, bot: created.manifest }, 201);
      }
      if (body.action === 'reset') {
        // H8/H16: FIRST increment resetEpoch and abort ALL active controllers/lanes/calls BEFORE deleting storage/SQLite!
        this.services.resetEpoch = (Number(this.services.resetEpoch) || 0) + 1;
        this.services.killSwitch?.abortAllRuns?.({ reason: 'onboarding_reset' });
        await this.services.featureRegistry?.reset();
        await this.services.botRunner?.drain?.();
        await this.services.laneManager?.cancelAll?.().catch?.(() => {});
        await this.services.callManager?.endAllCalls?.('onboarding_reset').catch?.(() => {});
        this.services.hotBeliefState?.clearAll?.();
        try {
          const dir = await this._getAttachmentsDirAsync();
          const dirReal = await fs.promises.realpath(dir);
          for (const entry of await fs.promises.readdir(dir)) {
            const p = path.join(dir, entry);
            try {
              const st = await fs.promises.lstat(p);
              if (!st.isSymbolicLink() && st.isFile() && (await fs.promises.realpath(p)).startsWith(dirReal + path.sep)) {
                await fs.promises.unlink(p);
              }
            } catch {}
          }
        } catch {}
        const res = await resetDotsToOnboarding(
          this.services.repository,
          {
            sqliteStore: this.services.sqliteStore ?? null,
            sealedVault: this.services.sealedVault ?? null,
            killSwitch: this.services.killSwitch ?? null,
            auditLedger: this.services.auditLedger ?? null,
          },
          {
            wipeVault: Boolean(body.wipeVault),
            now: new Date(),
          },
        );
        if (typeof this.services.eventBus?.clearHistory === 'function') {
          this.services.eventBus.clearHistory();
        } else if (Array.isArray(this.services.eventBus?._history)) {
          this.services.eventBus._history.length = 0;
        }
        if (typeof this.services.applyIntegrations === 'function') {
          await this.services.applyIntegrations().catch(() => {});
        }
        this.services.eventBus?.publish?.('onboarding/reset', { settings: res.settings ?? null, resetEpoch: this.services.resetEpoch });
        return jsonOk({ reset: true, resetEpoch: this.services.resetEpoch, ...res });
      }
      throw new ValidationError(`Unsupported onboarding action: ${body.action}`);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  _getAttachmentsDir() {
    const base = this.services.dataDir || path.join(os.homedir(), '.dsh', 'proactive-bots');
    const dir = path.join(base, 'attachments');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async _getAttachmentsDirAsync() {
    const base = this.services.dataDir || path.join(os.homedir(), '.dsh', 'proactive-bots');
    const dir = path.join(base, 'attachments');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async handleAttachments(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const id = String(url.searchParams.get('id') ?? '').trim();
        const queryBotId = String(url.searchParams.get('botId') ?? '').trim() || null;
        if (!SERVER_ATTACHMENT_ID_RE.test(id)) {
          throw new ValidationError('Valid server-issued attachment id (att_*) is required');
        }
        const dir = await this._getAttachmentsDirAsync();
        const dirReal = await fs.promises.realpath(dir);
        const match = await storedAttachmentNameAsync(dir, id);
        if (!match) {
          throw new ProactiveBotsError('Attachment not found', { code: 'proactive_bots/not_found', status: 404 });
        }
        const fullPath = path.join(dir, match);
        const stat = await fs.promises.lstat(fullPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new ValidationError('Invalid attachment file');
        }
        const resolved = await fs.promises.realpath(fullPath);
        if (!resolved.startsWith(dirReal + path.sep)) {
          throw new ValidationError('Invalid attachment path');
        }
        let mediaType = 'application/octet-stream';
        let downloadName = match.slice(id.length + 1) || 'attachment';
        const metaPath = path.join(dir, `${id}.meta.json`);
        // Require an exact owner and id even when the underlying bytes look valid.
        let meta;
        try {
          const metaStat = await fs.promises.lstat(metaPath);
          if (!metaStat.isSymbolicLink() && metaStat.isFile()) {
            meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
          }
        } catch { /* Missing or unreadable metadata gives no access. */ }
        if (meta?.id !== id || !queryBotId || meta.botId !== queryBotId) {
          throw new ProactiveBotsError('Forbidden attachment for this bot', {
            code: 'proactive_bots/forbidden', status: 403,
          });
        }
        if (meta.mediaType || meta.mimeType) mediaType = String(meta.mediaType ?? meta.mimeType).toLowerCase();
        if (meta.name) downloadName = sanitizeDownloadFilename(meta.name);
        const bytes = await fs.promises.readFile(resolved);
        // H5: Verify raster magic bytes match declared image/* MIME — NEVER serve spoofed bytes inline!
        const sniffedMime = sniffRasterImageMime(bytes);
        const isSafeInline = Boolean(
          SAFE_INLINE_IMAGE_MIMES.has(mediaType.toLowerCase())
          && sniffedMime
          && sniffedMime === mediaType.toLowerCase(),
        );
        const servedMime = mediaType.startsWith('image/') && !isSafeInline
          ? 'application/octet-stream'
          : mediaType;
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': servedMime,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            'cache-control': 'private, max-age=3600',
            ...(isSafeInline
              ? {}
              : { 'content-disposition': `attachment; filename="${sanitizeDownloadFilename(downloadName)}"` }),
          },
        });
      }

      const body = await readJsonBody(request);
      const rawBotId = String(body.botId ?? url.searchParams.get('botId') ?? '').trim();
      let ownerBotId = rawBotId;
      if (!ownerBotId) {
        const primary = await resolvePrimaryCompanionBot(this.services.repository).catch(() => null);
        ownerBotId = primary?.id ?? '';
      }
      if (!ownerBotId || !SAFE_BOT_ID_RE.test(ownerBotId)) {
        throw new ValidationError('Valid botId is required when uploading attachments');
      }
      const rawName = String(body.name ?? 'file').trim();
      const safeName = rawName.replace(/[^a-zA-Z0-9._\-\u0400-\u04FF]+/g, '_').slice(0, 120) || 'file';
      const declaredMime = String(body.mediaType ?? body.mimeType ?? 'application/octet-stream').trim().toLowerCase().slice(0, 120);
      const dataBase64 = String(body.dataBase64 ?? '').replace(/^data:[^;]+;base64,/i, '').trim();
      if (!dataBase64) throw new ValidationError('dataBase64 is required');

      const buffer = Buffer.from(dataBase64, 'base64');
      if (buffer.length === 0) throw new ValidationError('Empty attachment payload');
      if (buffer.length > MAX_ATTACHMENT_BYTES) {
        throw new ProactiveBotsError(`Attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes`, {
          code: 'proactive_bots/attachment_too_large',
          status: 413,
        });
      }

      // H5: Sniff magic bytes on upload; downgrade mismatched/spoofed image/* to application/octet-stream!
      const sniffedMime = declaredMime.startsWith('image/') ? sniffRasterImageMime(buffer) : null;
      const isVerifiedRaster = Boolean(sniffedMime && SAFE_INLINE_IMAGE_MIMES.has(declaredMime) && sniffedMime === declaredMime);
      const mediaType = (declaredMime.startsWith('image/') && !isVerifiedRaster)
        ? 'application/octet-stream'
        : declaredMime;

      const id = createPrefixedId('att');
      const isImage = isVerifiedRaster;
      const kind = isImage ? 'image' : 'file';
      const dir = await this._getAttachmentsDirAsync();
      // DSH accepts a single {data,mediaType,name} object, never positional bytes.
      // Let the host fully decode and normalize photos before publishing a chat reference.
      let dshRef = null;
      const attachSvc = getOptionalService(this.services.ctx, 'attachments');
      if (isImage && attachSvc) {
        try {
          const input = { data: buffer, mediaType, name: safeName };
          dshRef = typeof attachSvc.saveImages === 'function'
            ? (await attachSvc.saveImages([input]))[0]
            : await attachSvc.saveImage(input);
          if (!dshRef?.attachmentId) throw new Error('Missing image reference');
        } catch {
          throw new ValidationError('Harness could not decode or store this image. Try a smaller JPEG, PNG or WebP.');
        }
      } else if (!isImage && typeof attachSvc?.saveFile === 'function') {
        try { dshRef = await attachSvc.saveFile({ data: buffer, name: safeName }); }
        catch { /* Local text excerpts remain available on hosts without file support. */ }
      }
      const targetPath = path.join(dir, `${id}_data`);
      const metaPath = path.join(dir, `${id}.meta.json`);
      const metaTmp = `${metaPath}.${process.pid}.tmp`;
      await fs.promises.writeFile(targetPath, buffer, { mode: 0o600, flag: 'wx' });
      try {
        await fs.promises.writeFile(metaTmp, JSON.stringify({
          id, botId: ownerBotId, kind, name: rawName.slice(0, 200), mediaType,
          mimeType: mediaType, sizeBytes: buffer.length, dshRef,
        }), { mode: 0o600, flag: 'wx' });
        await fs.promises.rename(metaTmp, metaPath);
      } catch (error) {
        for (const file of [targetPath, metaTmp]) { try { await fs.promises.unlink(file); } catch {} }
        throw error;
      }

      const previewDataUrl = isVerifiedRaster
        ? `${API_ROUTES.ATTACHMENTS}?id=${encodeURIComponent(id)}&botId=${encodeURIComponent(ownerBotId)}`
        : null;

      return jsonOk({
        attachment: {
          id,
          botId: ownerBotId,
          kind,
          name: rawName,
          mediaType,
          mimeType: mediaType,
          sizeBytes: buffer.length,
          previewDataUrl,
        },
      }, 201);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleLanes(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const lm = this.services.laneManager;
      if (!lm) throw new ValidationError('LaneManager is not available');
      if (request.method === 'GET') {
        const botId = url.searchParams.get('botId') || null;
        return jsonOk({ groups: lm.listGroups(botId) });
      }
      const body = await readJsonBody(request);
      const action = String(body.action ?? '').trim();
      if (action === 'launch') {
        const bot = body.botId
          ? await this.services.repository.getBot(body.botId)
          : await resolvePrimaryCompanionBot(this.services.repository).catch(() => null);
        if (!bot) throw new ValidationError('Bot not found for lane launch');
        const res = await lm.launchGroup({
          bot, ownerInput: true, ownerLanes: true,
          originalPrompt: String(body.originalPrompt ?? body.objective ?? ''),
          ackText: body.ackText ?? '',
          lanes: Array.isArray(body.lanes) ? body.lanes : [],
          attachments: await resolveTrustedAttachmentsAsync(
            Array.isArray(body.attachments) ? body.attachments : [],
            {
              attachmentsDir: await this._getAttachmentsDirAsync(),
              botId: bot.id,
              allowMockAttachments: Boolean(this.services.allowMockAttachments),
              strictOwnership: true,
            },
          ),
        });
        return jsonOk({ group: res.group, ackMessage: res.ackMessage }, 201);
      }
      if (action === 'steer') {
        const steerBotId = body.botId ?? (await resolvePrimaryCompanionBot(this.services.repository).catch(() => null))?.id ?? null;
        return jsonOk(await lm.steer({
          ownerInput: true,
          botId: body.botId ?? null,
          groupId: body.groupId ?? null,
          laneId: body.laneId ?? null,
          instruction: body.instruction ?? body.text ?? '',
          attachments: await resolveTrustedAttachmentsAsync(
            Array.isArray(body.attachments) ? body.attachments : [],
            {
              attachmentsDir: await this._getAttachmentsDirAsync(),
              botId: steerBotId,
              allowMockAttachments: Boolean(this.services.allowMockAttachments),
              strictOwnership: true,
            },
          ),
        }));
      }
      if (action === 'add_lane') {
        return jsonOk(await lm.addLane({
          ownerInput: true,
          botId: body.botId ?? null,
          groupId: body.groupId ?? null,
          title: body.title,
          objective: body.objective ?? body.instruction,
          focus: body.focus ?? '',
        }), 201);
      }
      if (action === 'cancel_lane') {
        return jsonOk(await lm.cancelLane({
          botId: body.botId ?? null,
          groupId: body.groupId ?? null,
          laneId: body.laneId,
        }));
      }
      if (action === 'cancel_all' || action === 'cancel_group') {
        return jsonOk(action === 'cancel_all'
          ? await lm.cancelAll(body.botId ?? null)
          : await lm.cancelGroup({ botId: body.botId ?? null, groupId: body.groupId ?? null }));
      }
      throw new ValidationError(`Unsupported lanes action: ${action}`);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }

  async handleVault(request) {
    try {
      const vault = this.services.sealedVault;
      const browserAuth = this.services.browserAuth;
      const lms = this.services.lmsConnector;
      if (request.method === 'GET') {
        return jsonOk(await siteAccess(this.services).ownerView());
      }
      const body = await readJsonBody(request);
      const action = String(body.action ?? '').trim();

      if (action === 'open_managed_chrome' || action === 'close_managed_chrome') {
        if (request.method !== 'POST' || Object.keys(body).length !== 1 || body.action !== action ||
          !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
          throw new ValidationError('Invalid browser command');
        }
        return jsonOk({ result: await siteAccess(this.services).manageChrome(action === 'open_managed_chrome') });
      }

      if (action === 'site_access') {
        return jsonOk({ access: await siteAccess(this.services).setAccess(body) });
      }

      if (action === 'cancel_hitl') {
        const domain = exactSite(body.domain);
        const result = await browserAuth?.cancelHitlLogin?.({ domain });
        if (['hitl_pending', 'temporary_pending'].includes(vault?.getSitePublic?.(domain)?.sessionStatus?.method)) {
          vault.recordSessionStatus(domain, { authenticated: false, method: 'cancelled' });
        }
        this.services.eventBus?.publish?.('vault/updated', { domain });
        return jsonOk({ result });
      }

      if (action === 'save_secret') {
        if (!vault?.saveSiteSecret) throw new ValidationError('SealedSiteVault is not available');
        const host = exactSite(body.domain);
        if (body.loginUrl && browserUrl(body.loginUrl, { login: true }).hostname !== host) throw new ValidationError('Incorrect login origin');
        if (typeof body.password !== 'string' || !body.password || body.password.length > 4096 ||
          typeof body.username !== 'string' || !body.username.trim() || body.username.length > 320) {
          throw new ValidationError('Enter your username and password in the sign-in form');
        }
        // Never log raw secrets/passwords!
        const site = await vault.saveSiteSecret({
          domain: body.domain,
          label: body.label,
          username: body.username,
          password: body.password,
          loginUrl: body.loginUrl,
          authMode: body.authMode,
        });
        let loginResult = null;
        if (body.autoLogin === true && browserAuth?.autoLoginWithSealedSecret) {
          loginResult = await browserAuth.autoLoginWithSealedSecret({
            domain: body.domain,
            loginUrl: body.loginUrl,
            usernameSelector: body.usernameSelector,
            passwordSelector: body.passwordSelector,
            submitSelector: body.submitSelector,
          });
        }
        this.services.eventBus?.publish?.('vault/updated', { domain: body.domain });
        return jsonOk({ site, loginResult }, 201);
      }

      if (action === 'auto_login') {
        if (!browserAuth?.autoLoginWithSealedSecret) throw new ValidationError('BrowserAuthManager is not available');
        const result = await browserAuth.autoLoginWithSealedSecret({
          domain: body.domain,
          loginUrl: body.loginUrl,
          usernameSelector: body.usernameSelector,
          passwordSelector: body.passwordSelector,
          submitSelector: body.submitSelector,
        });
        this.services.eventBus?.publish?.('vault/updated', { domain: body.domain });
        return jsonOk({ result });
      }

      if (action === 'launch_hitl' || action === 'hitl_login') {
        if (!browserAuth?.launchHitlLogin) throw new ValidationError('BrowserAuthManager is not available');
        const domain = exactSite(body.domain);
        if (body.loginUrl && browserUrl(body.loginUrl, { login: true }).hostname !== domain) throw new ValidationError('Incorrect login origin');
        siteAccess(this.services);
        const result = await browserAuth.launchHitlLogin({
          domain, dedicated: Boolean(browserAuth.activeEndpoint ?? browserAuth.cdpUrl),
          loginUrl: body.loginUrl,
          label: body.label,
        });
        this.services.eventBus?.publish?.('vault/updated', { domain: body.domain });
        return jsonOk({ result });
      }

      if (action === 'sync_hitl' || action === 'sync_session') {
        const domain = String(body.domain ?? '').trim();
        // H3: Strictly allowlist LMS parameters — NEVER pass raw `body` (blocks storageState/cdpUrl injection!)
        const safeArgs = {
          ...(body.courseId !== undefined ? { courseId: String(body.courseId) } : {}),
          ...(body.taskId !== undefined ? { taskId: String(body.taskId) } : {}),
          ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
        };
        const status = !browserAuth?.managed?.endpoint && lms?.isConfigured?.() && lms?.matchesDomain?.(domain) && lms?.query
          ? await lms.query('session-check', safeArgs)
          : (browserAuth?.syncHitlSession ? await browserAuth.syncHitlSession({ domain }) : { synced: false });
        this.services.eventBus?.publish?.('vault/updated', { domain });
        return jsonOk({ status });
      }

      if (action === 'clear_site' || action === 'logout_site') {
        const domain = String(body.domain ?? '').trim();
        if (vault?.getSitePublic?.(domain)) vault.recordSessionStatus(domain, { authenticated: false, method: 'clearing' });
        await browserAuth?.cancelHitlLogin?.({ domain });
        const result = lms?.matchesDomain?.(domain) && lms?.clearLmsSession
          ? await lms.clearLmsSession({ keepSecret: Boolean(body.keepSecret) })
          : (browserAuth?.clearSiteSessionAndSecret
              ? await browserAuth.clearSiteSessionAndSecret({ domain, keepSecret: Boolean(body.keepSecret) })
              : { cleared: false });
        this.services.eventBus?.publish?.('vault/updated', { domain });
        return jsonOk({ result });
      }

      if (action === 'wipe_all' || action === 'wipe_vault') {
        const result = vault?.wipeAll ? await vault.wipeAll() : { wiped: false };
        await siteAccess(this.services).release();
        this.services.eventBus?.publish?.('vault/updated', { wiped: true });
        return jsonOk({ result });
      }

      if (action === 'lms_query') {
        if (!lms?.query) throw new ValidationError('LmsConnector is not available');
        // H3: Strictly allowlist LMS parameters — NEVER pass raw `body` (blocks storageState/cdpUrl injection!)
        const safeLmsArgs = {
          ...(body.courseId !== undefined ? { courseId: String(body.courseId) } : {}),
          ...(body.taskId !== undefined ? { taskId: String(body.taskId) } : {}),
          ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
        };
        const result = await lms.query(String(body.lmsAction || 'performance'), safeLmsArgs);
        return jsonOk({ result });
      }

      throw new ValidationError(`Unsupported vault action: ${action}`);
    } catch (error) {
      return jsonError(error, this.services.redactor);
    }
  }
}
