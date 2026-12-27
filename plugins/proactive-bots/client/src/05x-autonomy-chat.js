    // Only the owner's direct send can enter this path. No matching within
    // sentences, quoted replies, message history, suggestions or bot output.
    function dotsAssignmentCommand(value) {
      const text = String(value || '').trim();
      if (/^(?:в работу|поставь это поручением|сделай из этого поручение|make this an assignment)[.!]?$/iu.test(text)) {
        return { objective: '' };
      }
      const match = /^(?:\/(?:поручение|assignment)(?:\s+|$)|(?:поставь поручение|создай поручение|create an assignment)\s*:\s*)([\s\S]*)$/iu.exec(text);
      if (!match) return null;
      const objective = match[1].trim();
      // Only an explicit checklist separates criteria. No schedule is set
      // by the command. The editor may offer a date for the owner to apply.
      const split = /^([\s\S]+?)\n[ \t]*(?:критерии(?: готовности)?|(?:acceptance )?criteria):\s*([\s\S]+)$/iu.exec(objective);
      return split ? { objective: split[1].trim(), criteria: split[2].trim() } : { objective };
    }

    function dotsAssignmentTitle(value) {
      const line = value.trim().split('\n', 1)[0].trim();
      return line.length > 80 ? [...line].slice(0, 76).join('') + '…' : line;
    }

    function dotsAssignmentCandidate(snap, botId, role) {
      const bot = snap.bots.find(b => b.id === botId);
      if (!bot || bot.locality === 'LocalBound' || bot.channels?.desktopUi === false) return null;
      const row = snap.chatMessagesByBot?.[botId]?.findLast(m => m.botId === botId && m.role === role);
      const meta = row?.metadata ?? {};
      if (!row?.id || !row.runId || !row.text || row.optimistic || row.pending || row.dryRun ||
          row.attachments?.length || row.visualSpec || row.lanes || row.callId || row.localOnly ||
          row.private || row.hidden || row.tainted || row.source || meta.tainted ||
          Object.keys(meta).some(k => !['beat', 'route', 'reasoningEffort', 'durationMs', 'tainted'].includes(k)) ||
          (meta.beat && !['single', 'direct', 'deep'].includes(meta.beat))) return null;
      return row;
    }

    async function dotsAssignmentCopy(store, row) {
      const { botId, role, id: messageId } = row;
      const result = await store.api('/api/proactive-bots/autonomy', {
        method: 'POST', body: { area: 'assignments', action: 'excerpt', botId, role, messageId },
      });
      const current = dotsAssignmentCandidate(store.state, botId, role);
      const text = result?.excerpt?.text;
      if (!text || !result.excerpt.stamp || store.state.selectedBotId !== botId ||
          current?.id !== messageId || current.runId !== row.runId || row.text !== current.text ||
          row.text.replace(/\r\n/g, '\n').trim() !== text) throw new Error();
      return { role, messageId, stamp: result.excerpt.stamp };
    }

    function DotsAssignmentPicker({ store, snap, botId, t, set, disabled }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState(false);
      const sequence = useRef(0);
      useEffect(() => () => { sequence.current++; }, []);
      const take = async row => {
        const id = ++sequence.current;
        setLoading(true);
        setError(false);
        try {
          const excerpt = await dotsAssignmentCopy(store, row);
          if (id !== sequence.current) return;
          const text = row.text.replace(/\r\n/g, '\n').trim();
          set(prev => prev.objective ? prev : { ...prev, objective: text, excerpt });
        } catch { if (id === sequence.current) setError(true); }
        finally { if (id === sequence.current) setLoading(false); }
      };
      const user = dotsAssignmentCandidate(snap, botId, 'user');
      const assistant = dotsAssignmentCandidate(snap, botId, 'assistant');
      return h('div', { className: 'da-stack' },
        h('div', { className: 'dots-hint', role: 'status' }, loading
          ? tr('Checking the message…', 'Проверяю сообщение…')
          : error
            ? tr('This exchange could not be copied. Try a different message or write the goal below.',
              'Не удалось скопировать реплику. Выберите другую или опишите цель своими словами.')
            : !user && !assistant
              ? tr('Write the goal in your own words. Only ordinary chat messages can be copied.',
                'Опишите цель своими словами. Скопировать можно только обычное сообщение из чата.')
              : tr('Write the goal below or copy one message. Only its text will be added.',
                'Напишите цель ниже или выберите одну реплику. В форму попадёт только её текст.')),
        (user || assistant) && h('div', { className: 'da-row' },
          user && dotsAssignmentButton(tr('My last message', 'Мой последний вопрос'), () => take(user), disabled || loading),
          assistant && dotsAssignmentButton(tr('Last answer', 'Последний ответ'), () => take(assistant), disabled || loading)));
    }

    function DotsAssignmentReview({ t, bot, title, objective, criteria, guidance, startAt, deadlineAt, cadence, zone }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const now = Date.now();
      const when = iso => dotsAssignmentFullTime(iso, t, zone);
      const heading = useRef(null);
      useEffect(() => { heading.current?.focus(); }, []);
      return h('div', { className: 'da-stack' },
        h('strong', { tabIndex: -1, ref: heading }, tr('Review the assignment', 'Проверьте поручение')),
        h('span', { className: 'da-title' }, bot.name + ' · ' + title),
        h('div', { className: 'da-note' }, objective),
        guidance && h('div', { className: 'da-note' }, tr('Guidance · ', 'Уточнение · ') + guidance),
        h('strong', null, tr('Results to check in order', 'Что проверить по шагам')),
        h('ol', { className: 'da-note' }, ...criteria.map((criterion, index) => h('li', { key: index }, criterion))),
        h('div', { className: 'da-note' }, [
          Date.parse(startAt) > now ? tr('Start · ', 'Начало · ') + when(startAt)
            : tr('Start at the next available check', 'Начало при ближайшей доступной проверке'),
          tr('Interval · ', 'Интервал · ') + cadence + tr(' min', ' мин'),
          deadlineAt ? tr('Deadline · ', 'Срок · ') + when(deadlineAt) : tr('No deadline', 'Без срока'),
          zone,
        ].join('   /   ')),
        dotsAssignmentTimingWarning(t, startAt, deadlineAt, criteria.length, cadence),
        h('div', { className: 'dots-hint' }, tr(
          'Scheduling lets the Dot work automatically while Dots is running. It can use allowed read tools and a paid model within its budget. Results need your review here or in Today.',
          'После подтверждения бот будет работать автоматически, пока запущен Dots. Возможны запросы к платной модели в пределах бюджета и чтение разрешённых данных. Проверьте результаты здесь или в «Сегодня».')));
    }

    function DotsAssignmentDialog({ bot, t, busy, editing, onClose, children }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const dialog = useRef(null);
      const [discard, setDiscard] = useState(false);
      const close = () => {
        if (busy) return;
        if (editing) setDiscard(!discard);
        else onClose();
      };
      useEffect(() => {
        const el = dialog.current;
        if (!el.open) {
          if (el.showModal) el.showModal();
          else el.open = true;
        }
        return () => el.close?.();
      }, []);
      const label = tr('Assignments', 'Поручения') + ' · ' + bot.name;
      return h('dialog', { className: 'da-dialog', ref: dialog, 'aria-label': label,
        onCancel: e => { e.preventDefault(); close(); },
        onDragEnter: e => e.stopPropagation(), onDragOver: e => { e.preventDefault(); e.stopPropagation(); },
        onDrop: e => { e.preventDefault(); e.stopPropagation(); } },
        h('style', null, assignmentCss),
        discard && h('div', { className: 'da-stack' },
          h('strong', null, tr('Discard unsaved changes?', 'Закрыть без сохранения изменений?')),
          h('div', { className: 'da-row' },
            h('button', { type: 'button', autoFocus: true, className: 'dots-btn', onClick: close },
              tr('Keep editing', 'Продолжить редактирование')),
            dotsAssignmentButton(tr('Discard and close', 'Закрыть без сохранения'), onClose, busy, 'dots-btn-danger'))),
        h('div', { className: 'da-pane', hidden: discard },
          h('div', { className: 'dots-card-head' },
            h('strong', { className: 'dots-card-title' }, label),
            dotsAssignmentButton(tr('Close', 'Закрыть'), close, busy, 'dots-btn-ghost')),
          h('div', { className: 'da-body' }, children)));
    }
