import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { InMemoryChecklistRepository } from '../core/storage/repository.js'
import { ChecklistService } from '../core/service/checklist-service.js'
import { ClipboardFormatter, toUnicodeStrikethrough } from '../core/export/clipboard-formatter.js'
import { ObsidianMarkdownExporter } from '../core/export/markdown-exporter.js'
import { IcsCalendarExporter, computeUtcOffsetMinutes, foldIcsLine } from '../core/export/ics-exporter.js'
import { CalendarLinkBuilder } from '../core/export/calendar-links.js'
import { HostClipboardBridge } from '../core/export/macos-bridge.js'
import { ExportRegistry } from '../core/export/registry.js'
import { ExportError, ValidationError } from '../core/domain/errors.js'

const SAMPLE_DAY = {
  dateKey: '2026-12-06',
  items: [
    {
      id: 'task-1',
      title: 'Провести ревью PR',
      notes: 'Check error paths\nand tests',
      status: 'open',
      priority: 'high',
      tags: ['work', 'review'],
      schedule: { startTime: '11:00', durationMin: 60, allDay: false },
      linkedWorkspace: 'deepseek-harness',
      completedAt: null,
    },
    {
      id: 'task-2',
      title: 'Обновить зависимости',
      notes: '',
      status: 'done',
      priority: 'normal',
      tags: ['maintenance'],
      schedule: null,
      linkedWorkspace: null,
      completedAt: '2026-12-06T08:30:00.000Z',
    },
    {
      id: 'task-3',
      title: 'Подготовить план спринта',
      notes: '',
      status: 'open',
      priority: 'low',
      tags: [],
      schedule: null,
      linkedWorkspace: null,
      completedAt: null,
    },
  ],
}

test('ClipboardFormatter prepends UTF-8 meta on non-empty rich HTML, returns html=null when empty, and uses grapheme-safe Unicode strikethrough', () => {
  const formatter = new ClipboardFormatter()

  // Rich dual-MIME bullets (UTF-8 <meta charset="utf-8"> + HTML <s> + Markdown ~~)
  const richBullets = formatter.format([SAMPLE_DAY], { format: 'bullets', strikeStyle: 'rich' })
  assert.deepEqual(richBullets.mimeTypes, ['text/html', 'text/plain'])
  assert.ok(richBullets.html.startsWith('<meta charset="utf-8">'), 'Rich HTML must begin with <meta charset="utf-8">')
  assert.equal(
    richBullets.plain,
    '- Провести ревью PR\n- ~~Обновить зависимости~~\n- Подготовить план спринта',
  )
  assert.match(richBullets.html, /<ul><li>Провести ревью PR<\/li><li><s [^>]*>Обновить зависимости<\/s><\/li><li>Подготовить план спринта<\/li><\/ul>/)

  // Empty filter in rich mode must NOT return '<meta charset="utf-8">'
  const emptyRich = formatter.format([{ dateKey: '2026-12-06', items: [] }], { format: 'bullets', strikeStyle: 'rich' })
  assert.equal(emptyRich.itemCount, 0)
  assert.equal(emptyRich.html, null)
  assert.deepEqual(emptyRich.mimeTypes, ['text/plain'])

  // Grapheme-safe Unicode strikethrough skips spaces, emojis, ZWJ families, flags, skin tones, and keycaps
  const struck = toUnicodeStrikethrough('Обновить зависимости')
  assert.ok(struck.includes('\u0336'))
  assert.equal(struck.includes(' \u0336'), false, 'Spaces must not receive combining strikethrough')
  const emojiStruck = toUnicodeStrikethrough('Ship 🚀 👨‍👩‍👧‍👦 🇷🇺 👍🏽 1️⃣ OK')
  assert.ok(emojiStruck.includes('🚀'), 'Rocket emoji preserved intact')
  assert.ok(emojiStruck.includes('👨‍👩‍👧‍👦'), 'ZWJ family emoji preserved intact')
  assert.ok(emojiStruck.includes('🇷🇺'), 'Flag emoji preserved intact')
  assert.ok(emojiStruck.includes('👍🏽'), 'Skin-tone modifier emoji preserved intact')
  assert.ok(emojiStruck.includes('1️⃣'), 'Keycap emoji preserved intact')
  assert.equal(emojiStruck.includes('🚀\u0336'), false)
  assert.equal(emojiStruck.includes('\u200D\u0336'), false)

  const unicodeNumbered = formatter.format([SAMPLE_DAY], { format: 'numbered', strikeStyle: 'unicode' })
  assert.equal(unicodeNumbered.html, null)
  assert.equal(
    unicodeNumbered.plain,
    `1. Провести ревью PR\n2. ${struck}\n3. Подготовить план спринта`,
  )

  // Done-only filter
  const doneOnly = formatter.format([SAMPLE_DAY], { format: 'bullets', strikeStyle: 'markdown', filter: 'done' })
  assert.equal(doneOnly.itemCount, 1)
  assert.equal(doneOnly.plain, '- ~~Обновить зависимости~~')

  // Standup format
  const standup = formatter.format([SAMPLE_DAY], { format: 'standup', strikeStyle: 'rich', includeTime: true, includeTags: true })
  assert.match(standup.plain, /## 2026-12-06 \(1\/3\)/)
  assert.match(standup.plain, /Done:\n- ~~Обновить зависимости #maintenance~~/)
  assert.match(standup.plain, /Open:\n- \[11:00\] Провести ревью PR #work #review/)
})

test('ObsidianMarkdownExporter handles $& replacement safely, defaults to append, rejects symlink target files and root/home/system vaults', async () => {
  const exporter = new ObsidianMarkdownExporter()
  const dayWithSpecials = {
    dateKey: '2026-12-06',
    items: [
      ...SAMPLE_DAY.items,
      {
        id: 'task-dollar',
        title: 'Audit regex $& and $\' and $` budget $100',
        notes: 'Keep <!-- dsh-daily-tasks:end --> literal in note',
        status: 'open',
        priority: 'normal',
        tags: [],
        schedule: null,
        linkedWorkspace: null,
        completedAt: null,
      },
    ],
  }
  const rendered = exporter.render([dayWithSpecials], { defaultSlotDurationMin: 45, filenameTemplate: '{date}.md' })
  assert.equal(rendered.filename, '2026-12-06.md')
  assert.match(rendered.content, /^---\ndate: 2026-12-06\ntype: daily-tasks/)

  const vault = await mkdtemp(join(tmpdir(), 'dsh-daily-vault-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-daily-outside-'))
  try {
    // Default writeMode is safe 'append' — and $& must NOT double the rendered body!
    const savedDefault = await exporter.saveToVault(rendered, {
      obsidianVaultPath: vault,
      obsidianFolder: 'Daily Notes',
    })
    assert.equal(savedDefault.writeMode, 'append')
    const contentDefault = await readFile(savedDefault.savedPath, 'utf8')
    assert.equal(contentDefault.split('# Daily Plan — 2026-12-06').length, 2, '$& must not duplicate body')
    assert.ok(contentDefault.includes('Audit regex $& and $\' and $` budget $100'))

    // Explicit overwrite works cleanly
    const savedOverwrite = await exporter.saveToVault(rendered, {
      obsidianVaultPath: vault,
      obsidianFolder: 'Daily Notes',
    }, { writeMode: 'overwrite' })
    assert.equal(await readFile(savedOverwrite.savedPath, 'utf8'), rendered.content)

    // Prepend custom user prose and test idempotent append (even when note contains end marker!)
    await writeFile(savedDefault.savedPath, '# My Daily Journal\n\nMorning thoughts.\n', 'utf8')
    await exporter.saveToVault(rendered, {
      obsidianVaultPath: vault,
      obsidianFolder: 'Daily Notes',
    }, { writeMode: 'append' })
    await exporter.saveToVault(rendered, {
      obsidianVaultPath: vault,
      obsidianFolder: 'Daily Notes',
    }, { writeMode: 'append' })
    const afterAppend2 = await readFile(savedDefault.savedPath, 'utf8')
    assert.match(afterAppend2, /Morning thoughts\./)
    assert.equal(afterAppend2.split('<!-- dsh-daily-tasks:start -->').length, 2)

    // Symlink target FILE inside vault rejected before readFile!
    const secretFile = join(outside, 'secret.txt')
    await writeFile(secretFile, 'TOP_SECRET', 'utf8')
    const linkedNote = join(vault, 'Daily Notes', '2026-12-07.md')
    await symlink(secretFile, linkedNote)
    const rendered7 = exporter.render([{ dateKey: '2026-12-07', items: SAMPLE_DAY.items }])
    await assert.rejects(
      () => exporter.saveToVault(rendered7, { obsidianVaultPath: vault, obsidianFolder: 'Daily Notes' }, { writeMode: 'append' }),
      ValidationError,
    )

    // Traversal attack rejected
    await assert.rejects(
      () => exporter.saveToVault(rendered, { obsidianVaultPath: vault, obsidianFolder: '../escape' }),
      ValidationError,
    )

    // Symlink directory escape rejected
    await symlink(outside, join(vault, 'linked-out'))
    await assert.rejects(
      () => exporter.saveToVault(rendered, { obsidianVaultPath: vault, obsidianFolder: 'linked-out' }),
      ValidationError,
    )

    // Filesystem root, home root, and system dirs rejected with ValidationError (not swallowed as ExportError!)
    await assert.rejects(
      () => exporter.saveToVault(rendered, { obsidianVaultPath: '/', obsidianFolder: 'Notes' }),
      ValidationError,
    )
    await assert.rejects(
      () => exporter.saveToVault(rendered, { obsidianVaultPath: homedir(), obsidianFolder: 'Notes' }),
      ValidationError,
    )
    await assert.rejects(
      () => exporter.saveToVault(rendered, { obsidianVaultPath: '/etc', obsidianFolder: 'Notes' }),
      ValidationError,
    )

    // Missing vault path rejected cleanly
    await assert.rejects(
      () => exporter.saveToVault(rendered, { obsidianVaultPath: '', obsidianFolder: '' }),
      ExportError,
    )
  } finally {
    await rm(vault, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('IcsCalendarExporter emits VTIMEZONE + TZID (before VEVENT), handles UTC & half-hour zones, and clamps autoSchedule at 24:00', () => {
  const ics = new IcsCalendarExporter()

  // Line folding <= 75 UTF-8 octets with multi-byte Cyrillic
  const longLine = 'SUMMARY:' + 'Задача с очень длинным кириллическим описанием '.repeat(3)
  const folded = foldIcsLine(longLine)
  for (const part of folded.split('\r\n')) {
    assert.ok(Buffer.byteLength(part, 'utf8') <= 75, `Line exceeded 75 octets: ${Buffer.byteLength(part, 'utf8')}`)
  }

  // Locale-independent offset computation (Moscow +0300, Kolkata +0530, Kathmandu +0545, UTC 0)
  assert.equal(computeUtcOffsetMinutes('2026-12-06', 'Europe/Moscow'), 180)
  assert.equal(computeUtcOffsetMinutes('2026-12-06', 'Asia/Kolkata'), 330)
  assert.equal(computeUtcOffsetMinutes('2026-12-06', 'Asia/Kathmandu'), 345)
  assert.equal(computeUtcOffsetMinutes('2026-12-06', 'UTC'), 0)

  // VEVENT with explicit TZID + VTIMEZONE before VEVENT
  const vevent = ics.export([SAMPLE_DAY], {
    mode: 'vevent',
    autoSchedule: true,
    defaultDayStartTime: '10:00',
    defaultSlotDurationMin: 45,
    timeZone: 'Europe/Moscow',
    now: new Date('2026-12-06T07:00:00.000Z'),
  })
  assert.equal(vevent.itemCount, 3)
  assert.equal(vevent.overflowAllDayCount, 0)
  assert.match(vevent.content, /PRODID:-\/\/DeepSeek Harness\/\/Daily Plan 0\.2\.0\/\/EN/)
  assert.match(vevent.content, /X-WR-TIMEZONE:Europe\/Moscow/)
  assert.match(vevent.content, /BEGIN:VTIMEZONE\r\nTZID:Europe\/Moscow[\s\S]*TZOFFSETFROM:\+0300\r\nTZOFFSETTO:\+0300[\s\S]*END:VTIMEZONE/)
  assert.ok(vevent.content.indexOf('BEGIN:VTIMEZONE') < vevent.content.indexOf('BEGIN:VEVENT'), 'VTIMEZONE must appear before VEVENT')
  assert.match(vevent.content, /DTSTART;TZID=Europe\/Moscow:20261206T110000\r\nDTEND;TZID=Europe\/Moscow:20261206T120000/)
  assert.match(vevent.content, /DTSTART;TZID=Europe\/Moscow:20261206T100000\r\nDTEND;TZID=Europe\/Moscow:20261206T104500/)
  assert.match(vevent.content, /DTSTART;TZID=Europe\/Moscow:20261206T120000\r\nDTEND;TZID=Europe\/Moscow:20261206T124500/)

  // UTC omits VTIMEZONE and uses Z timestamps (RFC 5545 §3.2.19)
  const utcExport = ics.export([SAMPLE_DAY], { mode: 'vevent', timeZone: 'UTC', now: new Date('2026-12-06T07:00:00.000Z') })
  assert.equal(utcExport.content.includes('BEGIN:VTIMEZONE'), false)
  assert.match(utcExport.content, /DTSTART:20261206T110000Z\r\nDTEND:20261206T120000Z/)

  // Midnight clamp: starting at 23:00 with a 90m task (overflows 24:00 -> all-day) followed by a 45m task (still fits 23:00-23:45!)
  const lateDay = {
    dateKey: '2026-12-06',
    items: [
      { id: 'long-1', title: 'Long task', status: 'open', priority: 'normal', tags: [], schedule: { startTime: null, durationMin: 90, allDay: false } },
      { id: 'short-2', title: 'Short task', status: 'open', priority: 'normal', tags: [], schedule: { startTime: null, durationMin: 45, allDay: false } },
      { id: 'overflow-3', title: 'Another long', status: 'open', priority: 'normal', tags: [], schedule: { startTime: null, durationMin: 60, allDay: false } },
    ],
  }
  const clamped = ics.export([lateDay], {
    mode: 'vevent',
    autoSchedule: true,
    defaultDayStartTime: '23:00',
    defaultSlotDurationMin: 45,
    timeZone: 'Europe/Moscow',
    now: new Date('2026-12-06T07:00:00.000Z'),
  })
  assert.equal(clamped.overflowAllDayCount, 2)
  assert.doesNotMatch(clamped.content, /20261207T/, 'autoSchedule must NEVER spill timed events past 24:00 into next day')
  assert.match(clamped.content, /DTSTART;TZID=Europe\/Moscow:20261206T230000\r\nDTEND;TZID=Europe\/Moscow:20261206T234500/, 'Shorter subsequent task still fits before 24:00')

  // VTODO mode
  const vtodo = ics.export([SAMPLE_DAY], { mode: 'vtodo', timeZone: 'Europe/Moscow', now: new Date('2026-12-06T07:00:00.000Z') })
  assert.match(vtodo.content, /BEGIN:VTODO/)
  assert.match(vtodo.content, /DUE;TZID=Europe\/Moscow:20261206T110000/)
  assert.match(vtodo.content, /STATUS:COMPLETED\r\nPERCENT-COMPLETE:100\r\nCOMPLETED:20261206T083000Z/)
})

test('CalendarLinkBuilder includes Google Calendar ctz timezone param on timed events', () => {
  const builder = new CalendarLinkBuilder()
  const built = builder.forDays([SAMPLE_DAY], { defaultSlotDurationMin: 45, timeZone: 'Europe/Moscow' })
  assert.equal(built.itemCount, 3)

  const timed = built.links[0]
  assert.match(timed.googleCalendarUrl, /^https:\/\/calendar\.google\.com\/calendar\/render\?/)
  assert.ok(timed.googleCalendarUrl.includes('dates=20261206T110000%2F20261206T120000'))
  assert.ok(timed.googleCalendarUrl.includes('ctz=Europe%2FMoscow'), 'Timed Google Calendar URL must include ctz')
  assert.match(timed.outlookWebUrl, /^https:\/\/outlook\.live\.com\/calendar\/0\/deeplink\/compose\?/)

  const allDay = built.links[2]
  assert.ok(allDay.googleCalendarUrl.includes('dates=20261206%2F20261207'))
  assert.ok(allDay.outlookWebUrl.includes('allday=true'))
})

test('HostClipboardBridge ensures UTF-8 meta, skips empty clipboard wipe, honors abort without fallback, and echoes clientCopyId', async () => {
  const calls = []
  const bridge = new HostClipboardBridge({
    platform: 'darwin',
    runner: async (cmd, args, stdin) => {
      calls.push({ cmd, args, stdin })
      return { code: 0 }
    },
  })

  const repo = new InMemoryChecklistRepository()
  const service = new ChecklistService(repo, { clock: () => new Date(2026, 11, 6, 10, 0, 0) })
  await service.addTasks({
    date: '2026-12-06',
    items: [{ title: 'Ship v2', status: 'done' }, { title: 'Write docs' }],
  })

  const events = []
  service.eventBus.subscribe(ev => events.push(ev))

  const registry = new ExportRegistry(service, { clipboardBridge: bridge })

  // Empty filter must NOT call clipboardBridge or emit clipboard.copied (never wipes user clipboard!)
  const emptyExp = await registry.export({ date: '2026-12-01', copyToClipboard: true })
  assert.equal(emptyExp.itemCount, 0)
  assert.deepEqual(emptyExp.clipboard, { copied: false, reason: 'empty' })
  assert.equal(calls.length, 0)
  assert.equal(events.length, 0)

  // Non-empty copy writes dual-MIME with <meta charset="utf-8"> and echoes clientCopyId
  const exported = await registry.export({
    format: 'numbered',
    strikeStyle: 'rich',
    copyToClipboard: true,
    clientCopyId: 'win-123',
  })
  assert.equal(exported.clipboard.mode, 'dual-mime')
  assert.equal(calls.length, 1)
  const sentPayload = JSON.parse(calls[0].stdin)
  assert.ok(sentPayload.html.startsWith('<meta charset="utf-8">'))
  assert.match(sentPayload.html, /<ol>.*<s [^>]*>Ship v2<\/s>.*<\/ol>/)
  assert.equal(events.some(e => e.type === 'clipboard.copied' && e.payload.clientCopyId === 'win-123'), true)

  // Direct bridge call defensively prepends <meta charset="utf-8">
  await bridge.copy({ plain: 'привет', html: '<p>привет</p>' })
  assert.ok(JSON.parse(calls[1].stdin).html.startsWith('<meta charset="utf-8">'))

  // Aborted signal must NOT fall through from osascript to pbcopy!
  const abortCalls = []
  const abortController = new AbortController()
  const abortBridge = new HostClipboardBridge({
    platform: 'darwin',
    runner: async (cmd) => {
      abortCalls.push(cmd)
      abortController.abort()
      throw new Error('aborted')
    },
  })
  await assert.rejects(
    () => abortBridge.copy({ plain: 'hello', html: '<p>hello</p>' }, abortController.signal),
    ExportError,
  )
  assert.deepEqual(abortCalls, ['/usr/bin/osascript'], 'Aborted copy must not fall back to pbcopy')

  // Normal non-aborted JXA error still falls back cleanly to pbcopy
  const fallbackCalls = []
  const fallbackBridge = new HostClipboardBridge({
    platform: 'darwin',
    runner: async (cmd) => {
      fallbackCalls.push(cmd)
      if (cmd.includes('osascript')) throw new Error('AppKit unavailable')
      return { code: 0 }
    },
  })
  const res = await fallbackBridge.copy({ plain: 'hello', html: '<p>hello</p>' })
  assert.equal(res.mode, 'plain')
  assert.equal(res.backend, 'macos-pbcopy')
  assert.deepEqual(fallbackCalls, ['/usr/bin/osascript', '/usr/bin/pbcopy'])
})
