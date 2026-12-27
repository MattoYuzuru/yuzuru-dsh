import { sha256Hex } from '../shared/hash.js';

function normalized(text) {
  return String(text ?? '').toLowerCase().normalize('NFKC').replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
}

// Only an explicitly named deadline with a separated date/time can close the
// previous slot. Exams, unrelated events and prose retain independent records.
export function deadlineSlot(value) {
  const match = /^(?:у меня |мой |my |i have (?:an? )?)?(?:дедлайн|deadline)\s+(?:(?:по|для|for)\s+)?([\p{L}\p{N}][\p{L}\p{N} _.-]{0,80}?)(?:\s*:\s+|\s+(?:[—–-]|is)\s+)(.+)$/u.exec(normalized(value));
  if (!match || !/(?:\d|^(?:today|tomorrow|(?:next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|cancell?ed|сегодня|завтра|отменен)(?!\p{L}))/u.test(match[2])) return null;
  return deadlineKey(match[1]);
}

function deadlineKey(name) {
  return name && /\p{L}/u.test(name) ? 'deadline:' + sha256Hex(name.trim()) : null;
}

export function requestedDeadline(query) {
  const match = /^(?:(?:when is|what is|what['’]s|remind me(?: of)?) (?:my |the )?deadline for|(?:когда|какой|напомни) (?:у меня |мне |мой )?дедлайн (?:по|для)) ([\p{L}\p{N}][\p{L}\p{N} _.-]{0,80}?)\s*[?.!]*$/u.exec(normalized(query));
  return deadlineKey(match?.[1]);
}
