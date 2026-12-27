import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../core/schema.js'
import { serializeConfigForPatch } from '../index.js'

const CORE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'core')

test('automatic Codex stays portable through saves and legacy catalogs are ignored on load', () => {
  assert.equal(existsSync(join(CORE_DIR, 'native-catalog.js')), false)
  const cfg = normalizeConfig({
    providers: [
      { id: 'codex', presetId: 'codex', command: 'codex' },
      { id: 'other', presetId: 'codex', command: '/custom/codex' },
    ],
    catalogs: { openai: ['gpt-5.4'] },
  })
  assert.equal('catalogs' in cfg, false)
  const saved = serializeConfigForPatch(cfg)
  assert.equal(saved.providers[0].command, '')
  assert.equal(saved.providers[1].command, '/custom/codex')
  assert.equal('catalogs' in saved, false)
  assert.deepEqual(normalizeConfig(saved), cfg)
})
