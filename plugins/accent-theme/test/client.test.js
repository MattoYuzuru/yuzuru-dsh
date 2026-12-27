import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { name as pluginName, apply as pluginApply } from '../index.js';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('accent style is scoped to session rows, uses a real token, and cleans up on dispose', () => {
  let loaded;
  let byId = new Map();
  const appended = [];
  const doc = {
    getElementById: (id) => byId.get(id) ?? null,
    createElement: () => ({ id: '', textContent: '', remove() { byId.delete(this.id); appended.splice(appended.indexOf(this), 1); } }),
    head: { appendChild(el) { appended.push(el); byId.set(el.id, el); } },
  };
  const effects = [];
  const ctx = { effect(fn) { const d = fn(); effects.push(d); return d; } };
  const sandbox = vm.createContext({ document: doc, __ModuleLoader__: { load(module) { loaded = module; } } });
  sandbox.window = sandbox;
  vm.runInContext(source, sandbox);
  loaded.factory(() => { throw new Error('no modules expected'); }).apply(ctx);
  assert.equal(appended.length, 1);
  const css = appended[0].textContent;
  assert.match(css, /\[data-row-key\^="session:"\] span\[data-state="done"\]/);
  assert.match(css, /--dsw-alias-state-business-primary/);
  assert.doesNotMatch(css, /--dsw-alias-state-success-primary/, 'must not recolor success badges globally');
  for (const dispose of effects.reverse()) dispose?.();
  assert.equal(appended.length, 0);
});

test('accent-theme is standalone, portable, and declares valid engines and files', () => {
  assert.equal(pluginName, 'accent-theme');
  assert.equal(typeof pluginApply, 'function');
  assert.doesNotThrow(() => pluginApply({}));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.1');
  assert.ok(pkg.engines?.node);
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('client.js') && pkg.files.includes('index.js'));
  for (const entry of pkg.files) {
    if (!entry.includes('*')) {
      assert.ok(existsSync(new URL(`../${entry}`, import.meta.url)), `files entry must exist: ${entry}`);
    }
  }
});
