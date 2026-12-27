    // Keep the command parser and the link target in agreement. Check the raw
    // authority before URL normalization (for example it strips explicit :443).
    function dotsOfferSourceUrl(raw) {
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

    function dotsOfferShapeValid(block) {
      const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
        && Object.keys(obj).every(k => keys.includes(k));
      const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value)
        && !['__proto__', 'prototype', 'constructor'].includes(value);
      const text = (value, limit) => dotsSurfaceText(value, limit) && value === value.trim()
        && !/(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:data|file|javascript|mailto|tel|blob):|(?:^|[\s(\[])(?:[\p{L}\d-]+\.)+[\p{L}]{2,}(?=$|[\s/:?#)\]]))/iu.test(value.normalize('NFKC'));
      if (!exact(block, ['kind', 'id', 'label', 'currency', 'options', 'initial'])
        || block.kind !== 'offers' || !id(block.id) || !text(block.label, 96)
        || !['RUB', 'USD', 'EUR', 'GBP'].includes(block.currency)
        || !Array.isArray(block.initial) || block.initial.length
        || !Array.isArray(block.options) || block.options.length < 2 || block.options.length > 8) return false;
      const values = new Set();
      const names = new Set();
      for (const [index, option] of block.options.entries()) {
        if (!exact(option, ['value', 'label', 'price', 'description', 'source'])
          || !id(option.value) || values.has(option.value) || !text(option.label, 96) || names.has(option.label)
          || (Object.hasOwn(option, 'description') && !text(option.description, 180))
          || (Object.hasOwn(option, 'source') && option.source !== index + 1)
          || !Number.isFinite(option.price) || option.price < 0 || option.price > 1e7
          || Math.round(option.price * 100) / 100 !== option.price) return false;
        values.add(option.value);
        names.add(option.label);
      }
      return true;
    }

    // A source is a one-based row number, never an address. Only resolve it
    // against a single original owner command paired with this local reply.
    function dotsOfferSource({ store, botId, messageId, block }, option) {
      if (!option?.source || typeof botId !== 'string' || !botId || typeof messageId !== 'string' || !messageId) return null;
      const messages = store?.state?.chatMessagesByBot?.[botId];
      if (!Array.isArray(messages)) return null;
      const clean = message => message?.botId === botId && [message, message.metadata].every(row =>
        !row?.tainted && !row?.source && !row?.channelId && !row?.context && !row?.draft
        && !row?.dryRun && !row?.optimistic && !row?.partial && !row?.streaming && !row?.error);
      const replies = messages.filter(row => row?.id === messageId);
      const reply = replies[0];
      if (replies.length !== 1 || !clean(reply) || reply.role !== 'assistant' || reply.metadata?.localSurface !== true
        || reply.metadata.ownerOfferSources !== true
        || typeof reply.runId !== 'string' || !reply.runId.trim()) return null;
      const owners = messages.filter(row => row?.role === 'user' && row.botId === botId && row.runId === reply.runId);
      if (owners.length !== 1 || !clean(owners[0]) || owners[0].attachments?.length) return null;
      const text = owners[0].text;
      if (typeof text !== 'string' || text.length > 8192) return null;
      const [command, ...lines] = text.split(/\r?\n/);
      const title = /^\/(?:compare|сравнить) +(.+)$/iu.exec(command)?.[1]?.trim();
      if (title !== block.label || lines.length !== block.options.length) return null;
      let url = null;
      for (let i = 0; i < lines.length; i++) {
        const fields = lines[i].split('|').map(v => v.trim());
        if (fields.length < 2 || fields.length > 4) return null;
        const [name, quote, description = '', link] = fields;
        const amount = /^([0-9]{1,8}(?:[.,]\d{1,2})?)\s+(RUB|USD|EUR|GBP)$/iu.exec(quote);
        const row = block.options[i];
        if (!amount || row.label !== name || row.price !== Number(amount[1].replace(',', '.'))
          || block.currency !== amount[2].toUpperCase() || (row.description || '') !== description) return null;
        if (link === undefined && row.source === undefined) continue;
        const target = dotsOfferSourceUrl(link);
        if (!target || row.source !== i + 1) return null;
        if (row.value === option.value) url = target;
      }
      return url;
    }

    function DotsOfferSelection({ block, answer, t }) {
      const option = block.options.find(o => o.value === answer[0]);
      if (!option) return null;
      return h('div', { className: 'dots-offer-summary' },
        h('strong', null, option.label),
        h('strong', { className: 'dots-offer-price' }, dotsSurfaceMoney(option.price, block.currency, t)),
        h('span', { className: 'dots-offer-terms' }, option.description || dotsText(t, 'Terms not specified', 'Условия не указаны')));
    }

    function DotsSurfaceOffers(props) {
      const { block, answer, change, t } = props;
      const say = (a, b) => dotsText(t, a, b);
      const money = n => dotsSurfaceMoney(n, block.currency, t);
      const buttons = useRef(new Map());
      const offers = block.options;
      const selected = offers.find(o => o.value === answer[0]);
      const minimum = Math.min(...offers.map(o => o.price));
      const compare = offers.some(o => o.price > minimum);
      const url = dotsOfferSource(props, selected);
      const move = (event, i) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const last = offers.length - 1;
        const prev = i === 0 ? last : i - 1;
        const next = i === last ? 0 : i + 1;
        const keys = { Home: 0, End: last, ArrowUp: prev, ArrowLeft: prev, ArrowDown: next, ArrowRight: next };
        if (!Object.hasOwn(keys, event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const value = offers[keys[event.key]].value;
        change([value]);
        buttons.current.get(value)?.focus();
      };
      const verifyTarget = event => {
        if (dotsOfferSource(props, selected)?.href !== url.href) event.preventDefault();
      };
      return h('div', { className: 'dots-surface-field dots-surface-offers' },
        h('div', { className: 'dots-surface-label' },
          h('strong', null, block.label), h('span', null, say('Pick one', 'Один вариант'))),
        h('div', { role: 'radiogroup', 'aria-label': block.label, className: 'dots-offer-list' },
          ...offers.map((offer, i) => {
            const checked = offer === selected;
            const delta = Math.round(offer.price * 100) - Math.round(minimum * 100);
            const difference = !compare ? '' : delta === 0 ? say('Lowest price', 'Самая низкая цена') : '+' + money(delta / 100);
            return h('button', {
              key: offer.value, type: 'button', role: 'radio', className: 'dots-offer-option',
              'aria-checked': checked, tabIndex: checked || (!selected && !i) ? 0 : -1,
              ref: el => { if (el) buttons.current.set(offer.value, el); else buttons.current.delete(offer.value); },
              onKeyDown: event => move(event, i),
              onClick: () => { if (!checked) change([offer.value]); },
            },
              h('span', { className: 'dots-offer-mark', 'aria-hidden': true },
                checked ? h(SmallIcon, { kind: 'check', size: 12 }) : null),
              h('span', { className: 'dots-offer-copy' },
                h('strong', null, offer.label),
                h('span', { className: 'dots-offer-terms' }, offer.description || say('Terms not specified', 'Условия не указаны'))),
              h('span', { className: 'dots-offer-quote' },
                h('strong', { className: 'dots-offer-price' }, money(offer.price)),
                difference && h('span', { className: 'dots-offer-difference', 'data-best': delta === 0,
                  'aria-label': delta ? money(delta / 100) + say(' above the lowest price', ' сверх минимальной цены') : undefined },
                  difference)));
          })),
        selected && h('div', { className: 'dots-offer-actions' },
          url && h('a', {
            className: 'dots-offer-link', href: url.href, target: '_blank', rel: 'noopener noreferrer',
            referrerPolicy: 'no-referrer', onClick: verifyTarget, onAuxClick: verifyTarget,
          }, h(SmallIcon, { kind: 'external', size: 13 }), say('Your link', 'Ваша ссылка'), ' · ', h('bdi', null, url.hostname)),
          h('button', { type: 'button', className: 'dots-offer-clear', onClick: () => {
            change([]);
            buttons.current.get(offers[0].value)?.focus();
          } }, say('Clear choice', 'Снять выбор'))));
    }

    const DOTS_OFFER_CSS = `
.dots-surface-card .dots-offer-list {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px;
}
.dots-surface-card .dots-offer-option {
  appearance: none; padding: 12px; text-align: start; width: 100%; min-width: 0;
  display: grid; grid-template-columns: 18px minmax(0, 1fr) minmax(0, max-content);
  gap: 8px 11px; align-items: start; cursor: pointer;
  font: inherit; white-space: normal; overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary); background: var(--dots-surface);
  border: 1px solid var(--pick-line); border-radius: 12px;
}
.dots-surface-card .dots-offer-option:hover { border-color: var(--pick-border); }
.dots-surface-card .dots-offer-option[aria-checked=true] {
  border-color: var(--dots-accent); background: var(--pick-tint);
  box-shadow: inset 0 0 0 1px var(--pick-border);
}
.dots-surface-card .dots-offer-mark {
  display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%;
  border: 1px solid var(--pick-muted); margin-top: 2px;
}
.dots-surface-card .dots-offer-option[aria-checked=true] .dots-offer-mark {
  background: var(--dots-accent); color: var(--pick-on); border-color: transparent;
}
.dots-surface-card .dots-offer-copy, .dots-surface-card .dots-offer-quote {
  display: grid; gap: 3px; min-width: 0;
}
.dots-surface-card .dots-offer-copy strong, .dots-surface-card .dots-offer-summary strong { font-weight: 600; }
.dots-surface-card .dots-offer-terms { color: var(--pick-muted); font-size: .92em; }
.dots-surface-card .dots-offer-quote { justify-items: end; text-align: end; }
.dots-surface-card .dots-offer-price, .dots-surface-card .dots-offer-difference {
  font-variant-numeric: tabular-nums; min-width: 0;
}
.dots-surface-card .dots-offer-price { font-weight: 650; font-size: 1.06em; }
.dots-surface-card .dots-offer-difference { color: var(--pick-muted); font-size: .84em; }
.dots-surface-card .dots-offer-difference[data-best=true] { color: var(--dots-accent-text); font-weight: 550; }
.dots-surface-card .dots-offer-actions {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 2px 8px;
  min-width: 0; font-size: .9em;
}
.dots-surface-card .dots-offer-link, .dots-surface-card .dots-offer-clear {
  cursor: pointer; display: inline-flex; gap: 5px; padding: 4px 2px; align-items: center;
  min-height: 30px; line-height: 1.35; border-radius: 5px;
}
.dots-surface-card .dots-offer-link {
  color: var(--dots-accent-text); text-decoration: none; flex-wrap: wrap; min-width: 0; overflow-wrap: anywhere;
}
.dots-surface-card .dots-offer-link bdi { text-decoration: underline; text-underline-offset: 3px; }
.dots-surface-card .dots-offer-clear {
  margin-inline-start: auto; font: inherit; color: var(--pick-muted); background: transparent; border: 0;
}
.dots-surface-card .dots-offer-clear:hover, .dots-surface-card .dots-offer-link:hover {
  color: var(--dsw-alias-label-primary);
}
.dots-surface-card .dots-offer-summary {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline; gap: 3px 12px;
}
.dots-surface-card .dots-offer-summary .dots-offer-terms { grid-column: 1 / -1; }
@container dots-pick (max-width: 375px) {
  .dots-surface-card .dots-offer-option { grid-template-columns: 18px minmax(0, 1fr); padding: 10px; }
  .dots-surface-card .dots-offer-quote {
    grid-column: 2; display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; text-align: start;
  }
  .dots-surface-card .dots-offer-summary { grid-template-columns: minmax(0, 1fr); }
}
@media (forced-colors: active) {
  .dots-surface-card .dots-offer-option[aria-checked=true] { outline: 2px solid Highlight; outline-offset: -4px; }
}
`;
