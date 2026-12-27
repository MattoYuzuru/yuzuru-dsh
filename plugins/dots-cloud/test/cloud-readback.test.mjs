import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localReadback, readbackText } from '../src/cloud-readback.js'
import { telegramReadback } from '../src/telegram-readback.js'

const config = { enabled: true, voice: 'natasha' }
const safe = 'Аудио из текста'
const pcm = `test -z "$DOTS_PRIVATE" && [ "$PWD" = / ] || exit 1
[ "$1" = "-IB" ] && [ "$#" = 3 ] || exit 2
[ "$(cat)" = "Аудио из текста" ] || exit 3
dd if=/dev/zero bs=5000 count=1 2>/dev/null`
const encode = `case "$*" in *"-protocol_whitelist pipe -f s16le -ar 22050"*"libopus"*"ogg pipe:1") ;; *) exit 2 ;; esac
test "$(wc -c | tr -d ' ')" = 5000 || exit 3
printf 'OggS%024dOpusHead' 0`

function fixture(t, worker = pcm, encoder = encode) {
  const root = mkdtempSync(join(tmpdir(), 'dots-readback-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const file = (name, data) => {
    const path = join(root, name)
    writeFileSync(path, data, { mode: 0o700 })
    return path
  }
  const manifest = ['ru_RU-natasha-medium.onnx', 'ru_RU-natasha-medium.onnx.json'].map(name => {
    file(name, name)
    return createHash('sha256').update(name).digest('hex') + '  ' + name
  })
  file('voices.sha256', manifest.join('\n'))
  return {
    worker: file('speak.py', 'placeholder'), python: file('python', '#!/bin/sh\nset -e\n' + worker),
    ffmpeg: file('ffmpeg', '#!/bin/sh\nset -e\n' + encoder), models: root,
  }
}

test('Prepares bounded Russian prose, without raw markup, code, phoneme blocks or web addresses', () => {
  const { text } = readbackText('**Встреча** в 09:05. 1\u202f270 рублей. [Описание](https://example.org) \n' +
    '`skip` ```js\nprivate\n``` [[ no ]] <tag> x@example.org')
  assert.equal(text, 'Встреча в девять ноль пять. 1270 рублей. Описание no')
  assert.equal(readbackText('Часы 12:00.').text, 'Часы двенадцать ноль ноль.')
  for (const omitted of ['Личный [REDACTED]', 'secret only', 'пароль: условный', 'без памяти', '```пример```']) {
    assert.equal(readbackText(omitted), undefined)
  }
  const clipped = readbackText('Много слов. '.repeat(400))
  assert.ok(clipped.excerpt && clipped.text.length <= 1200)
})

test('Requires explicit bool and pinned voice + metadata. No arbitrary models, program names or shell text', async t => {
  const runtime = fixture(t)
  assert.equal(await localReadback({ enabled: 'true', voice: 'natasha' }, runtime), undefined)
  assert.equal(await localReadback({ enabled: true, voice: '../other' }, runtime), undefined)
  const say = await localReadback({ ...config, python: 'other' }, runtime)
  process.env.DOTS_PRIVATE = 'fixture'
  try {
    assert.equal((await say(safe)).toString().slice(-8), 'OpusHead')
    for (const invalid of ['а'.repeat(1201), '[[hidden]]', '<audio>']) await assert.rejects(say(invalid))
  } finally { delete process.env.DOTS_PRIVATE }
  writeFileSync(join(runtime.models, 'ru_RU-natasha-medium.onnx.json'), 'changed')
  assert.equal(await localReadback(config, runtime), undefined)
  const second = fixture(t)
  writeFileSync(join(second.models, 'ru_RU-natasha-medium.onnx'), 'changed')
  assert.equal(await localReadback(config, second), undefined)
})

test('Worker exits and encoding errors hide diagnostics. One job, bounded bytes and cancellation', async t => {
  for (const runtime of [
    fixture(t, 'echo secret >&2; exit 1'), fixture(t, pcm, 'cat >/dev/null; echo OggSinvalid'),
    fixture(t, pcm, 'dd if=/dev/zero bs=65536 count=20 2>/dev/null'),
    fixture(t, 'dd if=/dev/zero bs=65536 count=140 2>/dev/null'),
  ]) {
    const say = await localReadback(config, runtime)
    await assert.rejects(say(safe), { message: 'readback unavailable' })
  }
  const say = await localReadback(config, fixture(t, 'exec /bin/sleep 15'))
  const slow = assert.rejects(say(safe, AbortSignal.timeout(100)), { message: 'readback unavailable' })
  await assert.rejects(say(safe), { message: 'readback unavailable' })
  await slow
  const working = await localReadback(config, fixture(t))
  assert.ok(await working(safe))
})

test('Fresh process has no access to an old reply or its callback', () => {
  const controls = { ownerId: '42', now: Date.now, ready: () => true }
  const first = telegramReadback(controls)
  const speech = first.prepare({ text: safe, readback: { check: () => true } })
  first.remember(speech, 5)
  first.clear()
  const restarted = telegramReadback(controls)
  assert.match(restarted.request({ buttonId: 5 }), /Нет свежего/)
})
