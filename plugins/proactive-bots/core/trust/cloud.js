import { readCloudSession, cloudReaderOrigin } from '../execution/cloud-browser-reader.js';
import { assertBrowserScope, browserUrl, pageResult } from '../security/browser-boundary.js';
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
  const origin = () => cloudReaderOrigin(services.env);
  const scope = (bot, url) => {
    const target = address(url, services.redactor);
    assertBrowserScope(bot, target.hostname, 'cloud');
    if (!db || !bot.createdAt || bot.governance?.defaultMode === 'dry_run') deny('CLOUD_ACCESS_UNAVAILABLE');
    return target;
  };
  const fetchPage = async (bot, target, signal, binding) => {
    if (active.has(bot.id) || active.size >= 2) deny('BROWSER_BUSY');
    active.add(bot.id);
    try {
      signal.throwIfAborted();
      const raw = await read({ env: services.env, botId: bot.id, url: target.href, binding, signal, fetchImpl: services.fetchImpl });
      signal.throwIfAborted();
      return raw;
    } finally { active.delete(bot.id); }
  };
  const lookup = (bot, url) => db?.prepare('SELECT binding, daemon FROM dots_trust_pages WHERE bot_id=? AND created_at=? AND url=?')
    .get(bot.id, bot.createdAt, url);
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
    async verify(bot, url, signal) {
      const target = scope(bot, url);
      const daemon = origin();
      const probe = await fetchPage(bot, target, signal);
      if (!probe?.ok || !/^[a-f0-9]{64}$/.test(probe.binding)) {
        deny(probe?.code === 'AUTH_REQUIRED' ? 'CLOUD_SIGN_IN_REQUIRED' : 'CLOUD_ACCESS_UNAVAILABLE');
      }
      return { daemon, binding: probe.binding, url: target.href };
    },
    grant(bot, data) {
      const target = scope(bot, data.url);
      if (!/^[a-f0-9]{64}$/.test(data.binding) || data.daemon !== origin()) deny();
      if (this.list(bot).length >= 32 && !lookup(bot, target.href)) deny('CLOUD_GRANT_LIMIT');
      db.prepare('INSERT OR REPLACE INTO dots_trust_pages VALUES (?,?,?,?,?)')
        .run(bot.id, bot.createdAt, target.href, data.daemon, data.binding);
    },
    revoke(botId, url) {
      if (url !== undefined) {
        if (typeof url !== 'string' || !url) throw new ValidationError('CLOUD_URL_REQUIRED');
        db?.prepare('DELETE FROM dots_trust_pages WHERE bot_id=? AND url=?').run(botId, url);
      } else {
        db?.prepare('DELETE FROM dots_trust_pages WHERE bot_id=?').run(botId);
      }
    },
    async visit(bot, url, signal) {
      const target = scope(bot, url);
      const grant = lookup(bot, target.href);
      if (!grant || grant.daemon !== origin()) deny();
      const raw = await fetchPage(bot, target, signal, grant.binding);
      const live = await services.repository.getBot(bot.id);
      if (bot.createdAt !== live?.createdAt || grant.binding !== lookup(bot, target.href)?.binding || grant.daemon !== origin()) deny();
      scope(live, target.href);
      signal.throwIfAborted();
      return pageResult(raw, target, services.redactor);
    },
    reset() { db?.exec('DELETE FROM dots_trust_pages'); },
  };
}
