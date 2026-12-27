    // -------------------------------------------------------------------------
    // Laconic Chat Canvas, Right-Panel Bot Profile, Call Summary & NewBotModal
    // -------------------------------------------------------------------------

    function DeliveryReactionBar({ envelope, store, t }) {
      const reactions = [
        { id: 'acted', label: t('actions.acted') },
        { id: 'snooze', label: t('actions.snooze') },
        { id: 'dismiss', label: t('actions.dismiss') },
        { id: 'never', label: t('actions.never') },
      ];
      const current = envelope.userReaction;
      return h('div', { className: 'dots-reaction-bar' },
        ...reactions.map((r) => {
          const isSelected = current === r.id || (REACTION_FALLBACK_MAP[r.id] && current === REACTION_FALLBACK_MAP[r.id]);
          return h('button', {
            key: r.id,
            type: 'button',
            className: `dots-react-pill${isSelected ? ' is-selected' : ''}`,
            onClick: () => void store.respondDelivery(envelope.id, r.id).catch(err => store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error')),
          }, r.label);
        }),
        current ? h('span', { className: 'dots-hint', style: { marginLeft: 'auto' } }, tpl(t('chat.reacted'), { reaction: current })) : null,
      );
    }

    function modelOptionsFor(snap) {
      return Array.isArray(snap.routing?.routes) ? snap.routing.routes : DEFAULT_MODEL_OPTIONS;
    }

    function InlineModelSwitcher({ bot, manifest, routeOptions, store, t, onClose }) {
      const routing = manifest?.modelRouting ?? {};
      const billingPolicy = routing.billingPolicy ?? bot.billingPolicy ?? 'subscription_first';
      const tier = routing.tier ?? 'auto';
      const [phrase, setPhrase] = useState('');
      const [query, setQuery] = useState('');
      const [busy, setBusy] = useState(false);

      const switching = useRef(false);
      const popover = useRef(null);
      const focusPin = useRef('');
      const applyAction = async (body, keepOpen = false) => {
        if (switching.current) return;
        switching.current = true;
        setBusy(true);
        try {
          await store.switchRouting({ botId: bot.id, ...body });
          if (!keepOpen) onClose?.();
          else focusPin.current = body.target.provider + '/' + body.target.model;
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error');
        } finally {
          switching.current = false;
          setBusy(false);
        }
      };

      const currentRoute = routing.pinnedRoute ? routing.pinnedRoute.provider + '/' + routing.pinnedRoute.model : '';
      const usePinEffect = React.useLayoutEffect ?? useEffect;
      usePinEffect(() => {
        if (busy || !currentRoute || focusPin.current !== currentRoute || !popover.current) return;
        focusPin.current = '';
        // A catalog can be much taller than the panel. Bring the newly
        // available effort choice into view without scrolling the conversation.
        popover.current.scrollTop = 0;
        popover.current.querySelector('.dots-effort-field select')?.focus({ preventScroll: true });
      }, [busy, currentRoute]);

      const models = routeOptions.filter(o => [o.label, o.model, o.provider].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
      const tiers = dotsText(t, ['Auto', 'Quick', 'General', 'Deep', 'Planning'],
        ['Авто', 'Быстро', 'Обычно', 'Глубоко', 'План']);
      const groupedModels = [
        { label: t('switcher.groupSub'), items: models.filter(o => o.billing === 'SUB') },
        { label: t('switcher.groupLocal'), items: models.filter(o => o.billing === 'LOCAL') },
        { label: t('switcher.groupCash'), items: models.filter(o => o.billing === 'CASH') },
      ].filter(g => g.items.length > 0);

      return h('div', { ref: popover, className: 'dots-popover dots-switcher', role: 'dialog', 'aria-label': t('switcher.title') },
        h('div', { className: 'dots-card-head' },
          h('div', null,
            h('div', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'cpu', size: 14 }), t('switcher.title')),
            !currentRoute ? h('div', { className: 'dots-hint' }, t('switcher.sub')) : null),
          h('button', { type: 'button', className: 'dots-bare-icon', onClick: onClose, 'aria-label': t('actions.close') }, h(SmallIcon, { kind: 'close', size: 14 }))),
        dotsEffortField({ t, pin: routing.pinnedRoute, routes: routeOptions, busy,
          onPin: target => applyAction({ action: 'pin', target }) }),
        routeOptions.length > 6
          ? h('input', { type: 'search', className: 'dots-input', value: query,
              'aria-label': dotsText(t, 'Find a model', 'Найти модель'), placeholder: dotsText(t, 'Find a model', 'Найти модель'), onChange: e => setQuery(e.target.value) })
          : null,
        h('button', {
          type: 'button', className: 'dots-auto-model', 'aria-pressed': !currentRoute, disabled: busy || !currentRoute,
          onClick: () => void applyAction({ action: 'set_policy', policy: billingPolicy }),
        }, t('config.autoRoute'), !currentRoute ? h(SmallIcon, { kind: 'check' }) : null),
        !models.length ? h('span', { className: 'dots-hint' }, query
          ? dotsText(t, 'No matching models', 'Модели не найдены')
          : dotsText(t, 'No models available', 'Нет доступных моделей')) : null,
        h('div', { className: 'dots-model-groups' },
            ...groupedModels.map(group => h('div', { key: group.label, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { className: 'dots-hint', style: { fontSize: 10.5, fontWeight: 600, padding: '2px 4px' } }, group.label),
              ...group.items.map((opt) => {
                const full = `${opt.provider}/${opt.model}`;
                const isSel = currentRoute === full;
                const label = opt.label || opt.model;
                const named = label === opt.model + ' (' + opt.provider + ')';
                const providerName = {
                  'qwen-token-plan-individual': 'Qwen', 'deepseek-official': 'DeepSeek', 'zai': 'Z.ai',
                }[opt.provider];
                const title = named && typeof providerName === 'string' ? opt.model + ' · ' + providerName : label;
                return h('button', {
                  key: full,
                  type: 'button',
                  className: `dots-engine-opt${isSel ? ' is-selected' : ''}`,
                  disabled: busy, 'aria-pressed': isSel, title: label, 'aria-label': label + ' · ' + dotsBillingLabel(t, opt.billing),
                  onClick: () => {
                    if (isSel) return onClose?.();
                    void applyAction({ action: 'pin', target: { provider: opt.provider, model: opt.model } }, dotsEfforts(opt).length > 0);
                  },
                },
                  h('span', null, title),
                  h(Badge, { tone: opt.billing === 'CASH' ? 'warn' : (opt.billing === 'LOCAL' ? 'accent' : 'success') }, dotsBillingLabel(t, opt.billing)));
              })))),
        h('details', { className: 'dots-model-advanced' },
          h('summary', null, dotsText(t, 'Billing and model selection', 'Оплата и подбор модели')),
          h('div', { className: 'dots-details-body' },
            h('span', { className: 'dots-hint' }, dotsText(t,
              'A new billing rule or task type returns the model to automatic selection.',
              'Смена способа оплаты или типа задачи вернёт автоматический выбор модели.')),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('config.billingPolicy')),
              h(Segmented, {
                value: billingPolicy,
                options: dotsBillingOptions(t),
                onChange: (next) => {
                  if (busy) return;
                  void applyAction({ action: 'set_policy', policy: next });
                },
              })),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('config.capabilityTier')),
              h(Segmented, {
                value: tier,
                options: CAPABILITY_TIERS.map((ct, i) => ({ value: ct, label: tiers[i] })),
                onChange: (next) => {
                  if (busy) return;
                  void applyAction({ action: 'set_tier', tier: next });
                },
              })),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('input', {
                type: 'text',
                className: 'dots-input',
                placeholder: t('config.quickSwitch'),
                value: phrase,
                onChange: e => setPhrase(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && phrase.trim()) void applyAction({ action: 'parse_intent', phrase }); },
              }),
              h('button', {
                type: 'button',
                className: 'dots-btn dots-btn-primary dots-btn-sm',
                disabled: busy || !phrase.trim(),
                onClick: () => void applyAction({ action: 'parse_intent', phrase }),
              }, t('config.applySwitch'))))),
      );
    }

    function dayBucketLabel(iso, t, zone, now = Date.now(), today = dotsCivilMinute(now, zone).slice(0, 10)) {
      const key = dotsCivilMinute(iso, zone).slice(0, 10);
      if (!key) return t('panel.activityEarlier');
      if (key === today) return t('panel.activityToday');
      // Subtract a calendar day. Subtracting 24h from the current instant
      // can land on the wrong date during a daylight-saving transition.
      if (Date.parse(today) - Date.parse(key) === 86_400_000) return t('panel.activityYesterday');
      return dotsCalendar(zone, detectLocaleLang(t)).shortDay.format(new Date(iso));
    }

    function TypingIndicatorBubble({ botName, activity, t }) {
      const [elapsed, setElapsed] = useState(0);
      const startedAt = activity?.startedAtMs || null;
      useEffect(() => {
        if (!startedAt) { setElapsed(0); return; }
        const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
        tick();
        const id = setInterval(tick, 1000);
        return () => clearInterval(id);
      }, [startedAt]);

      const routeShort = activity?.route ? String(activity.route).split('/').pop() : '';
      const statusText = dotsProgressLabel(activity, botName, t);
      const effort = activity?.effort;
      const routeInfo = [routeShort, effort].filter(Boolean).join(' · ');
      const duration = elapsed >= 60 ? formatDurationSec(elapsed) : elapsed + dotsText(t, 's', ' с');

      return h('div', { className: 'dots-msg-row is-left' },
        h('div', { className: 'dots-typing-bubble' },
          h('span', { className: 'dots-typing-dots', 'aria-hidden': 'true' },
            h('i', null), h('i', null), h('i', null)),
          h('span', { className: 'dots-typing-label', role: 'status', title: statusText }, statusText),
          routeInfo ? h('span', { className: 'dots-typing-meta dots-typing-model', title: routeInfo }, routeInfo) : null,
          elapsed >= 2
            ? h('span', { className: 'dots-typing-meta' }, duration) : null));
    }

    // -------------------------------------------------------------------------
    // Reply-to-Message Helpers & Compact Primitives
    // -------------------------------------------------------------------------

    function resolveMessageSelection(selection, streamEl, messagesById) {
      if (!selection || selection.isCollapsed || !streamEl || typeof selection.getRangeAt !== 'function' || !selection.rangeCount) {
        return null;
      }
      const rawSelected = String(selection.toString?.() ?? '');
      if (!rawSelected.trim()) return null;

      let range = null;
      try {
        range = selection.getRangeAt(0);
      } catch {
        return null;
      }
      if (!range) return null;

      const isForbiddenNode = (el) => {
        const tag = String(el?.tagName || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA') return true;
        if (el?.classList?.contains?.('dots-msg-reply-quote')) return true;
        if (typeof el?.className === 'string' && el.className.split(/\s+/).includes('dots-msg-reply-quote')) return true;
        return false;
      };

      const findAncestor = (node, predicate) => {
        let cur = node && node.nodeType === 3 ? (node.parentElement || node.parentNode || null) : node;
        while (cur && cur !== streamEl) {
          if (predicate(cur)) return cur;
          cur = cur.parentElement || cur.parentNode || null;
        }
        return null;
      };

      const findBodyEl = (node) => {
        if (!node) return null;
        const start = node.nodeType === 3 ? (node.parentElement || node.parentNode || null) : node;
        if (!start) return null;
        if (findAncestor(start, isForbiddenNode)) return null;
        if (typeof start.closest === 'function' && start.closest('.dots-msg-reply-quote, button, input, textarea')) {
          return null;
        }
        const viaClosest = typeof start.closest === 'function'
          ? start.closest('[data-reply-text-body="true"]')
          : null;
        const body = viaClosest || findAncestor(start, el => el?.getAttribute?.('data-reply-text-body') === 'true');
        if (!body) return null;
        if (typeof streamEl.contains === 'function') {
          if (!streamEl.contains(body)) return null;
        } else {
          let cur = body;
          while (cur && cur !== streamEl) {
            cur = cur.parentElement || cur.parentNode || null;
          }
          if (cur !== streamEl) return null;
        }
        return body;
      };

      const startBody = findBodyEl(range.startContainer ?? selection.anchorNode);
      const endBody = findBodyEl(range.endContainer ?? selection.focusNode);
      if (!startBody || !endBody || startBody !== endBody) return null;

      const msgRow = (typeof startBody.closest === 'function' ? startBody.closest('[data-message-id]') : null)
        || findAncestor(startBody, el => Boolean(el?.getAttribute?.('data-message-id')));
      const messageId = msgRow?.getAttribute?.('data-message-id') || '';
      if (!messageId) return null;

      const msg = typeof messagesById?.get === 'function'
        ? messagesById.get(messageId)
        : (messagesById && Object.prototype.hasOwnProperty.call(messagesById, messageId) ? messagesById[messageId] : null);
      if (!msg || msg.optimistic || !msg.id || ['selection', 'profile_note'].includes(msg.metadata?.source) ||
          (msg.role !== 'user' && msg.role !== 'assistant') || !String(msg.text ?? '').trim()) {
        return null;
      }

      const quote = extractExactSelectionReplyQuote(msg.text, rawSelected, REPLY_QUOTE_MAX_UNITS);
      if (!quote) return null;

      const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
      return { messageId: msg.id, role: msg.role, quote, rect };
    }

    // Keep the exact source span on the wire, but do not expose unmatched
    // bold markers or Markdown link destinations inside the compact quote.
    function replyExcerpt(reply) {
      const text = String(reply?.quote ?? '');
      if (reply?.role !== 'assistant' || !/\*\*|\]\(|~~/.test(text)) return text;
      return buildMarkdownProjection(text).text.trim() || text;
    }

    function MessageReplyQuote({ replyTo, botName, t, onJump }) {
      if (!replyTo?.messageId) return null;
      const authorLabel = replyTo.role === 'user' ? t('chat.userLabel') : botName;
      const accessibleLabel = `${t('reply.jumpToMessage')}: ${authorLabel} — ${replyExcerpt(replyTo)}`;
      return h('button', {
        type: 'button',
        className: 'dots-msg-reply-quote',
        'aria-label': accessibleLabel,
        title: t('reply.jumpToMessage'),
        onClick: () => onJump?.(replyTo.messageId),
      },
        h('span', { className: 'dots-msg-reply-quote-author' }, authorLabel),
        h('span', { className: 'dots-msg-reply-quote-text' }, replyExcerpt(replyTo)));
    }

    function ComposerReplyPreview({ replyTo, botName, t, onCancel }) {
      if (!replyTo?.messageId) return null;
      const authorLabel = replyTo.role === 'user' ? t('reply.toYou') : tpl(t('reply.toBot'), { name: botName });
      return h('div', {
        className: 'dots-reply-preview',
        role: 'region',
        'aria-label': t('reply.previewLabel'),
      },
        h(SmallIcon, { kind: 'reply', size: 14 }),
        h('div', { className: 'dots-reply-preview-body' },
          h('div', { className: 'dots-reply-preview-head' },
            h('span', { className: 'dots-reply-preview-author' }, authorLabel),
            replyTo.isSelection
              ? h('span', { className: 'dots-reply-preview-tag' }, t('reply.selectedQuote'))
              : null),
          h('div', { className: 'dots-reply-preview-text' }, replyExcerpt(replyTo))),
        h('button', {
          type: 'button',
          className: 'dots-icon-btn dots-icon-btn-xs dots-reply-preview-close',
          title: t('reply.cancel'),
          'aria-label': t('reply.cancel'),
          onClick: onCancel,
        }, h(SmallIcon, { kind: 'close', size: 13 })));
    }

    function isPinnableChatMessage(msg) {
      if (!msg || msg.optimistic || !msg.id) return false;
      if (msg.role !== 'user' && msg.role !== 'assistant') return false;
      if (msg.metadata?.factory || ['selection', 'profile_note'].includes(msg.metadata?.source)) return false;
      const hasText = String(msg.text ?? '').trim().length > 0;
      const hasAttachments = Array.isArray(msg.attachments) && msg.attachments.length > 0;
      return hasText || hasAttachments;
    }

    function formatPinnedMessageExcerpt(msg, t) {
      const rawText = String(msg?.text ?? '').trim();
      if (rawText) {
        let cleaned = rawText;
        if (msg?.role === 'assistant') {
          const segs = extractDshVisualBlocks(rawText);
          const parts = [];
          for (const seg of segs) {
            if (seg.kind === 'visual') {
              if (seg.spec?.title) parts.push(String(seg.spec.title));
            } else if (seg.text) {
              parts.push(buildMarkdownProjection(seg.text).text);
            }
          }
          cleaned = parts.join(' ').trim() || buildMarkdownProjection(rawText).text.trim() || rawText;
        }
        const singleLine = cleaned.replace(/\s+/g, ' ').trim();
        if (singleLine) {
          return singleLine.length > 140 ? `${sliceUtf16Safe(singleLine, 140)}…` : singleLine;
        }
      }
      const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
      if (atts.length > 0) {
        const firstName = String(atts[0]?.name ?? '').trim();
        if (atts.length === 1 && firstName) return firstName;
        return tpl(t('pin.attachmentFallback'), { count: atts.length });
      }
      return t('pin.emptyMessageFallback');
    }

    function PinnedMessageStrip({ pinnedMessageId, pinnedMessage, historyLoaded, botName, t, onJump, onClear }) {
      if (!pinnedMessageId) return null;
      const isReady = isPinnableChatMessage(pinnedMessage);
      const status = isReady ? 'ready' : (historyLoaded ? 'stale' : 'loading');

      if (status === 'ready') {
        const authorLabel = pinnedMessage.role === 'user' ? t('chat.userLabel') : botName;
        const previewText = formatPinnedMessageExcerpt(pinnedMessage, t);
        const jumpAria = `${t('pin.jumpToMessage')}: ${authorLabel} — ${previewText}`;
        return h('div', {
          className: 'dots-pinned-strip',
          role: 'region',
          'aria-label': t('pin.regionLabel'),
          'data-pinned-message-id': pinnedMessageId,
          'data-pinned-state': 'ready',
        },
          h('div', { className: 'dots-pinned-strip-inner' },
            h('button', {
              type: 'button',
              className: 'dots-pinned-jump',
              'aria-label': jumpAria,
              title: t('pin.jumpToMessage'),
              onClick: () => onJump?.(pinnedMessage.id),
            },
              h('span', { className: 'dots-pinned-bar', 'aria-hidden': 'true' }),
              h('span', { className: 'dots-pinned-icon', 'aria-hidden': 'true' },
                h(SmallIcon, { kind: 'pin', size: 13 })),
              h('span', { className: 'dots-pinned-body' },
                h('span', { className: 'dots-pinned-head' },
                  h('span', { className: 'dots-pinned-label' }, t('pin.label')),
                  h('span', { className: 'dots-pinned-author' }, `· ${authorLabel}`)),
                h('span', { className: 'dots-pinned-preview' }, previewText))),
            h('button', {
              type: 'button',
              className: 'dots-icon-btn dots-icon-btn-xs dots-pinned-clear',
              title: t('pin.clear'),
              'aria-label': t('pin.clear'),
              onClick: onClear,
            }, h(SmallIcon, { kind: 'close', size: 13 }))));
      }

      const isStale = status === 'stale';
      return h('div', {
        className: `dots-pinned-strip ${isStale ? 'is-stale' : 'is-loading'}`,
        role: 'region',
        'aria-label': t('pin.regionLabel'),
        'data-pinned-message-id': pinnedMessageId,
        'data-pinned-state': status,
      },
        h('div', { className: 'dots-pinned-strip-inner' },
          h('div', { className: 'dots-pinned-status', role: 'status', 'aria-live': 'polite' },
            h('span', { className: 'dots-pinned-bar', 'aria-hidden': 'true' }),
            h('span', { className: 'dots-pinned-icon', 'aria-hidden': 'true' },
              h(SmallIcon, { kind: 'pin', size: 13 })),
            h('span', { className: 'dots-pinned-body' },
              h('span', { className: 'dots-pinned-label' }, t('pin.label')),
              h('span', { className: 'dots-pinned-preview' }, isStale ? t('pin.unavailable') : t('pin.loading')))),
          isStale
            ? h('button', {
                type: 'button',
                className: 'dots-btn dots-btn-sm dots-pinned-clear-btn',
                title: t('pin.clear'),
                'aria-label': t('pin.clear'),
                onClick: onClear,
              }, h(SmallIcon, { kind: 'close', size: 12 }), t('pin.clearAction'))
            : h('button', {
                type: 'button',
                className: 'dots-icon-btn dots-icon-btn-xs dots-pinned-clear',
                title: t('pin.clear'),
                'aria-label': t('pin.clear'),
                onClick: onClear,
              }, h(SmallIcon, { kind: 'close', size: 13 }))));
    }

    // -------------------------------------------------------------------------
    // Main Laconic Chat Canvas (Inspired by Codex "Akira" + Native DSH Tokens)
    // -------------------------------------------------------------------------

    function dotsLiveGroup(group) {
      return Array.isArray(group?.lanes) && group.lanes.length > 0 &&
        !['completed', 'failed', 'cancelled'].includes(group.status) &&
        (group.status === 'running' || group.synthesizing || group.lanes.some(l => ['running', 'steered', 'queued'].includes(l.status)));
    }

    // A worker can report "running" while it is still waiting for a shared slot.
    // Older servers only supply startedAtMs. Never charge queue time to work time.
    function dotsLaneTiming(lane, now) {
      const terminal = ['completed', 'cancelled', 'failed'].includes(lane.status);
      const waiting = lane.status === 'queued' || (Number.isFinite(lane.queuedAtMs) &&
        lane.admittedAtMs === null && !Number.isFinite(lane.queueMs));
      const end = terminal ? lane.finishedAtMs : now;
      const since = start => Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
      const queue = Number.isFinite(lane.queueMs) ? lane.queueMs : waiting ? since(lane.queuedAtMs) : null;
      const work = waiting ? null : Number.isFinite(lane.elapsedMs) ? lane.elapsedMs
        : Number.isFinite(lane.elapsedSec) ? lane.elapsedSec * 1000 : since(lane.admittedAtMs ?? lane.startedAtMs);
      return { terminal, waiting, queue, work };
    }

    function ActiveResearchLanesBar({ group, botId, store, t, onSteer }) {
      const [collapsed, setCollapsed] = useState(false);
      const [nowMs, setNowMs] = useState(() => Date.now());
      const live = dotsLiveGroup(group);
      useEffect(() => {
        if (!live) return;
        setNowMs(Date.now());
        const id = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(id);
      }, [live, group?.groupId]);
      if (!live) return null;

      const tr = (en, ru) => dotsText(t, en, ru);
      const { lanes, targets, synthesizing } = group;
      const count = status => lanes.filter(l => l.status === status).length;
      const done = count('completed'), failed = count('failed'), cancelled = count('cancelled');
      const status = [
        synthesizing ? group.synthesisStartedAtMs === null ? tr('Waiting to combine results', 'Жду очереди на общий ответ')
          : tr('Combining findings', 'Собираю общий ответ') : tr('Subtasks', 'Подзадачи'),
        tr('Done ', 'Готово ') + done + '/' + lanes.length,
        failed && tr('Failed ', 'Ошибок ') + failed,
        cancelled && tr('Cancelled ', 'Отменено ') + cancelled,
      ].filter(Boolean).join(' · ');
      const duration = ms => formatDurationSec(Math.max(0, Math.floor(ms / 1000)));
      // The visible timers show whole seconds. Don't flag 00:02 as above a 2.5 s goal.
      const over = (ms, target) => Number.isFinite(ms) && Number.isFinite(target) && target > 0 && Math.floor(ms / 1000) * 1000 > target;
      const goal = target => tr('Goal ', 'Цель ') + String(target / 1000).replace('.', tr('.', ',')) + tr(' s', ' с');
      const total = nowMs - group.startedAtMs;
      const synthesis = synthesizing && Number.isFinite(group.synthesisStartedAtMs) ? nowMs - group.synthesisStartedAtMs : null;
      const delayed = over(total, targets?.research) ? tr('Total', 'Всего') + ' · ' + goal(targets.research)
        : over(synthesis, targets?.synthesis) ? tr('Combining', 'Сводка') + ' ' + duration(synthesis) + ' · ' + goal(targets.synthesis) : '';
      return h('div', { className: 'dots-lanes-bar', role: 'region', 'aria-label': tpl(t('lanes.title'), { count: lanes.length }) },
        h('button', {
          type: 'button', className: 'dots-lanes-summary', 'aria-expanded': !collapsed,
          onClick: () => setCollapsed(v => !v),
        },
          h('span', { className: 'dots-dot is-active' }),
          h('span', { role: 'status' }, status),
          Number.isFinite(total) && h('span', { role: 'timer', 'aria-live': 'off', title: tr('Total time', 'Общее время') }, duration(total)),
          h(SmallIcon, { kind: collapsed ? 'chevron-right' : 'chevron', size: 12 })),
        delayed && h('span', { className: 'dots-lane-delay' }, tr('Taking longer than planned', 'Дольше плана') + ' · ' + delayed),
        !collapsed && h('div', { className: 'dots-lanes-list' }, ...lanes.map((lane, idx) => {
          const { terminal, waiting, queue, work } = dotsLaneTiming(lane, nowMs);
          const title = (lane.index ?? idx + 1) + '. ' + (lane.label || lane.title || lane.id);
          const key = !terminal && waiting ? 'queued' : lane.status;
          const tone = { completed: 'success', failed: 'error', steered: 'accent', running: 'warn' }[key] || 'neutral';
          const state = key === 'steered' ? t('lanes.steered') : dotsActivityName(t, key);
          const time = waiting && !terminal ? queue : work;
          const target = waiting ? targets?.queue : targets?.lane;
          const waitLabel = queue === null ? '' : tr('In queue', 'В очереди') + ' ' + duration(queue);
          const timing = [waitLabel, work !== null && tr('Working', 'В работе') + ' ' + duration(work)].filter(Boolean).join(' · ');
          return h('div', { key: lane.id || idx, className: 'dots-lane-row', title: timing || undefined },
            h('div', { className: 'dots-lane-body' },
              h('span', { className: 'dots-lane-name', title }, title),
              h(Badge, { tone }, state + (time !== null ? ' · ' + duration(time) : '')),
              (!waiting || terminal) && queue >= 1000 && h('span', { className: 'dots-hint' }, waitLabel),
              over(time, target) && h('span', { className: 'dots-lane-delay' }, goal(target))),
            !terminal && h('div', { className: 'dots-lane-actions' },
              h('button', {
                type: 'button', className: 'dots-btn dots-btn-sm',
                'aria-label': t('lanes.steer') + ' · ' + title,
                onClick: () => onSteer?.(lane, lane.index ?? idx + 1),
              }, t('lanes.steer')),
              h('button', {
                type: 'button', className: 'dots-icon-btn is-danger', title: t('lanes.cancel'),
                'aria-label': t('lanes.cancel') + ' · ' + title,
                onClick: () => void store.cancelLane(botId, lane.id),
              }, h(SmallIcon, { kind: 'close', size: 14 }))));
        })));
    }

    function dotsMoveBetweenButtons(event, selector, select = false) {
      const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
      if (!keys.includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
      const buttons = [...event.currentTarget.querySelectorAll(selector)].filter(el => !el.disabled);
      const index = buttons.indexOf(event.target);
      if (index < 0) return;
      event.preventDefault();
      const direction = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1;
      const next = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1)
        : buttons[(index + direction + buttons.length) % buttons.length];
      next.focus();
      if (select) next.click();
    }

    // Permission belongs to this window, never to the saved preferences.
    const dictationPermissions = new Set();
    const dictationIdle = { phase: 'idle' };
    const callOwnsInput = call => call?.active && (!call.voiceInChat || call.changingChannel || call.handoffFailed);

    function dictationRoute(status, t) {
      if (status?.hostAvailable ?? status?.available) {
        const { provider, providerId, providerLabel, modelId, language } = status;
        if (!['localVoice', 'speechToText'].includes(provider) || !providerId) return null;
        const local = provider === 'localVoice';
        const label = [...new Set([providerLabel || providerId, modelId].filter(Boolean))].join(' · ');
        return {
          provider, providerId, language: language || detectLocaleLang(t), local,
          label: local ? dotsText(t, 'Local · ', 'Локально · ') + label : label,
          key: JSON.stringify([provider, providerId, providerLabel, modelId]),
        };
      }
      if (typeof window === 'undefined' || isElectronEnv()) return null;
      const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      return Recognition ? {
        provider: 'browser', Recognition, key: 'browser',
        label: dotsText(t, 'Web Speech · browser default microphone', 'Web Speech · микрофон браузера по умолчанию'),
      } : null;
    }

    function DotsChatStarters({ t, onDraft, guide }) {
      const suggest = (label, text) => h('button', {
        type: 'button', className: 'dots-suggestion-chip', title: text,
        'aria-description': dotsText(t, 'Insert an editable draft', 'Вставить черновик, который можно изменить'),
        onClick: () => onDraft(text),
      }, label);
      return h('div', {
        className: 'dots-suggestion-row dots-chat-starters', role: 'group',
        'aria-label': dotsText(t, 'Start a conversation', 'С чего начать разговор'),
      },
        suggest(dotsText(t, 'Plan my day', 'План на день'), dotsText(t,
          'Help me plan my day. First ask what I need to get done and how much time I have.',
          'Помоги спланировать день. Сначала спроси, что мне нужно успеть и сколько у меня времени.')),
        suggest(dotsText(t, 'Explain a topic', 'Объяснить тему'), dotsText(t,
          'Why is the sky blue during the day and red at sunset? Explain it in simple terms.',
          'Почему днём небо голубое, а на закате красное? Объясни простыми словами.')),
        guide);
    }

    function BotChatCanvas({ bot, store, snap, t, alert = null }) {
      const [promptText, setPromptText] = useState('');
      const [transfer, setTransfer] = useState(null);
      const isTransfer = text => typeof text === 'string' &&
        /^\s*(?:\/(?:carry|project_from)(?:@\w+)?(?:\s|$)|\[Dots\s*·|\[\/Dots\])/im.test(text);
      const [assignments, setAssignments] = useState(null);
      const [practice, setPractice] = useState(null);
      const [excerpts, setExcerpts] = useState(null);
      const excerptsReturn = useRef(null);
      const practiceQuery = typeof divePracticeQuery === 'function' ? divePracticeQuery(promptText.trim()) : null;
      const openAssignments = (command = null, focusMissionId = null) => {
        if (activeBotIdRef.current !== bot.id || store.state.selectedBotId !== bot.id || transfer) return;
        setMoreOpen(false);
        setSwitcherOpen(false);
        setAssignments(prev => prev || { botId: bot.id, command, focusMissionId });
      };
      const openTransfer = (text = '') => {
        setMoreOpen(false);
        setTransfer({ botId: bot.id, text });
      };
      const stagedAttachments = snap.draftByBot?.[bot.id]?.attachments ?? [];
      const uploadingCount = snap.uploadsByBot?.[bot.id] ?? 0;
      const [dragActive, setDragActive] = useState(false);
      const [moreOpen, setMoreOpen] = useState(false);
      const [switcherOpen, setSwitcherOpen] = useState(false);
      const examplesRef = useRef(null);
      const [dictState, setDictState] = useState(dictationIdle);
      const [selectionReply, setSelectionReply] = useState(null);
      const [highlightedMsgId, setHighlightedMsgId] = useState(null);
      const canvasRef = useRef(null);
      const scrollRef = useRef(null);
      const inputRef = useRef(null);
      const fileInputRef = useRef(null);
      const switcherRef = useRef(null);
      const moreRef = useRef(null);
      const selectionPopRef = useRef(null);
      const highlightTimerRef = useRef(null);
      const historyReader = useRef(null);
      const followsLatest = useRef(true);
      const [showLatest, setShowLatest] = useState(false);
      const dictSession = useRef(null);
      const dragDepthRef = useRef(0);
      const activeBotIdRef = useRef(bot.id);
      activeBotIdRef.current = bot.id;
      const promptTextRef = useRef(promptText);
      promptTextRef.current = promptText;
      const guideAvailable = !transfer && !isTransfer(promptText) && !dotsAssignmentCommand(promptText) && !uploadingCount && dictState.phase === 'idle';
      const tryGuide = className => guideAvailable
        ? h('button', {
            type: 'button', className: className + ' dots-open-try',
            onClick: () => { setMoreOpen(false); store.setActiveView('today', { view: 'try' }); },
          }, className === 'dots-menu-item' && h(SmallIcon, { kind: 'compass', size: 14 }),
            className === 'dots-menu-item' ? dotsText(t, 'What to try in 0.4', 'Что попробовать в 0.4')
              : dotsText(t, 'More examples', 'Ещё примеры'))
        : null;

      // Restore before the first paint. A passive effect could clear a menu
      // just opened by the owner, or briefly show another chat's draft.
      const useDraftEffect = React.useLayoutEffect ?? useEffect;
      useDraftEffect(() => {
        const currentBotId = bot.id;
        activeBotIdRef.current = currentBotId;
        const savedDraft = store.state.draftByBot?.[currentBotId] ?? null;
        const nextText = typeof savedDraft?.text === 'string' ? savedDraft.text : '';
        const nextAtts = Array.isArray(savedDraft?.attachments)
          ? savedDraft.attachments.filter(a => !a?.botId || a.botId === currentBotId)
          : [];
        promptTextRef.current = nextText;
        setPromptText(nextText);
        setTransfer(null);
        setAssignments(null);
        setPractice(null);
        setExcerpts(null);
        excerptsReturn.current = null;
        setMoreOpen(false);
        setSwitcherOpen(false);
        setSelectionReply(null);
        setHighlightedMsgId(null);
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
        followsLatest.current = true;
        setShowLatest(false);
        if (savedDraft) store.setBotDraft(currentBotId, { text: '', attachments: nextAtts });
        const target = store.state.dotsTodayFocus;
        if (nextText && target?.view === 'try-draft' && target.id === currentBotId) inputRef.current?.focus();
        return () => {
          if (activeBotIdRef.current === currentBotId) activeBotIdRef.current = null;
          if (promptTextRef.current.trim() && !isTransfer(promptTextRef.current) && !dotsAssignmentCommand(promptTextRef.current)
              && store.state.bots.some(b => b.id === currentBotId)) {
            store.setBotDraft(currentBotId, {
              text: promptTextRef.current,
              attachments: store.state.draftByBot?.[currentBotId]?.attachments ?? [],
            });
          }
        };
      }, [bot.id, store]);

      useEffect(() => () => {
        clearTimeout(highlightTimerRef.current);
      }, []);

      const dismissPopover = (event, anchor, close) => {
        if (event?.key === 'Escape') anchor.current?.querySelector('button')?.focus();
        close(false);
      };
      useDismissibleLayer(switcherOpen, switcherRef, event => dismissPopover(event, switcherRef, setSwitcherOpen));
      useDismissibleLayer(moreOpen, moreRef, event => dismissPopover(event, moreRef, setMoreOpen));

      const detail = snap.botDetailsById[bot.id] ?? null;
      const manifest = detail?.manifest ?? bot;
      const isPrime = bot.id === PRIME_BOT_ID || manifest.immutableSystemBot === true || bot.role === 'chief_meta';
      const displayName = bot.name || (isPrime ? 'Prime' : bot.id);
      const isPaused = snap.globalPaused || bot.status === 'paused' || snap.pausedBots.includes(bot.id);
      const isRunning = Boolean(snap.runningBotIds[bot.id]);
      const todayLabel = alert ? dotsText(t, 'Today · open flagged assignment', 'Сегодня · открыть поручение с предупреждением')
        : dotsText(t, 'Today', 'Сегодня');
      const activity = snap.botActivityByBot[bot.id] ?? null;
      const activeLaneGroup = snap.activeLanesByBot?.[bot.id] ?? null;
      const hasActiveLanes = dotsLiveGroup(activeLaneGroup);
      const replyTarget = snap.replyTargetByBot?.[bot.id] ?? null;
      const pinnedMessageId = snap.pinnedMessageIdByBot?.[bot.id] ?? null;

      const routing = manifest.modelRouting ?? {};
      const activeModelShort = routing.pinnedRoute?.model
        ? String(routing.pinnedRoute.model) + (routing.pinnedRoute.reasoningEffort && routing.pinnedRoute.reasoningEffort !== 'auto'
          ? ' · ' + dotsEffortLabel(routing.pinnedRoute.reasoningEffort, t) : '')
        : dotsText(t, 'Auto', 'Авто');

      const customDictationHook = typeof window !== 'undefined' && typeof window.__dshDotsDictationProvider === 'function'
        ? window.__dshDotsDictationProvider
        : null;
      const localDictationOnly = practiceQuery !== null || Boolean(practice);
      const useCustomDictation = customDictationHook && !localDictationOnly;
      const dictationAvailable = !callOwnsInput(snap.call) && (dictState.phase !== 'idle' || customDictationHook ||
        snap.dictation?.hostAvailable || (!isElectronEnv() && snap.dictation?.browserFallback));
      const dictationHint = dictState.route || (!useCustomDictation && dictationRoute(snap.dictation, t));
      const localRequired = dotsText(t, 'Practice needs local dictation. Enable a local speech model.',
        'Для практики нужен голосовой ввод на устройстве. Включите локальную модель распознавания.');
      const dictationAction = dictState.phase === 'recording' ? t('dictation.stop')
        : dictState.phase === 'checking' || dictState.phase === 'consent' ? t('actions.cancel')
        : dictState.phase === 'transcribing' ? t('dictation.transcribing') : t('dictation.start');
      const dictationTitle = localDictationOnly && !dictationHint?.local ? localRequired
        : dictationHint ? dictationAction + ' · ' + dictationHint.label : dictationAction;

      // Each request, recorder and browser callback belongs to one take.
      // Invalidate it before aborting: abort itself can deliver events.
      const releaseDictation = () => {
        const session = dictSession.current;
        if (!session) return;
        dictSession.current = null;
        session.unsubscribe?.();
        clearInterval(session.timer);
        clearTimeout(session.timeout);
        void session.capture?.dispose();
        try { session.recognition?.abort(); } catch {}
      };
      const finishDictation = (session, error) => {
        if (!session || session !== dictSession.current) return;
        releaseDictation();
        setDictState(dictationIdle);
        if (error) store.showToast(error, 'error');
      };
      const cancelDictation = () => finishDictation(dictSession.current);
      useDraftEffect(() => {
        setDictState(dictationIdle);
        globalThis.addEventListener?.('pagehide', cancelDictation);
        return () => {
          globalThis.removeEventListener?.('pagehide', cancelDictation);
          releaseDictation();
        };
      }, [bot.id, store]);
      useDraftEffect(() => {
        const session = dictSession.current;
        if (!session || !localDictationOnly) return;
        session.localOnly = true;
        if (session.route && !session.route.local) finishDictation(session, localRequired);
      }, [localDictationOnly]);

      // Auto-grow composer textarea cleanly up to 140px
      useEffect(() => {
        const el = inputRef.current;
        if (!el || el.tagName !== 'TEXTAREA') return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(140, Math.max(26, el.scrollHeight))}px`;
      }, [promptText]);

      const appendDictatedText = (spoken) => {
        const clean = String(spoken ?? '').trim();
        if (!clean) return;
        setPromptText((prev) => {
          const base = String(prev ?? '');
          if (!base.trim()) return clean;
          return `${base.replace(/\s+$/, '')} ${clean}`;
        });
        setTimeout(() => inputRef.current?.focus?.(), 0);
      };

      const providerChanged = dotsText(t, 'Dictation provider changed. Please record again.',
        'Сервис распознавания изменился. Запишите фразу заново.');
      const interrupted = dotsText(t, 'Recording interrupted. Check the microphone and try again.',
        'Запись прервалась. Проверьте микрофон и повторите попытку.');
      const stopDictation = async session => {
        if (session !== dictSession.current || !session.recording) return;
        session.recording = false;
        clearInterval(session.timer);
        setDictState({ phase: 'transcribing', route: session.route });
        if (session.recognition) {
          // A final result can arrive between stop() and onend.
          session.timeout = setTimeout(() => finishDictation(session, interrupted), 10000);
          try { session.recognition.stop(); } catch { finishDictation(session, interrupted); }
          return;
        }
        try {
          const { audioBase64 } = await session.capture.stop();
          if (session !== dictSession.current || !audioBase64) return;
          const { provider, providerId, language, local } = session.route;
          const result = await store.transcribeDictation({
            audioBase64, language, expectedProvider: provider, expectedProviderId: providerId,
            ...(local && !session.localOnly ? { previousText: promptTextRef.current.slice(-300) } : {}),
          });
          if (session === dictSession.current && result?.text) appendDictatedText(result.text);
        } catch (error) {
          finishDictation(session, error?.status === 409 ? providerChanged
            : tpl(t('toast.error'), { msg: error?.message || String(error) }));
        } finally {
          finishDictation(session);
        }
      };

      const startDictation = async (approved = null) => {
        if (store.disposed || callOwnsInput(store.state.call)) return;
        if (approved && dictSession.current?.awaitingConsent !== approved) return;
        if (!approved && dictSession.current) return;
        const session = dictSession.current ??= { localOnly: localDictationOnly };
        // Stop synchronously before the call overlay can acquire a track,
        // including a minimized DeepDive and a resume from chat handoff.
        if (!approved) session.unsubscribe = store.subscribe(() => {
          if (callOwnsInput(store.state.call)) finishDictation(session);
        });
        session.awaitingConsent = null;
        const current = () => dictSession.current === session && activeBotIdRef.current === bot.id;
        if (useCustomDictation && !approved) {
          session.route = { provider: 'custom' };
          setDictState({ phase: 'transcribing' });
          try {
            const text = await customDictationHook({ botId: bot.id, currentText: promptText });
            if (current()) appendDictatedText(text);
          } catch (error) {
            finishDictation(session, tpl(t('toast.error'), { msg: error?.message || String(error) }));
          } finally {
            finishDictation(session);
          }
          return;
        }

        setDictState({ phase: 'checking' });
        // Refresh before opening the microphone, including after a consent
        // prompt. Keep this exact provider and language until the POST.
        const status = await store.loadDictationStatus().catch(() => null);
        if (!current()) return;
        if (!status && dictationHint?.provider !== 'browser') return finishDictation(session, t('dictation.unavailable'));
        const route = dictationRoute(status, t);
        if (session.localOnly && !route?.local) return finishDictation(session, localRequired);
        if (!route) return finishDictation(session, t('dictation.unavailable'));
        if (approved && route.key !== approved.key) return finishDictation(session, providerChanged);
        session.route = route;
        if (approved) dictationPermissions.add(route.key);
        if (!route.local && !dictationPermissions.has(route.key)) {
          session.awaitingConsent = route;
          setDictState({ phase: 'consent', route });
          return;
        }

        try {
          if (route.Recognition) {
            const rec = session.recognition = new route.Recognition();
            rec.lang = detectLocaleLang(t) === 'ru' ? 'ru-RU' : 'en-US';
            rec.interimResults = false;
            rec.continuous = false;
            rec.onresult = event => {
              if (!current()) return;
              appendDictatedText(Array.from(event.results || []).map(r => r[0]?.transcript || '').join(' '));
            };
            rec.onerror = () => finishDictation(session, interrupted);
            rec.onend = () => { session.recognition = null; finishDictation(session); };
            rec.start();
          } else {
            session.capture = new ComposerDictationCapture({
              onLimit: () => void stopDictation(session),
              onInterrupt: () => finishDictation(session, interrupted),
            });
            if ((await session.capture.start()) === false) return finishDictation(session, interrupted);
          }
          if (!current()) return;
          session.recording = true;
          const startedAt = Date.now();
          setDictState({ phase: 'recording', route, seconds: 0 });
          session.timer = setInterval(() => {
            if (current() && session.recording) {
              setDictState({ phase: 'recording', route, seconds: Math.floor((Date.now() - startedAt) / 1000) });
            }
          }, 1000);
        } catch (error) {
          const missing = ['NotFoundError', 'OverconstrainedError'].includes(error?.name);
          const denied = ['NotAllowedError', 'SecurityError'].includes(error?.name);
          finishDictation(session, missing ? dotsText(t,
            'Microphone unavailable. Reconnect it or select another in voice settings.',
            'Микрофон недоступен. Подключите его или выберите другой в настройках голоса.')
            : denied ? dotsText(t, 'Allow microphone access and try again.',
              'Разрешите доступ к микрофону и повторите попытку.') : interrupted);
        }
      };

      const toggleDictation = () => {
        const session = dictSession.current;
        if (!session) return startDictation();
        if (session.recording) return stopDictation(session);
        if (dictState.phase !== 'transcribing') cancelDictation();
      };

      const handleFilesSelected = files => store.queueAttachments(bot.id, files);

      const handlePaste = (e) => {
        const text = e.clipboardData?.getData?.('text/plain');
        if (isTransfer(text)) {
          e.preventDefault();
          openTransfer(text);
          return;
        }
        const files = Array.from(e.clipboardData?.files || []).filter(Boolean);
        if (!files.length) {
          for (const item of Array.from(e.clipboardData?.items || [])) {
            const file = item.kind === 'file' && item.getAsFile?.();
            if (file) files.push(file);
          }
        }
        if (files.length > 0) {
          e.preventDefault();
          void handleFilesSelected(files);
        }
      };

      const handleDragEnter = (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragActive(true);
      };
      const handleDragOver = (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
      };
      const handleDragLeave = (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragActive(false);
      };
      const handleDrop = (e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragActive(false);
        const files = e.dataTransfer?.files;
        if (files && files.length > 0) void handleFilesSelected(files);
      };

      // Chronological timeline (oldest top -> newest bottom!), deduplicating deliveries already linked to chat messages
      const chatRows = snap.chatMessagesByBot[bot.id];
      const messagesById = useMemo(() => {
        const map = new Map();
        const msgs = chatRows ?? [];
        for (const m of msgs) {
          if (m?.id) map.set(m.id, m);
        }
        return map;
      }, [chatRows, bot.id]);
      const submittedSurfaces = useMemo(() => {
        const map = new Map();
        for (const msg of messagesById.values()) {
          const receipt = msg.metadata?.surfaceReply;
          const targetId = msg.metadata?.replyTo?.messageId;
          if (msg.role !== 'user' || msg.botId !== bot.id || msg.metadata?.source !== 'surface' ||
              !receipt?.answers || messagesById.get(targetId)?.metadata?.surface?.surfaceId !== receipt.surfaceId) continue;
          map.set(targetId, receipt.answers);
        }
        return map;
      }, [messagesById, bot.id]);
      const messagesByIdRef = useRef(messagesById);
      messagesByIdRef.current = messagesById;

      const pinnedMessage = useMemo(() => {
        if (!pinnedMessageId) return null;
        const msg = messagesById.get(pinnedMessageId) ?? null;
        return isPinnableChatMessage(msg) ? msg : null;
      }, [pinnedMessageId, messagesById]);

      const chatHistoryLoaded = Boolean(
        snap.chatHistoryLoadedByBot?.[bot.id]
        || snap.botDetailsById?.[bot.id]
        || (snap.chatMessagesByBot?.[bot.id]?.length > 0),
      );

      const timelineItems = useMemo(() => {
        const msgs = chatRows ?? [];
        const linkedEnvelopeIds = new Set(msgs.map(m => m.envelopeId).filter(Boolean));
        const deliveries = (snap.deliveries ?? []).filter(d => d.botId === bot.id && !linkedEnvelopeIds.has(d.id));
        const merged = [
          ...msgs.map(m => ({ kind: m.role === 'call_summary' ? 'call_summary' : 'chat', id: m.id, ts: m.createdAt, data: m })),
          ...deliveries.map(d => ({ kind: 'delivery', id: d.id, ts: d.createdAt, data: d })),
        ];
        return merged.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
      }, [chatRows, snap.deliveries, bot.id]);

      const updateSelectionReply = () => {
        if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
          setSelectionReply(null);
          return;
        }
        const streamEl = scrollRef.current;
        const canvasEl = canvasRef.current;
        const resolved = resolveMessageSelection(window.getSelection(), streamEl, messagesByIdRef.current);
        if (!resolved || !resolved.rect || !canvasEl || typeof canvasEl.getBoundingClientRect !== 'function') {
          setSelectionReply(null);
          return;
        }
        const r = resolved.rect;
        const cr = canvasEl.getBoundingClientRect();
        if ((r.width === 0 && r.height === 0) || cr.width === 0 || cr.height === 0) {
          setSelectionReply(null);
          return;
        }
        const popHeight = 34;
        const halfPop = 96;
        const minX = halfPop + 8;
        const maxX = cr.width - halfPop - 8;
        const rawCenterX = (r.left + r.width / 2) - cr.left;
        const x = maxX >= minX ? Math.max(minX, Math.min(maxX, rawCenterX)) : cr.width / 2;
        const rawAboveY = (r.top - cr.top) - popHeight - 6;
        const rawBelowY = (r.bottom - cr.top) + 6;
        const minTop = pinnedMessageId ? 102 : 58;
        const maxTop = Math.max(minTop, cr.height - popHeight - 8);
        const y = rawAboveY >= minTop ? Math.min(maxTop, rawAboveY) : Math.min(maxTop, Math.max(minTop, rawBelowY));
        setSelectionReply({
          messageId: resolved.messageId,
          role: resolved.role,
          quote: resolved.quote,
          x: Math.round(x),
          y: Math.round(y),
        });
      };

      const hasSelectionReply = Boolean(selectionReply);

      // Dismiss floating selection-quote button on collapse, scroll, Escape, resize, or outside pointerdown
      useEffect(() => {
        if (!hasSelectionReply || typeof document === 'undefined') return;
        const streamEl = scrollRef.current;
        const onSelectionChange = () => {
          const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
          if (!resolveMessageSelection(sel, streamEl, messagesByIdRef.current)) {
            setSelectionReply(null);
          }
        };
        const onPointerDown = (ev) => {
          const pop = selectionPopRef.current;
          if (pop && ev.target && typeof pop.contains === 'function' && pop.contains(ev.target)) return;
          setSelectionReply(null);
        };
        const onKeyDown = (ev) => {
          if (ev.key === 'Escape') setSelectionReply(null);
        };
        const onDismiss = () => setSelectionReply(null);
        document.addEventListener('selectionchange', onSelectionChange);
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        streamEl?.addEventListener?.('scroll', onDismiss, { passive: true });
        if (typeof window !== 'undefined') window.addEventListener('resize', onDismiss);
        return () => {
          document.removeEventListener('selectionchange', onSelectionChange);
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
          streamEl?.removeEventListener?.('scroll', onDismiss);
          if (typeof window !== 'undefined') window.removeEventListener('resize', onDismiss);
        };
      }, [hasSelectionReply]);

      const jumpToMessage = (targetId, unavailableKey = 'reply.originalUnavailable', moveFocus = false) => {
        const id = String(targetId ?? '');
        const streamEl = scrollRef.current;
        if (!id || !streamEl || typeof streamEl.querySelectorAll !== 'function') {
          store.showToast(t(unavailableKey), 'info');
          return false;
        }
        const rows = streamEl.querySelectorAll('[data-message-id]');
        let targetEl = null;
        for (const el of rows) {
          if (el?.getAttribute?.('data-message-id') === id) {
            targetEl = el;
            break;
          }
        }
        if (!targetEl) {
          store.showToast(t(unavailableKey), 'info');
          return false;
        }
        const reduced = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        if (moveFocus) {
          // Collapsing the excerpts changes the stream height. Leave the
          // reader on the requested message, including keyboard navigation.
          followsLatest.current = false;
          targetEl.tabIndex = -1;
          targetEl.focus?.({ preventScroll: true });
        }
        targetEl.scrollIntoView?.({ behavior: moveFocus ? 'instant' : reduced ? 'auto' : 'smooth', block: 'center' });
        setHighlightedMsgId(id);
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedMsgId(cur => (cur === id ? null : cur));
        }, 1600);
        return true;
      };

      useEffect(() => {
        if (scrollRef.current && followsLatest.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      }, [timelineItems.length, timelineItems.at(-1)?.id, isRunning, bot.id]);

      useEffect(() => {
        const stream = scrollRef.current;
        if (typeof ResizeObserver !== 'function' || !stream?.firstElementChild) return;
        const observer = new ResizeObserver(() => {
          if (followsLatest.current) stream.scrollTop = stream.scrollHeight;
        });
        observer.observe(stream.firstElementChild);
        observer.observe(stream);
        return () => observer.disconnect();
      }, [bot.id]);

      // These are normal, visible one-turn requests. No hidden persistent
      // switch in the composer. The server independently checks the text.
      const memoryStarts = [
        { title: dotsText(t, 'Search chat history', 'Найти в переписке'),
          code: dotsText(t, 'Search our chat history. ', 'Поищи в нашей переписке. '),
          hint: dotsText(t, 'Ask about a past discussion. The selected model may receive relevant excerpts.',
            'Допишите вопрос о прошлом обсуждении. Подходящие фрагменты могут попасть к выбранной модели.') },
        { title: dotsText(t, 'Without memory', 'Без памяти'),
          code: dotsText(t, 'Without memory. ', 'Без памяти. '),
          hint: dotsText(t, 'No chat history or private tools for this turn. The message stays in chat and goes to the model. You can still ask to search public websites.',
            'Без истории чата и личных инструментов. Вопрос останется в чате и уйдёт модели, в память не попадёт. Можно попросить поиск в открытом интернете.') },
      ];
      const memoryStart = memoryStarts.find(item => promptText.startsWith(item.code.trimEnd()));
      const missingQuestion = memoryStart && promptText.trim() === memoryStart.code.trimEnd() && !stagedAttachments.length;
      const excerptsOpen = excerpts?.botId === bot.id && snap.selectedBotId === bot.id && store.generation === excerpts.generation;
      useDraftEffect(() => {
        const target = excerptsReturn.current;
        excerptsReturn.current = null;
        if (!excerptsOpen && target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true });
      }, [excerptsOpen]);
      const excerptsTitle = dotsText(t, 'Ask about messages', 'Спросить по сообщениям');
      const openExcerpts = (command = null, initial = '') => {
        if (excerpts || assignments || practice || transfer || dictState.phase !== 'idle' ||
            activeBotIdRef.current !== bot.id || store.state.selectedBotId !== bot.id ||
            (command !== null && promptTextRef.current !== command)) return;
        if (isPaused || bot.status !== 'active' || snap.settings?.dotsEnabled === false) {
          store.showToast(dotsText(t, 'Resume this bot first.', 'Сначала снимите паузу с бота.'), 'info');
          return;
        }
        historyReader.current?.close();
        setMoreOpen(false);
        setSwitcherOpen(false);
        setSelectionReply(null);
        setExcerpts({ botId: bot.id, generation: store.generation, command, initial });
      };
      const closeExcerpts = (sent, focus) => {
        setExcerpts(prev => prev === excerpts ? null : prev);
        const sameChat = () => !store.disposed && store.generation === excerpts.generation &&
          store.state.activeView === 'bot' && activeBotIdRef.current === bot.id && store.state.selectedBotId === bot.id;
        if (!sameChat()) return;
        // The menu never consumes a draft. Only clear a submitted command
        // if its exact original is still there, even after a slow response.
        if ((sent || excerpts.command === '/') && excerpts.command === promptTextRef.current) {
          promptTextRef.current = '';
          setPromptText('');
        }
        if (sent) {
          followsLatest.current = true;
          setShowLatest(false);
          if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
        if (focus) excerptsReturn.current = excerpts.command === null ? moreRef.current?.querySelector('button') : inputRef.current;
      };
      const practiceOpen = practice?.botId === bot.id && snap.selectedBotId === bot.id;
      const openPractice = (origin, query = '') => {
        if (activeBotIdRef.current !== bot.id || store.state.selectedBotId !== bot.id || assignments || transfer) return;
        if (origin === inputRef.current) {
          // Consume only an explicitly submitted command. Opening via the
          // window icon leaves the draft, reply and attachments in place.
          if (promptTextRef.current !== promptText) return;
          promptTextRef.current = '';
          setPromptText('');
        }
        setMoreOpen(false);
        setSwitcherOpen(false);
        setPractice({ botId:bot.id, origin, query });
      };
      const commitment = useDotsCommitment({ store, snap, bot, blocked: isPaused || alert || assignments || practice ||
        transfer || excerpts || snap.call?.active || snap.settings?.dotsEnabled === false ||
        bot.initiative?.enabled === false || bot.channels?.desktopUi === false });
      const sendPrompt = async (overrideText = null, dryRun = false) => {
        if (excerptsOpen) return;
        if (overrideText === null && (missingQuestion || store.state.uploadsByBot?.[bot.id] > 0 || dictState.phase !== 'idle')) return;
        const sendBotId = bot.id;
        const text = String(overrideText ?? promptText).trim();
        const excerptQuery = overrideText === null && typeof dotsSelectionCommand === 'function' ? dotsSelectionCommand(promptText) : null;
        if (excerptQuery !== null) {
          openExcerpts(promptText, excerptQuery);
          return;
        }
        if (overrideText === null && practiceQuery !== null) {
          if (practiceQuery.length > 120 || /[\r\n]/.test(text)) {
            store.showToast(dotsText(t, 'Search with one short skill name.', 'Укажите одно короткое название навыка.'), 'info');
          } else openPractice(inputRef.current, practiceQuery);
          return;
        }
        if (isTransfer(text)) {
          if (overrideText === null) { promptTextRef.current = ''; setPromptText(''); }
          openTransfer(text);
          return;
        }
        const atts = overrideText === null
          ? stagedAttachments.filter(a => !a?.botId || a.botId === sendBotId)
          : [];
        if (!text && atts.length === 0) return;
        const sendReply = overrideText === null
          ? (store.state.replyTargetByBot?.[sendBotId] ?? null)
          : null;
        const command = overrideText === null && !dryRun && dotsAssignmentCommand(text);
        if (command) {
          if (atts.length || sendReply) {
            store.showToast(dotsText(t, 'Remove the attachment or reply to open an assignment draft.',
              'Чтобы открыть черновик поручения, уберите вложение или цитату.'), 'info');
            return;
          }
          openAssignments(command);
          return;
        }
        if (overrideText === null) {
          promptTextRef.current = '';
          setPromptText('');
          store.clearReplyTarget?.(sendBotId);
          store.clearBotDraft?.(sendBotId);
        }
        followsLatest.current = true;
        setShowLatest(false);
        setSelectionReply(null);
        commitment.dismiss();
        let turn;
        try {
          turn = await store.triggerBot(sendBotId, {
            promptOverride: text,
            dryRun,
            attachments: atts,
            ...(sendReply ? { replyTo: sendReply } : {}),
          });
        } catch (err) {
          if (overrideText === null) {
            if (activeBotIdRef.current === sendBotId) {
              const composerUntouched = !promptTextRef.current
                && !(store.state.draftByBot?.[sendBotId]?.attachments?.length > 0)
                && !store.state.replyTargetByBot?.[sendBotId];
              if (composerUntouched) {
                promptTextRef.current = text;
                setPromptText(text);
                if (atts.length > 0) store.setBotDraft(sendBotId, { attachments: atts });
                if (sendReply) {
                  store.setReplyTarget?.(sendBotId, sendReply);
                }
              }
            } else {
              const existingDraft = store.state.draftByBot?.[sendBotId];
              const inactiveUntouched = !existingDraft?.text
                && !(existingDraft?.attachments?.length > 0)
                && !store.state.replyTargetByBot?.[sendBotId];
              if (inactiveUntouched) {
                store.setBotDraft?.(sendBotId, { text, attachments: atts });
                if (sendReply) {
                  store.setReplyTarget?.(sendBotId, sendReply);
                }
              }
            }
          }
          store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
          return;
        }
        if (overrideText === null && !dryRun && !atts.length && !sendReply) commitment.sent(turn, text);
      };

      const startCall = () => {
        void store.startCall(bot.id, {
          botName: displayName,
          botEmoji: bot.emojiOrIcon || (isPrime ? '★' : '✦'),
        });
      };

      const examplesOpen = !isRunning && !isPaused && !replyTarget && !stagedAttachments.length && !uploadingCount &&
        dictState.phase === 'idle' && promptText === '/' && typeof dotsSurfaceExamples === 'function';
      const canSend = !examplesOpen && !missingQuestion && Boolean((promptText.trim() || stagedAttachments.length > 0) && uploadingCount === 0 && dictState.phase === 'idle');

      const canStart = !promptText && !stagedAttachments.length && !replyTarget && !isRunning && !activity && !isPaused &&
        !assignments && !snap.call?.active && guideAvailable && snap.settings?.dotsEnabled !== false;
      const insertExample = example => {
        const live = dotsTryChat(store.state);
        if (store.state.activeView !== 'bot' || live.bot?.id !== bot.id || activeBotIdRef.current !== bot.id ||
            live.blocked || store.state.call?.active || dictSession.current || promptTextRef.current || inputRef.current?.value) return;
        setPromptText(previous => previous || example);
        inputRef.current?.focus();
      };
      const insertExampleRef = useRef(null);
      insertExampleRef.current = insertExample;
      const stableInsertExample = useMemo(() => (example => insertExampleRef.current?.(example)), []);
      const openTryRef = useRef(null);
      openTryRef.current = () => { setMoreOpen(false); store.setActiveView('today', { view: 'try' }); };
      const stableOpenTry = useMemo(() => (() => openTryRef.current?.()), []);
      // Onboarding saves one real message. Only that greeting counts as an empty conversation.
      const firstMessage = timelineItems.length === 1 && timelineItems[0].kind === 'chat' ? timelineItems[0].data : null;
      const welcomeOnly = firstMessage?.role === 'assistant' && firstMessage.metadata?.kind === 'onboarding_welcome'
        && firstMessage.metadata.onboarding === true;
      const showStarters = Boolean(isPrime && canStart && chatHistoryLoaded && (!timelineItems.length || welcomeOnly));
      const starters = useMemo(() => {
        if (!showStarters) return null;
        const guideEl = h('button', {
          type: 'button', className: 'dots-suggestion-chip dots-open-try',
          onClick: stableOpenTry,
        }, dotsText(t, 'More examples', 'Ещё примеры'));
        return h(DotsChatStarters, { t, onDraft: stableInsertExample, guide: guideEl });
      }, [showStarters, t, stableInsertExample, stableOpenTry]);

      // Composer input, dictation and worker heartbeats don't change the transcript.
      // Keep mounted controls and their drafts live while reusing unchanged elements.
      const zone = snap.settings?.defaultTimezone;
      const todayKey = dotsCivilMinute(Date.now(), zone).slice(0, 10);
      const renderedHistory = useMemo(() => {
        let lastDayKey = '';
        return timelineItems.map(item => {
          const dayLabel = dayBucketLabel(item.ts, t, zone, Date.now(), todayKey);
          const showDay = dayLabel && dayLabel !== lastDayKey;
          if (showDay) lastDayKey = dayLabel;

          let bodyEl = null;
          if (item.kind === 'chat' && item.data.metadata?.factory && item.data.metadata.source !== 'selection') {
            bodyEl = h('div', { className:'dots-msg-row is-left', 'data-message-id':item.data.id },
              h('div', { className:'dots-msg-bubble is-bot' }, h(FactoryProposal, {message:item.data,store,t})));
          } else if (item.kind === 'call_summary') {
            const m = item.data;
            const meta = m.callMeta ?? {};
            const dur = formatDurationSec(meta.durationSec ?? 0);
            bodyEl = h('div', { className: 'dots-msg-row is-right' },
              h('div', { className: 'dots-call-summary-wrap' },
              h('button', {
                type: 'button',
                className: 'dots-call-summary-card',
                onClick: () => void store.openCallDetail(m.callId || meta.callId),
              },
                h('div', { className: 'dots-call-summary-head' },
                  h('span', { className: 'dots-call-summary-meta' },
                    h(SmallIcon, { kind: 'phone', size: 13 }),
                    h('span', null, `${dur} · ${t('panel.callLabel')}`)),
                  h(SmallIcon, { kind: 'chevron-right', size: 13 })),
                h('div', { className: 'dots-call-summary-body' }, meta.summary || m.text)),
              typeof DotsVoiceFollowup === 'function' && h(DotsVoiceFollowup, {
                store, t, message: m, onDraft: text => {
                  if (activeBotIdRef.current !== bot.id) return;
                  setPromptText(prev => prev.trim() ? prev + '\n' + text : text);
                  inputRef.current?.focus?.();
                },
              })));
          } else if (item.kind === 'chat') {
            const m = item.data;
            const isUser = m.role === 'user';
            const restrictedReply = ['selection', 'profile_note'].includes(m.metadata?.source);
            const isAck = !isUser && ['ack', 'progress', 'multi_lane_ack'].includes(m.metadata?.beat);
            const history = m.metadata?.historyRead && typeof dotsHistorySummary === 'function'
              ? dotsHistorySummary(m, bot.id) : null;
            const surface = !restrictedReply && m.role === 'assistant' && m.botId === bot.id && m.id && !m.optimistic &&
              !m.partial && !m.streaming && !m.dryRun && !isAck && !m.metadata?.channelId &&
              m.metadata?.source !== 'telegram' && typeof DotsSurfaceCard === 'function' ? m.metadata?.surface : null;
            const msgAtts = !restrictedReply && Array.isArray(m.attachments) ? m.attachments : [];
            const storedReply = !restrictedReply && normalizeStoredReplyTo(m);
            const canReply = !restrictedReply && !m.optimistic
              && Boolean(m.id)
              && (m.role === 'user' || m.role === 'assistant')
              && String(m.text ?? '').trim().length > 0;
            const canPin = isPinnableChatMessage(m);
            const isPinned = Boolean(canPin && pinnedMessageId && pinnedMessageId === m.id);
            const isHighlighted = Boolean(m.id && highlightedMsgId === m.id);
            const pinBtnLabel = isPinned
              ? t('pin.unpinMessage')
              : (pinnedMessageId ? t('pin.replaceMessage') : t('pin.pinMessage'));
            const replyActionEl = (canReply || canPin)
              ? h('div', { className: 'dots-msg-actions' },
                  canReply
                    ? h('button', {
                        type: 'button',
                        className: 'dots-msg-reply-btn',
                        title: t('reply.action'),
                        'aria-label': t('reply.action'),
                        onClick: () => {
                          store.setReplyTarget?.(bot.id, {
                            messageId: m.id,
                            role: m.role,
                            quote: buildFullMessageReplyQuote(m.text, REPLY_QUOTE_MAX_UNITS),
                            isSelection: false,
                          });
                          setSelectionReply(null);
                          setTimeout(() => inputRef.current?.focus?.(), 0);
                        },
                      }, h(SmallIcon, { kind: 'reply', size: 14 }))
                    : null,
                  canPin
                    ? h('button', {
                        type: 'button',
                        className: `dots-msg-pin-btn${isPinned ? ' is-pinned' : ''}`,
                        title: pinBtnLabel,
                        'aria-label': pinBtnLabel,
                        'aria-pressed': isPinned,
                        onClick: () => {
                          if (isPinned) store.unpinMessage?.(bot.id);
                          else store.pinMessage?.(bot.id, m.id);
                        },
                      }, h(SmallIcon, { kind: 'pin', size: 13 }))
                    : null)
              : null;
            const bubbleEl = h('div', { className: `dots-msg-bubble${isUser ? ' is-user' : ' is-bot'}${isAck ? ' is-ack' : ''}` },
              storedReply
                ? h(MessageReplyQuote, {
                    replyTo: storedReply,
                    botName: displayName,
                    t,
                    onJump: jumpToMessage,
                  })
                : null,
              msgAtts.length > 0
                ? h('div', { className: 'dots-bubble-attachments' },
                    ...msgAtts.map((att, ai) => {
                      if (PHOTO_TYPES.includes(attachmentType(att))) {
                        return h(ChatPhoto, { key: att.id || ai, attachment: att, botId: bot.id, store, t });
                      }
                      return h(Badge, { key: att.id || ai, tone: 'neutral' },
                        h(SmallIcon, { kind: 'paperclip', size: 11 }),
                        att.name || dotsText(t, 'File', 'Файл'));
                    }))
                : null,
              m.text && !surface?.summaryOnly
                ? h('div', { className: 'dots-msg-content', 'data-reply-text-body': restrictedReply ? undefined : 'true' },
                    m.metadata?.source === 'selection' ? h('bdi', { dir: 'auto', style: { whiteSpace: 'pre-wrap' } }, m.text)
                      : ['surface', 'voice_note', 'deepdive'].includes(m.metadata?.source) && (isUser || m.metadata?.source === 'voice_note') ? h('span', { style: { whiteSpace: 'pre-wrap' } }, m.text)
                      : isUser ? h(ChatQuestion, { text: m.text, t }) : h(ChatAnswer, { text: m.text, store, t, botId: bot.id }))
                : null,
              m.metadata?.source === 'profile_note'
                ? h('small', { className: 'dots-muted' }, dotsText(t, 'Used profile notes', 'С учётом заметок профиля')) : null,
              surface ? h(DotsSurfaceCard, { key: m.id, store, t, botId: bot.id, messageId: m.id,
                surface: { ...surface, submitted: submittedSurfaces.get(m.id) },
              }) : null,
              starters,
              !isUser && !isAck && m.metadata?.webSources && typeof DotsWebReferences === 'function'
                ? h(DotsWebReferences, { message: m, t }) : null,
              history ? h(DotsHistoryRead, {
                key: bot.id + ':' + m.id, message: m, summary: history, store, t,
                reader: historyReader, messagesById, zone, onJump: id => jumpToMessage(id, undefined, true),
              }) : null,
              isUser && commitment.source && commitment.source.id === m.id && h(DotsCommitmentOffer, {
                key: m.id, source: commitment.source, store, t, dismiss: commitment.dismiss, open: openAssignments,
              }),
              h('div', { className: 'dots-msg-foot' },
                m.metadata?.source === 'voice_note' ? h('span', { title: t('panel.callLabel') }, h(SmallIcon, { kind: 'phone', size: 11 })) : null,
                isPinned ? h('span', { className: 'dots-msg-pinned-mark', 'aria-hidden': 'true' }, h(SmallIcon, { kind: 'pin', size: 11 })) : null,
                m.dryRun ? h(Badge, { tone: 'warn' }, t('chat.dryRunTag')) : null,
                !isAck && m.metadata?.route ? h('span', { className: 'dots-msg-route' }, String(m.metadata.route).split('/').pop()) : null,
                h('span', null, formatShortTime(m.createdAt, snap.settings?.defaultTimezone))));

            bodyEl = h('div', {
              className: `dots-msg-row${isUser ? ' is-right' : ' is-left'}${isPinned ? ' is-pinned' : ''}${isHighlighted ? ' is-jump-highlight' : ''}`,
              'data-message-id': m.id || undefined,
              'data-message-role': m.role || undefined,
              'data-pinned': isPinned ? 'true' : undefined,
            },
              h('div', { className: 'dots-msg-wrap' },
                isUser ? replyActionEl : bubbleEl,
                isUser ? bubbleEl : replyActionEl));
          } else {
            const env = item.data;
            bodyEl = h('div', { className: 'dots-msg-row is-left' },
              h('div', { className: 'dots-msg-bubble is-bot is-proactive' },
                h(ChatAnswer, { text: env.bodyMarkdown || env.plainTextFallback, store, t, botId: bot.id }),
                h('div', { className: 'dots-msg-foot' },
                  h(Badge, { tone: env.level === 'I4' ? 'error' : (env.level === 'I3' ? 'warn' : 'accent') }, env.level || 'I2'),
                  h('span', null, formatShortTime(env.createdAt, snap.settings?.defaultTimezone))),
                h(DeliveryReactionBar, { envelope: env, store, t })));
          }

          return h(Fragment, { key: item.id },
            showDay ? h('div', { className: 'dots-day-divider' }, h('span', null, dayLabel)) : null,
            bodyEl);
        });
      }, [timelineItems, submittedSurfaces, bot.id, displayName, pinnedMessageId, highlightedMsgId,
        starters, store, t, zone, todayKey, commitment.source]);

      return h('div', {
        ref: canvasRef,
        className: 'dots-chat-canvas',
        style: practiceOpen || excerptsOpen ? { visibility:'hidden' } : undefined,
        onDragEnter: handleDragEnter,
        onDragOver: handleDragOver,
        onDragLeave: handleDragLeave,
        onDrop: handleDrop,
      },
        typeof DOTS_HISTORY_READ_CSS === 'string' && h('style', null, DOTS_HISTORY_READ_CSS),
        excerptsOpen && h(DotsSelection, { key: 'excerpts-' + bot.id, store, botId: bot.id, name: displayName,
          generation: excerpts.generation, t, zone, initial: excerpts.initial, busy: isRunning, onClose: closeExcerpts,
          grant: manifest.ownMemoryGrant ?? null }),
        practiceOpen && h(DotsDiveEntry, { key:bot.id, botId:bot.id, store, snap, t, initial:practice.query,
          onClose:() => { setPractice(null); queueMicrotask(() => practice.origin?.focus?.()); },
          onLearn:!promptText && !stagedAttachments.length && !replyTarget && !uploadingCount && !snap.call?.active
            && !(snap.rightPanelOpen && snap.rightPanelMode === 'profile') ? () => store.openDotsSettings('dive') : null }),
        transfer?.botId === bot.id ? h(DotsTransfer, { key: bot.id, bot, store, t,
          initial: transfer.text, onClose: () => setTransfer(null) }) : null,
        assignments?.botId === bot.id ? h(DotsAssignments, { key: 'chat-' + bot.id, store, snap, t, botId: bot.id,
          focusMissionId: assignments.focusMissionId, chat: {
          command: assignments.command,
          onCreated: () => {
            if (assignments.command && !assignments.command.commitment && activeBotIdRef.current === bot.id && promptTextRef.current === promptText) {
              promptTextRef.current = '';
              setPromptText('');
            }
          },
          onClose: () => {
            setAssignments(null);
            const target = assignments.focusMissionId ? canvasRef.current?.querySelector('.dots-today-link')
              : assignments.command ? inputRef.current : moreRef.current?.querySelector('button');
            queueMicrotask(() => target?.focus?.());
          },
        } }) : null,
        dragActive
          ? h('div', { className: 'dots-drop-overlay' },
              h(SmallIcon, { kind: 'image', size: 28 }),
              h('span', null, t('composer.dropHere')))
          : null,

        // Hidden multimodal file input
        h('input', {
          ref: fileInputRef,
          type: 'file',
          multiple: true,
          accept: 'image/png,image/jpeg,image/webp,image/gif,.pdf,.txt,.md,.json,.csv,.js,.ts,.py,.rs,.html,.css,.yaml,.yml',
          style: { display: 'none' },
          onChange: (e) => {
            const list = e.target.files;
            void handleFilesSelected(list);
            e.target.value = '';
          },
        }),

        // Slim Minimalist 52px Chat Top Bar
        h('header', { className: 'dots-chat-topbar' },
          h('div', { className: 'dots-chat-topbar-left' },
            h('button', { type: 'button', className: 'dots-today-link' + (alert ? ' dots-alert-link' : ''),
              title: todayLabel, 'aria-label': todayLabel,
              onClick: alert?.target || (() => store.setActiveView('today')) },
              h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
                strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true },
                h('rect', { x: 3, y: 5, width: 18, height: 16, rx: 4 }),
                h('path', { d: 'M8 3v4m8-4v4M3 10h18m-13 5h4' })),
              h('span', null, dotsText(t, 'Today', 'Сегодня'))),
            isPaused && !snap.globalPaused
              ? h('button', { type: 'button', className: 'dots-resume', title: t('actions.resume'),
                  onClick: () => void store.toggleKillSwitch('resume_bot', bot.id) },
                  h(SmallIcon, { kind: 'play', size: 12 }), t('status.paused'))
              : null,
            h('div', { ref: switcherRef, className: 'dots-popover-anchor' },
              h('button', {
                type: 'button',
                className: 'dots-model-chip',
                title: t('switcher.title'), 'aria-label': t('switcher.title'), 'aria-expanded': switcherOpen, 'aria-haspopup': 'dialog',
                onClick: () => { setSwitcherOpen(v => !v); setMoreOpen(false); },
              },
                h('span', { className: 'dots-model-chip-name' }, activeModelShort),
                h(SmallIcon, { kind: 'chevron', size: 12 })),
              switcherOpen
                ? h(InlineModelSwitcher, {
                    bot, manifest, routeOptions: modelOptionsFor(snap), store, t,
                    onClose: () => setSwitcherOpen(false),
                  })
                : null)),

          // Center: Clickable Mascot + Bot Name pill (opens Right Panel Bot Profile!)
          h('button', {
            type: 'button',
            className: `dots-center-identity${snap.rightPanelOpen && snap.rightPanelMode === 'profile' ? ' is-open' : ''}`,
            'aria-expanded': snap.rightPanelOpen && snap.rightPanelMode === 'profile',
            'aria-label': dotsText(t, 'Open profile · ', 'Открыть профиль · ') + displayName,
            'data-dots-open': 'panel',
            onClick: () => store.openBotProfile(bot.id),
            title: dotsText(t, 'Open profile · ', 'Открыть профиль · ') + displayName,
          },
            h(BotMascotAvatar, { bot: manifest, size: 30 }),
            h('span', { className: 'dots-center-identity-name' }, displayName),
            h(SmallIcon, { kind: 'chevron-right', size: 13 })),

          // Keep the main actions within reach. Infrequent actions live in the menu.
          h('div', { className: 'dots-chat-topbar-right' },
            h('button', {
              type: 'button',
              className: 'dots-bare-icon is-call-icon',
              title: t('actions.call'),
              'aria-label': t('actions.call'),
              onClick: startCall,
            }, h(SmallIcon, { kind: 'phone', size: 16 })),

            h('div', { ref: moreRef, className: 'dots-popover-anchor',
              onBlur: e => {
                if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setMoreOpen(false);
              },
            },
              h('button', {
                type: 'button',
                className: 'dots-bare-icon',
                title: t('panel.moreActions'),
                'aria-label': t('panel.moreActions'), 'aria-expanded': moreOpen,
                onClick: () => { setMoreOpen(v => !v); setSwitcherOpen(false); },
              }, h(SmallIcon, { kind: 'more', size: 16 })),
              moreOpen
                ? h('div', {
                    className: 'dots-popover dots-menu-pop', role: 'group', 'aria-label': t('panel.moreActions'),
                    onKeyDown: e => dotsMoveBetweenButtons(e, 'button'),
                  },
                    h('button', {
                      type: 'button', className: 'dots-menu-item',
                      'data-dots-open': 'panel',
                      onClick: () => { setMoreOpen(false); store.openBotProfile(bot.id, 'customize'); },
                    }, h(SmallIcon, { kind: 'wrench', size: 14 }), dotsText(t, 'Bot settings', 'Настройки бота')),
                    typeof DotsSelection === 'function' && h('button', {
                      type: 'button', className: 'dots-menu-item', 'aria-haspopup': 'dialog',
                      disabled: dictState.phase !== 'idle', onClick: () => openExcerpts(),
                    }, h(SmallIcon, { kind: 'search', size: 14 }), excerptsTitle),
                    !transfer && !isTransfer(promptText) && h('button', {
                      type: 'button', className: 'dots-menu-item', 'aria-haspopup': 'dialog',
                      disabled: uploadingCount > 0 || dictState.phase !== 'idle',
                      onClick: () => openAssignments(),
                    }, h(SmallIcon, { kind: 'clock', size: 14 }), dotsText(t, 'Assignments', 'Поручения')),
                    h('button', {
                      type: 'button', className: 'dots-menu-item', 'aria-haspopup': 'dialog',
                      onClick: () => openTransfer(),
                    }, h(SmallIcon, { kind: 'send', size: 14 }), dotsText(t, 'Transfer discussion', 'Перенести диалог')),
                    h('button', {
                      type: 'button', className: 'dots-menu-item', disabled: isRunning || isPaused,
                      onClick: () => { setMoreOpen(false); void store.triggerBot(bot.id, { dryRun: true }).catch(() => {}); },
                    }, h(SmallIcon, { kind: 'play', size: 14 }), t('actions.dryRun')),
                    !isPaused ? h('button', {
                      type: 'button', className: 'dots-menu-item',
                      onClick: () => { setMoreOpen(false); void store.toggleKillSwitch('pause_bot', bot.id); },
                    }, h(SmallIcon, { kind: 'pause', size: 14 }), dotsText(t, 'Pause this bot', 'Приостановить бота')) : null,
                    h('div', { className: 'dots-menu-sep' }),
                    h('button', {
                      type: 'button', className: 'dots-menu-item',
                      'aria-haspopup': 'dialog', 'data-dots-open': 'creator',
                      onClick: () => { setMoreOpen(false); store.setNewBotModalOpen(true); },
                    }, h(SmallIcon, { kind: 'plus', size: 14 }), t('sidebar.newBot')),
                    tryGuide('dots-menu-item'),
                    typeof DotsDiveOverlay === 'function' && typeof store.setDiveOverlayOpen === 'function' && h('button', {
                      type: 'button', className: 'dots-menu-item',
                      onClick: () => { setMoreOpen(false); store.setDiveOverlayOpen(!snap.dive?.overlayOpen); },
                    }, h(SmallIcon, { kind: 'palette', size: 14 }),
                      typeof t === 'function' && t('dive.openOverlay') !== 'dive.openOverlay'
                        ? t('dive.openOverlay') : dotsText(t, 'Overlay & Draw', 'Панель и рисование')),
                    h('button', {
                      type: 'button', className: 'dots-menu-item',
                      onClick: () => { setMoreOpen(false); store.openDotsSettings(); },
                    }, h(SmallIcon, { kind: 'sliders', size: 14 }), dotsText(t, 'Dots settings', 'Настройки Dots')),
                    h('div', { className: 'dots-menu-sep' }),
                    h('button', {
                      type: 'button',
                      className: 'dots-menu-item is-danger',
                      onClick: () => { setMoreOpen(false); void store.toggleKillSwitch(snap.globalPaused ? 'resume_all' : 'pause_all'); },
                    }, h(SmallIcon, { kind: snap.globalPaused ? 'play' : 'stop', size: 14 }), snap.globalPaused ? t('sidebar.resumeAll') : t('sidebar.pauseAll')))
                : null),

            h('button', {
              type: 'button',
              className: `dots-bare-icon${snap.rightPanelOpen ? ' is-active' : ''}`,
              title: t('panel.toggleRight'),
              'aria-label': t('panel.toggleRight'), 'aria-expanded': snap.rightPanelOpen,
              'data-dots-open': 'panel',
              onClick: () => store.toggleRightPanel(),
            }, h(SmallIcon, { kind: 'sidebar-right', size: 16 })))),

        alert?.item.botId === bot.id && !isPaused && !assignments && !transfer && !isRunning &&
          !promptText.trim() && !stagedAttachments.length && !uploadingCount && dictState.phase === 'idle'
          ? h(DotsAssignmentAlert, { alert, t, onOpen: () => {
            openAssignments(null, alert.item.missionId);
            alert.clear();
          } }) : null,

        // Optional Telegram-style Pinned Message Strip (1 per bot, quick return)
        pinnedMessageId
          ? h(PinnedMessageStrip, {
              pinnedMessageId,
              pinnedMessage,
              historyLoaded: chatHistoryLoaded,
              botName: displayName,
              t,
              onJump: targetId => jumpToMessage(targetId, 'pin.unavailable'),
              onClear: () => store.unpinMessage?.(bot.id),
            })
          : null,

        // Chronological Scrollable Chat Stream
        h('div', {
          ref: scrollRef,
          className: 'dots-chat-stream',
          onScroll: e => {
            const stream = e.currentTarget;
            const distance = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
            followsLatest.current = distance < 60;
            setShowLatest(distance > 140);
          },
          onMouseUp: updateSelectionReply,
          onKeyUp: updateSelectionReply,
        },
          h('div', { className: 'dots-chat-column' },
            timelineItems.length === 0
              ? h('div', { className: 'dots-chat-hero-empty' },
                  h(BotMascotAvatar, { bot: manifest, size: 76 }),
                  h('div', { className: 'dots-chat-hero-name' }, displayName),
                  h('div', { className: 'dots-chat-intro' },
                    h(SettingsMarkdown, { text: dotsEmptyChatDescription(bot, manifest, snap.templates, t), t })),
                  isPrime ? starters : canStart && h(DotsPresetStarter, {
                    manifest, soul: detail?.soul, templates: snap.templates, t, onDraft: insertExample,
                  }))
              : renderedHistory)),

        selectionReply
          ? h('div', {
              ref: selectionPopRef,
              className: 'dots-selection-reply-pop',
              role: 'toolbar',
              'aria-label': t('reply.quoteSelection'),
              style: { left: `${selectionReply.x}px`, top: `${selectionReply.y}px` },
            },
              h('button', {
                type: 'button',
                className: 'dots-selection-reply-btn',
                onMouseDown: e => e.preventDefault(),
                onClick: () => {
                  store.setReplyTarget?.(bot.id, {
                    messageId: selectionReply.messageId,
                    role: selectionReply.role,
                    quote: selectionReply.quote,
                    isSelection: true,
                  });
                  try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
                  setSelectionReply(null);
                  setTimeout(() => inputRef.current?.focus?.(), 0);
                },
              },
                h(SmallIcon, { kind: 'reply', size: 13 }),
                h('span', null, t('reply.quoteSelection'))))
          : null,

        // Clean Native DSH-Style Bottom Composer (NEVER locked out while running!)
        h('div', { className: 'dots-composer-dock' },
          h('div', { className: 'dots-composer-inner' },
            showLatest ? h('button', {
              type: 'button', className: 'dots-to-latest', 'aria-label': dotsText(t, 'Latest messages', 'К последним сообщениям'),
              onClick: () => {
                followsLatest.current = true;
                setShowLatest(false);
                if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
              },
            }, h(SmallIcon, { kind: 'chevron', size: 18 })) : null,
            isRunning && !(hasActiveLanes && activity?.phase === 'lanes')
              ? h(TypingIndicatorBubble, { botName: displayName, activity, t })
              : null,
            hasActiveLanes
              ? h(ActiveResearchLanesBar, {
                  group: activeLaneGroup,
                  botId: bot.id,
                  store,
                  t,
                  onSteer: (lane, num) => {
                    if (promptText.trim() || replyTarget || uploadingCount || stagedAttachments.length) {
                      store.showToast(dotsText(t, 'Finish your draft before steering a task.',
                        'Сначала завершите черновик, затем уточните задачу.'));
                      return;
                    }
                    const target = (snap.chatMessagesByBot[bot.id] ?? []).findLast(m =>
                      m.metadata?.groupId === activeLaneGroup.groupId && m.metadata?.beat === 'multi_lane_ack');
                    if (!target?.id || !target.text) {
                      store.showToast(dotsText(t, 'The original task message is unavailable.',
                        'Сообщение о запуске исследования недоступно.'), 'error');
                      return;
                    }
                    store.setReplyTarget(bot.id, { messageId: target.id, role: target.role,
                      quote: lane.title && target.text.includes(lane.title) ? lane.title :
                        buildFullMessageReplyQuote(target.text, REPLY_QUOTE_MAX_UNITS) });
                    setPromptText(tpl(t('lanes.steerPrompt'), { n: num }));
                    setTimeout(() => inputRef.current?.focus?.(), 0);
                  },
                })
              : null,

            // Inserting an example only edits the composer. Never replace an existing draft.
            examplesOpen
              ? h('div', {
                  className: 'dots-starters-pop', ref: examplesRef, role: 'group',
                  'aria-label': dotsText(t, 'Chat shortcuts', 'Быстрые действия в чате'),
                  onKeyDown: e => {
                    if (e.key !== 'Escape') return dotsMoveBetweenButtons(e, 'button');
                    e.preventDefault();
                    setPromptText('');
                    inputRef.current?.focus();
                  },
                }, ...dotsSurfaceExamples(t).concat(memoryStarts).map(({ title, code, hint }) => h('button', {
                  type: 'button', key: code, className: 'dots-suggestion-chip dots-card-example',
                  title: hint || code, onClick: () => {
                    setPromptText(previous => previous === '/' ? code : previous);
                    inputRef.current?.focus?.();
                  },
                }, hint ? null : h('code', null, code.split(' ')[0]), hint ? '' : ' ', title)),
                typeof DotsSelection === 'function' && h('button', {
                  type: 'button', className: 'dots-suggestion-chip dots-card-example', 'aria-haspopup': 'dialog',
                  onClick: () => openExcerpts('/'),
                }, h('code', null, dotsText(t, '/excerpts', '/выдержки')), ' ', excerptsTitle),
                typeof DotsDiveEntry === 'function' && h('button', {
                  type:'button', className:'dots-suggestion-chip dots-card-example', 'aria-haspopup':'dialog',
                  onClick:() => openPractice(inputRef.current),
                }, h('code', null, dotsText(t, '/practice', '/практика')), ' ', dotsText(t, 'Practice a skill', 'Пройти по шагам')))
              : null,
            memoryStart && h('div', { className: 'dots-hint dots-memory-turn', role: 'status' }, memoryStart.hint),

            (stagedAttachments.length > 0 || uploadingCount > 0)
              ? h('div', { className: 'dots-attach-strip' },
                  ...stagedAttachments.map(att => h('div', { key: att.id, className: 'dots-attach-chip' },
                    PHOTO_TYPES.includes(attachmentType(att))
                      ? h(ChatPhoto, { attachment: att, botId: bot.id, store, t, compact: true })
                      : h(SmallIcon, { kind: 'file', size: 16 }),
                    h('div', { className: 'dots-attach-meta' },
                      h('span', { className: 'dots-attach-name' }, att.name),
                      h('span', { className: 'dots-hint', style: { fontSize: 10 } }, formatBytes(att.sizeBytes ?? att.size, t))),
                    h('button', {
                      type: 'button',
                      className: 'dots-icon-btn dots-icon-btn-xs',
                      title: t('composer.removeAttachment'),
                      'aria-label': t('composer.removeAttachment'),
                      onClick: () => store.setBotDraft(bot.id, {
                        attachments: stagedAttachments.filter(x => x.id !== att.id),
                      }),
                    }, h(SmallIcon, { kind: 'close', size: 11 })))),
                  uploadingCount > 0
                    ? h('div', { className: 'dots-attach-chip' },
                        h('span', { className: 'dots-mini-spinner' }),
                        h('span', { className: 'dots-hint' }, t('composer.uploading')))
                    : null)
              : null,

            replyTarget
              ? h(ComposerReplyPreview, {
                  replyTo: replyTarget,
                  botName: displayName,
                  t,
                  onCancel: () => {
                    store.clearReplyTarget?.(bot.id);
                    setTimeout(() => inputRef.current?.focus?.(), 0);
                  },
                })
              : null,

            dictState.phase === 'consent' && h('div', {
              className: 'dots-card', role: 'group', 'aria-label': t('dictation.start'),
              style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
              onKeyDown: event => {
                if (event.key === 'Escape') { event.preventDefault(); cancelDictation(); inputRef.current?.focus(); }
              },
            },
              h('span', { className: 'dots-hint', role: 'status', style: { flex: '1 1 220px', overflowWrap: 'anywhere' } },
                dictState.route.provider === 'browser' ? dotsText(t,
                  'Web Speech uses the browser’s default microphone and may send audio to the cloud.',
                  'Web Speech использует микрофон браузера по умолчанию и может отправлять звук в облако.')
                  : dictState.route.label + dotsText(t, ' may send audio to the cloud.', ' может отправлять звук в облако.')),
              h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-primary',
                onClick: () => void startDictation(dictState.route) },
                dotsText(t, 'Use in this window', 'Пользоваться в этом окне')),
              h('button', { type: 'button', className: 'dots-btn dots-btn-sm', autoFocus: true,
                onClick: () => { cancelDictation(); inputRef.current?.focus(); } }, t('actions.cancel'))),
            h('div', { className: `dots-composer-pill${dictState.phase === 'recording' ? ' is-recording' : ''}` },
              h('button', {
                type: 'button', className: 'dots-bare-icon', title: t('composer.uploadFile'),
                'aria-label': t('composer.uploadFile'), onClick: () => fileInputRef.current?.click?.(),
              }, h(SmallIcon, { kind: 'paperclip', size: 17 })),

              dictState.phase === 'idle' && typeof DotsDiveShare === 'function' && h(DotsDiveShare, {
                key: bot.id, store, snap, t, botId: bot.id,
                onPractice: openPractice,
                onShare: (text, { shareId } = {}) => {
                  if (!shareId || isPaused || activeBotIdRef.current !== bot.id || !String(text || '').trim()) {
                    throw new Error(dotsText(t, 'Return to the active chat to share.', 'Вернитесь в активный чат, чтобы отправить фрагмент.'));
                  }
                  return store.triggerBot(bot.id, { promptOverride: text, contextSource: 'deepdive', shareId });
                },
              }),
              h('textarea', {
                ref: inputRef,
                rows: 1,
                className: 'dots-composer-input',
                'aria-description': examplesOpen ? dotsText(t, 'Use the arrow keys to choose a card. Escape closes the list.',
                  'Выберите карточку стрелками. Escape закроет список.') : undefined,
                'aria-label': tpl(t('panel.sendPlaceholder'), { name: displayName }),
                placeholder: dictState.phase === 'recording'
                  ? t('dictation.listening')
                  : (dictState.phase === 'transcribing' ? t('dictation.transcribing') : tpl(t('panel.sendPlaceholder'), { name: displayName })),
                value: promptText,
                disabled: dictState.phase === 'transcribing',
                onChange: e => setPromptText(e.target.value),
                onPaste: handlePaste,
                onKeyDown: (e) => {
                  if (e.isComposing || e.nativeEvent?.isComposing) return;
                  if (examplesOpen && !e.shiftKey && ['Enter', 'ArrowDown', 'ArrowUp', 'Escape'].includes(e.key)) {
                    e.preventDefault();
                    if (e.key === 'Escape') setPromptText('');
                    else examplesRef.current?.querySelector(e.key === 'ArrowUp' ? 'button:last-child' : 'button')?.focus();
                    return;
                  }
                  if (e.key === 'Escape') {
                    if (selectionReply) {
                      e.preventDefault();
                      setSelectionReply(null);
                      return;
                    }
                    if (replyTarget) {
                      e.preventDefault();
                      store.clearReplyTarget?.(bot.id);
                      return;
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey && (promptText.trim() || stagedAttachments.length > 0)) {
                    e.preventDefault();
                    void sendPrompt(null, false);
                  }
                },
              }),

              // Dictation live timer + cancel button while recording
              dictState.phase === 'recording'
                ? h('div', { className: 'dots-dictation-live' },
                    h('span', { className: 'dots-rec-dot' }),
                    h('span', { className: 'dots-dictation-clock' }, formatDurationSec(dictState.seconds)),
                    h('button', {
                      type: 'button',
                      className: 'dots-bare-icon',
                      title: t('actions.cancel'),
                      'aria-label': t('actions.cancel'),
                      onClick: () => void cancelDictation(),
                    }, h(SmallIcon, { kind: 'close', size: 14 })))
                : null,

              // Agnostic Voice Dictation Mic Button (inserts speech into chat input)
              dictationAvailable
                ? h('button', {
                    type: 'button',
                    className: `dots-bare-icon${dictState.phase === 'recording' ? ' is-rec-active' : ''}`,
                    disabled: dictState.phase === 'transcribing' || dictState.phase === 'consent',
                    title: dictationTitle,
                    'aria-label': dictationAction,
                    'aria-description': dictationHint?.label,
                    onClick: () => void toggleDictation(),
                  }, dictState.phase === 'transcribing'
                    ? h('span', { className: 'dots-mini-spinner', 'aria-hidden': 'true' })
                    : h(SmallIcon, { kind: dictState.phase === 'recording' ? 'check' :
                        dictState.phase === 'checking' ? 'close' : 'mic', size: 16 }))
                : null,

              // Send AND subtle Stop button side-by-side when running so user is NEVER locked out!
              h('div', { className: 'dots-composer-actions' },
                isRunning
                  ? h('button', {
                      type: 'button',
                      className: 'dots-send-dsh is-stop',
                      title: t('actions.stop'),
                      'aria-label': t('actions.stop'),
                      onClick: () => void store.abortBotRun(bot.id),
                    }, h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
                        h('rect', { x: 3.5, y: 3.5, width: 9, height: 9, rx: 2.5, fill: 'currentColor' })))
                  : null,
                (!isRunning || canSend) && h('button', {
                  type: 'button',
                  className: 'dots-send-dsh',
                  disabled: !canSend,
                  title: t('actions.send'),
                  'aria-label': t('actions.send'),
                  onClick: () => void sendPrompt(null, false),
                }, h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
                    h('path', { d: 'M8 12.5V3.5M4 7.5L8 3.5l4 4' }))))))),
      );
    }

    // Legacy export alias so existing tests referencing BotWorkspace remain green
    const BotWorkspace = BotChatCanvas;

    // -------------------------------------------------------------------------
    // Right Panel: Bot Profile Inspector (Activity | Memory | Customize)
    // -------------------------------------------------------------------------

    function RightProfileActivityTab({ bot, detail, store, snap, t }) {
      const calls = snap.callRecordsByBot[bot.id] ?? [];
      const missions = useMemo(() => snap.missions.filter(m => m.botId === bot.id), [snap.missions, bot.id]);
      const runs = detail?.recentRuns ?? [];

      const items = useMemo(() => {
        const list = [];
        for (const c of calls) {
          list.push({
            id: `call:${c.callId}`,
            ts: c.endedAt || c.startedAt,
            kind: 'call',
            icon: 'phone',
            title: `${formatDurationSec(c.durationSec ?? 0)} · ${t('panel.callLabel')}`,
            status: 'completed',
            statusLabel: tpl(t('panel.callTurns'), { n: c.turnCount ?? 0 }),
            snippet: c.summary || '',
            onClick: () => void store.openCallDetail(c.callId),
          });
        }
        for (const m of missions) {
          list.push({
            id: `mission:${m.id}`,
            ts: m.updatedAt || m.createdAt,
            kind: 'mission',
            icon: 'sparkles',
            title: m.title,
            status: m.status,
            statusLabel: dotsActivityName(t, m.status),
            snippet: m.objective,
            raw: m,
          });
        }
        for (const r of runs.slice(0, 15)) {
          list.push({
            id: `run:${r.id}`,
            ts: r.finishedAt || r.startedAt,
            kind: 'run',
            icon: r.status === 'failed' ? 'alert' : 'activity',
            title: dotsActivityName(t, r.triggerKind || 'tick'),
            status: r.status,
            statusLabel: dotsActivityName(t, r.status),
            snippet: r.error || r.summary || '',
          });
        }
        return list.sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? '')));
      }, [calls, missions, runs, t]);

      if (items.length === 0) {
        return h('div', { className: 'dots-empty' },
          h(SmallIcon, { kind: 'activity', size: 20 }),
          h('div', { className: 'dots-hint' }, t('panel.activityEmpty')));
      }

      const grouped = new Map();
      for (const it of items) {
        const key = dayBucketLabel(it.ts, t, snap.settings?.defaultTimezone);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(it);
      }

      return h('div', { className: 'dots-activity-groups' },
        ...[...grouped.entries()].map(([dayLabel, dayItems]) =>
          h('div', { key: dayLabel, className: 'dots-activity-group' },
            h('div', { className: 'dots-activity-day' }, dayLabel),
            ...dayItems.map((it) => {
              const isWarn = it.status === 'failed' || it.status === 'waiting_local_bridge' || it.status === 'awaiting_approval' || it.status === 'stalled';
              const isActive = it.status === 'active' || it.status === 'executing';
              return h('div', {
                key: it.id,
                className: `dots-activity-row${it.onClick ? ' is-clickable' : ''}`,
                role: it.onClick ? 'button' : undefined,
                tabIndex: it.onClick ? 0 : undefined,
                onClick: it.onClick,
                onKeyDown: it.onClick ? e => { if (['Enter', ' '].includes(e.key)) { e.preventDefault(); it.onClick(); } } : undefined,
              },
                h('span', { className: `dots-activity-icon${isWarn ? ' is-warn' : (isActive ? ' is-accent' : '')}` },
                  h(SmallIcon, { kind: it.icon, size: 15 })),
                h('div', { className: 'dots-activity-body' },
                  h('div', { className: 'dots-activity-title' }, it.title),
                  h('div', { className: 'dots-activity-sub' },
                    h('span', { className: `dots-activity-status${isWarn ? ' is-warn' : (isActive ? ' is-accent' : '')}` }, it.statusLabel),
                    it.snippet ? ` · ${String(it.snippet).slice(0, 110)}` : '')));
            }))));
    }

    function DotsReminderList({ store, botId, items, scope, t }) {
      const [busy, setBusy] = useState(null);
      const tr = (en, ru) => dotsText(t, en, ru);
      const cancel = async item => {
        if (busy) return;
        setBusy(item.id);
        try {
          await store.cancelReminder(botId, item);
          store.showToast(tr('Reminder cancelled', 'Напоминание отменено'), 'success');
        } catch {
          store.showToast(tr('Check the current reminder list.', 'Проверьте актуальный список напоминаний.'), 'error');
        } finally { setBusy(null); }
      };
      return h('details', { className: 'dots-profile-block' },
        h('summary', { style: { cursor: 'pointer', minHeight: 24 } },
          tr('Topic reminders', 'Напоминания по теме'), items.length ? ' · ' + items.length : '',
          tr(' · Facts in chat', ' · Факты в чате')),
        ...items.map(item => h('div', { key: item.id, style: { marginTop: 10, overflowWrap: 'anywhere' } },
          h('div', null, item.text),
          h('div', { className: 'dots-card-head', style: { flexWrap: 'wrap', marginTop: 5 } },
            h('span', { className: 'dots-hint', title: new Date(item.expiresAt).toLocaleString(detectLocaleLang(t)) },
              item.explicit ? tr('Requested', 'По просьбе') : tr('Inferred', 'Из беседы'),
              tr(' · until ', ' · до '), formatDateTime(item.expiresAt, t, store.state?.settings?.defaultTimezone)),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: Boolean(busy),
              'aria-label': tr('Cancel reminder · ', 'Отменить напоминание · ') + item.text,
              onClick: () => void cancel(item) }, tr('Cancel', 'Отменить'))))),
        h(DotsMemoryExamples, { t, scope }));
    }

    function dotsMemoryPresentation(rec, t) {
      // Only localize the system wrappers. Keep source records and user
      // wording intact even when the owner switches the UI language.
      const content = rec.content || '';
      if (rec.tags?.includes('auto_digest') && rec.title === 'Active Context Digest') {
        return {
          title:dotsText(t, 'Conversation summary', 'Сводка беседы'),
          content:content.replace(/^(- \[\d{4}-\d\d-\d\d\] )User asked "(?=.*" → )/gm,
            (_, date) => date + dotsText(t, 'User asked "', 'Вы спросили "'))
            .replace(/^(- \[\d{4}-\d\d-\d\d\] )Unverified speaker asked "(?=.*" → )/gm,
              (_, date) => date + dotsText(t, 'Unverified speaker asked "', 'Голос не подтверждён "')),
        };
      }
      const onboarding = rec.tags?.includes('onboarding') && ['User Onboarding Note', 'First note', 'Заметка при знакомстве'].includes(rec.title);
      const automatic = rec.trustTier === 'T0_USER_EXPLICIT' && rec.title === content.trim().slice(0, 80);
      return { title:onboarding ? dotsText(t, 'First note', 'Заметка при знакомстве')
        : automatic ? dotsText(t, 'Note', 'Заметка') : rec.title || rec.id, content };
    }

    function RightProfileMemoryTab({ bot, detail, manifest, store, snap, t, active = true }) {
      const [layer, setLayer] = useState('working_core');
      const savedText = detail?.soul?.rawMarkdown || detail?.soul?.identity || '';
      const [draft, setDraft] = useState(null);
      const soulText = draft?.text ?? savedText;
      const conflict = draft && (draft.base !== savedText || draft.revision !== manifest.revision);
      const dirty = soulText.trim() !== savedText;
      const editButton = useRef(null);
      const [previewSoul, setPreviewSoul] = useState(true);
      const [savingSoul, setSavingSoul] = useState(false);
      const [addingNote, setAddingNote] = useState(false);
      const [noteTitle, setNoteTitle] = useState('');
      const [noteContent, setNoteContent] = useState('');
      const [savingNote, setSavingNote] = useState(false);
      const accessKnown = Boolean(manifest?.id === bot.id && manifest.createdAt && Number.isInteger(manifest.revision) &&
        Array.isArray(manifest.memoryScope?.allowedCompartments));
      const canReadNotes = accessKnown && (Boolean(manifest.ownMemoryGrant) || manifest.memoryScope.allowedCompartments.includes('PERSONAL_PRIVATE'));
      const [clearArmed, setClearArmed] = useState(false);

      useEffect(() => {
        if (!active) { setClearArmed(false); return; }
        void store.queryMemory({ scope: 'bot_memory', botId: bot.id }).catch(() => {});
        void store.loadVaultSites().catch(() => {});
      }, [bot.id, active]);

      const records = snap.memory?.botRecordsByBotId?.[bot.id] ?? [];
      const filtered = useMemo(() => records.filter(r => r.layer === layer), [records, layer]);
      if (!active) return null;

      const saveSoul = async () => {
        if (!draft || savingSoul || conflict || !dirty || !soulText.trim()) return;
        setSavingSoul(true);
        try {
          const soul = { rawMarkdown: soulText.trim() };
          if (!detail?.soul?.identity) soul.identity = bot.name;
          const result = await store.updateBot(bot.id, { soul }, draft.revision);
          if (result?.requiresApproval) return;
          setDraft(null);
          setPreviewSoul(true);
          editButton.current?.focus();
        } catch (err) {
          await store.loadBotDetail(bot.id);
          store.showToast(dotsText(t, 'Could not confirm the save. Your draft is still here.',
            'Не удалось подтвердить сохранение. Черновик остался в редакторе.'), 'error');
        } finally {
          setSavingSoul(false);
        }
      };

      const saveNote = async () => {
        if (!noteContent.trim() || !accessKnown || savingNote) return;
        setSavingNote(true);
        try {
          await store.addBotMemoryNote({ botId: bot.id, layer, title: noteTitle, content: noteContent,
            expectedRevision: manifest.revision, expectedCreatedAt: manifest.createdAt });
        } catch {
          await store.loadBotDetail(bot.id);
          store.showToast(dotsText(t, 'Check the notes and access before retrying. Your draft is still here.',
            'Проверьте заметки и доступ перед повторной попыткой. Черновик сохранён в редакторе.'), 'error');
          return;
        } finally {
          setSavingNote(false);
        }
        setNoteTitle('');
        setNoteContent('');
        setAddingNote(false);
      };

      const handleClearLayer = async () => {
        if (!clearArmed) { setClearArmed(true); return; }
        setClearArmed(false);
        await store.clearMemoryLayer(bot.id, layer).catch(err =>
          store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error'));
      };

      return h('div', { className: 'dots-profile-stack' },
        accessKnown ? h(DotsOwnMemory, { store, manifest, t,
          paused: snap.globalPaused || snap.settings?.dotsEnabled === false || snap.pausedBots?.includes(bot.id) })
          : h('button', { className: 'dots-btn dots-btn-sm', type: 'button', onClick: () => void store.loadBotDetail(bot.id) },
              dotsText(t, 'Load memory permissions', 'Загрузить права на чтение памяти')),
        h(DotsReminderList, { key: bot.id, store, botId: bot.id, items: snap.memory.remindersByBotId?.[bot.id] ?? [],
          scope: accessKnown ? manifest.memoryScope : null, t }),
        h('div', { className: 'dots-profile-block' },
          h('div', { className: 'dots-card-head' },
            h('span', { className: 'dots-label' }, t('config.soulTitle')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', ref: editButton,
              disabled: !detail || savingSoul, onClick: () => setPreviewSoul(v => !v) },
              previewSoul ? dotsText(t, 'Edit', 'Изменить') : dotsText(t, 'Preview', 'Просмотр'))),
          previewSoul
            ? h('div', { className: 'dots-soul-preview', tabIndex: 0 }, h(SettingsMarkdown, { text: soulText || t('config.soulHint'), t }))
            : h('textarea', {
                className: 'dots-textarea dots-instruction-editor', 'aria-label': t('config.soulTitle'),
                autoFocus: true, rows: 13, disabled: savingSoul, style: { minHeight: 200, fontFamily: 'inherit', lineHeight: 1.5 },
                value: soulText, onChange: e => setDraft({ text: e.target.value, base: draft?.base ?? savedText,
                  revision: draft?.revision ?? manifest.revision }),
              }),
          conflict && !savingSoul ? h('div', { role: 'alert', className: 'dots-hint' },
            dotsText(t, 'The profile changed. Copy your edits before cancelling to see the latest text.',
              'Профиль изменился. Скопируйте свои правки и отмените их, чтобы увидеть сохранённую инструкцию.'))
            : dirty && !soulText.trim() && h('div', { role: 'status', className: 'dots-hint' },
                dotsText(t, 'Instructions cannot be blank.', 'Инструкция не может быть пустой.')),
          (!previewSoul || dirty || conflict) && h('div', { className: 'dots-preset-tools' },
            h('button', { type: 'button', disabled: savingSoul, className: 'dots-btn dots-btn-sm dots-btn-ghost',
              onClick: () => {
                if (conflict) void store.loadBotDetail(bot.id);
                setDraft(null); setPreviewSoul(true); editButton.current?.focus();
              } }, dotsText(t, 'Cancel', 'Отмена')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-primary',
              disabled: savingSoul || !dirty || Boolean(conflict) || !soulText.trim(), onClick: saveSoul }, t('actions.save')))),

        snap.activeView !== 'settings' && typeof DotsDreams === 'function' && h(DotsDreams, { store, snap, t, profileBotId: bot.id }),
        h('div', { className: 'dots-profile-block' },
          h('div', { className: 'dots-card-head' },
            h('span', { className: 'dots-label' }, t('tabs.memory')),
            h('button', {
              type: 'button',
              className: 'dots-graph-pill-btn',
              onClick: () => store.setActiveView('life_graph'),
            }, h(SmallIcon, { kind: 'brain', size: 13 }), t('workspace.lifeGraph'))),

          h(Segmented, {
            value: layer,
            options: MEMORY_LAYERS.map(l => ({ value: l, label: t(`botMem.layer.${l}`) })),
            onChange: (next) => { setLayer(next); setClearArmed(false); },
          }),

          h('div', { className: 'dots-actions', style: { justifyContent: 'space-between' } },
            h('button', {
              type: 'button',
              className: 'dots-btn dots-btn-sm',
              onClick: () => setAddingNote(v => !v),
            }, h(SmallIcon, { kind: addingNote ? 'close' : 'plus', size: 12 }), t('botMem.addNote')),
            filtered.length > 0
              ? h('button', {
                  type: 'button',
                  className: `dots-btn dots-btn-sm ${clearArmed ? 'dots-btn-danger-solid' : 'dots-btn-danger'}`,
                  onBlur: () => setClearArmed(false),
                  onClick: () => void handleClearLayer(),
                }, h(SmallIcon, { kind: 'trash', size: 12 }), clearArmed ? t('botMem.clearLayerConfirm') : t('botMem.clearLayer'))
              : null),

          addingNote
            ? h('div', { className: 'dots-visual-card' },
                h('input', {
                  className: 'dots-input',
                  placeholder: t('botMem.noteTitle'),
                  disabled: savingNote,
                  value: noteTitle,
                  onChange: e => setNoteTitle(e.target.value),
                }),
                h('textarea', {
                  className: 'dots-textarea',
                  style: { minHeight: 62, fontFamily: 'inherit' },
                  placeholder: t('botMem.noteContent'),
                  disabled: savingNote, maxLength: 32000,
                  value: noteContent,
                  onChange: e => setNoteContent(e.target.value),
                }),
                h('div', { className: 'dots-hint', role: 'status' },
                  !accessKnown ? dotsText(t, 'Load permissions before saving.', 'Перед сохранением загрузите права на чтение.')
                  : canReadNotes ? dotsText(t, 'A cloud model may see this note when it is relevant.',
                    'Если заметка подойдёт к вопросу, её может увидеть облачная модель.')
                  : dotsText(t, 'The note stays in this profile. The bot cannot read it while access is off.',
                    'Заметка останется в профиле. Пока доступ выключен, бот её не прочитает.')),
                h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 6 } },
                  h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-primary',
                    disabled: !accessKnown || savingNote || !noteContent.trim(), onClick: () => void saveNote() },
                    accessKnown && !canReadNotes ? dotsText(t, 'Save without access', 'Сохранить без доступа') : t('actions.save'))))
            : null,

          filtered.length === 0
            ? h('div', { className: 'dots-hint', style: { padding: '6px 2px' } }, t('botMem.empty'))
            : filtered.map(rec => {
                const shown = dotsMemoryPresentation(rec, t);
                return h('div', { key: rec.id, className: 'dots-visual-card' },
                h('div', { className: 'dots-card-head' },
                  h('div', { style: { fontWeight: 600, fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 } },
                    rec.pinned ? h(SmallIcon, { kind: 'pin', size: 12 }) : null,
                    h('span', null, shown.title)),
                  h('div', { className: 'dots-actions' },
                    h('button', {
                      type: 'button',
                      className: 'dots-icon-btn dots-icon-btn-xs',
                      title: rec.pinned ? t('botMem.unpin') : t('botMem.pin'),
                      onClick: () => void store.togglePinMemory(rec.id, !rec.pinned, bot.id).catch(() => {}),
                    }, h(SmallIcon, { kind: 'pin', size: 12 })),
                    h('button', {
                      type: 'button',
                      className: 'dots-icon-btn dots-icon-btn-xs is-danger',
                      title: t('botMem.forget'),
                      onClick: () => void store.forgetMemory(rec.id, 'ui_forget', bot.id).catch(() => {}),
                    }, h(SmallIcon, { kind: 'trash', size: 12 })))),
                h(SettingsMarkdown, { text: shown.content, t }));
              })),

        h(AuthVaultPanel, { store, snap, t }),
      );
    }

    function dotsScheduleSummary(trigger, t) {
      const tr = (en, ru) => dotsText(t, en, ru);
      if (!trigger) return tr('Only when I ask', 'Только по запросу');
      if (trigger.kind === 'heartbeat') return dotsPresetSchedule({ triggers: [trigger] }, t);
      if (trigger.kind !== 'cron') return dotsActivityName(t, trigger.kind);
      const { expression, timezone } = trigger.cron;
      if (!/^\d+ \d+ \* \* (?:\*|[0-7](?:[,-][0-7])*)$/.test(expression)) return expression + ' · ' + timezone;
      const { time, days } = parseCronToRhythm(expression);
      const labels = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const when = days.length === 7 ? tr('Daily', 'Ежедневно') : RHYTHM_DAY_ORDER.filter(d => days.includes(d))
        .map(d => t('rhythm.' + labels[d])).join(', ');
      return when + ' · ' + time + ' · ' + timezone;
    }

    // Keep an edit tied to one saved revision, even if a different tab or
    // a second window changes the schedule before the owner confirms it.
    function useProfileSchedule({ bot, detail, manifest, store, snap, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [selectedId, select] = useState(null);
      const [edit, setEdit] = useState(null);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const writing = useRef(false);
      const triggers = detail?.triggers || [];
      const current = triggers.find(item => item.id === selectedId) || triggers.find(item => item.kind === 'cron') || triggers[0];
      const conflict = edit && (edit.revision !== manifest.revision || edit.id !== current?.id);
      const begin = () => {
        setError('');
        setEdit({
          id: current?.id, revision: manifest.revision,
          zone: current?.cron?.timezone || snap.settings?.defaultTimezone || 'UTC',
          cron: current?.cron?.expression || '0 9 * * *', heartbeatMs: current?.heartbeat?.baseIntervalMs,
          changed: !current,
        });
      };
      const save = async triggerPatch => {
        if (writing.current || conflict || !detail) return;
        writing.current = true;
        setSaving(true);
        setError('');
        try {
          const result = await store.updateBot(bot.id, { triggerPatch }, edit?.revision ?? manifest.revision);
          if (!Array.isArray(result?.triggers)) throw new Error();
          select(current?.id || result.triggers[0]?.id);
          setEdit(null);
        } catch (err) {
          if (err?.status === 400) {
            setError(tr('Check the time and days.', 'Проверьте время и дни недели.'));
          } else {
            // A lost response may follow a successful write. Re-read before
            // retrying, and never retry a create or toggle automatically.
            const fresh = await store.loadBotDetail(bot.id);
            setError(fresh ? tr('Check the saved schedule before trying again.', 'Проверьте сохранённое расписание перед повтором.')
              : tr('Could not confirm the change. Check your connection.', 'Изменение не подтверждено. Проверьте подключение.'));
          }
        } finally {
          writing.current = false;
          setSaving(false);
        }
      };
      const submit = () => save({
        ...(current ? { id: current.id } : {
          name: tr('Main schedule', 'Основное расписание'), horizon: manifest.horizon,
          promptTemplate: tr('Run the scheduled check using the current instructions. If nothing changed, stay quiet.',
            'Выполни плановую проверку по текущей инструкции. Если ничего не изменилось, не присылай уведомление.'),
        }),
        ...(edit.heartbeatMs
          ? { kind: 'heartbeat', heartbeat: { ...current?.heartbeat, baseIntervalMs: edit.heartbeatMs,
              minIntervalMs: Math.min(edit.heartbeatMs, current?.heartbeat?.minIntervalMs ?? 300_000),
              maxIntervalMs: Math.max(edit.heartbeatMs, current?.heartbeat?.maxIntervalMs ?? 12 * 3_600_000) } }
          : { kind: 'cron', cron: { expression: edit.cron, timezone: edit.zone, exactTime: true } }),
      });
      const action = (label, fn, className = '', disabled = false) => h('button', {
        type: 'button', className: 'dots-btn dots-btn-sm ' + className, onClick: fn, disabled: saving || disabled,
      }, label);
      const canEdit = !current || ['cron', 'heartbeat'].includes(current.kind);
      return h('div', { className: 'dots-profile-block dots-profile-schedule', role: 'group', 'aria-label': t('panel.scheduleTitle') },
        h('span', { className: 'dots-label' }, t('panel.scheduleTitle')),
        triggers.length > 1 && h('div', { className: 'dots-actions' }, ...triggers.map(item => h('button', {
          key: item.id, type: 'button', className: 'dots-react-pill' + (item === current ? ' is-selected' : ''),
          'aria-pressed': item === current, disabled: saving || Boolean(edit),
          onClick: () => { select(item.id); setError(''); },
        }, item.name))),
        !detail ? action(tr('Reload schedule', 'Загрузить расписание'), () => void store.loadBotDetail(bot.id))
          : h('div', { className: 'dots-schedule-status', role: 'status' },
              current?.enabled === false && tr('Paused · ', 'Приостановлено · '), dotsScheduleSummary(current, t)),
        detail && !edit && h('div', { className: 'dots-actions' },
          canEdit && action(current ? tr('Edit', 'Изменить') : tr('Add schedule', 'Добавить расписание'), begin, 'dots-schedule-edit'),
          current && canEdit && action(current.enabled ? tr('Pause', 'Приостановить') : tr('Resume', 'Возобновить'),
            () => save({ id: current.id, enabled: !current.enabled }), 'dots-schedule-toggle')),
        edit && h(Fragment, null,
          !edit.heartbeatMs && h('div', { className: 'dots-hint' }, tr('Time zone · ', 'Часовой пояс · '), edit.zone),
          h('fieldset', { disabled: saving, style: { border: 0, padding: 0, margin: 0, minWidth: 0 } },
            h(VisualRhythmBuilder, { value: edit.cron, heartbeatMs: edit.heartbeatMs, t,
              onChange: value => {
                setError('');
                setEdit({ ...edit, changed: true, cron: value.cronExpr,
                  heartbeatMs: value.triggerKind === 'heartbeat' ? Math.round(value.intervalHours * 3_600_000) : null });
              } })),
          conflict && !saving && h('span', { role: 'alert', className: 'dots-hint' },
            tr('The profile changed. Cancel this draft to review the saved schedule.',
              'Профиль изменился. Отмените черновик, чтобы проверить сохранённое расписание.')),
          h('div', { className: 'dots-actions' },
            action(tr('Cancel', 'Отмена'), () => {
              if (conflict) void store.loadBotDetail(bot.id);
              setEdit(null); setError('');
            }, 'dots-schedule-cancel'),
            action(edit.id ? t('actions.save') : tr('Enable schedule', 'Включить расписание'), submit,
              'dots-btn-primary dots-schedule-save', !edit.changed || conflict || !edit.cron.trim()))),
        !conflict && error && h('div', { role: 'alert', className: 'dots-hint' }, error));
    }

    function RightProfileCustomizeTab({ bot, detail, manifest, store, snap, t, active = true }) {
      const isPrime = bot.id === PRIME_BOT_ID || manifest.immutableSystemBot === true || bot.role === 'chief_meta';
      const runtime = snap.runtimeByBot[bot.id] ?? null;
      const routing = manifest.modelRouting ?? {};
      const engines = snap.call.engines?.length ? snap.call.engines : DEFAULT_TTS_ENGINES;
      const schedule = useProfileSchedule({ bot, detail, manifest, store, snap, t });
      const [nameDraft, setNameDraft] = useState(manifest.name || bot.name);
      const avatarStyle = normalizeMascotStyle(manifest.avatarStyle || 'whale');
      const accentColor = manifest.accentColor || null;
      const inheritedEngine = snap.settings?.defaultTtsEngineId || 'browser-webspeech';
      const ttsEngineId = manifest.voiceConfig?.ttsEngineId || inheritedEngine;
      const voiceName = manifest.voiceConfig?.voice ||
        (ttsEngineId === inheritedEngine ? snap.settings?.defaultTtsVoice : null);
      const inheritVoice = !manifest.voiceConfig?.ttsEngineId && !manifest.voiceConfig?.voice && !manifest.voiceConfig?.style;
      const localVoiceOnly = snap.settings?.billingPolicy === 'free_only' || routing.billingPolicy === 'free_only';
      const inheritedModel = engines.find(eng => eng.id === inheritedEngine) || { id: inheritedEngine };
      const changingVoice = useRef(false);
      const [billingPolicy, setBillingPolicy] = useState(routing.billingPolicy || 'subscription_first');
      // Read the confirmed route so a rejected change never looks applied.
      const pinnedRoute = routing.pinnedRoute ? `${routing.pinnedRoute.provider}/${routing.pinnedRoute.model}` : 'auto';
      const brevity = manifest.chatConfig?.brevity || manifest.brevity || 'inherit';
      const tone = manifest.chatConfig?.tone || manifest.tone || 'inherit';
      const twoBeatChat = manifest.chatConfig?.twoBeat !== false;
      const saveQueue = useRef(Promise.resolve());
      const showError = err => store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
      // Serialize quick consecutive edits against the last confirmed revision.
      // Failed requests leave the displayed value in sync with the stored profile.
      const saveProfile = patch => {
        saveQueue.current = saveQueue.current.then(async () => {
          const revision = store.state.botDetailsById[bot.id]?.manifest?.revision ?? manifest.revision;
          await store.updateBot(bot.id, patch, revision);
        }).catch(showError);
        return saveQueue.current;
      };
      const [repairText, setRepairText] = useState('');
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        setNameDraft(manifest.name || bot.name);
      }, [bot.id, manifest.name]);

      useEffect(() => {
        setBillingPolicy(manifest.modelRouting?.billingPolicy || 'subscription_first');
      }, [bot.id, manifest.revision]);
      if (!active) return null;

      const applyModel = async (nextRoute, target = null) => {
        if (busy || (nextRoute === pinnedRoute && !target)) return;
        setBusy(true);
        try {
          if (nextRoute === 'auto') {
            await store.switchRouting({ botId: bot.id, action: 'set_policy', policy: billingPolicy });
          } else {
            const parsed = parseRouteString(nextRoute);
            await store.switchRouting({ botId: bot.id, action: 'pin', target: target || { provider: parsed.provider, model: parsed.model } });
          }
          await store.loadBotRuntime(bot.id);
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error');
        } finally {
          setBusy(false);
        }
      };

      const applyTts = async (nextEngineId, voice) => {
        if (changingVoice.current || busy) return;
        changingVoice.current = true;
        setBusy(true);
        try {
          const result = await store.selfConfigureBot(bot.id, nextEngineId
            ? { ttsEngineId: nextEngineId, ...(voice ? { voice } : {}) }
            : { inheritVoice: true });
          if (result?.liveSwitch === false || (!nextEngineId && snap.call.active && snap.call.botId === bot.id)) {
            store.showToast(dotsText(t, 'Saved for the next call.', 'Сохранено для следующего звонка.'), 'info');
          }
        } catch (err) {
          showError(err);
        } finally {
          changingVoice.current = false;
          setBusy(false);
        }
      };

      const toggleTwoBeat = async (nextFlag) => {
        await saveProfile({ chatConfig: { twoBeat: nextFlag } });
      };

      const rerollMascot = async () => {
        const nextSpecies = MASCOT_SPECIES_LIST[Math.floor(Math.random() * MASCOT_SPECIES_LIST.length)];
        const nextPal = MASCOT_PALETTES[Math.floor(Math.random() * MASCOT_PALETTES.length)].id;
        const nextSeed = `${bot.slug || bot.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        await saveProfile({ avatarSeed: nextSeed, avatarStyle: nextSpecies, accentColor: nextPal });
      };

      const saveIdentity = async () => {
        const name = nameDraft.trim();
        if (name && name !== manifest.name) await saveProfile({ name });
        setNameDraft(store.state.botDetailsById[bot.id]?.manifest?.name || manifest.name || bot.name);
      };

      const launchRepair = async () => {
        if (!repairText.trim()) return;
        const msg = repairText.trim();
        setRepairText('');
        await store.launchSelfRepair(bot.id, msg, Boolean(snap.call.active)).catch(err =>
          store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error'));
      };

      const profileSetting = (key, title, value, fallback, options) => {
        const inherited = value === 'inherit';
        const change = next => void saveProfile({ chatConfig: { [key]: next } });
        return h(Fragment, null,
          h('div', { className: 'dots-card-head' },
            h('span', { className: 'dots-label' }, title),
            !inherited && h('button', {
              type: 'button', className: 'dots-btn dots-btn-ghost dots-btn-sm',
              'aria-label': title + ' · ' + t('panel.useDefault'),
              title: t('panel.useDefault') + ' · ' + options.find(o => o.value === fallback)?.label,
              onClick: () => change('inherit'),
            }, t('panel.useDefault'))),
          h(Segmented, { label: title, options, value: inherited ? fallback : value, onChange: change }));
      };

      const activeModelDisplay = pinnedRoute === 'auto'
        ? dotsText(t, 'Auto', 'Авто')
        : pinnedRoute.split('/').pop();

      return h('div', { className: 'dots-profile-stack' },
        // 1. Identity & Marine Mascot Picker (zero raw <select>!)
        h('div', { className: 'dots-profile-block' },
          h('div', { className: 'dots-card-head' },
            h('span', { className: 'dots-label' }, t('panel.mascotTitle')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => void rerollMascot() },
              h(SmallIcon, { kind: 'refresh', size: 12 }), t('panel.mascotReroll'))),
          h('input', {
            className: 'dots-input',
            value: nameDraft, maxLength: 120, 'aria-label': t('creator.name'),
            onChange: e => setNameDraft(e.target.value),
            onBlur: () => void saveIdentity(),
            onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) e.currentTarget.blur(); },
          }),
          h(MarineSpeciesPicker, {
            styleValue: avatarStyle,
            paletteValue: resolveMascotConfig(manifest, null, avatarStyle, accentColor).palette.id,
            seedValue: manifest.avatarSeed || bot.id,
            iconSize: 30,
            onStyleChange: avatarStyle => void saveProfile({ avatarStyle }),
            onPaletteChange: accentColor => void saveProfile({ accentColor }),
            t,
          })),

        // 2. Brevity, Tone & Ambient Theme
        h('div', { className: 'dots-profile-block' },
          profileSetting('brevity', t('panel.brevityTitle'), brevity, snap.settings?.responseBrevity || 'concise', [
            { value: 'concise', label: t('onboard.brevityConcise') },
            { value: 'balanced', label: t('onboard.brevityBalanced') },
            { value: 'detailed', label: t('onboard.brevityDetailed') },
          ]),
          profileSetting('tone', t('panel.toneTitle'), tone, snap.settings?.responseTone || 'warm',
            TONE_MODES.map(tm => ({ value: tm, label: t(`onboard.tone${tm.charAt(0).toUpperCase()}${tm.slice(1)}`) }))),
          h('span', { className: 'dots-label', style: { marginTop: 4 } }, t('panel.themeTitle')),
          h(AmbientThemePicker, {
            value: snap.settings?.uiTheme || snap.settings?.ambientTheme || 'dsh_native',
            onChange: uiTheme => void store.saveSettings({ uiTheme }).catch(showError),
            t,
          })),

        // 3. Chat Model & Two-Beat Toggle (Clean clickable list!)
        h('div', { className: 'dots-profile-block' },
          h('div', { className: 'dots-card-head' },
            h('span', { className: 'dots-label' }, t('panel.chatModelTitle')),
            h(Badge, { tone: 'accent' }, activeModelDisplay)),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 160, overflowY: 'auto' } },
            h('button', {
              type: 'button',
              className: `dots-engine-opt${pinnedRoute === 'auto' ? ' is-selected' : ''}`,
              disabled: busy,
              onClick: () => void applyModel('auto'),
            }, h('span', null, t('config.autoRoute')), pinnedRoute === 'auto' ? h(SmallIcon, { kind: 'check', size: 13 }) : null),
            ...modelOptionsFor(snap).map((o) => {
              const full = `${o.provider}/${o.model}`;
              return h('button', {
                key: full,
                type: 'button',
                className: `dots-engine-opt${pinnedRoute === full ? ' is-selected' : ''}`,
                disabled: busy,
                onClick: () => void applyModel(full),
              },
                h('span', null, o.label),
                h(Badge, { tone: o.billing === 'CASH' ? 'warn' : (o.billing === 'LOCAL' ? 'accent' : 'success') }, dotsBillingLabel(t, o.billing)));
            })),
          dotsEffortField({ t, pin: routing.pinnedRoute, routes: modelOptionsFor(snap), busy,
            onPin: target => applyModel(pinnedRoute, target) }),
          h('div', { className: 'dots-toggle-row' },
            h('span', { style: { fontSize: 12 } }, t('panel.twoBeatToggle')),
            h(Switch, { checked: twoBeatChat, label: t('panel.twoBeatToggle'), onChange: v => void toggleTwoBeat(v) }))),

        // 4. Voice & Call Stack
        h('div', { className: 'dots-profile-block' },
          h('div', { className: 'dots-card-head' },
            h('span', { className: 'dots-label' }, t('panel.voiceStackTitle')),
            runtime?.stt?.modelId && h('code', {
              className: 'dots-inline-code', title: dotsText(t, 'Speech recognition', 'Распознавание речи'),
            }, runtime.stt.modelId)),
          typeof DotsVoiceDisclosure === 'function' && h(DotsVoiceDisclosure, { t, engineId: ttsEngineId }),
          h('div', { className: 'dots-hint' }, dotsText(t, 'Choosing a voice saves it immediately for this Dot only.',
            'Выбранный голос сразу сохранится только для этого бота.')),
          h('label', { className: 'dots-field' },
            h('span', { className: 'dots-label' }, dotsText(t, 'Speech for this Dot', 'Озвучка этого бота')),
            h('select', { className: 'dots-select', value: inheritVoice ? '' : ttsEngineId,
              disabled: busy, onChange: ev => void applyTts(ev.target.value) },
              h('option', { value: '' }, dotsText(t, 'Use general settings', 'Как в общих настройках')),
              ...dotsEngineOptions(t, engines, inheritVoice ? '' : ttsEngineId, localVoiceOnly))),
          inheritVoice && h('div', { className: 'dots-hint' },
            inheritedEngine === 'auto' ? dotsText(t, 'Automatic · on device', 'Автоматически на устройстве')
              : dotsEngineLabel(t, inheritedModel, dotsVoiceRestriction(t, inheritedModel, localVoiceOnly))),
          h(DotsVoiceChoice, { store, t, engines, engineId: ttsEngineId, voice: voiceName,
            busy, localOnly: localVoiceOnly, forBot: true, inherited: inheritVoice,
            inCall: snap.call.active, changeVoice: next => void applyTts(ttsEngineId, next),
            chooseExample:(id, name) => void applyTts(id, name) }),
          runtime?.tts?.fallbackFrom
            ? h('div', { className: 'dots-banner dots-banner-warn', style: { padding: '6px 9px', fontSize: 11.5 } },
                tpl(t('panel.ttsFallbackWarn'), { actual: runtime.tts.actualLastEngineId, from: runtime.tts.fallbackFrom }))
            : null),

        schedule,

        // 6. Auth & Browser Vault
        h(AuthVaultPanel, { store, snap, t }),

        // 7. Advanced (Collapsed by Default -> Billing, Permissions, Self-Repair)
        h('details', { className: 'dots-details' },
          h('summary', null, t('panel.advancedSection')),
          h('div', { className: 'dots-details-body' },
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('config.billingPolicy')),
              h(Segmented, {
                value: billingPolicy,
                options: dotsBillingOptions(t),
                onChange: (p) => {
                  if (busy) return;
                  setBillingPolicy(p);
                  void store.switchRouting({ botId: bot.id, action: 'set_policy', policy: p });
                },
              })),

            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('panel.selfRepairTitle')),
              h('div', { style: { display: 'flex', gap: 6 } },
                h('input', {
                  className: 'dots-input',
                  placeholder: t('panel.selfRepairPlaceholder'),
                  value: repairText,
                  onChange: e => setRepairText(e.target.value),
                  onKeyDown: e => { if (e.key === 'Enter' && repairText.trim()) void launchRepair(); },
                }),
                h('button', {
                  type: 'button',
                  className: 'dots-btn dots-btn-sm',
                  disabled: !repairText.trim(),
                  onClick: () => void launchRepair(),
                }, h(SmallIcon, { kind: 'wrench', size: 12 }), t('actions.launch')))),

            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('config.autonomyTitle')),
              h('div', { className: 'dots-hint' }, `L4: ${t('autonomy.l4Locked')}`),
              Array.isArray(runtime?.mcp?.botAllowedServers) && runtime.mcp.botAllowedServers.length > 0
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
                    ...runtime.mcp.botAllowedServers.slice(0, 14).map(srv => h(Badge, { key: srv, tone: 'neutral' }, srv)))
                : null))),

        !isPrime
          ? h('div', { className: 'dots-actions', style: { paddingTop: 4 } },
              h('button', {
                type: 'button',
                className: 'dots-btn dots-btn-sm',
                onClick: () => void store.cloneBot(bot.id).catch(() => {}),
              }, t('actions.clone')),
              h('button', {
                type: 'button',
                className: 'dots-btn dots-btn-danger dots-btn-sm',
                onClick: () => void store.archiveBot(bot.id, 'archive').catch(() => {}),
              }, t('actions.archive')))
          : null,
      );
    }

    function RightBotProfilePane({ bot, store, snap, t }) {
      const detail = snap.botDetailsById[bot.id] ?? null;
      const manifest = detail?.manifest ?? bot;
      const isPrime = bot.id === PRIME_BOT_ID || manifest.immutableSystemBot === true;
      const displayName = isPrime ? (bot.name || 'Prime') : bot.name;
      const returnToSelection = snap.selectionReviewBotId === bot.id;
      return h('div', { className: 'dots-rpanel-inner' + (returnToSelection ? ' is-selection-return' : '') },
        h('div', { className: 'dots-rpanel-head' },
          h('button', {
            type: 'button',
            className: 'dots-rpanel-back',
            onClick: () => returnToSelection ? store.setRightPanelOpen(false) : store.openChatsList(),
          }, h(SmallIcon, { kind: 'back', size: 15 }), h('span', null, returnToSelection
            ? dotsText(t, 'Back to messages', 'К выбору сообщений') : t('panel.backToChats'))),
          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('button', {
              type: 'button',
              className: 'dots-bare-icon',
              title: t('actions.call'),
              'aria-label': t('actions.call'),
              onClick: () => void store.startCall(bot.id, { botName: displayName }),
            }, h(SmallIcon, { kind: 'phone', size: 15 })),
            h('button', {
              type: 'button',
              className: 'dots-bare-icon',
              title: t('actions.close'),
              'aria-label': t('actions.close'),
              onClick: () => store.setRightPanelOpen(false),
            }, h(SmallIcon, { kind: 'close', size: 15 })))),

        // Centered Mascot + Name + 3-pill Segmented Tabs (Screenshot 5 style!)
        h('div', { className: 'dots-profile-hero' },
          h(BotMascotAvatar, { bot: manifest, size: returnToSelection ? 34 : 74 }),
          h('h3', { className: 'dots-profile-name' }, displayName),
          h('div', { className: 'dots-profile-pills', role: 'tablist', 'aria-label': displayName,
            onKeyDown: e => dotsMoveBetweenButtons(e, 'button', true) },
            ...[
              { id: 'activity', label: t('panel.profileTabActivity') },
              { id: 'memory', label: t('panel.profileTabMemory') },
              { id: 'customize', label: t('panel.profileTabCustomize') },
            ].map(tab => h('button', {
              key: tab.id,
              type: 'button',
              role: 'tab',
              'aria-selected': snap.profileTab === tab.id, tabIndex: snap.profileTab === tab.id ? 0 : -1,
              className: `dots-profile-pill${snap.profileTab === tab.id ? ' is-active' : ''}`,
              onClick: () => store.setProfileTab(tab.id),
            }, tab.label)))),

        h('div', { className: 'dots-rpanel-scroll' },
          snap.profileTab === 'activity' && typeof DotsAssignments === 'function' ? h(DotsAssignments, { store, snap, t, botId: bot.id }) : null,
          snap.profileTab === 'activity' ? h(RightProfileActivityTab, { bot, detail, store, snap, t }) : null,
          h(RightProfileMemoryTab, { key: bot.id, active: snap.profileTab === 'memory', bot, detail, manifest, store, snap, t }),
          h(RightProfileCustomizeTab, { key: 'profile-' + bot.id, active: snap.profileTab === 'customize', bot, detail, manifest, store, snap, t })),
      );
    }

    function RightCallDetailPane({ callId, store, snap, t }) {
      const rec = snap.callDetailsById[callId] ?? null;
      return h('div', { className: 'dots-rpanel-inner' },
        h('div', { className: 'dots-rpanel-head' },
          h('button', {
            type: 'button',
            className: 'dots-rpanel-back',
            onClick: () => store.openBotProfile(snap.selectedBotId, 'activity'),
          }, h(SmallIcon, { kind: 'back', size: 15 }), h('span', null, t('panel.profileTabActivity'))),
          h('button', {
            type: 'button',
            className: 'dots-bare-icon',
            title: t('actions.close'),
            'aria-label': t('actions.close'),
            onClick: () => store.setRightPanelOpen(false),
          }, h(SmallIcon, { kind: 'close', size: 15 }))),

        h('div', { className: 'dots-rpanel-scroll' },
          !rec
            ? h('div', { className: 'dots-empty' }, h('div', { className: 'dots-hint' }, t('call.state.connecting')))
            : h('div', { className: 'dots-profile-stack' },
                h('div', { className: 'dots-profile-block' },
                  h('div', { style: { fontWeight: 600, fontSize: 14 } }, `${formatDurationSec(rec.durationSec ?? 0)} · ${t('panel.callLabel')}`),
                  h('div', { className: 'dots-hint' }, formatDateTime(rec.startedAt, t, snap.settings?.defaultTimezone)),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 4 } },
                    rec.sttModelId ? h(Badge, { tone: 'neutral' }, `STT: ${rec.sttModelId}`) : null,
                    (rec.ttsActualEngineId || rec.ttsEngineId) ? h(Badge, { tone: 'accent' }, `TTS: ${rec.ttsActualEngineId || rec.ttsEngineId}`) : null,
                    rec.fastBrain ? h(Badge, { tone: 'success' }, String(rec.fastBrain).split('/').pop()) : null)),
                rec.summary
                  ? h('div', { className: 'dots-profile-block' },
                      h('span', { className: 'dots-label' }, t('panel.callSummaryTitle')),
                      h(SettingsMarkdown, { text: rec.summary, t }))
                  : null,
                h('div', { className: 'dots-profile-block' },
                  h('span', { className: 'dots-label' }, t('panel.callTranscriptTitle')),
                  ...(Array.isArray(rec.transcript) && rec.transcript.length > 0
                    ? rec.transcript.map((turn, idx) => h('div', {
                        key: `${turn.turnId || idx}_${idx}`,
                        className: `dots-bubble ${turn.role === 'user' ? 'dots-bubble-user' : (turn.role === 'amendment' ? 'dots-bubble-amendment' : 'dots-bubble-bot')}`,
                      }, h(SettingsMarkdown, { text: turn.text, t })))
                    : [h('div', { key: 'empty', className: 'dots-hint' }, t('chat.empty'))])))),
      );
    }

    function NewBotModal({ store, snap, t }) {
      const [tab, setTab] = useState('templates');
      const [name, setName] = useState('');
      const [avatarStyle, setAvatarStyle] = useState('whale');
      const [accentColor, setAccentColor] = useState('sapphire');
      const [avatarSeed, setAvatarSeed] = useState(() => `dot-${Date.now().toString(36)}`);
      const [scheduled, setScheduled] = useState(false);
      const [horizon, setHorizon] = useState('H2_daily');
      const [locality] = useState('CloudAutonomous');
      const [description, setDescription] = useState('');
      const [identity, setIdentity] = useState('');
      const [triggerKind, setTriggerKind] = useState('cron');
      const [cronExpr, setCronExpr] = useState('0 9 * * *');
      const [intervalHours, setIntervalHours] = useState(2);
      const [billingPolicy, setBillingPolicy] = useState('subscription_first');
      const [activateNow, setActivateNow] = useState(true);
      const [busy, setBusy] = useState(false);

      const creating = useRef(false);

      useEffect(() => {
        if (typeof document === 'undefined') return;
        const onKey = (ev) => {
          if (ev.key !== 'Escape' || ev.isComposing || ev.defaultPrevented) return;
          ev.preventDefault();
          ev.stopPropagation();
          if (!busy) store.setNewBotModalOpen(false);
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [store, busy]);

      const launchTemplate = async (tplId, overrides) => {
        if (creating.current) return;
        creating.current = true;
        setBusy(true);
        try {
          await store.createFromTemplate(tplId, { ...overrides, status: 'active' });
        } catch (err) {
          store.showToast(err?.status === 400 ? dotsText(t,
            'Check the name, schedule and instructions. Leave out passwords and access keys.',
            'Проверьте имя, расписание и инструкцию. Уберите пароли и ключи доступа.')
            : tpl(t('toast.error'), { msg: err.message }), 'error');
        } finally {
          creating.current = false;
          setBusy(false);
        }
      };

      const createCustom = async () => {
        if (!name.trim()) return;
        setBusy(true);
        try {
          const triggers = !scheduled ? [] : triggerKind === 'cron'
            ? [{ name: dotsText(t, 'Main schedule', 'Основное расписание'), kind: 'cron', horizon,
                cron: { expression: cronExpr.trim() || '0 9 * * *', timezone: snap.settings?.defaultTimezone || 'UTC', exactTime: true },
                promptTemplate: description.trim() || dotsText(t, 'Run ', 'Запустить ') + name.trim() }]
            : [{ name: dotsText(t, 'Regular check', 'Периодическая проверка'), kind: 'heartbeat', horizon, heartbeat: { baseIntervalMs: intervalHours * 3_600_000, minIntervalMs: 300_000, maxIntervalMs: Math.max(3_600_000, intervalHours * 3_600_000) }, promptTemplate: description.trim() || dotsText(t, 'Check for updates · ', 'Проверить обновления · ') + name.trim() }];
          await store.createBot({
            name: name.trim(),
            ...(!/[a-z0-9]/i.test(name) ? { slug: avatarSeed } : {}),
            avatarSeed,
            avatarStyle,
            accentColor,
            horizon: scheduled ? horizon : 'H0_reactive',
            locality,
            description: description.trim(),
            activateImmediately: activateNow,
            soul: { identity: identity.trim() || description.trim() || name.trim() + dotsText(t, ' assistant', ' — помощник') },
            modelRouting: { billingPolicy },
            triggers,
          });
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error');
        } finally {
          setBusy(false);
        }
      };

      return h('div', {
        className: 'dots-backdrop',
        onClick: (e) => { if (!busy && e.target === e.currentTarget) store.setNewBotModalOpen(false); },
      },
        h('div', { className: 'dots-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('creator.title'),
          onKeyDown: dotsContainTab },
          h('div', { className: 'dots-modal-head' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
              h('h3', { className: 'dots-card-title' }, t('creator.title')),
              h(Segmented, {
                value: tab,
                options: [
                  { value: 'templates', label: t('creator.tabTemplates') },
                  { value: 'custom', label: t('creator.tabCustom') },
                ],
                onChange: next => { if (!busy) setTab(next); },
              })),
            h('button', { type: 'button', disabled: busy, className: 'dots-bare-icon', onClick: () => store.setNewBotModalOpen(false), 'aria-label': t('actions.close') }, h(SmallIcon, { kind: 'close', size: 15 }))),

          h('div', { className: 'dots-modal-body' },
            h(DotsPresetPicker, { store, snap, t, active: tab === 'templates', busy, onCreate: launchTemplate }),
            tab === 'custom' && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
                    h(BotMascotAvatar, { seed: avatarSeed, style: avatarStyle, palette: accentColor, size: 58 }),
                    h('input', {
                      className: 'dots-input',
                      style: { flex: 1, fontSize: 14 },
                      'aria-label': t('creator.name'), placeholder: t('creator.namePlaceholder'),
                      value: name,
                      onChange: e => setName(e.target.value),
                    })),
                  h('div', { className: 'dots-field' },
                    h('span', { className: 'dots-label' }, t('creator.species')),
                    h(MarineSpeciesPicker, {
                      styleValue: avatarStyle,
                      paletteValue: accentColor,
                      seedValue: avatarSeed,
                      iconSize: 32,
                      onStyleChange: setAvatarStyle,
                      onPaletteChange: setAccentColor,
                      onShuffle: () => {
                        setAvatarStyle(MASCOT_SPECIES_LIST[Math.floor(Math.random() * MASCOT_SPECIES_LIST.length)]);
                        setAccentColor(MASCOT_PALETTES[Math.floor(Math.random() * MASCOT_PALETTES.length)].id);
                        setAvatarSeed(`dot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`);
                      },
                      t,
                    })),
                  h('div', { className: 'dots-field' },
                    h('span', { className: 'dots-label' }, t('creator.description')),
                    h('input', { className: 'dots-input', value: description, onChange: e => setDescription(e.target.value) })),
                  h('div', { className: 'dots-field' },
                    h('span', { className: 'dots-label' }, t('creator.identity')),
                    h('textarea', { className: 'dots-textarea', style: { minHeight: 62, fontFamily: 'inherit' }, value: identity, onChange: e => setIdentity(e.target.value) })),
                  h('div', { className: 'dots-grid-2' },
                    h('label', { className: 'dots-field' },
                      h('span', { className: 'dots-label' }, t('creator.schedule')),
                      h('select', {
                        className: 'dots-select dots-custom-schedule', value: scheduled ? 'scheduled' : 'manual',
                        disabled: busy, onChange: e => setScheduled(e.target.value === 'scheduled'),
                      }, h('option', { value: 'manual' }, dotsText(t, 'Only when I ask', 'Только по запросу')),
                      h('option', { value: 'scheduled' }, dotsText(t, 'On a schedule', 'По расписанию')))),
                    h('div', { className: 'dots-field' },
                      h('span', { className: 'dots-label' }, t('config.billingPolicy')),
                      h(Segmented, {
                        value: billingPolicy,
                        options: dotsBillingOptions(t),
                        onChange: setBillingPolicy,
                      }), h('div', { className: 'dots-hint' }, t('billing.' + billingPolicy)))),
                  scheduled && h('div', { className: 'dots-field' },
                    h('label', { className: 'dots-field' },
                      h('span', { className: 'dots-label' }, t('creator.horizon')),
                      h('select', { className: 'dots-select', value: horizon, onChange: e => setHorizon(e.target.value) },
                        ...HORIZON_LIST.filter(hz => hz !== 'H0_reactive').map(hz =>
                          h('option', { key: hz, value: hz }, t('horizon.' + hz))))),
                    h('span', { className: 'dots-label' }, t('creator.schedule') + ' · ' + (snap.settings?.defaultTimezone || 'UTC')),
                    h(VisualRhythmBuilder, {
                      value: cronExpr,
                      onChange: ({ cronExpr: nextCron, triggerKind: nextKind, intervalHours: nextHrs }) => {
                        setCronExpr(nextCron);
                        setTriggerKind(nextKind);
                        setIntervalHours(nextHrs);
                      },
                      t,
                    })),
                  h('div', { className: 'dots-toggle-row' },
                    h('div', null, t('creator.activateNow'),
                      h('div', { className: 'dots-hint', role: 'status' }, !activateNow
                        ? dotsText(t, 'The bot will stay in drafts.', 'Бот останется в черновиках.')
                        : scheduled ? dotsText(t, 'Automatic runs enabled.', 'Автозапуск включён.')
                          : dotsText(t, 'Chat right away. No automatic runs.', 'Можно сразу написать в чат. Автозапуска нет.'))),
                    h(Switch, { checked: activateNow, disabled: busy, onChange: setActivateNow, label: t('creator.activateNow') })),
                  h('div', { className: 'dots-actions', style: { justifyContent: 'flex-end', marginTop: 4 } },
                    h('button', { type: 'button', className: 'dots-btn dots-btn-ghost', onClick: () => store.setNewBotModalOpen(false) }, t('actions.cancel')),
                    h('button', { type: 'button', className: 'dots-btn dots-btn-primary', disabled: busy || !name.trim(), onClick: createCustom }, t('actions.create')))))),
      );
    }
