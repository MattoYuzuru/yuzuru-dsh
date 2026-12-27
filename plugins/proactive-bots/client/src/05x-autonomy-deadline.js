    // Only the visible goal of a new chat assignment can supply a date.
    // One deadline clause at either edge of a short instruction. A bare
    // "tomorrow at 5" might be an event or a start, so require a due marker.
    const assignmentMonthsRu = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
    const assignmentMonthsEn = 'january february march april may june july august september october november december'.split(' ');
    const assignmentDayPattern = /сегодня|завтра|послезавтра|завтрашнему дню|today|tomorrow|the day after tomorrow|\d{4}-\d{2}-\d{2}|\d{1,2} [а-яёa-z]+ \d{4}(?: года)?|[a-z]+ \d{1,2},? \d{4}/u;
    const assignmentTimePattern = /(?:(?<at>в|к|до|at|by) )?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?(?: ?(?<period>am|pm))?/u;
    const assignmentDueClause = new RegExp([
      /(?:^| )(?:(?<label>срок|дедлайн|deadline|due): *)?(?:(?<by>к|до|by) )?/,
      '(?<day>' + assignmentDayPattern.source + '),? ', assignmentTimePattern, /(?=$|,? )/,
    ].map(part => part.source ?? part).join(''), 'u');
    const assignmentActions = new Set((
      'подготовь подготовьте подготовить составь составьте составить собери соберите собрать сделай сделайте сделать ' +
      'напиши напишите написать сравни сравните сравнить проверь проверьте проверить сверить сверь разберись разбери разобрать ' +
      'проанализируй проанализировать оформи оформить посчитай посчитать обнови обновить закончи закончить ' +
      'prepare draft write compile gather collect make create build finish complete compare review check analyze analyse update summarize summarise'
    ).split(' '));
    const assignmentDueExclusions = new Set([
      ...assignmentMonthsRu, ...assignmentMonthsEn,
      ...('к до или либо если ли не нет ни никогда кроме пример например якобы вчера сегодня завтра послезавтра утром вечером полдень полночь ' +
        'пн вт ср чт пт сб вс среду среда среды среде мск москве москвы времени словами ' +
        'by or if not no never except unless example from until before after about today tomorrow yesterday tonight morning evening noon midnight ' +
        'saying phrase quote wording timezone ' +
        'utc gmt msk et ct pt mt cet cest pst est cst mst pdt edt cdt mdt ' +
        'monday tuesday wednesday thursday friday saturday sunday mon tue wed thu fri sat sun').split(' '),
    ]);

    function dotsAssignmentDueDay(day, lang, today) {
      if (/^\d{4}-/.test(day)) return day;
      const ru = lang === 'ru';
      const relative = ru ? ['сегодня', 'завтра', 'послезавтра'] : ['today', 'tomorrow', 'the day after tomorrow'];
      const days = relative.indexOf(day === 'завтрашнему дню' ? 'завтра' : day);
      if (days >= 0) {
        // Add calendar days to a civil date, never 24 hours to the current instant.
        return new Date(Date.parse(today + 'T00:00Z') + days * 86400000).toISOString().slice(0, 10);
      }
      let [d, month, year, extra] = day.replace(',', '').split(' ');
      if (!ru && extra) return null;
      if (!ru && /^\D/.test(d)) [month, d] = [d, month];
      const m = (ru ? assignmentMonthsRu : assignmentMonthsEn).indexOf(month) + 1;
      return m ? year + '-' + String(m).padStart(2, '0') + '-' + d.padStart(2, '0') : null;
    }

    // Abstain on alternatives, references to another time, requests about
    // events or examples, and constraints that might change the intent.
    function dotsAssignmentDueContext(task, form) {
      if (task) {
        const request = task.replace(/^(?:пожалуйста|прошу|please),? /u, '');
        const words = request.split(' ');
        if (!assignmentActions.has(words[0]) || words.length < 2 || !/^[а-яёa-z0-9 -]+$/u.test(request)) return false;
      }
      const rest = [task, form.title, form.criteria, form.guidance].join(' ').toLowerCase();
      if (/\d[.:/-]\d|\d *(?:am|pm|час)|\d{4}|\d *(?:–|—|to) *\d|(?:^| )(?:с|в|at|after|после) \d/u.test(rest)) return false;
      const words = rest.match(/[а-яёa-z]+/gu) || [];
      return !words.some(word => assignmentDueExclusions.has(word) ||
        /^(?:срок|дедлайн|отмен|начн|начат|старт|понедельник|вторник|четверг|пятниц|суббот|воскресен|часов|московск|напом|рейс|поезд|встреч|доставк|просьб|фраз|цитат)/u.test(word) ||
        /^(?:deadline|due|cancel|start|begin|remind|arriv|flight|train|meeting|deliver)/u.test(word));
    }

    function dotsAssignmentTime({ hour, minute, period }, ru) {
      if (period ? ru || +hour < 1 || +hour > 12 : !minute || +hour > 23) return null;
      if (!ru && !period && hour.length !== 2) return null;
      const hours = period ? +hour % 12 + (period === 'pm' ? 12 : 0) : +hour;
      return String(hours).padStart(2, '0') + ':' + (minute || '00');
    }

    function dotsAssignmentDeadline(form, zone, now = Date.now()) {
      // A copied message may be days old or written by someone else.
      if (form.deadline || form.excerpt || !form.objective || form.objective.length > 4000) return null;
      const text = form.objective.trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[.!]$/, '');
      const match = assignmentDueClause.exec(text);
      if (!match) return null;
      const before = text.slice(0, match.index).replace(/[,.]$/, '');
      const after = text.slice(match.index + match[0].length).replace(/^,? /, '');
      if ((before && after) || !dotsAssignmentDueContext(before || after, form)) return null;
      const { label, by, day, at } = match.groups;
      if (!label && !by && !['к', 'до', 'by'].includes(at)) return null;
      const markers = [label, by, at].join('');
      const ru = /[а-я]/u.test(markers);
      if (ru && /[a-z]/.test(markers)) return null;
      if (day === 'завтрашнему дню' && by !== 'к') return null;
      const time = dotsAssignmentTime(match.groups, ru);
      const date = dotsAssignmentDueDay(day, ru ? 'ru' : 'en', dotsCivilMinute(now, zone).slice(0, 10));
      if (!date || !time) return null;
      const value = date + 'T' + time;
      const instant = dotsAssignmentInstant(value, zone);
      const start = dotsAssignmentInstant(form.start, zone);
      if (!instant || start === undefined || Date.parse(instant) <= Math.max(now, Date.parse(start) || 0)) return null;
      return { value, instant };
    }

    function dotsAssignmentFullTime(instant, t, zone) {
      if (!Number.isFinite(Date.parse(instant))) return formatDateTime(instant, t, zone);
      return new Intl.DateTimeFormat(detectLocaleLang(t), { timeZone: zone, year: 'numeric', month: 'short',
        day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(Date.parse(instant));
    }
