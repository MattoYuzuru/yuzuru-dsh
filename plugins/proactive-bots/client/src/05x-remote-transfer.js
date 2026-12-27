    // All imported text stays in this isolated component. Never feed an
    // external command into the normal composer, message store or Markdown.
    function DotsTransfer({ bot, store, t, initial = '', onClose }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const title = tr('Transfer discussion', 'Перенести диалог');
      const [step, setStep] = useState(initial ? 'paste' : 'home');
      const [value, setValue] = useState(initial.replace(/^\s*\/carry(?:@\w+)?(?:\s+|$)/i, ''));
      const [items, setItems] = useState([]);
      const [selected, setSelected] = useState([]);
      const [session, setSession] = useState(null);
      const [command, setCommand] = useState('');
      const [direct, setDirect] = useState(null);
      const [project, setProject] = useState(null);
      const [notice, setNotice] = useState('');
      const [busy, setBusy] = useState(false);
      const dialog = useRef(null), output = useRef(null), bottom = useRef(null);
      const live = useRef(null), sequence = useRef(0);
      const api = (op, fields = {}) => store.api('/api/proactive-bots/remote', {
        method: 'POST', body: { action: 'transfer', botId: bot.id, op, ...fields },
      });
      const erase = () => {
        sequence.current++;
        const sessionId = live.current;
        live.current = null;
        if (sessionId) void api('clear', { sessionId }).catch(() => {});
      };
      const close = () => { erase(); onClose(); };
      useEffect(() => {
        if (!dialog.current?.open) dialog.current?.showModal?.();
        return erase;
      }, []);
      useEffect(() => {
        if (!session) return;
        const timer = setTimeout(close, Math.max(0, session.expiresAt - Date.now()));
        return () => clearTimeout(timer);
      }, [session]);
      useEffect(() => {
        if (step !== 'copy' || !direct?.ticket) return;
        const timer = setTimeout(() => {
          setDirect(null);
          setNotice(tr('Open a fresh preview to send directly.', 'Для прямой отправки откройте предпросмотр заново.'));
        }, Math.max(0, direct.expiresAt - Date.now()));
        return () => clearTimeout(timer);
      }, [step, direct]);
      useEffect(() => {
        if (step === 'chat') bottom.current?.scrollIntoView?.({ block: 'nearest' });
      }, [items, step]);

      const run = async (op, body, receive) => {
        if (busy) return;
        const id = ++sequence.current;
        setBusy(true);
        setNotice('');
        try {
          const result = await api(op, { sessionId: live.current, locale: tr('en', 'ru'), ...body });
          if (id !== sequence.current) {
            if (result?.sessionId) void api('clear', { sessionId: result.sessionId }).catch(() => {});
            return;
          }
          if (!result) throw new Error();
          await receive(result);
        } catch (error) {
          if (id !== sequence.current) return;
          if (op === 'send' && !['transfer_selection', 'transfer_expired', 'transfer_unavailable', 'transfer_private'].includes(error.message)) {
            setNotice(error.message === 'transfer_destination'
              ? tr('Check the cloud bot and /desktop pairing. You can still copy manually.',
                'Проверьте облачного бота и привязку через /desktop. Можно скопировать вручную.')
              : tr('Delivery uncertain. Check Telegram before trying again. There is no automatic retry.',
                'Доставка не подтверждена. Перед повтором проверьте Telegram. Автоматического повтора нет.'));
            return;
          }
          if (step === 'copy') {
            go(session ? 'chat' : 'home');
            if (!session) setItems([]);
          }
          const errors = {
            transfer_expired: tr('This discussion expired. Close and start again.', 'Срок истёк. Закройте окно и начните заново.'),
            transfer_private: tr('Use plain text without secrets, links or private data.', 'Нужен обычный текст без секретов, ссылок и закрытых данных.'),
            transfer_size: tr('Keep up to 2,800 characters.', 'Оставьте до 2 800 знаков.'),
            transfer_project_size: tr('Shorten the goal or excerpt. Together they must fit in 2,800 characters and 6,000 bytes.',
              'Сократите цель или фрагмент. Вместе они должны уместиться в 2 800 знаков и 6 000 байт.'),
            transfer_packet: tr('Check the text and copy the complete result from Telegram again.',
              'Проверьте текст и ещё раз скопируйте итог из Telegram целиком.'),
            transfer_selection: tr('The selection changed. Select again.', 'Реплики изменились. Выберите заново.'),
            transfer_busy: tr('Finish the current request first.', 'Сначала завершите текущий запрос.'),
            transfer_budget: tr('Check the model and spending limit.', 'Проверьте модель и лимит расходов.'),
            transfer_cancelled: tr('Stopped.', 'Остановлено.'),
          };
          setNotice(Object.hasOwn(errors, error.message) ? errors[error.message] :
            tr('Check the Dot and select a direct text model. External agents are unavailable here.',
              'Проверьте собеседника и выберите текстовую модель. Внешние агенты здесь недоступны.'));
        } finally { if (id === sequence.current) setBusy(false); }
      };
      const go = next => { setNotice(''); setSelected([]); setCommand(''); setDirect(null); setProject(null); setStep(next); };
      const fromChat = () => run('list', {}, result => { setItems(result.items); go('select'); });
      const review = () => run('review', { text: value }, result => {
        live.current = result.sessionId;
        setSession({ ...result, version: 0 });
        setValue('');
        setItems([{ role: 'context', text: result.context }]);
        go('review');
      });
      const ask = () => {
        if (!value.trim() || value.length > 1800) return;
        const text = value.trim();
        void run('ask', { text, version: session.version }, result => {
          setItems(rows => [rows[0], ...[...rows.slice(1), { role: 'user', text }, { role: 'assistant', text: result.answer }].slice(-6)]);
          setSession({ ...session, version: result.version });
          setValue('');
        });
      };
      const cancel = () => { void api('cancel', { sessionId: live.current }).catch(() => {}); };
      const projectForm = () => { setNotice(''); setProject({ goal: '', note: '' }); setStep('project'); };
      const checked = (receive, ticket) => {
        const source = session ? { indexes: selected, version: session.version } : { ids: selected.map(n => items[n].id) };
        const op = project && !selected.length ? 'summary' : session ? 'copy' : 'export';
        const body = op === 'summary' ? project : project ? { ...source, goal: project.goal } : source;
        return ticket ? run('send', { ...body, ticket, source: op }, receive) : run(op, body, receive);
      };
      const prepare = () => checked(result => { setCommand(result.command); setDirect(result.direct || null); setStep('copy'); });
      const sendDirect = () => {
        if (!direct?.ticket || busy) return;
        setDirect({ ...direct, ticket: null });
        void checked(result => {
          if (!result.delivered) throw new Error();
          setNotice(tr('Sent. In Telegram, tap the button under the file within 10 minutes. No download needed.',
            'Отправлено. В течение 10 минут нажмите кнопку под файлом в Telegram. Скачивать его не нужно.'));
        }, direct.ticket);
      };
      const copy = () => checked(async result => {
        if (result.command !== command) throw new Error('transfer_selection');
        try {
          await navigator.clipboard.writeText(command);
          setNotice(project ? tr('Paste into your private Dots Cloud chat, review the cost and choose when to start.',
            'Вставьте в личный чат Dots Cloud, проверьте смету и выберите запуск.') :
            tr('Copied. Paste into your private Telegram bot chat.', 'Скопировано. Вставьте в личный чат своего бота в Telegram.'));
        } catch {
          output.current?.focus();
          output.current?.select();
          setNotice(tr('Copy the selected text manually.', 'Скопируйте выделенный текст вручную.'));
        }
      });
      const button = (text, click, primary = false, disabled = false, usable = false) => h('button', {
        type: 'button', className: 'dots-btn dots-btn-sm ' + (primary ? 'dots-btn-primary' : 'dots-btn-ghost'),
        style: { maxWidth: '100%', whiteSpace: 'normal', height: 'auto', minHeight: 34 },
        onClick: click, disabled: disabled || (busy && !usable),
      }, text);
      const hint = text => h('div', { className: 'dots-hint' }, text);
      const row = (...nodes) => h('div', { className: 'dots-actions', style: { display: 'flex', flexWrap: 'wrap', gap: 6 } }, ...nodes);
      const stack = { display: 'grid', gap: 12, minWidth: 0, overflowWrap: 'anywhere' };
      const area = { width: '100%', minWidth: 0, resize: 'vertical', boxSizing: 'border-box', fontSize: 14 };
      const input = chat => h('textarea', {
        className: 'dots-textarea', rows: chat ? 3 : 6, style: area,
        value, onChange: e => setValue(e.target.value), spellCheck: false, autoCorrect: 'off', autoComplete: 'off',
        disabled: busy, autoCapitalize: 'none', 'aria-label': chat ? tr('Your question', 'Ваш вопрос') : tr('Imported text', 'Текст для переноса'),
        placeholder: chat ? tr('Continue the discussion…', 'Продолжите обсуждение…') : tr('Paste /carry and the text…', 'Вставьте /carry с текстом…'),
        onKeyDown: e => {
          if (chat && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) { e.preventDefault(); ask(); }
        },
      });
      const who = role => ({ user: tr('You', 'Вы'), assistant: 'Dots', context: tr('Excerpt', 'Фрагмент'),
        call_summary: tr('Call summary', 'Итог звонка') })[role];
      const message = (item, index) => {
        const choose = step === 'select';
        const checked = selected.includes(index);
        return h(choose ? 'label' : 'div', { key: index, style: {
          display: 'flex', alignItems: 'start', gap: 8, lineHeight: 1.45, borderRadius: 12, padding: 11,
          background: checked || item.role === 'user' ? 'var(--dots-bubble-user)' : 'var(--dots-surface-layer)',
          cursor: choose ? 'pointer' : 'auto',
        } },
        choose && h('input', { type: 'checkbox', checked, disabled: busy || (!checked && selected.length >= 6),
          onChange: () => setSelected(list => checked ? list.filter(n => n !== index) : [...list, index]) }),
        h('div', { style: { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13 } },
          h('strong', null, who(item.role)), '\n', item.text));
      };
      const list = h('div', { style: { ...stack, maxHeight: '40vh', overflowY: 'auto', gap: 6, overscrollBehavior: 'contain' } },
        ...items.map((item, index) => step !== 'project' || selected.includes(index) ? message(item, index) : null), h('div', { ref: bottom }));
      const home = () => { erase(); setValue(''); setItems([]); setSession(null); go('home'); };
      const back = button(tr('Back', 'Назад'), () => session && step !== 'review' ? go('chat') : home());
      const duration = tr('Temporary · 20 min · no tools or Dots memory. Closing this window clears this copy.',
        'На 20 минут · без инструментов и памяти Dots. При закрытии окна эта копия удалится.');
      const outbound = step === 'paste' && /\/project_from\b/i.test(value);
      const current = step === 'home' ? [
        hint(tr('Choose messages for a discussion or cloud project. Nothing is sent automatically.',
          'Выберите реплики для обсуждения или проекта в облаке. Автоматической отправки нет.')),
        row(button(tr('To Telegram', 'В Telegram'), fromChat, true), button(tr('From Telegram', 'Из Telegram'), () => go('paste'))),
        row(button(tr('Start a project from a note', 'Свой итог для проекта'), projectForm)),
      ] : step === 'select' ? [
        hint(items.length ? tr('Select up to six messages and 2,800 characters. Review before copying.',
          'Отметьте до шести реплик, всего до 2 800 знаков. Дальше покажу точный текст.') : tr(
          'No eligible messages. Protected content, attachments and DeepDive are excluded.',
          'Подходящих реплик нет. Закрытые данные, вложения и DeepDive исключены.')),
        list, row(back, button(tr('Preview', 'Предпросмотр') + ' · ' + selected.length, prepare, true, !selected.length),
          button(tr('Cloud project', 'Проект в облаке'), projectForm, false, !selected.length)),
      ] : step === 'project' ? [
        h('strong', null, tr('Continue in Dots Cloud', 'Продолжить в Dots Cloud')),
        hint(tr('After you approve the paid plan in Telegram, the server can work with your computer off. It keeps materials until acceptance or up to 24 h.',
          'После подтверждения платного плана в Telegram сервер работает и при выключенном компьютере. Материалы хранятся до приёмки, максимум сутки.')),
        selected.length ? list : h('label', { style: stack }, tr('Your own summary without private or local-only details',
          'Краткий итог своими словами, без личных и локальных данных'),
          h('textarea', { className: 'dots-textarea', rows: 4, style: area, disabled: busy, spellCheck: false, autoComplete: 'off',
            value: project.note, onChange: e => setProject({ ...project, note: e.target.value }) })),
        h('label', { style: stack }, tr('What should the project produce?', 'Что нужно получить?'),
          h('input', { className: 'dots-input', type: 'text', style: area, disabled: busy, spellCheck: false, autoComplete: 'off',
            value: project.goal, onChange: e => setProject({ ...project, goal: e.target.value }) })),
        hint(tr('One line for the goal. Up to 2,800 characters with the excerpt. No commands or links.',
          'Цель в одну строку. Вместе с фрагментом до 2 800 знаков. Без команд и ссылок.')),
        row(button(tr('Back', 'Назад'), () => { setNotice(''); setProject(null); setStep(selected.length ? 'select' : 'home'); }),
          button(tr('Preview', 'Предпросмотр'), prepare, true, !project.goal.trim() || (!selected.length && !project.note.trim()))),
      ] : step === 'copy' ? [
        (!direct || direct.ticket) && hint(direct ? tr('Check the text and recipient. Telegram receives an encrypted file. Open it in your private chat to review it before using the model.',
          'Сверьте текст и получателя. В Telegram придёт зашифрованный файл. Откройте его кнопкой в личном чате и проверьте текст до обращения к модели.')
          : project ? tr('Review the goal and excerpt. Paste the whole command into your private Dots Cloud bot with projects enabled. A copy remains in Telegram and the clipboard.',
          'Проверьте цель и фрагмент. Вставьте команду целиком в личный чат Dots Cloud с включёнными проектами. Копия останется в Telegram и в буфере обмена.')
          : tr('Copy the entire command and paste into your personal Telegram bot. It remains in the clipboard and Telegram.',
            'Скопируйте команду целиком и вставьте в личный чат своего бота в Telegram. Текст останется в буфере обмена и в Telegram.')),
        h('textarea', { className: 'dots-textarea', value: command, ref: output, readOnly: true, rows: 7, style: area,
          'aria-label': tr('Command for Telegram', 'Команда для Telegram') }),
        direct?.ticket && row(button(tr('Send to @', 'Отправить в @') + direct.username + ' · ID ' + direct.ownerId, sendDirect, true)),
        row(button(project ? tr('Edit project', 'Изменить проект') : tr('Change selection', 'Изменить выбор'),
          () => { setStep(project ? 'project' : 'select'); setNotice(''); setCommand(''); }),
          button(tr('Copy command', 'Скопировать команду'), copy, !direct)),
      ] : step === 'paste' ? [
        hint(outbound ? tr('This command goes to your private Dots Cloud bot in Telegram. To return a result, choose “На компьютер” in /project.',
          'Эта команда для личного чата Dots Cloud в Telegram. Чтобы вернуть итог, выберите «На компьютер» в /project.')
          : tr('In your private Telegram chat, send /carry and select messages. Paste them here and review the model.',
            'В личном Telegram отправьте /carry и выберите реплики. Вставьте их сюда и проверьте модель.')),
        input(false), row(back, button(tr('Review', 'Проверить'), review, true, outbound || !value.trim())),
      ] : step === 'review' ? [
        list, hint(tr('The selected model receives this text only with your first question.', 'Выбранная модель получит текст только с первым вопросом.')),
        row(back, button(tr('Continue here', 'Продолжить здесь'), () => run('accept', {}, () => go('chat')), true)),
      ] : [
        list, input(true),
        row(button(tr('To Telegram', 'В Telegram'), () => go('select')),
          busy ? button(tr('Stop', 'Остановить'), cancel, false, false, true)
            : button(tr('Send', 'Отправить'), ask, true, !value.trim() || value.length > 1800)),
        (value.length > 1800) && hint(tr('Keep up to 1,800 characters.', 'До 1 800 знаков.')),
      ];
      return h('dialog', { ref: dialog, className: 'dots-card', 'aria-label': title,
        onCancel: e => { e.preventDefault(); close(); },
        onDrop: e => { e.preventDefault(); e.stopPropagation(); },
        style: { margin: 'auto', color: 'var(--dsw-alias-label-primary)', background: 'var(--dots-surface)',
          width: 'min(520px,92vw)', maxHeight: '86dvh', overflowY: 'auto', boxSizing: 'border-box', boxShadow: '0 12px 64px #0004' } },
      h('div', { style: stack },
        h('div', { className: 'dots-card-head' },
          h('strong', { className: 'dots-card-title' }, session ? tr('Temporary discussion', 'Временный диалог') : title),
          button(session ? tr('Delete and close', 'Удалить и закрыть') : tr('Close', 'Закрыть'), close, false, false, true)),
        h('strong', { style: { fontSize: 13 } }, bot.name || 'Dots', session ? ' · ' + session.label : '',
          session?.paid ? tr(' · paid API', ' · платный API') : ''),
        session?.rates && hint(tr('Estimate per 1M tokens · input $' + session.rates[0] + ', output $' + session.rates[1],
          'Ориентир за 1 млн токенов · вход ' + session.rates[0].toLocaleString('ru-RU', { maximumFractionDigits: 5 })
          + ' $, выход ' + session.rates[1].toLocaleString('ru-RU', { maximumFractionDigits: 5 }) + ' $')),
        session && hint(duration), notice && h('div', { className: 'dots-hint', role: 'status' }, notice),
        busy && hint(tr('Working…', 'Выполняю…')), ...current));
    }
