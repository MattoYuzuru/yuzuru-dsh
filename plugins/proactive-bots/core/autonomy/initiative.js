import { PROACTIVITY_STYLES } from '../domain/defaults.js';
import { assignmentLookahead, compareSuggestions, LOOKAHEAD_HOURS, prepareAssignment } from '../governor/assignment-lookahead.js';
import { ConflictError, DisposedError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { computeStateHash } from '../shared/hash.js';

const MAX_HIDDEN = 128;
const MAX_VISIBLE = 3;

function validStyle(style) {
  return typeof style === 'string' && Object.hasOwn(LOOKAHEAD_HOURS, style);
}

// Store only the owner's explicit opt-in and suppressed state hashes. Avoid
// prompt/graph storage, SOUL rewrites and automatic opt-in from a template.
function preferences(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS dots_initiative_v1 (
    bot_key TEXT PRIMARY KEY, style TEXT NOT NULL, revision INTEGER NOT NULL, hidden TEXT NOT NULL
  )`);
  const select = db.prepare('SELECT style, revision, hidden FROM dots_initiative_v1 WHERE bot_key = ?');
  const preparing = db.prepare("SELECT 1 FROM dots_initiative_v1 WHERE style = 'prepare' LIMIT 1");
  const insert = db.prepare(`INSERT OR IGNORE INTO dots_initiative_v1 (bot_key, style, revision, hidden)
    VALUES (?, ?, 1, ?)`);
  const update = db.prepare(`UPDATE dots_initiative_v1 SET style = ?, hidden = ?, revision = revision + 1
    WHERE bot_key = ? AND revision = ?`);
  return {
    preparing() { return Boolean(preparing.get()); },
    read(bot, epoch) {
      const key = computeStateHash([bot.id, bot.createdAt]);
      const row = select.get(key);
      const revision = row?.revision ?? 0;
      const hidden = JSON.parse(row?.hidden ?? '[]');
      return {
        key, revision, version: computeStateHash([key, revision, epoch]),
        style: validStyle(row?.style) ? row.style : 'off',
        hidden: Array.isArray(hidden) ? hidden.slice(-MAX_HIDDEN) : [],
      };
    },
    write({ key, style, revision, hidden }) {
      const json = JSON.stringify(hidden.slice(-MAX_HIDDEN));
      const change = revision ? update.run(style, json, key, revision) : insert.run(key, style, json);
      if (!change.changes) throw new ConflictError('Initiative settings have changed');
    },
    reset() { db.exec('DELETE FROM dots_initiative_v1'); },
  };
}

export function createInitiative(services = {}, overrides = {}) {
  const { repository, killSwitch } = services;
  const clock = overrides.clock ?? services.clock ?? services.governor?.clock ?? (() => new Date());
  let prefs;
  let disposed = false;
  let epoch = 0;
  let unsubscribe;
  const drafts = new Map();
  const paused = (bot, settings) => Boolean(settings?.globalPaused || settings?.dotsEnabled === false
    || killSwitch?.isGlobalPaused?.() || killSwitch?.isBotPaused?.(bot.id)
    || bot.status !== 'active' || bot.initiative?.enabled === false || bot.channels?.desktopUi === false);

  // The preparation style works even when Today is closed. Cache only the
  // latest structural outline. Load the authoritative record instead of
  // trusting an event body. Today can also rebuild on a cold start.
  async function onUpdate({ payload }) {
    const { id, botId } = payload?.mission ?? {};
    if (disposed || !id || !botId) return;
    drafts.delete(id);
    if (!prefs.preparing()) return;
    const generation = epoch;
    const [bot, settings] = await Promise.all([repository.getBot(botId), repository.getSettings()]);
    if (disposed || generation !== epoch || !bot || paused(bot, settings) || prefs.read(bot, epoch).style !== 'prepare') return;
    const m = await repository.getMission(id);
    if (disposed || generation !== epoch || m?.botId !== botId || paused(bot, settings) || prefs.read(bot, epoch).style !== 'prepare') return;
    if (!assignmentLookahead([m], { botId, style: 'prepare', now: clock() }).length) return;
    if (drafts.size >= 128) drafts.delete(drafts.keys().next().value);
    drafts.set(id, { botId, revision: m.revision, draft: prepareAssignment(m) });
  }
  function start() {
    if (disposed) throw new DisposedError();
    if (!prefs && services.sqliteStore?.db) {
      prefs = preferences(services.sqliteStore.db);
      unsubscribe = services.eventBus?.subscribeTopic?.('mission/updated', frame => {
        void onUpdate(frame).catch(() => { /* Today rechecks the authoritative state on read. */ });
      });
    }
  }

  async function handle({ method, body, query, signal }) {
    const generation = epoch;
    const live = () => {
      if (disposed || generation !== epoch) throw new DisposedError();
      signal?.throwIfAborted();
    };
    live();
    const writing = method === 'POST';
    if (!writing && method !== 'GET') throw new ValidationError('Unsupported initiative method');
    const botId = writing ? body?.botId : query?.get('botId');
    if ((writing || botId != null) && (typeof botId !== 'string' || !botId.trim())) throw new ValidationError('Select a Dot');
    const today = !writing && query?.get('view') === 'today';
    const action = writing ? body.action : null;
    if (writing && (!['set_style', 'hide', 'restore'].includes(action)
        || (action === 'set_style' && !validStyle(body.style)))) throw new ValidationError('Invalid initiative action');
    start();
    if (!prefs || !repository?.listBots) {
      if (writing) throw new PolicyDeniedError('Local initiative storage unavailable');
      return { available: false, profiles: [], items: [] };
    }

    const [bots, settings] = await Promise.all([repository.listBots(), repository.getSettings?.()]);
    live();
    const selected = bots.filter(b => b.status !== 'archived' && (!botId || b.id === botId));
    if (botId && selected.length !== 1) throw new ValidationError('Unknown Dot');
    const needsCards = (today || action === 'hide') && selected.some(b => !paused(b, settings) && prefs.read(b, epoch).style !== 'off');
    const missions = needsCards ? await repository.listMissions({ botId: botId ?? undefined }) : [];
    live();
    const byBot = new Map();
    for (const mission of missions) {
      if (!mission?.assignment) continue;
      if (!byBot.has(mission.botId)) byBot.set(mission.botId, []);
      byBot.get(mission.botId).push(mission);
    }
    const soulStyles = new Map();
    if (!writing && !today && repository.getSoul) {
      for (const bot of selected) {
        const soul = await repository.getSoul(bot.id);
        live();
        if (PROACTIVITY_STYLES.includes(soul?.proactivityStyle)) soulStyles.set(bot.id, soul.proactivityStyle);
      }
    }

    const profiles = [];
    const items = [];
    const now = clock();
    // Read after all async work to observe a concurrent opt-out, pause or reset.
    for (const bot of selected) {
      const pref = prefs.read(bot, epoch);
      const suspended = paused(bot, settings);
      const cards = byBot.has(bot.id) && !suspended
        ? assignmentLookahead(byBot.get(bot.id), { botId: bot.id, style: pref.style, now })
          .filter(card => !pref.hidden.includes(card.key))
        : [];
      if (writing) {
        if (pref.version !== body.version) throw new ConflictError('Initiative settings have changed');
        if (action === 'set_style') pref.style = body.style;
        if (action === 'restore') pref.hidden = [];
        if (action === 'hide') {
          if (!cards.some(card => card.key === body.key)) throw new ConflictError('This suggestion has changed');
          pref.hidden.push(body.key);
        }
        prefs.write(pref);
        if (pref.style !== 'prepare') {
          for (const [id, entry] of drafts) if (entry.botId === botId) drafts.delete(id);
        }
        return { saved: true };
      }
      profiles.push({ botId: bot.id, style: pref.style, suggested: soulStyles.get(bot.id),
        version: pref.version, suspended, hiddenCount: pref.hidden.length });
      for (const card of cards.slice(0, MAX_VISIBLE)) {
        if (pref.style === 'prepare') {
          const cached = drafts.get(card.missionId);
          card.draft = cached?.botId === bot.id && cached.revision === card.revision
            ? structuredClone(cached.draft)
            : prepareAssignment(byBot.get(bot.id).find(m => m.id === card.missionId));
        }
        items.push(card);
      }
    }
    return { available: true, profiles, items: items.sort(compareSuggestions).slice(0, MAX_VISIBLE) };
  }

  return {
    handle, start,
    reset() { start(); epoch++; drafts.clear(); prefs?.reset(); },
    dispose() { disposed = true; epoch++; drafts.clear(); unsubscribe?.(); unsubscribe = null; prefs = null; },
  };
}
