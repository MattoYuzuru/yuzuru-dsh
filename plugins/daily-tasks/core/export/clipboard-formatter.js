/**
 * Clipboard & text list formatter (Strategy).
 *
 * Produces dual-MIME (`text/html` + `text/plain`), pure Markdown, or Unicode
 * combining-strikethrough plain text so completed tasks stay genuinely crossed
 * out when pasted into Telegram, Time, Apple Notes, Notion, Google Docs,
 * Slack, Obsidian, or plain text fields.
 */

import { ValidationError } from '../domain/errors.js'

export const CLIPBOARD_FORMATS = Object.freeze(['bullets', 'numbered', 'checkboxes', 'standup'])
export const STRIKE_STYLES = Object.freeze(['rich', 'markdown', 'unicode'])
export const EXPORT_FILTERS = Object.freeze(['all', 'open', 'done'])

const COMBINING_STROKE = '\u0336'
const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('und', { granularity: 'grapheme' })
  : null
const SKIP_STRIKE_RE = /^[\s\p{Cc}\p{Cf}\p{M}]+$|[\u0336\u200D\uFE0F\u20E3\p{Extended_Pictographic}\p{Regional_Indicator}]/u

/**
 * Convert plain text into Unicode combining-strikethrough text (works in plain-text
 * fields that ignore both HTML and Markdown, such as Telegram plain paste or Time).
 * Uses grapheme segmentation and skips whitespace, combining-only marks, and emoji/ZWJ
 * clusters so emojis and word spacing stay clean.
 * @param {string} text
 * @returns {string}
 */
export function toUnicodeStrikethrough(text) {
  const input = String(text ?? '')
  if (!input) return ''
  let out = ''
  const segments = GRAPHEME_SEGMENTER
    ? GRAPHEME_SEGMENTER.segment(input)
    : Array.from(input, segment => ({ segment }))
  for (const { segment } of segments) {
    if (SKIP_STRIKE_RE.test(segment)) {
      out += segment
    } else {
      out += segment + COMBINING_STROKE
    }
  }
  return out
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function filterItems(items, filter) {
  if (filter === 'open') return items.filter(item => item.status === 'open')
  if (filter === 'done') return items.filter(item => item.status === 'done')
  return items
}

function decorateLabel(item, options) {
  const parts = []
  if (options.includeTime && item.schedule?.startTime) {
    parts.push(`[${item.schedule.startTime}]`)
  }
  parts.push(item.title)
  if (options.includeTags && Array.isArray(item.tags) && item.tags.length > 0) {
    parts.push(item.tags.map(tag => `#${tag}`).join(' '))
  }
  return parts.join(' ')
}

function formatPlainItemText(item, options) {
  const label = decorateLabel(item, options)
  if (item.status !== 'done') return label
  if (options.strikeStyle === 'unicode') {
    return toUnicodeStrikethrough(label)
  }
  return `~~${label}~~`
}

function formatHtmlItemText(item, options) {
  const escaped = escapeHtml(decorateLabel(item, options))
  if (item.status !== 'done') return escaped
  return `<s style="text-decoration:line-through;opacity:0.65">${escaped}</s>`
}

export class ClipboardFormatter {
  /**
   * Render one or more days into clipboard-ready `{ plain, html, itemCount, format, strikeStyle, filter }`.
   * @param {Array<{ dateKey: string, items: Array<object> }>} days
   * @param {{ format?: string, strikeStyle?: string, filter?: string, includeHeader?: boolean, includeTime?: boolean, includeTags?: boolean }} [options]
   */
  format(days, options = {}) {
    const format = options.format ?? 'bullets'
    const strikeStyle = options.strikeStyle ?? 'unicode'
    const filter = options.filter ?? 'all'
    if (!CLIPBOARD_FORMATS.includes(format)) {
      throw new ValidationError(`Unsupported clipboard format ${JSON.stringify(format)}`)
    }
    if (!STRIKE_STYLES.includes(strikeStyle)) {
      throw new ValidationError(`Unsupported strikeStyle ${JSON.stringify(strikeStyle)}`)
    }
    if (!EXPORT_FILTERS.includes(filter)) {
      throw new ValidationError(`Unsupported filter ${JSON.stringify(filter)}`)
    }

    const opts = {
      format,
      strikeStyle,
      filter,
      includeHeader: options.includeHeader ?? (days.length > 1 || format === 'standup'),
      includeTime: options.includeTime === true,
      includeTags: options.includeTags === true,
    }

    const plainBlocks = []
    const htmlBlocks = []
    let itemCount = 0

    for (const day of days) {
      const filtered = filterItems(day.items ?? [], filter)
      if (days.length > 1 && filtered.length === 0) continue
      itemCount += filtered.length

      if (format === 'standup') {
        const block = this.#renderStandupDay(day.dateKey, filtered, opts)
        plainBlocks.push(block.plain)
        htmlBlocks.push(block.html)
      } else {
        const block = this.#renderListDay(day.dateKey, filtered, opts)
        plainBlocks.push(block.plain)
        htmlBlocks.push(block.html)
      }
    }

    const plain = plainBlocks.join('\n\n')
    const joinedHtml = htmlBlocks.filter(Boolean).join('\n')
    const html = strikeStyle === 'rich' && itemCount > 0 && joinedHtml.length > 0
      ? `<meta charset="utf-8">\n${joinedHtml}`
      : null

    return {
      format,
      strikeStyle,
      filter,
      itemCount,
      plain,
      html,
      mimeTypes: html ? ['text/html', 'text/plain'] : ['text/plain'],
    }
  }

  #renderListDay(dateKey, items, opts) {
    const plainLines = []
    const htmlParts = []

    if (opts.includeHeader) {
      plainLines.push(`### ${dateKey}`)
      htmlParts.push(`<p><strong>${escapeHtml(dateKey)}</strong></p>`)
    }

    if (items.length === 0) {
      return {
        plain: plainLines.join('\n'),
        html: htmlParts.join(''),
      }
    }

    const listTag = opts.format === 'numbered' ? 'ol' : 'ul'
    const htmlItems = []

    items.forEach((item, idx) => {
      const plainItem = formatPlainItemText(item, opts)
      const htmlItem = formatHtmlItemText(item, opts)

      if (opts.format === 'numbered') {
        plainLines.push(`${idx + 1}. ${plainItem}`)
        htmlItems.push(`<li>${htmlItem}</li>`)
      } else if (opts.format === 'checkboxes') {
        const box = item.status === 'done' ? '[x]' : '[ ]'
        const glyph = item.status === 'done' ? '☑ ' : '☐ '
        plainLines.push(`- ${box} ${plainItem}`)
        htmlItems.push(`<li>${glyph}${htmlItem}</li>`)
      } else {
        plainLines.push(`- ${plainItem}`)
        htmlItems.push(`<li>${htmlItem}</li>`)
      }
    })

    htmlParts.push(`<${listTag}>${htmlItems.join('')}</${listTag}>`)
    return {
      plain: plainLines.join('\n'),
      html: htmlParts.join(''),
    }
  }

  #renderStandupDay(dateKey, items, opts) {
    const done = items.filter(i => i.status === 'done')
    const open = items.filter(i => i.status !== 'done')
    const plainLines = [`## ${dateKey} (${done.length}/${items.length})`]
    const htmlParts = [`<p><strong>${escapeHtml(dateKey)} (${done.length}/${items.length})</strong></p>`]

    if (done.length > 0) {
      plainLines.push('Done:')
      htmlParts.push('<p><strong>Done:</strong></p><ul>')
      for (const item of done) {
        plainLines.push(`- ${formatPlainItemText(item, opts)}`)
        htmlParts.push(`<li>${formatHtmlItemText(item, opts)}</li>`)
      }
      htmlParts.push('</ul>')
    }

    if (open.length > 0) {
      if (done.length > 0) plainLines.push('')
      plainLines.push('Open:')
      htmlParts.push('<p><strong>Open:</strong></p><ul>')
      for (const item of open) {
        plainLines.push(`- ${formatPlainItemText(item, opts)}`)
        htmlParts.push(`<li>${formatHtmlItemText(item, opts)}</li>`)
      }
      htmlParts.push('</ul>')
    }

    return {
      plain: plainLines.join('\n'),
      html: htmlParts.join(''),
    }
  }
}
