    // -------------------------------------------------------------------------
    // Pure Helpers, Safe Markdown/dsh-visual Parsers & Cordis Binding Utilities
    // -------------------------------------------------------------------------

    function tpl(str, vars = {}) {
      return String(str ?? '').replace(/\{(\w+)\}/g, (_m, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
    }

    function getService(ctx, key) {
      if (!ctx) return null;
      if (typeof ctx.get === 'function') {
        const hit = ctx.get(key);
        if (hit !== undefined && hit !== null) return hit;
      }
      return ctx[key] ?? null;
    }

    function bindOptionalClientService(ctx, serviceName, label, binder) {
      if (getService(ctx, serviceName)) {
        ctx.effect(() => binder(ctx), label);
        return;
      }
      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject([serviceName], (childCtx) => {
            childCtx.effect(() => binder(childCtx), label);
          });
        } catch {
          // Optional service not available in this host shell.
        }
      }
    }

    function classifyRouteBillingBadge(provider, model = '', billingHint = null) {
      if (billingHint) return String(billingHint).toUpperCase();
      const p = String(provider ?? '').trim().toLowerCase();
      const m = String(model ?? '').trim().toLowerCase();
      if (!p && !m) return 'SUB';
      if (['ollama', 'local', 'mlx', 'lmstudio', 'llamacpp', 'llama-server', 'vllm', 'browser'].some(x => p === x || p.endsWith(`-${x}`))) return 'LOCAL';
      if (['openai', 'anthropic', 'google', 'deepseek-official', 'deepseek', 'openrouter', 'groq', 'xai', 'mistral'].includes(p)) return 'CASH';
      return 'SUB';
    }

    // The effort belongs to one exact pinned route. Never carry it over to
    // another provider or create levels from the generic model name.
    function dotsEfforts(route) {
      const known = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
      return known.filter(id => Array.isArray(route?.efforts) && route.efforts.includes(id));
    }

    function dotsEffortLabel(id, t) {
      if (id === 'auto' || !id) return dotsText(t, 'Auto', 'Авто');
      return ({ off: 'Off', none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium',
        high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' })[id] || '';
    }

    function dotsEffortField({ t, pin, routes, busy, onPin }) {
      if (!pin) return null;
      const option = routes.find(r => r.provider === pin.provider && r.model === pin.model);
      if (!option) return null;
      const choices = dotsEfforts(option);
      const current = pin.reasoningEffort || 'auto';
      if (!choices.length && current === 'auto') return null;
      const stale = current !== 'auto' && !choices.includes(current);
      const label = dotsText(t, 'Reasoning effort', 'Глубина рассуждения');
      const note = stale
        ? dotsText(t, 'The saved level is no longer listed. Choose an available level or Auto.',
          'Сохранённого уровня уже нет в списке. Выберите доступный или вернитесь к авто.')
        : current === 'auto'
        ? dotsText(t, 'Dots adjusts effort to the question, keeping this model.',
          'Бот подберёт глубину под вопрос. Модель останется прежней.')
        : dotsText(t, 'A higher level can take longer and use more tokens.',
          'На высоких уровнях ответ может занять больше времени и токенов.');
      return h('div', { className: 'dots-effort-field' },
        h('label', null, h('span', null, label), h('select', {
          className: 'dots-select', value: current, 'aria-label': label, disabled: busy,
          onChange: e => {
            const id = e.target.value;
            if (busy || id === current || (id !== 'auto' && !choices.includes(id))) return;
            return onPin({ ...pin, reasoningEffort: id });
          },
        },
          h('option', { value: 'auto' }, dotsEffortLabel('auto', t)),
          stale && h('option', { value: current, disabled: true }, dotsEffortLabel(current, t) + ' · ' + dotsText(t, 'Unavailable', 'Недоступно')),
          ...choices.map(id => h('option', { key: id, value: id }, dotsEffortLabel(id, t))))),
        h('span', { className: 'dots-hint', role: stale ? 'status' : undefined }, note));
    }

    function parseRouteString(routeStr) {
      const raw = String(routeStr ?? '').trim();
      if (!raw) return { provider: '', model: '' };
      const idx = raw.indexOf('/');
      if (idx < 0) return { provider: '', model: raw };
      return { provider: raw.slice(0, idx), model: raw.slice(idx + 1) };
    }

    function formatUsd(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return '$0.00';
      if (n === 0) return '$0.00';
      if (n < 0.01) return `$${n.toFixed(4)}`;
      return `$${n.toFixed(2)}`;
    }

    function formatTokens(n) {
      const v = Number(n) || 0;
      if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
      if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
      return String(Math.round(v));
    }

    function formatDurationSec(totalSec) {
      const s = Math.max(0, Math.floor(Number(totalSec) || 0));
      const mins = Math.floor(s / 60);
      const secs = s % 60;
      return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }

    // Chat renders many rows on each stream update. Reuse formatters for
    // one configured zone at a time, without changing the device time zone.
    let dotsClockZone;
    const dotsCalendarByLanguage = new Map();
    function dotsCalendar(zone, lang = 'en') {
      if (zone !== dotsClockZone) {
        dotsClockZone = zone;
        dotsCalendarByLanguage.clear();
      }
      if (dotsCalendarByLanguage.has(lang)) return dotsCalendarByLanguage.get(lang);
      let day;
      try { day = new Intl.DateTimeFormat(lang, { timeZone: zone || 'UTC' }); }
      catch { day = new Intl.DateTimeFormat(lang, { timeZone: 'UTC' }); }
      const timeZone = day.resolvedOptions().timeZone;
      const date = { day: 'numeric', month: 'short' };
      const time = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
      const result = {
        zone: timeZone, day,
        shortDay: new Intl.DateTimeFormat(lang, { timeZone, ...date }),
        clock: new Intl.DateTimeFormat(lang, { timeZone, ...time }),
        timestamp: new Intl.DateTimeFormat(lang, { timeZone, ...date, ...time }),
        civil: new Intl.DateTimeFormat('en-GB', { timeZone, ...time, year: 'numeric', month: '2-digit', day: '2-digit' }),
      };
      dotsCalendarByLanguage.set(lang, result);
      return result;
    }

    function dotsCivilMinute(instant, zone) {
      if (instant == null || instant === '') return '';
      const ms = typeof instant === 'number' ? instant : Date.parse(instant);
      if (!Number.isFinite(ms)) return '';
      const values = {};
      for (const { type, value } of dotsCalendar(zone).civil.formatToParts(ms)) values[type] = value;
      return values.year.padStart(4, '0') + '-' + values.month + '-' + values.day + 'T' + values.hour + ':' + values.minute;
    }

    function formatShortTime(iso, zone) {
      if (!iso) return '—';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return String(iso);
      return dotsCalendar(zone).clock.format(ms);
    }

    function formatDateTime(iso, t, zone) {
      if (!iso) return '—';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return String(iso);
      return dotsCalendar(zone, detectLocaleLang(t)).timestamp.format(ms);
    }

    function detectLocaleLang(t) {
      try {
        const code = t('_lang');
        return /^ru(?:-|$)/i.test(code) ? 'ru' : 'en';
      } catch {
        return 'en';
      }
    }

    function isElectronEnv() {
      try {
        return typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent || '');
      } catch {
        return false;
      }
    }

    function formatBytes(bytes, t) {
      const n = Math.max(0, Number(bytes) || 0);
      const power = n < 1024 ? 0 : (n < 1048576 ? 1 : 2);
      const formatted = (n / 1024 ** power).toLocaleString(detectLocaleLang(t), { maximumFractionDigits: power ? 1 : 0 });
      return formatted + ' ' + dotsText(t, ['B', 'KB', 'MB'], ['Б', 'КБ', 'МБ'])[power];
    }

    const RHYTHM_DAY_ORDER = Object.freeze([1, 2, 3, 4, 5, 6, 0]); // Mon..Sun (cron 0=Sun..6=Sat)

    function buildCronFromRhythm({ preset = 'custom', time = '09:00', days = [1, 2, 3, 4, 5, 6, 0], everyHours = 2 } = {}) {
      if (preset === 'pulse') {
        const hrs = Math.max(1, Math.min(24, Number(everyHours) || 2));
        return `0 */${hrs} * * *`;
      }
      const parts = String(time || '09:00').split(':');
      const hh = Math.max(0, Math.min(23, Number.parseInt(parts[0], 10) || 0));
      const mm = Math.max(0, Math.min(59, Number.parseInt(parts[1], 10) || 0));
      const uniqDays = [...new Set((Array.isArray(days) ? days : []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
      const dow = uniqDays.length === 0 || uniqDays.length === 7 ? '*' : uniqDays.sort((a, b) => a - b).join(',');
      return `${mm} ${hh} * * ${dow}`;
    }

    function parseCronToRhythm(cronExpr) {
      const expr = String(cronExpr || '0 9 * * *').trim();
      const fields = expr.split(/\s+/);
      if (fields.length !== 5) {
        return { preset: 'custom', time: '09:00', days: [1, 2, 3, 4, 5, 6, 0], everyHours: 2, cronExpr: expr };
      }
      const [mmF, hhF, domF, monF, dowF] = fields;
      if (domF === '*' && monF === '*' && dowF === '*' && mmF === '0' && /^\*\/(\d+)$/.test(hhF)) {
        return {
          preset: 'pulse',
          time: '09:00',
          days: [1, 2, 3, 4, 5, 6, 0],
          everyHours: Math.max(1, Math.min(24, Number.parseInt(hhF.slice(2), 10) || 2)),
          cronExpr: expr,
        };
      }
      if (/^\d+$/.test(mmF) && /^\d+$/.test(hhF) && domF === '*' && monF === '*') {
        const hh = String(Math.max(0, Math.min(23, Number.parseInt(hhF, 10)))).padStart(2, '0');
        const mm = String(Math.max(0, Math.min(59, Number.parseInt(mmF, 10)))).padStart(2, '0');
        let days = [1, 2, 3, 4, 5, 6, 0];
        if (dowF !== '*') {
          const parsed = [];
          for (const chunk of dowF.split(',')) {
            if (/^(\d)-(\d)$/.test(chunk)) {
              const [a, b] = chunk.split('-').map(n => Number.parseInt(n, 10));
              for (let d = a; d <= b; d++) if (d >= 0 && d <= 7) parsed.push(d % 7);
            } else if (/^\d+$/.test(chunk)) {
              parsed.push(Number.parseInt(chunk, 10) % 7);
            }
          }
          if (parsed.length > 0) days = [...new Set(parsed)];
        }
        const time = `${hh}:${mm}`;
        let preset = 'custom';
        if (time === '09:00' && days.length === 7) preset = 'morning';
        else if (time === '18:00' && days.length === 7) preset = 'study';
        else if (time === '10:00' && days.length === 5 && !days.includes(0) && !days.includes(6)) preset = 'markets';
        return { preset, time, days, everyHours: 2, cronExpr: expr };
      }
      return { preset: 'custom', time: '09:00', days: [1, 2, 3, 4, 5, 6, 0], everyHours: 2, cronExpr: expr };
    }

    function applyDotsAppearanceStyle(settings) {
      const rawTheme = settings?.uiTheme ?? settings?.ambientTheme;
      const theme = AMBIENT_THEMES.includes(rawTheme) ? rawTheme : 'abyssal_whale';
      const fontPreset = String(settings?.chatFontSize ?? settings?.fontSizePreset ?? 'auto');
      const fontStyle = fontPreset !== 'auto' && /^\d+$/.test(fontPreset)
        ? { '--dots-custom-font-size': `${fontPreset}px` }
        : {};
      return { theme, fontStyle };
    }

    /**
     * Extract prose segments and declarative `dsh-visual` JSON blocks from markdown.
     * Never executes code; safely falls back to plain prose on malformed JSON.
     */
    function extractDshVisualBlocks(markdown) {
      const text = String(markdown ?? '');
      if (!text) return [];
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      const segments = [];
      let start = 0;
      const addText = end => {
        const prose = lines.slice(start, end).join('\n').trim();
        if (prose) segments.push({ kind: 'markdown', text: prose });
      };
      // Only a top-level, closed fence can become an interactive visual. A
      // dsh-visual example inside a larger code sample must remain inert.
      for (let i = 0; i < lines.length; i++) {
        const opening = markdownFence(lines[i]);
        if (!opening) continue;
        const first = i++;
        while (i < lines.length && !closesMarkdownFence(lines[i], opening[1])) i++;
        if (i === lines.length || opening[2].trim() !== 'dsh-visual') continue;
        try {
          const spec = JSON.parse(lines.slice(first + 1, i).join('\n'));
          if (!Array.isArray(spec?.blocks) || !validVisualData(spec)) continue;
          addText(first);
          segments.push({ kind: 'visual', spec });
          start = i + 1;
        } catch { /* Leave malformed blocks as code. */ }
      }
      addText(lines.length);
      return segments;
    }

    function markdownFence(line) {
      return /^(```+|~~~+)(.*)$/.exec(line.trim());
    }

    function closesMarkdownFence(line, fence) {
      const match = markdownFence(line);
      return Boolean(match && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim());
    }

    // Reject malformed React children and pathological visual trees before
    // rendering. The Markdown fallback preserves the complete original input.
    function validVisualData(value, level = 0) {
      if (level > 12) return false;
      if (!value || typeof value !== 'object') return true;
      if (Array.isArray(value)) return value.length <= 256 && value.every(item => item != null && validVisualData(item, level + 1));
      return Object.entries(value).every(([key, item]) => {
        if (['title', 'text', 'caption', 'label', 'subtitle', 'display', 'domain', 'tone'].includes(key)
            && item != null && typeof item === 'object') return false;
        return validVisualData(item, level + 1);
      });
    }

    function safeMarkdownLink(raw) {
      if (!/^(?:https?:\/\/|mailto:)/i.test(raw) || /[\s\u0000-\u001f\u007f<>\\]/.test(raw)) return false;
      try {
        const url = new URL(raw);
        return !url.password && !url.username && (url.protocol === 'mailto:' || Boolean(url.hostname));
      } catch {
        return false;
      }
    }

    // Render React nodes, never HTML. Remote image syntax is deliberately
    // passive: no request is sent to a tracking URL when a message opens.
    function renderSafeInlineMarkdown(text, keyPrefix = 'in', depth = 0) {
      const src = String(text ?? '');
      if (!src || depth > 3 || src.length > 32768) return [src];
      const re = /\\[\\*_~`\[\]()]|`[^`\n]+`|!?\[[^\]\n]{1,2048}\]\((?:[^()\s]|\([^()\s]*\))+\)|<(?:https?:\/\/|mailto:)[^<>\s]+>|\*\*(?=\S)(?:[^*\n]|\*(?!\*))+?\*\*|~~[^~\n]+~~|(?<![\p{L}\p{N}_])__[^_\n]+__(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])_(?!\s)[^_\n]+?(?<!\s)_(?![\p{L}\p{N}_])|(?<!\*)\*(?!\s)[^*\n]+?(?<!\s)\*(?!\*)/gu;
      const tokens = [];
      let last = 0;
      for (const match of src.matchAll(re)) {
        const tok = match[0];
        if (match.index > last) tokens.push(src.slice(last, match.index));
        const key = keyPrefix + '-' + match.index;
        if (tok.startsWith('\\')) {
          tokens.push(tok.slice(1));
        } else if (tok.startsWith('`')) {
          tokens.push(h('code', { key, className: 'dots-inline-code' }, tok.slice(1, -1)));
        } else if (tok.startsWith('[') || tok.startsWith('<') || tok.startsWith('!')) {
          const split = tok.indexOf('](');
          const href = tok.slice(split < 0 ? 1 : split + 2, -1);
          const label = split < 0 ? href : tok.slice(1, split);
          tokens.push(!tok.startsWith('!') && safeMarkdownLink(href)
            ? h('a', { key, href, target: '_blank', rel: 'noopener noreferrer', className: 'dots-md-link' }, label)
            : tok);
        } else {
          const width = tok[0] === tok[1] ? 2 : 1;
          const tag = tok.startsWith('~~') ? 'del' : (width === 2 ? 'strong' : 'em');
          tokens.push(h(tag, { key }, renderSafeInlineMarkdown(tok.slice(width, -width), key, depth + 1)));
        }
        last = match.index + tok.length;
      }
      if (last < src.length) tokens.push(src.slice(last));
      return tokens;
    }

    function splitMdTableRow(rowLine) {
      let s = String(rowLine ?? '').trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
      const cells = [];
      let cur = '';
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '\\' && s[i + 1] === '|') {
          cur += '|';
          i += 1;
        } else if (s[i] === '|') {
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += s[i];
        }
      }
      cells.push(cur.trim());
      return cells;
    }

    const MD_TABLE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/;

    function isMdTableStart(lines, idx) {
      if (idx + 1 >= lines.length) return false;
      const head = lines[idx].trim();
      const sep = lines[idx + 1].trim();
      return head.includes('|') && sep.includes('-') && sep.includes('|') && MD_TABLE_SEP_RE.test(sep);
    }

    function parseMdTableAlignments(sepLine) {
      return splitMdTableRow(sepLine).map((cell) => {
        const c = cell.trim();
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        return 'left';
      });
    }

    /**
     * Deterministic circular + hub layout for Life Graph SVG mini-graph.
     * Separates distinct entity nodes from relation edges so edge objects are
     * NEVER attached as `node.raw` and edge labels never collide in the center.
     */
    function buildLifeGraphLayout(items = [], width = 560, height = 250) {
      const w = Math.max(240, Number(width) || 560);
      const hgt = Math.max(160, Number(height) || 250);
      const nodesMap = new Map();
      const edges = [];

      const ensureEntityNode = (entityId, labelHint, meta = {}) => {
        if (nodesMap.has(entityId)) return;
        const cleanLabel = String(labelHint || entityId.replace(/^ent_/, '')).slice(0, 22);
        nodesMap.set(entityId, {
          id: entityId,
          label: cleanLabel,
          kind: 'entity',
          domainSlice: meta.domainSlice || 'entity',
          trustTier: meta.trustTier || 'T1_VERIFIED_LOCAL',
          compartment: meta.compartment || 'INTERNAL',
          summary: '',
          tainted: Boolean(meta.tainted),
          raw: {
            id: entityId,
            kind: 'entity',
            canonicalName: String(labelHint || entityId.replace(/^ent_/, '')),
            trustTier: meta.trustTier || 'T1_VERIFIED_LOCAL',
            compartment: meta.compartment || 'INTERNAL',
            summary: '',
            tainted: Boolean(meta.tainted),
          },
        });
      };

      // Pass 1: register explicit entities first so their real metadata wins
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.fromEntityId && item.toEntityId) continue;
        const id = item.id || item.canonicalName || `node_${nodesMap.size + 1}`;
        const summary = item.summary || item.summaryText || '';
        const label = String(item.canonicalName || item.title || summary || id).slice(0, 22);
        nodesMap.set(id, {
          id,
          label,
          kind: 'entity',
          domainSlice: item.kind || item.domainSlice || 'observation',
          trustTier: item.trustTier || 'T1_VERIFIED_LOCAL',
          compartment: item.compartment || 'INTERNAL',
          summary,
          tainted: Boolean(item.tainted),
          raw: { ...item, kind: 'entity' },
        });
      }

      // Pass 2: register edges and synthesize clean placeholder entity nodes only when absent
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (!item.fromEntityId || !item.toEntityId) continue;
        const edgeId = item.id || `${item.fromEntityId}->${item.toEntityId}:${item.relation || 'related_to'}`;
        edges.push({
          id: edgeId,
          edgeId,
          from: item.fromEntityId,
          to: item.toEntityId,
          fromEntityId: item.fromEntityId,
          toEntityId: item.toEntityId,
          relation: item.relation || 'related_to',
          trustTier: item.trustTier || 'T1_VERIFIED_LOCAL',
          compartment: item.compartment || 'INTERNAL',
          tainted: Boolean(item.tainted),
          raw: item,
        });
        ensureEntityNode(item.fromEntityId, item.fromLabel, {
          domainSlice: item.domainSlice,
          trustTier: item.trustTier,
          compartment: item.compartment,
          tainted: item.tainted,
        });
        ensureEntityNode(item.toEntityId, item.toLabel, {
          domainSlice: item.domainSlice,
          trustTier: item.trustTier,
          compartment: item.compartment,
          tainted: item.tainted,
        });
      }

      const nodes = [...nodesMap.values()].slice(0, 18);
      const cx = w / 2;
      const cy = hgt / 2;
      const rx = Math.max(48, w / 2 - 74);
      const ry = Math.max(40, hgt / 2 - 44);

      const positioned = nodes.map((node, i) => {
        if (nodes.length === 1) {
          return { ...node, x: cx, y: cy };
        }
        const angle = (i / nodes.length) * Math.PI * 2 - Math.PI / 2;
        return {
          ...node,
          x: Math.round(cx + Math.cos(angle) * rx),
          y: Math.round(cy + Math.sin(angle) * ry),
        };
      });

      const byId = new Map(positioned.map(n => [n.id, n]));
      const pairCounts = new Map();
      const resolvedEdges = edges
        .filter(e => byId.has(e.from) && byId.has(e.to))
        .map((e) => {
          const p1 = byId.get(e.from);
          const p2 = byId.get(e.to);
          const pairKey = [e.from, e.to].sort().join('|');
          const idx = pairCounts.get(pairKey) || 0;
          pairCounts.set(pairKey, idx + 1);
          const dx = p2.x - p1.x;
          const dy = p2.y - p1.y;
          const len = Math.max(1, Math.hypot(dx, dy));
          const nx = -dy / len;
          const ny = dx / len;
          const sideOffset = (idx % 2 === 0 ? 1 : -1) * (14 + Math.floor(idx / 2) * 14);
          return {
            ...e,
            x1: p1.x,
            y1: p1.y,
            x2: p2.x,
            y2: p2.y,
            mx: Math.round((p1.x + p2.x) / 2 + nx * sideOffset),
            my: Math.round((p1.y + p2.y) / 2 + ny * sideOffset),
          };
        });

      return { width: w, height: hgt, nodes: positioned, edges: resolvedEdges };
    }

    // -------------------------------------------------------------------------
    // Reply Quote Helpers (UTF-16 Safe, Exact Substring Guarantee, O(N))
    // -------------------------------------------------------------------------

    const REPLY_QUOTE_MAX_UNITS = 500;

    function sliceUtf16Safe(text, maxUnits = REPLY_QUOTE_MAX_UNITS) {
      const str = String(text ?? '');
      const rawLimit = maxUnits === undefined || maxUnits === null ? REPLY_QUOTE_MAX_UNITS : Number(maxUnits);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : (rawLimit === Infinity ? str.length : (rawLimit === -Infinity ? 0 : REPLY_QUOTE_MAX_UNITS));
      if (limit === 0) return '';
      if (str.length <= limit) return str;
      const out = str.slice(0, limit);
      if (out.length > 0) {
        const last = out.charCodeAt(out.length - 1);
        const next = str.charCodeAt(out.length);
        if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
          return out.slice(0, -1);
        }
      }
      return out;
    }

    function buildFullMessageReplyQuote(originalText, maxUnits = REPLY_QUOTE_MAX_UNITS) {
      const str = String(originalText ?? '');
      if (str.trim().length === 0) return '';
      return sliceUtf16Safe(str, maxUnits);
    }

    function isMarkdownGapWhitespace(ch) {
      return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\u00A0' || ch === '\f' || ch === '\v';
    }

    function isMarkdownGapSymbol(ch) {
      return ch === '*' || ch === '_' || ch === '~' || ch === '`' || ch === '#'
        || ch === '>' || ch === '-' || ch === '•' || ch === '|' || ch === '[' || ch === ']';
    }

    function isAllowedMarkdownGap(gap) {
      if (gap.length > 240) return false;
      let i = 0;
      const len = gap.length;
      while (i < len) {
        // Inline markdown link target: ](https://...) or ](relative) without whitespace/newlines
        if (gap[i] === ']' && i + 1 < len && gap[i + 1] === '(') {
          let j = i + 2;
          let depth = 1;
          let validUrl = true;
          while (j < len && depth > 0) {
            const c = gap[j];
            if (isMarkdownGapWhitespace(c)) {
              validUrl = false;
              break;
            }
            if (c === '(') depth += 1;
            else if (c === ')') depth -= 1;
            j += 1;
          }
          if (validUrl && depth === 0 && j > i + 3) {
            i = j;
            continue;
          }
        }
        // Task checkbox: [x], [X], [ ]
        if (gap[i] === '[' && i + 2 < len && (gap[i + 1] === ' ' || gap[i + 1] === 'x' || gap[i + 1] === 'X') && gap[i + 2] === ']') {
          i += 3;
          continue;
        }
        const ch = gap[i];
        if (isMarkdownGapWhitespace(ch) || isMarkdownGapSymbol(ch)) {
          i += 1;
          continue;
        }
        // Table alignment colon in separator row (adjacent to '-')
        if (ch === ':' && ((i > 0 && gap[i - 1] === '-') || (i + 1 < len && gap[i + 1] === '-'))) {
          i += 1;
          continue;
        }
        // Ordered list prefix: \d+[.)] at line start or after separator whitespace/blockquote
        if (ch >= '0' && ch <= '9' && (i === 0 || isMarkdownGapWhitespace(gap[i - 1]) || gap[i - 1] === '>')) {
          let j = i;
          while (j < len && gap[j] >= '0' && gap[j] <= '9') j += 1;
          if (j < len && (gap[j] === '.' || gap[j] === ')') && (j + 1 === len || isMarkdownGapWhitespace(gap[j + 1]))) {
            i = j + 1;
            continue;
          }
        }
        return false;
      }
      return true;
    }

    function findTokenSpanInOriginal(original, tokens) {
      if (!tokens || tokens.length === 0 || tokens.length > 200) return null;
      const first = tokens[0];
      let best = null;
      let searchFrom = 0;
      let attempts = 0;
      while (attempts < 50) {
        const start = original.indexOf(first, searchFrom);
        if (start < 0) break;
        attempts += 1;
        searchFrom = start + 1;
        let cursor = start + first.length;
        let ok = true;
        for (let ti = 1; ti < tokens.length; ti += 1) {
          const tok = tokens[ti];
          const nextPos = original.indexOf(tok, cursor);
          if (nextPos < 0) {
            ok = false;
            break;
          }
          const gap = original.slice(cursor, nextPos);
          if (!isAllowedMarkdownGap(gap)) {
            ok = false;
            break;
          }
          cursor = nextPos + tok.length;
        }
        if (ok) {
          const spanLen = cursor - start;
          if (!best || spanLen < best.len) {
            best = { start, end: cursor, len: spanLen };
          }
        }
      }
      return best;
    }

    function buildMarkdownProjection(original) {
      const len = original.length;
      const skip = new Uint8Array(len);

      // Single O(N) pass: mark inline link syntax `[` and `](url)` for safe link targets
      let pendingOpen = -1;
      for (let i = 0; i < len; i += 1) {
        const ch = original[i];
        if (ch === '\n' || ch === '\r') {
          pendingOpen = -1;
          continue;
        }
        if (ch === '\\' && i + 1 < len) {
          i += 1;
          continue;
        }
        if (ch === '[') {
          pendingOpen = i;
          continue;
        }
        if (ch === ']' && pendingOpen >= 0 && i + 1 < len && original[i + 1] === '(') {
          let j = i + 2;
          let depth = 1;
          let valid = true;
          while (j < len && depth > 0 && j - i <= 2048) {
            const c = original[j];
            if (c === '\n' || c === '\r' || c === ' ' || c === '\t') {
              valid = false;
              break;
            }
            if (c === '(') depth += 1;
            else if (c === ')') depth -= 1;
            j += 1;
          }
          if (valid && depth === 0 && j > i + 3) {
            const url = original.slice(i + 2, j - 1);
            if (!/^\s*javascript:/i.test(url)) {
              skip[pendingOpen] = 1;
              for (let k = i; k < j; k += 1) skip[k] = 1;
              i = j - 1;
            }
          }
          pendingOpen = -1;
        }
      }

      const chars = [];
      const map = [];
      let inFence = false;
      let lineStart = 0;

      const isWordChar = (c) => Boolean(c) && /[\p{L}\p{N}]/u.test(c);

      while (lineStart < len) {
        let lineEnd = original.indexOf('\n', lineStart);
        const hasNewline = lineEnd >= 0;
        if (!hasNewline) lineEnd = len;
        const contentEnd = lineEnd > lineStart && original[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
        const line = original.slice(lineStart, contentEnd);
        const trimmedLine = line.trim();

        // Fenced code block delimiter lines
        if (/^(?:```|~~~)/.test(trimmedLine)) {
          inFence = !inFence;
          if (hasNewline) {
            chars.push('\n');
            map.push(lineEnd);
          }
          lineStart = hasNewline ? lineEnd + 1 : len;
          continue;
        }

        if (inFence) {
          for (let i = lineStart; i < contentEnd; i += 1) {
            chars.push(original[i]);
            map.push(i);
          }
          if (hasNewline) {
            chars.push('\n');
            map.push(lineEnd);
          }
          lineStart = hasNewline ? lineEnd + 1 : len;
          continue;
        }

        // Skip markdown table separator rows and horizontal rules
        if (trimmedLine && (MD_TABLE_SEP_RE.test(trimmedLine) && trimmedLine.includes('|') || /^(?:[-*_]\s*){3,}$/.test(trimmedLine))) {
          if (hasNewline) {
            chars.push('\n');
            map.push(lineEnd);
          }
          lineStart = hasNewline ? lineEnd + 1 : len;
          continue;
        }

        // Advance past leading block markers (heading, blockquote, list, task checkbox)
        let cursor = lineStart;
        while (cursor < contentEnd && (original[cursor] === ' ' || original[cursor] === '\t')) {
          chars.push(original[cursor]);
          map.push(cursor);
          cursor += 1;
        }
        // Repeated blockquote prefixes
        while (cursor < contentEnd && original[cursor] === '>') {
          cursor += 1;
          if (cursor < contentEnd && (original[cursor] === ' ' || original[cursor] === '\t')) cursor += 1;
        }
        // Heading prefix #{1,6}\s+
        if (cursor < contentEnd && original[cursor] === '#') {
          let hEnd = cursor;
          while (hEnd < contentEnd && hEnd - cursor < 6 && original[hEnd] === '#') hEnd += 1;
          if (hEnd < contentEnd && (original[hEnd] === ' ' || original[hEnd] === '\t')) {
            while (hEnd < contentEnd && (original[hEnd] === ' ' || original[hEnd] === '\t')) hEnd += 1;
            cursor = hEnd;
          }
        } else {
          // Unordered list prefix + optional task checkbox
          const c0 = cursor < contentEnd ? original[cursor] : '';
          if ((c0 === '-' || c0 === '*' || c0 === '+' || c0 === '•')
            && cursor + 1 < contentEnd
            && (original[cursor + 1] === ' ' || original[cursor + 1] === '\t')) {
            let lEnd = cursor + 1;
            while (lEnd < contentEnd && (original[lEnd] === ' ' || original[lEnd] === '\t')) lEnd += 1;
            if (lEnd + 2 < contentEnd
              && original[lEnd] === '['
              && (original[lEnd + 1] === ' ' || original[lEnd + 1] === 'x' || original[lEnd + 1] === 'X')
              && original[lEnd + 2] === ']') {
              lEnd += 3;
              while (lEnd < contentEnd && (original[lEnd] === ' ' || original[lEnd] === '\t')) lEnd += 1;
            }
            cursor = lEnd;
          } else if (c0 >= '0' && c0 <= '9') {
            // Ordered list prefix \d+[.)]\s+
            let dEnd = cursor;
            while (dEnd < contentEnd && original[dEnd] >= '0' && original[dEnd] <= '9') dEnd += 1;
            if (dEnd < contentEnd && (original[dEnd] === '.' || original[dEnd] === ')')
              && dEnd + 1 < contentEnd && (original[dEnd + 1] === ' ' || original[dEnd + 1] === '\t')) {
              dEnd += 1;
              while (dEnd < contentEnd && (original[dEnd] === ' ' || original[dEnd] === '\t')) dEnd += 1;
              cursor = dEnd;
            }
          }
        }

        // Inline scan across the rest of the line
        for (let i = cursor; i < contentEnd; i += 1) {
          if (skip[i]) continue;
          const ch = original[i];
          const next = i + 1 < contentEnd ? original[i + 1] : '';
          // Backslash escape for markdown punctuation
          if (ch === '\\' && next && '\\*_~`[]()#+-!.>|'.includes(next)) {
            i += 1;
            chars.push(original[i]);
            map.push(i);
            continue;
          }
          // Paired two-char formatting markers: **, __, ~~
          if ((ch === '*' && next === '*') || (ch === '_' && next === '_') || (ch === '~' && next === '~')) {
            if (!skip[i + 1]) {
              i += 1;
              continue;
            }
          }
          // Inline code backtick
          if (ch === '`') continue;
          // Single * italic delimiter (keep spaced multiplication like `2 * 3`)
          if (ch === '*') {
            const prev = i > lineStart ? original[i - 1] : '';
            if (isMarkdownGapWhitespace(prev) && isMarkdownGapWhitespace(next)) {
              chars.push(ch);
              map.push(i);
            }
            continue;
          }
          // Single _ italic delimiter (keep intra-word underscores like `my_var`)
          if (ch === '_') {
            const prev = i > lineStart ? original[i - 1] : '';
            if (isWordChar(prev) && isWordChar(next)) {
              chars.push(ch);
              map.push(i);
            }
            continue;
          }
          // Table pipe separator projects as a space
          if (ch === '|') {
            chars.push(' ');
            map.push(i);
            continue;
          }
          chars.push(ch);
          map.push(i);
        }

        if (hasNewline) {
          chars.push('\n');
          map.push(lineEnd);
        }
        lineStart = hasNewline ? lineEnd + 1 : len;
      }

      return { text: chars.join(''), map };
    }

    function findShortestProjectedMatch(haystack, needle, map) {
      if (!haystack || !needle) return null;
      let best = null;
      let searchFrom = 0;
      let attempts = 0;
      while (attempts < 50) {
        const idx = haystack.indexOf(needle, searchFrom);
        if (idx < 0) break;
        attempts += 1;
        searchFrom = idx + 1;
        const origStart = map[idx];
        const origEnd = map[idx + needle.length - 1] + 1;
        const spanLen = origEnd - origStart;
        if (origStart >= 0 && origEnd > origStart && (!best || spanLen < best.len)) {
          best = { start: origStart, end: origEnd, len: spanLen };
        }
      }
      return best;
    }

    function extractExactSelectionReplyQuote(originalText, selectedText, maxUnits = REPLY_QUOTE_MAX_UNITS) {
      const original = String(originalText ?? '');
      const selected = String(selectedText ?? '');
      if (!original || !selected.trim()) return null;

      const finalize = (candidate) => {
        if (typeof candidate !== 'string' || !candidate) return null;
        const exact = sliceUtf16Safe(candidate, maxUnits);
        if (!exact.trim() || !original.includes(exact)) return null;
        return exact;
      };

      const selNorm = selected.replace(/\r\n?/g, '\n');

      // Strategy (a): direct normalized selection match
      if (original.includes(selNorm)) {
        const exact = finalize(selNorm);
        if (exact) return exact;
      }

      // Strategy (b): trimmed selection match
      const selTrim = selNorm.trim();
      if (!selTrim) return null;
      if (original.includes(selTrim)) {
        const exact = finalize(selTrim);
        if (exact) return exact;
      }

      // Strategy (c1): O(N) non-backtracking token-anchored span scanner
      const tokens = selTrim.match(/\S+/g);
      const tokenSpan = findTokenSpanInOriginal(original, tokens);
      if (tokenSpan) {
        const exact = finalize(original.slice(tokenSpan.start, tokenSpan.end));
        if (exact) return exact;
      }

      // Strategy (c2): O(N) stripped-markdown projection with original index map
      const { text: proj, map } = buildMarkdownProjection(original);
      const directProjSpan = findShortestProjectedMatch(proj, selTrim, map);
      if (directProjSpan) {
        const exact = finalize(original.slice(directProjSpan.start, directProjSpan.end));
        if (exact) return exact;
      }

      // Whitespace-collapsed projection fallback (handles blank lines, table copy tabs, etc.)
      const normChars = [];
      const normMap = [];
      let prevWasWs = true;
      for (let i = 0; i < proj.length; i += 1) {
        if (isMarkdownGapWhitespace(proj[i])) {
          if (!prevWasWs) {
            normChars.push(' ');
            normMap.push(map[i]);
            prevWasWs = true;
          }
        } else {
          normChars.push(proj[i]);
          normMap.push(map[i]);
          prevWasWs = false;
        }
      }
      if (normChars.length > 0 && normChars[normChars.length - 1] === ' ') {
        normChars.pop();
        normMap.pop();
      }
      const normProj = normChars.join('');
      const normSel = selTrim.replace(/\s+/g, ' ');
      const wsProjSpan = findShortestProjectedMatch(normProj, normSel, normMap);
      if (wsProjSpan) {
        const exact = finalize(original.slice(wsProjSpan.start, wsProjSpan.end));
        if (exact) return exact;
      }

      return null;
    }

    function normalizeReplyToPayload(replyTo, maxUnits = REPLY_QUOTE_MAX_UNITS) {
      if (!replyTo || typeof replyTo !== 'object') return null;
      const messageId = String(replyTo.messageId ?? '').trim();
      if (!messageId) return null;
      const quote = sliceUtf16Safe(String(replyTo.quote ?? ''), maxUnits);
      if (quote.trim().length === 0) return null;
      return { messageId, quote };
    }

    function normalizeStoredReplyTo(msg) {
      const rt = msg?.metadata?.replyTo ?? msg?.replyTo ?? null;
      if (!rt || typeof rt !== 'object') return null;
      const messageId = String(rt.messageId ?? '').trim();
      if (!messageId) return null;
      const quote = sliceUtf16Safe(String(rt.quote ?? ''), REPLY_QUOTE_MAX_UNITS);
      if (quote.trim().length === 0) return null;
      const role = String(rt.role ?? '').trim() || 'assistant';
      return { messageId, quote, role };
    }
