    // The server returns only eligible ids and categories. Render words from
    // this live transcript; never post a transcript, a model answer or an image.
    function DotsCallReview({ store, call, t }) {
      const { callId, botId } = call;
      const [view, setView] = useState(null);
      const [writing, setWriting] = useState(false);
      const [notice, setNotice] = useState('');
      const current = useRef({ active:false, seq:0, saving:false, pendingRefresh:false });
      const latest = call.transcript.findLast(row => !row.isPartial)?.id;
      const owns = () => {
        const live = store.state.call;
        return current.current.active && live?.active && live.callId === callId && live.botId === botId &&
          !live.voiceInChat && !live.changingChannel && !live.onHold;
      };
      const request = async (turnId, mark) => {
        if (!owns() || current.current.saving) return;
        const seq = ++current.current.seq;
        if (turnId) {
          current.current.saving = true;
          setWriting(true);
          setNotice('');
        }
        let result;
        try {
          result = turnId
            ? await store.sendCallControl('mark_turn', { botId, role:'user', turnId, mark })
            : await store.sendCallControl('mark_options', { botId });
        } catch { /* Leave an explicit retry. */ }
        if (turnId) {
          current.current.saving = false;
          if (current.current.active) setWriting(false);
        }
        if (!owns() || seq !== current.current.seq) {
          if (turnId && current.current.pendingRefresh) {
            current.current.pendingRefresh = false;
            void request();
          }
          return;
        }
        if (!result?.ok || result.botId !== botId || result.callId !== callId || !Array.isArray(result.rows)) {
          setNotice(dotsText(t, 'Could not verify the selection. Refresh and try again.', 'Не удалось проверить отметку. Обновите список и попробуйте ещё раз.'));
          return;
        }
        setView(result);
        if (turnId) {
          setNotice(result.reason === 'full'
            ? dotsText(t, 'Remove one item first.', 'Сначала снимите одну отметку.')
            : !result.enabled ? '' : mark
              ? dotsText(t, 'Marked for the summary.', 'Отмечено для итогов.')
              : dotsText(t, 'Mark removed.', 'Отметка снята.'));
          if (current.current.pendingRefresh) {
            current.current.pendingRefresh = false;
            void request();
          }
        }
      };
      useEffect(() => {
        current.current.active = true;
        return () => { current.current.active = false; current.current.seq++; };
      }, [callId, botId]);
      useEffect(() => {
        if (current.current.saving) {
          current.current.pendingRefresh = true;
          return;
        }
        current.current.pendingRefresh = false;
        void request();
      }, [callId, botId, latest]);
      const count = view?.rows.filter(row => row.mark).length ?? 0;
      const option = (value, en, ru) => h('option', { value }, dotsText(t, en, ru));
      return h('section', { style:{ padding:'0 12px 8px', overflowY:'auto', maxHeight:'42%', flexShrink:0 },
        'aria-label':dotsText(t, 'Call summary', 'Итоги звонка') },
        h('div', { style:{ display:'flex', alignItems:'center', gap:6 } },
          h('strong', { style:{ flex:1 } }, dotsText(t, 'Include in summary', 'Добавить в итоги'),
            view?.enabled ? ' · ' + count + '/' + view.capacity : ''),
          h('button', { type:'button', className:'dots-btn dots-btn-sm', disabled:writing, onClick:() => { setNotice(''); void request(); } },
            dotsText(t, 'Refresh', 'Обновить'))),
        h('div', { role:'status', className:'dots-hint' }, notice || (!view ? dotsText(t, 'Checking…', 'Проверяю…') :
          view.enabled ? '' : dotsText(t, 'Marks are unavailable in this mode.', 'В этом режиме отметки недоступны.'))),
        view?.enabled ? h('div', { className:'dots-hint', style:{ padding:'4px 0' } },
          dotsText(t, 'Mark a short phrase or say “Mark decision: Friday”. Marked items replace the automatic summary in this chat when the call ends. No tasks start.',
            'Отметьте короткую фразу или скажите «Отметь решение — в пятницу». При завершении звонка эти пункты заменят автосводку в чате. Задачи не запускаются.')) : null,
        view?.enabled ? [...view.rows].reverse().map(({ turnId, mark }, i) => {
          const text = call.transcript.find(row => row.turnId === turnId && row.role === 'user' && !row.isPartial)?.text;
          if (!text && !mark) return null;
          const label = text || dotsText(t, 'Earlier phrase ', 'Ранняя реплика ') + (view.rows.length - i);
          return h('label', { key:turnId, style:{ display:'flex', alignItems:'center', gap:6, padding:'4px 0' } },
            h('span', { style:{ flex:1, fontSize:12, overflowWrap:'anywhere' } }, label),
            h('select', { className:'dots-input', value:mark || '', disabled:writing, style:{ maxWidth:'46%', width:'auto' },
              onChange:e => void request(turnId, e.target.value || null) },
              option('', 'Unmarked', 'Без отметки'), option('decision', 'Decision', 'Решение'),
              option('question', 'Open question', 'Вопрос'), option('step', 'Next step', 'Следующий шаг')));
        }) : null,
        view?.enabled && !view.rows.length ? h('div', { className:'dots-hint' },
          dotsText(t, 'Your recent phrases will appear here. Character limit: ', 'Здесь появятся ваши недавние реплики. Лимит знаков — ') + view.limit) : null);
    }
