#!/usr/bin/env node
/** Deterministic generic CLI agent fixture for `cli-exec` tests. */
const args = process.argv.slice(2)
if (args[0] === '--version') {
  const delayMs = Number(process.env.FAKE_CLI_VERSION_DELAY_MS ?? 0)
  const finish = () => {
    const tag = process.env.FAKE_CLI_ENV_TAG ? ` env=${process.env.FAKE_CLI_ENV_TAG}` : ''
    console.log(`fake-cli 1.0.0${tag}`)
    process.exit(0)
  }
  if (delayMs > 0) setTimeout(finish, delayMs)
  else finish()
} else if (process.env.FAKE_CLI_EARLY_EXIT === '1') {
  process.stderr.write('Early exit before reading stdin\n')
  process.exit(3)
} else {
  let input = ''
  for await (const chunk of process.stdin) input += chunk.toString('utf8')
  const trimmed = input.trim()
  if (process.env.FAKE_CLI_HANG_AFTER_FIRST === '1') {
    process.stdout.write(`FIRST_CHUNK:${process.pid}\n`)
    await new Promise(r => setTimeout(r, 30_000))
    process.exit(0)
  }
  if (process.env.FAKE_CLI_JSONL === '1') {
    process.stdout.write(`${JSON.stringify({ reasoning: 'cli-think ' })}\n`)
    process.stdout.write(`${JSON.stringify({ text: 'CLI_JSONL_1:' })}\n`)
    // Intentionally omit trailing newline on final JSONL line to verify EOF flush!
    process.stdout.write(JSON.stringify({ delta: ` ${trimmed}` }))
    if (process.env.FAKE_CLI_FAIL_AFTER_PARTIAL === '1') {
      process.stderr.write('cli crashed after partial output\n')
      process.exit(9)
    }
    process.exit(0)
  }
  if (process.env.FAKE_CLI_FAIL_AFTER_PARTIAL === '1') {
    process.stdout.write(`PARTIAL: ${trimmed}`)
    process.stderr.write('cli boom after partial text\n')
    process.exit(7)
  }
  console.log(`CLI_OUT: ${trimmed}`)
}
