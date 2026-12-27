    // Only the directly submitted, single-sentence text may qualify. An
    // imperative, a reminder, or a reply about a past promise isn't a signal.
    const commitmentLead = /^(?:(?<ru>я (?:(?:по)?обещала?|обещаю|обязуюсь|обязал(?:ся|ась))(?: (?:команде|коллегам|ребятам|руководителю))?)|i(?: have|['’]ve)? promised to|i promise to) /iu;
    // A verb alone is too broad: "make a payment", "prepare dinner" and
    // "prepare a report as a joke" do not describe work to offer here.
    // Accept one named output, not arbitrary text between verb and date.
    const commitmentOutputs = {
      ru: new Set((
        'отчёт отчет обзор сводку список заметку заметки статью план материалы таблицу презентацию слайды текст ' +
        'варианты смету итоги цены журнал данные выводы результаты расчёт расчет расчёты расчеты анализ конспект ' +
        'резюме черновик тезисы документ документы справку предложение проект инструкцию задачи требования код'
      ).split(' ')),
      en: new Set((
        'report brief summary outline notes note plan list options prices findings feedback totals slides presentation ' +
        'article proposal draft data results figures document documents paper agenda requirements analysis review ' +
        'budget spreadsheet table estimates estimate comparison checklist research code tasks costs recommendations'
      ).split(' ')),
    };

    function dotsCommitmentTask(task, ru) {
      if (!dotsAssignmentDueContext(task, {})) return false;
      const verb = task.split(' ', 1)[0];
      if (ru ? !/^[а-яё]+ть$/u.test(verb) : !/^[a-z]+$/u.test(verb)) return false;
      const rest = task.slice(verb.length + 1);
      if (ru) {
        const output = rest.replace(/^(?:краткий|краткую|краткие|итоговый|итоговую|итоговые|новый|новую|новые) /u, '')
          .replace(/ (?:проекта|по проекту|за (?:день|неделю|месяц|квартал|год))$/u, '');
        return commitmentOutputs.ru.has(output);
      }
      const output = rest.replace(/^(?:a|an|the|my|our) /u, '')
        .replace(/^(?:short|new|final|project|weekly|monthly|quarterly|annual|team|research) /u, '')
        .replace(/ (?:for the project|for the team|for the week)$/u, '');
      return commitmentOutputs.en.has(output);
    }
    const commitmentWeekdays = {
      'к': 'воскресенью понедельнику вторнику среде четвергу пятнице субботе'.split(' '),
      'до': 'воскресенья понедельника вторника среды четверга пятницы субботы'.split(' '),
      by: 'sunday monday tuesday wednesday thursday friday saturday'.split(' '),
    };
    const commitmentClause = new RegExp(
      '^(?<task>.+?) (?:(?<by>к|до|by) )?(?<day>' + assignmentDayPattern.source + '|' +
      Object.values(commitmentWeekdays).flat().join('|') + ')(?:,? ' + assignmentTimePattern.source + ')?$', 'u');

    function dotsCommitmentDay({ by, day }, ru, today) {
      const weekday = commitmentWeekdays[by]?.indexOf(day) ?? -1;
      if (weekday < 0) return dotsAssignmentDueDay(day, ru ? 'ru' : 'en', today);
      const date = new Date(today + 'T00:00Z');
      const days = (weekday - date.getUTCDay() + 7) % 7;
      if (!days) return null; // Could mean today or next week.
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    }

    function dotsCommitment(value, sent, zone, now = Date.now()) {
      if (typeof value !== 'string' || value.length > 260 || /[\r\n]/u.test(value) ||
          !Number.isFinite(sent) || sent > now || !zone) return null;
      const text = value.trim().replace(/ +/g, ' ').replace(/[.!]$/, '');
      const lead = commitmentLead.exec(text);
      if (!lead) return null;
      const ru = Boolean(lead.groups.ru);
      const objective = text.slice(lead[0].length);
      const clause = commitmentClause.exec(objective.toLowerCase());
      if (!clause) return null;
      const { task, by, at, day, hour } = clause.groups;
      if (!by && !['к', 'до', 'by'].includes(at)) return null;
      if (day === 'завтрашнему дню' && by !== 'к') return null;
      if ([by, at].some(word => word && ru !== /[а-я]/u.test(word))) return null;
      if (!dotsCommitmentTask(task, ru)) return null;
      const today = dotsCivilMinute(sent, zone).slice(0, 10);
      const date = dotsCommitmentDay(clause.groups, ru, today);
      const dayMs = Date.parse(date + 'T00:00Z');
      if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== date ||
          date < dotsCivilMinute(now, zone).slice(0, 10) || dayMs - Date.parse(today + 'T00:00Z') > 7 * 86400000) return null;
      const goal = objective[0].toUpperCase() + objective.slice(1);
      const result = { objective: goal, task, date };
      if (!hour) return result; // Never invent a time for a date.
      const time = dotsAssignmentTime(clause.groups, ru);
      const minute = date + 'T' + time;
      const instant = time && dotsAssignmentInstant(minute, zone);
      return instant && Date.parse(instant) > now && Date.parse(instant) - sent <= 7 * 86400000
        ? { ...result, value: minute, instant } : null;
    }

    function dotsCommitmentDate(offer, t) {
      // Render a civil date as such. A day without a time has no instant.
      return new Intl.DateTimeFormat(detectLocaleLang(t), { weekday: 'long', month: 'long', day: 'numeric',
        year: 'numeric', timeZone: 'UTC' }).format(Date.parse(offer.date + 'T00:00Z'));
    }

    // A user supplies the time of day. A bare date never becomes a deadline
    // on its own. Leave an existing explicit date untouched after any edits.
    function dotsCommitmentDayField(initial, form, zone, now = Date.now()) {
      const offer = initial?.commitment;
      if (!offer || offer.instant || !offer.date || form.objective !== initial.objective ||
          form.excerpt !== initial.excerpt || !dotsAssignmentDueContext(offer.task, form)) return null;
      const date = offer.date;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < dotsCivilMinute(now, zone).slice(0, 10) ||
          (form.deadline && !form.deadline.startsWith(date + 'T'))) return null;
      return date;
    }

    function dotsCommitmentDeadline(initial, form, zone) {
      const offer = initial?.commitment;
      if (!offer?.instant || form.objective !== initial.objective || form.excerpt !== initial.excerpt ||
          form.deadline || !dotsAssignmentDueContext(offer.task, form)) return null;
      const start = dotsAssignmentInstant(form.start, zone);
      return start !== undefined && Date.parse(offer.instant) > Math.max(Date.now(), Date.parse(start) || 0) ? offer : null;
    }

    function dotsCommitmentCurrent(snap, source) {
      const row = dotsAssignmentCandidate(snap, source.botId, 'user');
      if (row?.id !== source.id || row.runId !== source.runId || row.text !== source.text ||
          row.createdAt !== source.createdAt || snap.selectedBotId !== source.botId ||
          snap.initiativeRevision !== source.revision || snap.settings?.defaultTimezone !== source.zone) return false;
      const normalize = value => String(value || '').trim().toLowerCase().replaceAll('ё', 'е')
        .replace(/[.!]$/, '').replace(/\s+/g, ' ');
      const known = [source.text, source.offer.objective, source.offer.task].map(normalize);
      return !snap.missions?.some(m => m.botId === row.botId && m.assignment &&
        (Date.parse(m.createdAt) >= Date.parse(row.createdAt) || known.includes(normalize(m.objective)) ||
          known.includes(normalize(m.title))));
    }

    // A reference to the *response to this composer's own send*, never a
    // search through the transcript. Switching chats or correcting ends it.
    function useDotsCommitment({ store, snap, bot, blocked }) {
      const [source, setSource] = useState(null);
      const zone = snap.settings?.defaultTimezone;
      const generation = store.generation;
      const dismiss = () => setSource(null);
      const stale = source && (source.botId !== bot.id || generation !== source.generation ||
        bot.status !== 'active' || bot.revision !== source.botRevision || snap.settings?.revision !== source.settingsRevision ||
        blocked || !dotsCommitmentCurrent(snap, source));
      useEffect(() => { if (stale) dismiss(); }, [stale]);
      const sent = (turn, text) => {
        const row = turn?.userMessage;
        if (turn?.steered || row?.role !== 'user' || row.botId !== bot.id || !row.runId || !row.id ||
            row.text !== text || row.metadata?.source || row.metadata?.tainted || row.attachments?.length ||
            row.dryRun || store.disposed || generation !== store.generation) return;
        const offer = dotsCommitment(text, Date.parse(row.createdAt), zone);
        if (!offer) return;
        const candidate = { ...row, zone, generation, offer, revision: snap.initiativeRevision,
          botRevision: bot.revision, settingsRevision: snap.settings?.revision };
        if (dotsCommitmentCurrent(store.state, candidate)) setSource(candidate);
      };
      return { source: stale || snap.runningBotIds?.[bot.id] ? null : source, sent, dismiss };
    }

    function DotsCommitmentOffer({ source, store, t, dismiss, open }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [permission, setPermission] = useState(null);
      const [busy, setBusy] = useState(false);
      const live = useRef(false);
      const { id: messageId, botId, zone, offer } = source;
      const check = () => store.api('/api/proactive-bots/autonomy', {
        method: 'POST', body: { area: 'initiative', action: 'check_commitment', botId, messageId },
      });
      const current = () => live.current && !store.disposed && source.generation === store.generation &&
        !document.hidden && dotsCommitmentCurrent(store.state, source);
      const expires = result => Math.min(result?.expiresAt, Date.parse(offer.instant) || Infinity);
      const valid = result => result?.stamp && result.version && result.zone === zone && expires(result) > Date.now()
        && offer.date >= dotsCivilMinute(Date.now(), zone).slice(0, 10);
      useEffect(() => {
        let stopped = false, timer;
        live.current = true;
        const forget = () => { live.current = false; dismiss(); };
        if (!current()) forget();
        else check().then(result => {
          if (stopped) return;
          if (!current() || !valid(result)) { forget(); return; }
          setPermission(result);
          timer = setTimeout(forget, expires(result) - Date.now());
        }).catch(() => { if (!stopped) forget(); });
        document.addEventListener('visibilitychange', forget);
        return () => {
          stopped = true;
          live.current = false;
          clearTimeout(timer);
          document.removeEventListener('visibilitychange', forget);
        };
      }, [source]);
      if (!permission) return null;
      const start = async () => {
        if (busy || !current()) return;
        setBusy(true);
        try {
          const fresh = await check();
          if (!current()) return;
          if (!valid(fresh) || permission.stamp !== fresh.stamp || permission.version !== fresh.version) throw new Error();
          const excerpt = await dotsAssignmentCopy(store, source);
          if (!current()) return;
          if (!valid(fresh) || excerpt.stamp !== permission.stamp) throw new Error();
          open({ objective: offer.objective, commitment: offer, excerpt });
        } catch {
          if (current()) store.showToast(tr('Suggestion unavailable. You can still open Assignments from More.',
            'Подсказка недоступна. Поручение можно создать через «Ещё».'), 'info');
        } finally { if (live.current) dismiss(); }
      };
      const label = tr('Draft an assignment', 'Черновик поручения');
      const hide = tr('Hide this suggestion', 'Скрыть подсказку');
      return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', minWidth: 0 } },
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy, onClick: start,
          style: { whiteSpace: 'normal', minWidth: 0, minHeight: 26, height: 'auto', overflowWrap: 'anywhere' }, 'aria-haspopup': 'dialog',
          title: label + ' · ' + dotsCommitmentDate(offer, t) }, label),
        h('button', { type: 'button', className: 'dots-icon-btn dots-icon-btn-xs', title: hide, 'aria-label': hide,
          onClick: dismiss }, h(SmallIcon, { kind: 'close', size: 14 })));
    }
