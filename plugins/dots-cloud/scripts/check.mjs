#!/usr/bin/env node
/**
 * Portable `npm run check`: syntax-checks every JS/MJS file and (when bash is
 * available) validates shell scripts. Platform-only plutil validation is covered
 * by `npm test` and skipped cleanly on non-macOS.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const root = path.resolve(__dirname, '..')

function listFiles(dir, filter) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, filter))
    else if (filter(entry.name)) out.push(full)
  }
  return out
}

const jsFiles = [
  ...listFiles(path.join(root, 'src'), f => /\.m?js$/.test(f)),
  ...listFiles(path.join(root, 'bridge'), f => /\.m?js$/.test(f)),
  ...listFiles(path.join(root, 'scripts'), f => /\.m?js$/.test(f)),
  ...listFiles(path.join(root, 'test'), f => /\.m?js$/.test(f)),
].sort()

for (const file of jsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
}

const shFiles = [
  ...listFiles(path.join(root, 'deploy'), f => f.endsWith('.sh')),
  ...listFiles(path.join(root, 'scripts'), f => f.endsWith('.sh')),
].sort()

let shChecked = 0
let shSkipped = false
try {
  execFileSync('bash', ['--version'], { stdio: 'ignore' })
  for (const file of shFiles) {
    execFileSync('bash', ['-n', file], { stdio: 'inherit' })
    shChecked += 1
  }
} catch (err) {
  if (err?.code === 'ENOENT' || err?.status === 127) {
    shSkipped = true
  } else {
    throw err
  }
}

console.log(`Checked ${jsFiles.length} JS/MJS files OK; ${shSkipped ? 'skipped shell syntax (bash not found)' : `checked ${shChecked} shell scripts OK`}.`)
