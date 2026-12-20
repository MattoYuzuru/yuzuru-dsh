import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);

test('linked plugin declares all shipped bare imports as runtime peers', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const source = await readFile(new URL('index.js', root), 'utf8');
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]).filter(name => !name.startsWith('.') && !name.startsWith('node:'));
  for (const name of imports) assert.ok(manifest.peerDependencies[name], `${name} must resolve through the installed runtime peer table`);
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.1');
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-storage-domain'], manifest.engines.dsh);
  assert.equal(manifest.dsh.manifestVersion, 1);
  assert.equal(manifest.exports['./package.json'], './package.json');
});
test('storage domain and exported display resources meet deployed package contracts', async () => {
  const source = await readFile(new URL('index.js', root), 'utf8');
  const domain = source.match(/defineDomain\(\{\s*name:\s*'([^']+)'/)?.[1];
  assert.match(domain, /^[a-z][a-z0-9_]*$/);
  const en = JSON.parse(await readFile(new URL('locale/en.json', root), 'utf8'));
  const ru = JSON.parse(await readFile(new URL('locale/ru.json', root), 'utf8'));
  assert.deepEqual(Object.keys(en.ui).sort(), Object.keys(ru.ui).sort());
  for (const locale of [en, ru]) { assert.ok(locale.meta.title); assert.ok(locale.meta.description); }
  assert.match(await readFile(new URL('icon.svg', root), 'utf8'), /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
});
