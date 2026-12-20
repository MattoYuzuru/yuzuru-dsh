/**
 * Obsidian-ready Markdown exporter with safe vault-bounded file writing.
 */

import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DailyTasksError, ExportError, ValidationError } from '../domain/errors.js'

const SECTION_START = '<!-- dsh-daily-tasks:start -->'
const SECTION_END = '<!-- dsh-daily-tasks:end -->'
const FORBIDDEN_SYSTEM_PREFIXES = ['/etc', '/private/etc', '/System', '/usr', '/bin', '/sbin']

function expandHome(inputPath) {
  const raw = String(inputPath ?? '').trim()
  if (!raw) return ''
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homedir(), raw.slice(2))
  }
  return raw
}

function formatEndTime(startTime, durationMin) {
  if (!startTime || !durationMin) return null
  const [h, m] = startTime.split(':').map(Number)
  const total = h * 60 + m + durationMin
  const endH = Math.floor(total / 60) % 24
  const endM = total % 60
  return `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`
}

function escapeYamlScalar(value) {
  const str = String(value ?? '')
  if (/^[a-zA-Z0-9._-]+$/.test(str)) return str
  return JSON.stringify(str)
}

function filterItems(items, filter) {
  if (filter === 'open') return items.filter(item => item.status === 'open')
  if (filter === 'done') return items.filter(item => item.status === 'done')
  return items
}

export class ObsidianMarkdownExporter {
  /**
   * Render one or multiple days as Obsidian-flavored Markdown with YAML frontmatter.
   * @param {Array<{ dateKey: string, items: Array<object> }>} days
   * @param {{ filter?: 'all' | 'open' | 'done', includeFrontmatter?: boolean, defaultSlotDurationMin?: number, filenameTemplate?: string }} [options]
   */
  render(days, options = {}) {
    const filter = options.filter ?? 'all'
    const includeFrontmatter = options.includeFrontmatter !== false
    const defaultSlotDurationMin = options.defaultSlotDurationMin ?? 45

    const filteredDays = days.map(day => ({
      dateKey: day.dateKey,
      items: filterItems(day.items ?? [], filter),
    }))

    const allItems = filteredDays.flatMap(d => d.items)
    const doneCount = allItems.filter(i => i.status === 'done').length
    const allTags = [...new Set(allItems.flatMap(i => i.tags ?? []))].sort()

    const singleDate = filteredDays.length === 1 ? filteredDays[0].dateKey : null
    const rangeLabel = singleDate
      ?? (filteredDays.length > 1
        ? `${filteredDays[0].dateKey}..${filteredDays[filteredDays.length - 1].dateKey}`
        : 'empty')

    const lines = []

    if (includeFrontmatter) {
      lines.push('---')
      if (singleDate) {
        lines.push(`date: ${singleDate}`)
      } else if (filteredDays.length > 1) {
        lines.push(`from: ${filteredDays[0].dateKey}`)
        lines.push(`to: ${filteredDays[filteredDays.length - 1].dateKey}`)
      }
      lines.push('type: daily-tasks')
      lines.push(`total: ${allItems.length}`)
      lines.push(`completed: ${doneCount}`)
      if (allTags.length > 0) {
        lines.push('tags:')
        for (const tag of allTags) {
          lines.push(`  - ${escapeYamlScalar(tag)}`)
        }
      }
      lines.push('---')
      lines.push('')
    }

    const bodyLines = []
    bodyLines.push(`# Daily Plan — ${rangeLabel}`)
    bodyLines.push('')
    bodyLines.push(`Progress: **${doneCount}/${allItems.length}**`)

    for (const day of filteredDays) {
      if (filteredDays.length > 1) {
        const dayDone = day.items.filter(i => i.status === 'done').length
        bodyLines.push('')
        bodyLines.push(`## ${day.dateKey} (${dayDone}/${day.items.length})`)
      }
      bodyLines.push('')
      if (day.items.length === 0) {
        bodyLines.push('_No tasks._')
        continue
      }
      for (const item of day.items) {
        const box = item.status === 'done' ? '[x]' : '[ ]'
        const title = item.status === 'done' ? `~~${item.title}~~` : item.title
        const meta = []
        if (item.schedule?.startTime) {
          const end = formatEndTime(item.schedule.startTime, item.schedule.durationMin ?? defaultSlotDurationMin)
          meta.push(end ? `🕒 ${item.schedule.startTime}–${end}` : `🕒 ${item.schedule.startTime}`)
        }
        if (item.priority === 'high') meta.push('🔺')
        else if (item.priority === 'low') meta.push('🔽')
        if (Array.isArray(item.tags) && item.tags.length > 0) {
          meta.push(item.tags.map(t => `#${t}`).join(' '))
        }
        if (item.linkedWorkspace) {
          meta.push(`\`${item.linkedWorkspace}\``)
        }
        const suffix = meta.length > 0 ? ` ${meta.join(' ')}` : ''
        bodyLines.push(`- ${box} ${title}${suffix}`)
        if (item.notes) {
          for (const noteLine of item.notes.split('\n')) {
            bodyLines.push(`  - ${noteLine}`)
          }
        }
      }
    }

    const body = bodyLines.join('\n')
    const content = [...lines, body, ''].join('\n')

    const template = options.filenameTemplate || '{date}.md'
    const fileSlug = singleDate ?? rangeLabel.replace(/\.\./g, '_to_')
    let filename = template.replaceAll('{date}', fileSlug)
    if (!filename.toLowerCase().endsWith('.md')) filename += '.md'

    return {
      format: 'obsidian',
      filename,
      mimeType: 'text/markdown; charset=utf-8',
      content,
      body,
      itemCount: allItems.length,
      doneCount,
    }
  }

  /**
   * Atomically save rendered Obsidian note inside the user's configured vault directory.
   * Enforces strict vault path containment so traversal or symlinks cannot escape.
   * @param {{ filename: string, content: string, body: string }} rendered
   * @param {{ obsidianVaultPath: string, obsidianFolder: string }} settings
   * @param {{ writeMode?: 'overwrite' | 'append' }} [options]
   */
  async saveToVault(rendered, settings, options = {}) {
    const rawVault = expandHome(settings?.obsidianVaultPath)
    if (!rawVault) {
      throw new ExportError(
        'Obsidian vault path is not configured. Set "obsidianVaultPath" in Plugins → Daily Plan.',
        { reason: 'vault_not_configured' },
        400,
      )
    }
    if (!isAbsolute(rawVault)) {
      throw new ValidationError('Obsidian vault path must be an absolute directory path')
    }

    let vaultReal
    try {
      const st = await stat(rawVault)
      if (!st.isDirectory()) {
        throw new ExportError(`Obsidian vault path is not a directory: ${rawVault}`)
      }
      vaultReal = await realpath(rawVault)
    } catch (error) {
      if (error instanceof DailyTasksError) throw error
      throw new ExportError(`Obsidian vault directory does not exist or is not accessible: ${rawVault}`)
    }

    // Reject filesystem root, user home root itself, and sensitive OS system directories.
    if (vaultReal === dirname(vaultReal)) {
      throw new ValidationError('Obsidian vault path cannot be the filesystem root directory')
    }
    let homeReal = homedir()
    try {
      homeReal = await realpath(homeReal)
    } catch {}
    if (vaultReal === homeReal) {
      throw new ValidationError('Obsidian vault path cannot be your home directory root; choose a dedicated vault subfolder')
    }
    for (const sysDir of FORBIDDEN_SYSTEM_PREFIXES) {
      if (vaultReal === sysDir || vaultReal.startsWith(sysDir + sep)) {
        throw new ValidationError(`Obsidian vault path cannot reside inside system directory ${sysDir}`)
      }
    }

    const subfolder = String(settings?.obsidianFolder ?? '').trim().replace(/^[/\\]+|[/\\]+$/g, '')
    if (subfolder.split(/[/\\]/).some(seg => seg === '..')) {
      throw new ValidationError('Obsidian subfolder must not contain ".."')
    }
    if (!rendered.filename || rendered.filename.includes('..') || rendered.filename.includes('/') || rendered.filename.includes('\\')) {
      throw new ValidationError('Invalid Obsidian export filename')
    }

    const targetDir = subfolder ? resolve(vaultReal, subfolder) : vaultReal
    if (targetDir !== vaultReal && !targetDir.startsWith(vaultReal + sep)) {
      throw new ValidationError('Target Obsidian directory escapes configured vault root')
    }

    await mkdir(targetDir, { recursive: true })
    const realTargetDir = await realpath(targetDir)
    if (realTargetDir !== vaultReal && !realTargetDir.startsWith(vaultReal + sep)) {
      throw new ValidationError('Resolved Obsidian directory escapes configured vault root via symlink')
    }

    const targetPath = join(realTargetDir, rendered.filename)
    // Inspect targetPath before reading or overwriting so symlink/non-regular file attacks cannot escape the vault.
    let targetExists = false
    try {
      const targetStat = await lstat(targetPath)
      targetExists = true
      if (targetStat.isSymbolicLink()) {
        throw new ValidationError('Target Obsidian file must not be a symlink')
      }
      if (!targetStat.isFile()) {
        throw new ExportError(`Target Obsidian path is not a regular file: ${rendered.filename}`)
      }
      const realTargetFile = await realpath(targetPath)
      if (!realTargetFile.startsWith(vaultReal + sep)) {
        throw new ValidationError('Resolved Obsidian file escapes configured vault root')
      }
    } catch (error) {
      if (error instanceof DailyTasksError) throw error
      if (error?.code !== 'ENOENT') {
        throw new ExportError(`Cannot inspect target Obsidian note: ${error?.message || String(error)}`)
      }
    }

    const writeMode = options.writeMode === 'overwrite' ? 'overwrite' : 'append'
    let finalContent = rendered.content

    if (writeMode === 'append') {
      const fenced = `${SECTION_START}\n${rendered.body}\n${SECTION_END}`
      let existing = null
      if (targetExists) {
        existing = await readFile(targetPath, 'utf8')
      }
      if (existing !== null) {
        const startIdx = existing.indexOf(SECTION_START)
        const endIdx = existing.lastIndexOf(SECTION_END)
        if (startIdx >= 0 && endIdx > startIdx) {
          finalContent = existing.slice(0, startIdx) + fenced + existing.slice(endIdx + SECTION_END.length)
        } else {
          const trimmed = existing.replace(/\s+$/, '')
          finalContent = `${trimmed}\n\n${fenced}\n`
        }
      } else {
        // Function replacer prevents `$&`, `$'`, `` $` ``, `$1` in task text from corrupting output.
        finalContent = rendered.content.replace(rendered.body, () => fenced)
      }
    }

    const tempPath = join(dirname(targetPath), `.dsh-daily-tasks-${randomUUID()}.tmp`)
    try {
      await writeFile(tempPath, finalContent, 'utf8')
      await rename(tempPath, targetPath)
    } catch (error) {
      await unlink(tempPath).catch(() => {})
      throw error
    }

    return {
      savedPath: targetPath,
      filename: rendered.filename,
      writeMode,
      bytes: Buffer.byteLength(finalContent, 'utf8'),
    }
  }
}
