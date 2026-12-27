// A small, closed grammar. The only possible result is a time and a plain
// note for an owner-reviewed draft. Never turn speech into a slash command.
import { parseReminder } from './reminder-time.js'
import { projectText } from './remote-shared/carry.js'
import { shouldSkipMemory } from './memory-choices.js'

const imperative = /^(?:пожалуйста[,.:!]?\s+|please[,.:!]?\s+)?(напомни(?:те)?|remind\s+me)(?![\p{L}\p{N}_])/iu
const recall = /^(?:как|когда|где|кто|что|како[йеяю]|какие|зачем|почему|сколько|чем|о ч[её]м|how|where|why|who|what|when|which)(?!\p{L})/iu
const lead = /^(?:через|сегодня|завтра|ежедневно|каждый день|в|in|today|tomorrow|daily|every day|at)[,.:]?\s+|^\d{1,2}[:.]\d{2}(?:\s|$)/iu
const timed = /(?:^|\s)(?:через|вчера|сегодня|завтра|послезавтра|ежедневно|кажд\p{L}*|еженедельно|утром|вечером|позже|потом|yesterday|today|tomorrow|daily|every|later|\d+)(?!\p{L})/iu
const punctuation = /^[,.!:;—–\s]+/u
const plain = value => value.replaceAll('\u0301', '').replace(/\s+/gu, ' ').trim()

// Shared by admission and output/transfer filtering. A question asking for
// information ("напомни, как...") remains an ordinary conversation.
export function reminderIntent(value) {
  if (typeof value !== 'string') return
  const phrase = plain(value)
  const start = imperative.exec(phrase)
  if (!start) return
  const en = /^remind/iu.test(start[1])
  let body = phrase.slice(start[0].length).replace(punctuation, '')
  body = body.replace(/^(?:(?:пожалуйста|мне|please)(?!\p{L})[,.!:;—–\s]*){1,2}/iu, '')
  if (recall.test(body) || body && !lead.test(body) && !timed.test(body) && !/^(?:\p{L}+ть(?:ся)?|to)(?!\p{L})/iu.test(body)) return
  return { en, body }
}

// Imported text can carry a role prefix, or be framed as a transfer.
// It is never a source of actionable input, including in the next turn.
export function hasReminder(value, untrusted = false) {
  if (typeof value !== 'string') return false
  const speech = plain(value)
  if (untrusted || shouldSkipMemory(speech.replace(/[.,!?…:;—–]+/gu, ' '))) {
    const index = speech.search(/(?:напомни(?:те)?|remind me|\/remind)(?!\p{L})/iu)
    if (index >= 0 && (speech[index] === '/' || reminderIntent(speech.slice(index)))) return true
  }
  return value.split(/[\r\n]/u).some(line => {
    const text = line.trim().replace(/^(?:вы|you|dots|звонок|call)\s*[·:]\s*/iu, '')
    return /^\/remind\b/iu.test(text) || reminderIntent(text)
  })
}

export function privateReminder(value, scrub) {
  const spoken = plain(value).replace(/[.,!?…:;—–]+/gu, ' ')
  return !projectText(value, scrub, 480) || shouldSkipMemory(value) || shouldSkipMemory(spoken)
    || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
}

const numbers = new Map()
for (const words of [
  'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать',
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen',
]) words.split(' ').forEach((word, i) => numbers.set(word, i))
for (const words of ['двадцать тридцать сорок пятьдесят шестьдесят', 'twenty thirty forty fifty sixty']) {
  words.split(' ').forEach((word, i) => numbers.set(word, 20 + i * 10))
}
for (const word of ['одну', 'одна', 'an', 'a']) numbers.set(word, 1)
numbers.set('две', 2)

function number(words) {
  if (/^\d{1,5}$/.test(words[0])) return Number(words.shift())
  let value = numbers.get(words[0])
  if (value == null) return
  words.shift()
  const unit = numbers.get(words[0])
  if (value >= 20 && unit >= 1 && unit <= 9) value += numbers.get(words.shift())
  return value
}

const minutes = /^(?:минут(?:у|ы|а)?|мин|м|minutes?|mins?|m)$/u
const hours = /^(?:час(?:а|ов)?|ч|hours?|hrs?|h)$/u
const days = /^(?:день|дня|дней|д|days?|d)$/u

function duration(words) {
  words.shift()
  if (words[0] === 'полчаса') { words.shift(); return '30м' }
  if (words[0] === 'полтора' && words[1] === 'часа') { words.splice(0, 2); return '90м' }
  const value = ['минуту', 'час', 'день'].includes(words[0]) ? 1 : number(words)
  if (!value) return
  const unit = words.shift()
  if (minutes.test(unit)) return value + 'м'
  if (days.test(unit)) return value + 'д'
  if (!hours.test(unit)) return
  const joined = ['и', 'and'].includes(words[0])
  if (joined) words.shift()
  const extra = number(words)
  if (extra == null) return joined ? undefined : value + 'ч'
  if (extra <= 59 && minutes.test(words.shift())) return (value * 60 + extra) + 'м'
}

const dates = {
  сегодня: 'сегодня', today: 'сегодня', завтра: 'завтра', tomorrow: 'завтра',
  ежедневно: 'ежедневно', daily: 'ежедневно',
}

function clock(words) {
  if (words[0] === 'каждый' && words[1] === 'день' || words[0] === 'every' && words[1] === 'day') {
    words.splice(0, 2, 'daily')
  }
  const date = Object.hasOwn(dates, words[0]) ? dates[words.shift()] : ''
  if (['в', 'at'].includes(words[0])) words.shift()
  const compact = /^(\d{1,2}(?:[:.]\d{2})?)(am|pm)$/u.exec(words[0])
  if (compact) words.splice(0, 1, compact[1], compact[2])
  const digits = /^(\d{1,2})[:.](\d\d)$/.exec(words[0])
  let h, m
  if (digits) {
    words.shift()
    h = Number(digits[1])
    m = Number(digits[2])
  } else {
    h = number(words)
    if (hours.test(words[0])) words.shift()
    const zero = ['ноль', 'zero', 'oh'].includes(words[0])
    if (zero) words.shift()
    if (minutes.test(words[0])) return
    m = number(words)
    if (zero && !(m >= 0 && m <= 9)) return
    m ??= 0
    if (minutes.test(words[0])) words.shift()
  }
  if (!(h >= 0 && h < 24 && m < 60)) return
  if (['утра', 'утром', 'дня', 'днём', 'днем', 'вечера', 'вечером', 'ночи', 'ночью', 'am', 'pm'].includes(words[0])) {
    const period = words.shift()
    if (!h || h > 12 || h === 12 && /^(?:утр|вечер)/u.test(period)) return
    h = h % 12 + (/^(?:дн|вечер|pm)/u.test(period) ? 12 : 0)
  }
  return (date ? date + ' ' : '') + h + ':' + String(m).padStart(2, '0')
}

// Do not bury a second time, a timezone or an exception to a recurring
// schedule in the note. Ask for a simpler request instead.
function ambiguous(text) {
  if (!/[\p{L}\p{N}]/u.test(text) || hasReminder(text)) return true
  if (/^(?:[+-]?\d|[-–—]|или|либо|и|до|после|около|примерно|утра|вечера|ночи|дня|по|с половиной|позже|потом|am|pm|or|and|until)(?!\p{L})/iu.test(text)) return true
  if (/\d[:.]\d\d|(?:^|\s)(?:через|завтра|сегодня|ежедневно|каждый день|daily|every day|tomorrow|today|кроме|по будням|по выходным|мск|utc|gmt|weekdays|weekends|except)(?!\p{L})/iu.test(text)) return true
  const words = text.toLowerCase().split(' ')
  return words.some((word, i) => (i === 0 || ['в', 'at', 'in'].includes(words[i - 1]))
    && (numbers.has(word) || /^\d/.test(word)))
}

export function parseNaturalReminder({ body, en }, zone, sentAt) {
  if (!body || body.length > 480) return
  // The time must be one contiguous phrase at the start or end.
  const tail = !lead.test(body) && (/\s+(?:через|сегодня|завтра|ежедневно|каждый день|in|today|tomorrow|daily|every day)[,.:]?\s+/iu.exec(body)
    || /\s+(?:в|at)\s+/iu.exec(body))
  const time = tail ? body.slice(tail.index).trim() : body
  if (!lead.test(time)) return
  const original = time.split(' ')
  const words = original.map(w => w.toLowerCase().replace(/[,.:!;—–]+$/u, ''))
  const relative = ['через', 'in'].includes(words[0])
  const compact = relative && /^(\d+)([а-яa-z]+)$/u.exec(words[1])
  if (compact) words.splice(1, 1, compact[1], compact[2])
  const when = relative ? duration(words) : clock(words)
  if (!when || tail && words.length) return
  let text = tail ? body.slice(0, tail.index).replace(/[,;—–]+$/u, '')
    : original.slice(original.length - words.length).join(' ').replace(punctuation, '')
  if (en) text = text.replace(/^to\s+/iu, '')
  if (ambiguous(text)) return
  const task = parseReminder(when + ' ' + text, zone, sentAt)
  if (!task) return
  // A slow transcript, queue or confirmation must never shift the deadline
  // the owner approves. Legacy /remind still counts from confirmation.
  delete task.delay
  return task
}
