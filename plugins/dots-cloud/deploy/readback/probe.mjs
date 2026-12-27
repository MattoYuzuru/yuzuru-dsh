// Fixed synthetic input. Run in an isolated offline container, not via the bot.
import { readFile } from 'node:fs/promises'
import { localReadback, readbackText } from '/app/src/cloud-readback.js'

const voice = process.argv[2]
const say = await localReadback({ enabled: true, voice })
if (!say) throw new Error('Review the voice name, mounted files, permissions and SHA-256 pins.')
const text = 'Расписание на пятницу. Встреча начнётся в 14:30. Останется 1 270 рублей. '
const input = readbackText(text.repeat(process.argv[3] === 'long' ? 16 : 1))
const started = performance.now()
const bytes = await say(input.text, AbortSignal.timeout(45_000))
const peak = await readFile('/sys/fs/cgroup/memory.peak', 'utf8').catch(() => '')
console.error(JSON.stringify({ voice, characters: input.text.length, bytes: bytes.length,
  ms: Math.round(performance.now() - started), cgroupPeakBytes: Number(peak) || null }))
process.stdout.write(bytes)
