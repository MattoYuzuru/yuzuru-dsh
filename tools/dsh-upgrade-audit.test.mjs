import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditProfile, auditRepo, isExactVersionRange, loadSemver } from './dsh-upgrade-audit.mjs'

function createCompatSemver() {
  const EXACT_RE = /^[=v]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/
  const CARET_RE = /^\^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
  const RANGE_CMP_RE = /^(>=|>|<=|<|=)\s*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

  function parseVer(input) {
    if (typeof input !== 'string') return null
    const m = input.trim().match(EXACT_RE)
    if (!m) return null
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ? m[4].split('.').map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [],
      raw: `${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}`,
    }
  }

  function cmpPre(a, b) {
    if (a.length === 0 && b.length === 0) return 0
    if (a.length === 0) return 1
    if (b.length === 0) return -1
    const len = Math.max(a.length, b.length)
    for (let i = 0; i < len; i++) {
      if (i >= a.length) return -1
      if (i >= b.length) return 1
      const x = a[i]
      const y = b[i]
      if (x === y) continue
      const xNum = typeof x === 'number'
      const yNum = typeof y === 'number'
      if (xNum && yNum) return x < y ? -1 : 1
      if (xNum !== yNum) return xNum ? -1 : 1
      return x < y ? -1 : 1
    }
    return 0
  }

  function cmp(a, b) {
    if (a.major !== b.major) return a.major < b.major ? -1 : 1
    if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
    if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
    return cmpPre(a.pre, b.pre)
  }

  return {
    valid(v) {
      return parseVer(v)?.raw ?? null
    },
    validRange(range) {
      if (typeof range !== 'string' || !range.trim()) return null
      if (range.includes('||')) {
        return range.split('||').every(part => this.validRange(part)) ? range.trim() : null
      }
      const trimmed = range.trim()
      if (EXACT_RE.test(trimmed)) return parseVer(trimmed).raw
      if (CARET_RE.test(trimmed)) return trimmed
      const tokens = trimmed.split(/\s+/)
      if (tokens.every(t => RANGE_CMP_RE.test(t))) return trimmed
      return null
    },
    satisfies(version, range, { includePrerelease = false } = {}) {
      const v = parseVer(version)
      if (!v) return false
      const trimmed = String(range ?? '').trim()
      if (trimmed.includes('||')) {
        return Boolean(this.validRange(trimmed)) &&
          trimmed.split('||').some(part => this.satisfies(version, part, { includePrerelease }))
      }
      const exact = parseVer(trimmed)
      if (exact) return cmp(v, exact) === 0
      const caret = trimmed.match(CARET_RE)
      if (caret) {
        const min = parseVer(trimmed.slice(1))
        const upper = min.major > 0
          ? { major: min.major + 1, minor: 0, patch: 0, pre: [0] }
          : min.minor > 0
            ? { major: 0, minor: min.minor + 1, patch: 0, pre: [0] }
            : { major: 0, minor: 0, patch: min.patch + 1, pre: [0] }
        if (v.pre.length > 0 && !includePrerelease) {
          if (!(v.major === min.major && v.minor === min.minor && v.patch === min.patch && min.pre.length > 0)) {
            return false
          }
        }
        return cmp(v, min) >= 0 && cmp(v, upper) < 0
      }
      const tokens = trimmed.split(/\s+/)
      if (!tokens.every(t => RANGE_CMP_RE.test(t))) return false
      let anyPreMatch = false
      for (const tok of tokens) {
        const m = tok.match(RANGE_CMP_RE)
        const op = m[1]
        const bound = parseVer(`${m[2]}.${m[3]}.${m[4]}${m[5] ? `-${m[5]}` : ''}`)
        if (bound.pre.length > 0 && bound.major === v.major && bound.minor === v.minor && bound.patch === v.patch) {
          anyPreMatch = true
        }
        const c = cmp(v, bound)
        if (op === '>=' && c < 0) return false
        if (op === '>' && c <= 0) return false
        if (op === '<=' && c > 0) return false
        if (op === '<' && c >= 0) return false
        if (op === '=' && c !== 0) return false
      }
      if (v.pre.length > 0 && !includePrerelease && !anyPreMatch) return false
      return true
    },
  }
}

test('fallback accepts each supported DSH release line and rejects invalid alternatives', () => {
  const compat = createCompatSemver()
  const range = '^0.3.0-rc.1 || ^0.4.0-rc.1'
  assert.ok(compat.satisfies('0.4.0-rc.1', range))
  assert.ok(compat.satisfies('0.3.0-rc.5', range))
  assert.equal(compat.satisfies('0.5.0', range), false)
  assert.equal(compat.validRange(range + ' || '), null)
})

const semver = loadSemver() || createCompatSemver()
const TARGET = '0.3.0-rc.5'
const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upgrade-audit-'))
  const profileDir = join(root, 'profile')
  const installationRoot = join(root, 'installation', '@deepseek-ai')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(installationRoot, { recursive: true })
  return { root, profileDir, installationRoot }
}

function writeProfile(profileDir, { bundles, dependencies }) {
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'fixture-profile',
    private: true,
    dsh: { profile: { bundles } },
    dependencies,
  }, null, 2))
}

function writePackage(profileDir, name, manifest) {
  const dir = join(profileDir, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }, null, 2))
}

test('exact pins are distinct from compatible ranges', () => {
  assert.equal(isExactVersionRange('0.3.0-rc.1', semver), true)
  assert.equal(isExactVersionRange('=0.3.0-rc.1', semver), true)
  assert.equal(isExactVersionRange('^0.3.0-rc.1', semver), false)
  assert.equal(isExactVersionRange('>=0.2.2-rc.5 <0.4.0', semver), false)
  assert.equal(isExactVersionRange('not-a-range', semver), false)
})

test('reports exact pins, incompatibility, prerelease ambiguity and missing engines', () => {
  const { root, profileDir, installationRoot } = fixture()
  try {
    const bundles = ['@local/pinned', '@local/old', '@local/wide', '@local/no-engine']
    writeProfile(profileDir, { bundles, dependencies: Object.fromEntries(bundles.map(name => [name, 'file:test.tgz'])) })
    writePackage(profileDir, '@local/pinned', { engines: { dsh: '0.3.0-rc.1' } })
    writePackage(profileDir, '@local/old', { engines: { dsh: '^0.2.0' } })
    writePackage(profileDir, '@local/wide', { engines: { dsh: '>=0.2.2-rc.5 <0.4.0' } })
    writePackage(profileDir, '@local/no-engine', {})
    const result = auditProfile({ profileDir, targetVersion: TARGET, installationRoot, semver })
    assert.equal(result.ok, false)
    assert.deepEqual(
      result.errors.map(error => `${error.name}:${error.code}`).sort(),
      ['@local/old:incompatible-version', '@local/pinned:exact-pin'],
    )
    assert.deepEqual(
      result.warnings.map(warning => `${warning.name}:${warning.code}`).sort(),
      ['@local/no-engine:missing-engines', '@local/wide:prerelease-mismatch'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('accepts a compatible prerelease range for RC5 and future 0.3.x', () => {
  const { root, profileDir, installationRoot } = fixture()
  try {
    writeProfile(profileDir, {
      bundles: ['@local/good', '@deepseek-ai/dsh-base'],
      dependencies: { '@local/good': 'link:/tmp/good' },
    })
    writePackage(profileDir, '@local/good', { engines: { dsh: '^0.3.0-rc.1' } })
    mkdirSync(join(installationRoot, 'dsh-base'), { recursive: true })
    writeFileSync(join(installationRoot, 'dsh-base', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-base', version: TARGET }))
    const result = auditProfile({ profileDir, targetVersion: TARGET, installationRoot, semver })
    assert.equal(result.ok, true)
    assert.equal(result.errors.length, 0)
    assert.equal(result.warnings.length, 0)
    assert.equal(result.records[0].accepted, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('flags selected official bundles retired by the target installation', () => {
  const { root, profileDir, installationRoot } = fixture()
  try {
    writeProfile(profileDir, { bundles: ['@deepseek-ai/dsh-cua-bundle'], dependencies: {} })
    const missing = auditProfile({ profileDir, targetVersion: TARGET, installationRoot, semver })
    assert.equal(missing.ok, false)
    assert.equal(missing.errors[0].code, 'retired-official-bundle')
    const supplied = join(installationRoot, 'dsh-cua-bundle')
    mkdirSync(supplied, { recursive: true })
    writeFileSync(join(supplied, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-cua-bundle', version: TARGET }))
    const present = auditProfile({ profileDir, targetVersion: TARGET, installationRoot, semver })
    assert.equal(present.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('auditRepo passes on clean non-DOTS plugins and skips proactive-bots and dots-cloud', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-repo-audit-clean-'))
  try {
    const p1 = join(root, 'plugins', 'alpha')
    const p2 = join(root, 'plugins', 'beta')
    const dots = join(root, 'plugins', 'proactive-bots')
    mkdirSync(join(p1, 'bin'), { recursive: true })
    mkdirSync(p2, { recursive: true })
    mkdirSync(dots, { recursive: true })

    writeFileSync(join(p1, 'package.json'), JSON.stringify({
      name: '@local/alpha',
      version: '0.1.0',
      engines: { dsh: '^0.3.0-rc.1' },
      bin: { alpha: './bin/cli.js' },
      files: ['index.js', 'client.js', 'bin'],
      peerDependencies: { '@deepseek-ai/cordis': '~4.2.0', zod: '^4.6.6' },
    }))
    writeFileSync(join(p1, 'bin', 'cli.js'), '#!/usr/bin/env node\nconsole.log("ok");\n')
    chmodSync(join(p1, 'bin', 'cli.js'), 0o755)
    writeFileSync(join(p1, 'client.js'), `ctx.slots.register({ name: 'shell.overlay', id: 'alpha-pop', order: 54 });`)

    writeFileSync(join(p2, 'package.json'), JSON.stringify({
      name: '@local/beta',
      version: '0.1.0',
      engines: { dsh: '^0.3.0-rc.1' },
      files: ['index.js'],
    }))
    writeFileSync(join(p2, 'index.js'), `ctx.systemPrompt.section({ name: 'beta:guidance', order: 2565 });`)

    // DOTS dir with personal markers must be excluded
    writeFileSync(join(dots, 'package.json'), JSON.stringify({ name: '@local/dsh-proactive-bots' }))
    writeFileSync(join(dots, 'index.js'), `const legacy = '/Users/yuzuru/ktalk';`)

    const result = auditRepo(root, { semver, targetVersion: TARGET })
    assert.equal(result.ok, true)
    assert.equal(result.errors.length, 0)
    assert.equal(result.plugins.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('auditRepo detects host peers in dependencies, non-exec bin, dirty files, cross-plugin imports, order collisions, and personal markers', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-repo-audit-bad-'))
  try {
    const bad = join(root, 'plugins', 'bad-plugin')
    const peer = join(root, 'plugins', 'peer-plugin')
    mkdirSync(join(bad, 'bin'), { recursive: true })
    mkdirSync(peer, { recursive: true })

    writeFileSync(join(bad, 'package.json'), JSON.stringify({
      name: '@local/bad',
      version: '0.1.0',
      engines: { dsh: '0.3.0-rc.1' },
      dependencies: { zod: '^4.0.0', '@deepseek-ai/cordis': '^4.2.0' },
      bin: { bad: './bin/bad.js' },
      files: ['index.js', 'tools/', 'scripts/helper.py'],
    }))
    writeFileSync(join(bad, 'bin', 'bad.js'), '#!/usr/bin/env node\n')
    chmodSync(join(bad, 'bin', 'bad.js'), 0o644)
    writeFileSync(join(bad, 'index.js'), [
      `import { x } from '../peer-plugin/index.js';`,
      `const p = '/Users/yuzuru/docs';`,
      `const host = 'siyuan';`,
      `ctx.systemPrompt.section({ name: 'bad:prompt', order: 2560 });`,
      `ctx.slots.register({ name: 'shell.overlay', id: 'bad-overlay', order: 60 });`,
    ].join('\n'))

    writeFileSync(join(peer, 'package.json'), JSON.stringify({
      name: '@local/peer',
      version: '0.1.0',
      engines: { dsh: '^0.3.0-rc.1' },
      files: ['index.js'],
    }))
    writeFileSync(join(peer, 'index.js'), 'export const x = 1;\n')

    const result = auditRepo(root, { semver, targetVersion: TARGET })
    assert.equal(result.ok, false)
    const codes = new Set(result.errors.map(e => e.code))
    assert.ok(codes.has('exact-pin'))
    assert.ok(codes.has('host-peer-in-dependencies'))
    assert.ok(codes.has('non-executable-bin'))
    assert.ok(codes.has('dirty-files-entry'))
    assert.ok(codes.has('cross-plugin-import'))
    assert.ok(codes.has('personal-path'))
    assert.ok(codes.has('personal-marker'))
    assert.ok(codes.has('order-collision'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('auditRepo passes cleanly on the yuzuru-dsh repository', () => {
  const result = auditRepo(REPO_ROOT, { semver, targetVersion: TARGET })
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2))
  assert.equal(result.plugins.length, 17)
})
