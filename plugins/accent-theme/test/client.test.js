import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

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
