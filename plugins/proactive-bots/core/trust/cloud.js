import { readCloudSession, cloudReaderOrigin } from '../execution/cloud-browser-reader.js';
import { assertBrowserScope, browserUrl, browserSteps, pageResult } from '../security/browser-boundary.js';
import { PolicyDeniedError, ValidationError } from '../shared/errors.js';

const deny = (code = 'CLOUD_SESSION_REQUIRED') => { throw new PolicyDeniedError(code); };
const address = (raw, redactor) => {
  const u = browserUrl(raw);
  if (u.search || u.href.includes('?') || u.href.length > 1024 ||
    redactor?.scrubString?.(u.href) !== u.href || redactor.scrubString(decodeURIComponent(u.href)) !== decodeURIComponent(u.href)) {
    throw new ValidationError('CLOUD_EXACT_PUBLIC_URL_REQUIRED');
  }
  return u;
};

/** Only references to separately signed-in pages are kept here. No keys, cookie material or page content. */
export function createCloudAccess(services, overrides = {}) {
  const db = services.sqliteStore?.db;
  db?.exec(`CREATE TABLE IF NOT EXISTS dots_trust_pages (
    bot_id TEXT NOT NULL, created_at TEXT NOT NULL, url TEXT NOT NULL,
    daemon TEXT NOT NULL, binding TEXT NOT NULL, PRIMARY KEY(bot_id,created_at,url)
  )`);
  const read = overrides.read ?? readCloudSession;
  const active = new Set();
  const recent = new Map();
  const results = new Map();
  const checks = new Map();
  const now = () => (services.policyGate?.clock?.() ?? new Date()).getTime();
  function drop(cache, key) {
    clearTimeout(cache.get(key)?.timer);
    cache.delete(key);
  }
  function remember(cache, key, row, duration) {
    drop(cache, key);
    while (cache.size >= 64) drop(cache, cache.keys().next().value);
    const timer = setTimeout(() => drop(cache, key), duration);
    timer.unref?.();
    cache.set(key, { ...row, timer, until: now() + duration });
  }
  function evict(botId, clearAll = false) {
    for (const cache of [recent, results, checks]) {
      for (const [key, row] of cache) if (clearAll || row.until <= now() || row.botId === botId) drop(cache, key);
    }
  }
  const actionKey = (bot, url) => JSON.stringify([bot.id, bot.createdAt, url]);
  const checkedControl = input => {
    const { operation: action, label, filter } = input;
    const valid = v => typeof v === 'string' && v.length <= 80 && v === v.trim() && /^[\p{L}\p{N}\p{M}., …!?()'’+\-]+$/u.test(v)
      && !/(?:\d[ -]?){6,}|[A-Za-z0-9_-]{24,}/u.test(v) && services.redactor.scrubString(v) === v;
    if (!valid(label) || (action === 'fill' ? !valid(filter) : filter !== undefined)) deny('CLOUD_CONTROL_REQUIRED');
    browserSteps([{ action, label, ...(action === 'fill' ? { value: filter } : {}) }]);
    return { action, label, ...(action === 'fill' ? { filter } : {}) };
  };
  const origin = () => cloudReaderOrigin(services.env);
  const scope = (bot, url) => {
    const target = address(url, services.redactor);
    assertBrowserScope(bot, target.hostname, 'cloud');
    if (!db || !bot.createdAt || bot.governance?.defaultMode === 'dry_run' || bot.governance?.riskOverrides?.L4 === 'dry_run') deny('CLOUD_ACCESS_UNAVAILABLE');
    return target;
  };
  const fetchPage = async (bot, target, signal, binding, interaction) => {
    if (active.has(bot.id) || active.size >= 2) deny('BROWSER_BUSY');
    active.add(bot.id);
    try {
      signal.throwIfAborted();
      const raw = await read({ env: services.env, botId: bot.id, url: target?.href, discover: !target, binding, interaction, signal, fetchImpl: services.fetchImpl });
      signal.throwIfAborted();
      return raw;
    } finally { active.delete(bot.id); }
  };
  const lookup = (bot, url) => db?.prepare('SELECT binding, daemon FROM dots_trust_pages WHERE bot_id=? AND created_at=? AND url=?')
    .get(bot.id, bot.createdAt, url);
  const observe = (bot, url, grant, reply) => {
    const state = reply?.ok && (!reply.binding || reply.binding === grant.binding) ? 'ready'
      : reply?.ok ? 'changed' : reply?.code === 'AUTH_REQUIRED' ? 'sign_in' : 'unavailable';
    const key = actionKey(bot, url);
    if (state !== 'ready') {
      drop(recent, key);
      for (const [id, row] of results) if (row.botId === bot.id && row.url === url) drop(results, id);
    }
    const info = { state, checkedAt: new Date(now()).toISOString() };
    remember(checks, key, { botId: bot.id, info, binding: grant.binding }, 600_000);
    return info;
  };
  return {
    list(bot) {
      return (db?.prepare('SELECT url FROM dots_trust_pages WHERE bot_id=? AND created_at=? ORDER BY url')
        .all(bot.id, bot.createdAt) ?? []).map(row => row.url);
    },
    allowed(bot) {
      try {
        return this.list(bot).filter(url => {
          try { scope(bot, url); return lookup(bot, url).daemon === origin(); } catch { return false; }
        });
      } catch { return []; }
    },
    health(bot, urls) {
      evict();
      return urls.map(url => {
        const row = checks.get(actionKey(bot, url));
        return row && lookup(bot, url)?.binding === row.binding ? { url, ...row.info } : { url, state: 'unchecked' };
      });
    },
    async discover(bot, signal) {
      const host = bot.capabilities?.browser?.allowedDomains?.[0];
      if (!host) deny('BROWSER_DOMAIN_NOT_GRANTED');
      scope(bot, 'https://' + host + '/');
      const daemon = origin();
      const catalog = await fetchPage(bot, null, signal);
      const live = await services.repository.getBot(bot.id);
      if (bot.createdAt !== live?.createdAt || bot.revision !== live?.revision || origin() !== daemon ||
        !catalog?.ok || !Array.isArray(catalog.pages) || catalog.pages.length > 64) deny('CLOUD_ACCESS_UNAVAILABLE');
      signal.throwIfAborted();
      return [...new Set(catalog.pages.filter(url => {
        try { return url === scope(live, url).href; } catch { return false; }
      }))];
    },
    async check(bot, url, signal) {
      const target = scope(bot, url);
      const grant = lookup(bot, target.href);
      if (!grant || grant.daemon !== origin()) deny();
      const probe = await fetchPage(bot, target, signal);
      const live = await services.repository.getBot(bot.id);
      if (bot.createdAt !== live?.createdAt || bot.revision !== live?.revision || grant.binding !== lookup(bot, target.href)?.binding
        || grant.daemon !== origin()) deny();
      scope(live, target.href);
      signal.throwIfAborted();
      return observe(bot, target.href, grant, probe?.ok && !probe.binding ? null : probe);
    },
    async verify(bot, url, signal) {
      const target = scope(bot, url);
      const daemon = origin();
      const probe = await fetchPage(bot, target, signal);
      if (!probe?.ok || !/^[a-f0-9]{64}$/.test(probe.binding)) {
        deny(probe?.code === 'AUTH_REQUIRED' ? 'CLOUD_SIGN_IN_REQUIRED' : 'CLOUD_ACCESS_UNAVAILABLE');
      }
      return { daemon, binding: probe.binding, url: target.href, checkedAt: new Date(now()).toISOString() };
    },
    grant(bot, data) {
      const target = scope(bot, data.url);
      if (!/^[a-f0-9]{64}$/.test(data.binding) || data.daemon !== origin()) deny();
      if (this.list(bot).length >= 32 && !lookup(bot, target.href)) deny('CLOUD_GRANT_LIMIT');
      evict(bot.id);
      db.prepare('INSERT OR REPLACE INTO dots_trust_pages VALUES (?,?,?,?,?)')
        .run(bot.id, bot.createdAt, target.href, data.daemon, data.binding);
      const age = now() - Date.parse(data.checkedAt);
      if (age >= 0 && age < 600_000) {
        remember(checks, actionKey(bot, target.href), {
          botId: bot.id, binding: data.binding, info: { state: 'ready', checkedAt: data.checkedAt },
        }, 600_000 - age);
      }
    },
    revoke(botId, url) {
      evict(botId);
      if (url !== undefined) {
        if (typeof url !== 'string' || !url) throw new ValidationError('CLOUD_URL_REQUIRED');
        db?.prepare('DELETE FROM dots_trust_pages WHERE bot_id=? AND url=?').run(botId, url);
      } else {
        db?.prepare('DELETE FROM dots_trust_pages WHERE bot_id=?').run(botId);
      }
    },
    propose(bot, input) {
      evict();
      const target = scope(bot, input.url);
      const control = checkedControl(input);
      const live = lookup(bot, target.href);
      const entry = recent.get(actionKey(bot, target.href));
      if (!live || live.daemon !== origin() || live.binding !== entry?.binding ||
          !entry.controls.some(c => c.action === control.action && c.label === control.label)) deny('CLOUD_READ_CONTROL_FIRST');
      return { url: target.href, control, binding: live.binding };
    },
    async apply(bot, record, signal) {
      const { control, url, binding } = record.pendingOperation.data;
      const verified = this.propose(bot, { url, operation: control.action, label: control.label, filter: control.filter });
      if (binding !== verified.binding) deny();
      const interaction = { control, approvalId: record.id, expiresAt: Date.parse(record.expiresAt) };
      drop(recent, actionKey(bot, url));
      const response = await this.visit(bot, url, signal, interaction);
      if (!response.ok || response.actionsTaken !== 1) deny('CLOUD_ACTION_UNCONFIRMED');
      remember(results, record.id, { botId: bot.id, createdAt: bot.createdAt, url, binding, response }, 120_000);
      return { executed: true, operation: control.action, approvalId: record.id };
    },
    take(bot, id) {
      evict();
      const row = results.get(id);
      if (!row || row.botId !== bot.id || row.createdAt !== bot.createdAt) deny('CLOUD_RESULT_UNAVAILABLE');
      const live = lookup(bot, row.url);
      scope(bot, row.url);
      if (live?.binding !== row.binding || live.daemon !== origin()) deny();
      drop(results, id);
      return row.response;
    },
    async visit(bot, url, signal, interaction) {
      const target = scope(bot, url);
      const grant = lookup(bot, target.href);
      if (!grant || grant.daemon !== origin()) deny();
      const raw = await fetchPage(bot, target, signal, grant.binding, interaction);
      const live = await services.repository.getBot(bot.id);
      if (bot.createdAt !== live?.createdAt || grant.binding !== lookup(bot, target.href)?.binding || grant.daemon !== origin()) deny();
      scope(live, target.href);
      signal.throwIfAborted();
      const response = pageResult(raw, target, services.redactor, interaction ? [interaction.control] : []);
      observe(bot, target.href, grant, response);
      if (!interaction) {
        evict();
        drop(recent, actionKey(bot, target.href));
        if (response.ok && Array.isArray(raw?.controls)) {
          const controls = [];
          for (const control of raw.controls.slice(0, 8)) {
            try {
              const { action, label } = checkedControl({ operation: control.action, label: control.label,
                filter: control.action === 'fill' ? 'Query' : undefined });
              controls.push({ action, label });
            } catch {}
          }
          if (controls.length) remember(recent, actionKey(bot, target.href), {
            botId: bot.id, binding: grant.binding, controls,
          }, 180_000);
          response.controls = controls;
        }
      }
      return response;
    },
    clear(botId) { evict(botId, !botId); },
    reset() { this.clear(); db?.exec('DELETE FROM dots_trust_pages'); },
  };
}
