/**
 * ExportRegistry (Strategy Pattern Coordinator).
 *
 * Unifies clipboard formatting, Obsidian Markdown export & vault saving,
 * RFC 5545 `.ics` calendar export, and Google/Outlook quick links behind
 * one consistent interface shared by HTTP routes, Agent tools, and Slash commands.
 */

import { ValidationError } from '../domain/errors.js'
import { CLIPBOARD_FORMATS, ClipboardFormatter } from './clipboard-formatter.js'
import { ObsidianMarkdownExporter } from './markdown-exporter.js'
import { IcsCalendarExporter } from './ics-exporter.js'
import { CalendarLinkBuilder } from './calendar-links.js'
import { HostClipboardBridge } from './macos-bridge.js'

export const ALL_EXPORT_FORMATS = Object.freeze([
  ...CLIPBOARD_FORMATS,
  'markdown',
  'obsidian',
  'ics',
  'calendar_links',
])

export class ExportRegistry {
  /**
   * @param {import('../service/checklist-service.js').ChecklistService} service
   * @param {{ clipboardFormatter?: ClipboardFormatter, markdownExporter?: ObsidianMarkdownExporter, icsExporter?: IcsCalendarExporter, linkBuilder?: CalendarLinkBuilder, clipboardBridge?: HostClipboardBridge }} [deps]
   */
  constructor(service, deps = {}) {
    this.service = service
    this.clipboardFormatter = deps.clipboardFormatter ?? new ClipboardFormatter()
    this.markdownExporter = deps.markdownExporter ?? new ObsidianMarkdownExporter()
    this.icsExporter = deps.icsExporter ?? new IcsCalendarExporter()
    this.linkBuilder = deps.linkBuilder ?? new CalendarLinkBuilder()
    this.clipboardBridge = deps.clipboardBridge ?? new HostClipboardBridge()
  }

  /**
   * Resolve target day(s) for single-day or multi-day range export.
   */
  #resolveDays(request) {
    if (request.from || request.to) {
      const from = this.service.resolveDate(request.from ?? request.date)
      const to = this.service.resolveDate(request.to ?? request.from ?? request.date)
      const range = this.service.listRange({
        from,
        to,
        status: request.filter ?? 'all',
        tag: request.tag,
        workspace: request.workspace,
      })
      return {
        scope: 'range',
        from: range.from,
        to: range.to,
        days: range.days,
      }
    }
    const day = this.service.getDay(request.date, {
      includeRollover: false,
      status: request.filter ?? 'all',
      tag: request.tag,
      workspace: request.workspace,
    })
    return {
      scope: 'day',
      dateKey: day.dateKey,
      days: [day],
    }
  }

  /**
   * Execute an export request and optionally copy to system clipboard or save to Obsidian vault.
   * @param {object} request
   * @param {AbortSignal} [signal]
   */
  async export(request = {}, signal) {
    const settings = this.service.getSettings()
    const format = request.format ?? settings.defaultCopyFormat ?? 'bullets'
    if (!ALL_EXPORT_FORMATS.includes(format)) {
      throw new ValidationError(
        `Unsupported export format ${JSON.stringify(format)}; expected one of ${ALL_EXPORT_FORMATS.join(', ')}`,
      )
    }

    const filter = request.filter ?? 'all'
    const resolved = this.#resolveDays(request)
    let result

    if (CLIPBOARD_FORMATS.includes(format)) {
      const strikeStyle = request.strikeStyle ?? settings.defaultCopyStyle ?? 'unicode'
      const formatted = this.clipboardFormatter.format(resolved.days, {
        format,
        strikeStyle,
        filter,
        includeHeader: request.includeHeader,
        includeTime: request.includeTime,
        includeTags: request.includeTags,
      })
      result = {
        ...resolved,
        ...formatted,
        content: formatted.plain,
        mimeType: 'text/plain; charset=utf-8',
      }
    } else if (format === 'markdown' || format === 'obsidian') {
      const rendered = this.markdownExporter.render(resolved.days, {
        filter,
        includeFrontmatter: request.includeFrontmatter !== false,
        defaultSlotDurationMin: settings.defaultSlotDurationMin,
        filenameTemplate: settings.obsidianFilenameTemplate,
      })
      result = {
        ...resolved,
        ...rendered,
        plain: rendered.content,
        html: null,
      }
      if (request.saveToObsidian === true) {
        result.obsidianSave = await this.markdownExporter.saveToVault(rendered, settings, {
          writeMode: request.writeMode ?? 'append',
        })
      }
    } else if (format === 'ics') {
      const exported = this.icsExporter.export(resolved.days, {
        mode: request.icsMode ?? 'vevent',
        filter,
        autoSchedule: request.autoSchedule === true,
        defaultSlotDurationMin: settings.defaultSlotDurationMin,
        defaultDayStartTime: settings.defaultDayStartTime,
        timeZone: request.timeZone,
        now: this.service.now(),
      })
      result = {
        ...resolved,
        ...exported,
        plain: exported.content,
        html: null,
      }
    } else {
      const built = this.linkBuilder.forDays(resolved.days, {
        filter,
        defaultSlotDurationMin: settings.defaultSlotDurationMin,
        timeZone: request.timeZone,
      })
      result = {
        ...resolved,
        ...built,
        plain: built.links.map(l => `- ${l.title}\n  Google: ${l.googleCalendarUrl}\n  Outlook: ${l.outlookWebUrl}`).join('\n'),
        html: null,
      }
    }

    if (request.copyToClipboard === true) {
      const plainText = result.plain ?? result.content ?? ''
      if ((result.itemCount ?? 0) === 0 || !String(plainText).trim()) {
        result.clipboard = { copied: false, reason: 'empty' }
      } else {
        const clipboard = await this.clipboardBridge.copy(
          { plain: plainText, html: result.html ?? null },
          signal,
        )
        result.clipboard = clipboard
        this.service.notifyClipboardCopied({
          format: result.format,
          strikeStyle: result.strikeStyle ?? 'plain',
          itemCount: result.itemCount ?? 0,
          mode: clipboard.mode,
          dateKey: resolved.dateKey ?? `${resolved.from}..${resolved.to}`,
          clientCopyId: typeof request.clientCopyId === 'string' ? request.clientCopyId : null,
        })
      }
    }

    return result
  }
}
