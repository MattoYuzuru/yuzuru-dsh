// Keep the command parser and the link target in agreement. Check the raw
// authority before URL normalization (for example it strips explicit :443).
export function dotsOfferSourceUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 300 || /[\s\\?#\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(raw)) return null;
  const host = /^https:\/\/([a-z0-9.-]{1,253})(?:\/|$)/i.exec(raw)?.[1]?.toLowerCase();
  if (!host) return null;
  const labels = host.split('.');
  if (labels.length < 2 || !/^[a-z]{2,63}$/.test(labels.at(-1))
    || labels.some(part => part.startsWith('xn--') || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    || /\.(?:intranet|localhost|local|lan|internal|home|localdomain|arpa|onion|invalid|test|example|corp|private)$/.test(host)
    || /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|lvh\.me|localtest\.me|local\.gd)$/.test(host)) return null;
  // Only accept short catalogue-style paths. Do this before parsing so
  // encoded delimiters, dot segments and normalized traversal never vanish.
  const path = raw.slice('https://'.length + host.length);
  if (path && !/^\/(?:[a-z0-9][a-z0-9_-]{0,39}\/)*[a-z0-9][a-z0-9_-]{0,39}(?:\.(?:html?|pdf))?\/?$/i.test(path) && path !== '/') return null;
  const sensitive = /(?:^|[\/._-])(?:tokens?|access|auth|oauth2?|login|logout|signin|password|passwd|pass|secrets?|api[_-]?keys?|keys?|credentials?|session(?:id)?|bearer|private|signature|signed|reset|invite|recovery|verify|confirm|magic|code|jwt|sk|ghp|github_pat)(?=$|[\/._-])/i;
  if (sensitive.test(host + path) || /[a-z0-9]{24}|[a-f0-9]{16}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.test(host + path)) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname === host && !url.port && !url.username && !url.password
      && !url.search && !url.hash && url.href.length <= 300 ? url : null;
  } catch {
    return null;
  }
}

// Links never enter the catalog or the model history. The UI can resolve a
// numbered reference only against the original, same-run owner command.
export function parseComparison(text) {
  const [header, ...lines] = text.split(/\r?\n/);
  const label = /^\/(?:compare|сравнить) +(.+)$/iu.exec(header)?.[1]?.trim();
  if (!label || lines.length < 2 || lines.length > 8) return null;
  let currency;
  const offers = [];
  for (const line of lines) {
    const cols = line.split('|').map(v => v.trim());
    if (cols.length < 2 || cols.length > 4) return null;
    const [name, quote, description, url] = cols;
    const amount = /^([0-9]{1,8}(?:[.,]\d{1,2})?)\s+(RUB|USD|EUR|GBP)$/iu.exec(quote);
    if (!amount || (url !== undefined && !dotsOfferSourceUrl(url))) return null;
    currency ??= amount[2].toUpperCase();
    if (currency !== amount[2].toUpperCase()) return null;
    offers.push({ label: name, price: Number(amount[1].replace(',', '.')),
      ...(description ? { description } : {}), ...(url ? { source: offers.length + 1 } : {}) });
  }
  return { label, currency, offers };
}
