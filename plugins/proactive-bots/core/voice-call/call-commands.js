// Only final, direct requests to this Dot are executable. No control headers,
// partial transcripts, model output or remembered text enter this parser.
const HANGUP = /^(?:(?:заверши(?:ть|м)?|закончи(?:ть|м)?|прекрати(?:ть|м)?|отключи(?:ть|м)?|останови(?:ть|м)?|сбрось|сбросить|сбросим|закрой|закрыть|закроем|прерви|прервать|завершай|заканчивай|завершаем|заканчиваем)\s+(?:(?:наш|этот|текущий|голосовой)\s+){0,2}(?:звонок|вызов|разговор|созвон)|(?:положи(?:ть|м)?|клади|брось|повесь|повесить|повесим)\s+трубку|(?:отключись|отключайся|отключимся|отбой)|(?:end|terminate|finish|stop|disconnect|close|leave)\s+(?:(?:the|our|this|current|voice|phone)\s+){0,3}(?:call|conversation)|hang\s*up(?:\s+(?:the\s+)?(?:phone|call))?)$/iu;
const REQUEST = /^(?:мог(?:ла)? бы ты|можешь(?: ли)?(?: ты)?|ты можешь|не мог(?:ла)? бы ты|давай(?:те)?|прошу|пожалуйста|спасибо|ладно|хорошо|вс[её]|окей|слушай|а|ну|эй|dots|дотс|прайм|prime|please|can you|could you|would you|will you|let['’]s|okay|ok|thanks|thank you|hey)[\s,!.?—–-]+/iu;
const NOTE_VERB = /^(напиши|написать|запиши|записать|добавь|добавить|скинь|скинуть|пришли|прислать|отправь|отправить|продублируй|продублировать|сохрани|сохранить|зафиксируй|оставь|закинь|перекинь|опубликуй|write|post|put|save|send|add|drop|copy|share|paste|note)\s+(.*)$/isu;
const DESTINATION = /(?:^|\s+)(?:в\s+(?:(?:наш|этот|текущий|нашем|этом|текущем|личный|личном|dots|дотс)\s+){0,2}чат[е]?|(?:in|into|to)\s+(?:(?:the|our|this|current|dots)\s+){0,3}chat)(?:\s+(?:dots|дотс))?(?=$|[\s:,.!?—–-])/iu;
const EXTERNAL = /(?:^|\s)(?:telegram|телеграм\p{L}*|ватсап\p{L}*|whats?app|slack|дискорд\p{L}*|discord|тг|tg|@\w+)(?=$|[\s:,.!?])/iu;
const GENERATE = /^(?:(?:a|an|the|short|brief|quick|simple|detailed|коротк\p{L}*|кратк\p{L}*|подробн\p{L}*|небольш\p{L}*)\s+){0,3}(?:план|список|чек[- ]?лист|инструкци[ию]|письмо|стих\p{L}*|пример|рецепт|шаги|ответ на|что[- ]нибудь|что[- ]то|как|почему|checklist|plan|list|steps|message about|poem|recipe|instructions|example|something|how|why)(?=$|[\s,.!?])/iu;
const SUMMARY = /^(?:(?:кратк\p{L}*|коротк\p{L}*|a|the|quick|short|brief)\s+){0,3}(?:резюме|итог[и]?|саммари|конспект|выжимк[ау]|сводк[ау]|о ч[её]м (?:мы )?говорили|что (?:мы )?обсудили|summary|recap|what we discussed)(?:\s+(?:(?:нашего|этого|по|по нашему|of|the|our|this)\s+){0,3}(?:звонк[ау]|разговор[ау]|созвон[ау]|беседы|call|conversation|discussion))?$/iu;

export function parseCallCommand(value, botName = '', { allowShortHangup = false } = {}) {
  let text = String(value ?? '').trim();
  if (!text || text.length > 32_000) return null;
  text = text.replace(/[ \t]+/gu, ' ');
  const name = String(botName ?? '').trim().toLowerCase();
  // Bound prefix stripping and preserve the original case of dictated content.
  for (let i = 0; i < 6; i++) {
    const rest = text.replace(REQUEST, '');
    if (rest !== text) text = rest;
    else if (name && text.slice(0, name.length).toLowerCase() === name && /^[\s,!.]/u.test(text.slice(name.length))) {
      text = text.slice(name.length).replace(/^[\s,!.]+/u, '');
    } else break;
  }
  const bare = text.replace(/[\s.,!?…]+$/u, '').replace(/(?:[\s,]+(?:пожалуйста|сейчас|спасибо|please|now|thanks)){1,3}$/iu, '');
  const direct = bare.replace(/[, ]+пожалуйста[, ]+/iu, ' ');
  if (HANGUP.test(direct) || (allowShortHangup && /^заверши$/iu.test(direct))) return { kind: 'hangup' };
  if (/^(?:без памяти(?:,? не сохраняй(?: детали| разговор)?)?|не (?:сохраняй|запоминай|записывай)(?: (?:этот |наш )?(?:разговор|звонок|это))?|off the record|do not (?:save|store|remember)(?: this(?: call)?)?)$/iu.test(direct)) {
    return { kind:'private' };
  }
  const marker = /^(?:отметь|запиши в итоги(?: звонка)?|mark|add to (?:the )?call summary)\s+(решение|следующий шаг|(?:открытый )?вопрос|decision|next step|(?:open )?question)[\s:,.—–-]+(.+)$/iu.exec(text);
  if (marker && /[\p{L}\p{N}]/u.test(marker[2])) {
    const mark = /решение|decision/iu.test(marker[1]) ? 'decision' : /шаг|step/iu.test(marker[1]) ? 'step' : 'question';
    return { kind:'mark', mark, text:marker[2] };
  }
  // Only surface the local controls. A transcript can never approve a window,
  // capture a screen, choose an external chat or turn the microphone back on.
  if (/^в чат$/iu.test(direct)) return { kind:'chat_handoff' };
  if (/^(?:(?:перейди|перейд[её]м|вернись|верн[её]мся|переключись|продолжим|продолжи) (?:в|на) (?:(?:этот|наш|текстовый) )?чат(?:е)?|(?:switch to|move to|continue in|go back to) (?:the |our )?(?:text )?chat)$/iu.test(direct)) {
    return { kind: 'chat_handoff' };
  }
  if (/^(?:(?:посмотри|взгляни|глянь) на (?:мой )?экран|(?:покажу|показать|поделиться) (?:тебе )?экран(?:ом)?|(?:look at|check|share) (?:my |the )?screen)$/iu.test(direct)) {
    return { kind: 'review_window' };
  }

  const command = NOTE_VERB.exec(text.replace(/^([\p{L}]+),\s*/u, '$1 '));
  if (!command) return null;
  const [, verb, rest] = command;
  const target = DESTINATION.exec(rest);
  if (!target) return null;
  const before = rest.slice(0, target.index).trim()
    .replace(/^(?:(?:мне|сюда|пожалуйста|me|please)(?:[\s,]+|$)){1,3}/iu, '')
    .replace(/[,\s]+(?:мне|сюда|пожалуйста|please)$/iu, '').trim();
  const tail = rest.slice(target.index + target[0].length);
  // “в чат Telegram” or “in the chat with …” never creates a local receipt.
  if (EXTERNAL.test(before) || (!/^\s*[:—–]/u.test(tail) && (EXTERNAL.test(tail) ||
      /^\s+(?:with|of|с|для|группы|команды)\s+/iu.test(tail)))) return null;
  const after = tail.replace(/^[\s:,.!?—–-]+/u, '').replace(/^(?:пожалуйста|please)(?:[,\s]+|$)/iu, '');
  const payload = [before, after].filter(Boolean).join(' ').trim();
  if (/^\s*[:—–]/u.test(tail) && after) {
    return { kind: 'note', source: 'literal', text: unquote(after) };
  }
  const subject = payload.replace(/[\s.,!?…]+$/u, '').replace(/(?:[\s,]+(?:пожалуйста|please))$/iu, '');
  if (!subject || /^(?:(?:вот )?это|это вс[её]|то,? что ты сказал[аи]?|последнее|this|that|it|what you just said)$/iu.test(subject)) {
    return { kind: 'note', source: 'last' };
  }
  if (/^(?:(?:твой|свой|последний|предыдущий|этот|весь|your|the|last|previous|whole)\s+){0,3}(?:ответ|сообщение|answer|reply|response)$/iu.test(subject)) {
    return { kind: 'note', source: 'assistant' };
  }
  if (/^(?:то,? что я (?:только что )?сказал[а]?|мо[её] (?:последнее )?сообщение|мою (?:последнюю )?фразу|мои слова|what I (?:just )?said|my (?:last )?message)$/iu.test(subject)) {
    return { kind: 'note', source: 'user' };
  }
  if (SUMMARY.test(subject)) return { kind: 'note', source: 'summary' };
  if (/^(?:напиши|написать|write|post)$/iu.test(verb) && GENERATE.test(subject)) {
    return { kind: 'note', source: 'compose', text: subject };
  }
  return { kind: 'note', source: 'literal', text: unquote(payload.replace(/^(?:что|that)\s+/iu, '')) };
}

function unquote(text) {
  return text.replace(/^(?:«(.+)»|“(.+)”|"(.+)")[.!?]?$/su, '$1$2$3');
}

export function noteFromTranscript(command, transcript) {
  if (command.source === 'literal') return command.text;
  return transcript.findLast(item => !item.callCommand && item.text?.trim() &&
    (command.source === 'last' || item.role === command.source))?.text ?? '';
}
