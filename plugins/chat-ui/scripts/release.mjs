import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const output = 'dist'
mkdirSync(output, { recursive: true })
const run = (bin, ...args) => execFileSync(bin, args, { stdio: 'inherit' })
run(process.execPath, 'scripts/a2ui-compile.mjs', '--check')
run('npm', 'run', 'check')
run('npm', 'test')
run('npm', 'run', 'build')
run('npm', 'pack', '--silent', '--pack-destination', output)
process.chdir(output)
const files = readdirSync('.').filter(f => /\.tgz$/.test(f)).sort()
writeFileSync('SHA256SUMS', files.map(f => createHash('sha256').update(readFileSync(f)).digest('hex') + '  ' + f + '\n').join(''))
