import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('18 days, eight cold process starts, missed days, an intentional crash and explicit recovery', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dots-assignment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fixture.json'), JSON.stringify([5, 6, 4, 19, 13]));
  const worker = fileURLToPath(new URL('./autonomy-restart-worker.mjs', import.meta.url));
  for (const day of [0, 1, 4, 6, 10, 11, 12, 18]) {
    const run = () => execFileSync(process.execPath, [worker, String(day)], {
      cwd: dir, env: { HOME: dir, TZ: 'Europe/Berlin' }, stdio: 'pipe', timeout: 20_000,
    });
    if (day === 10) assert.throws(run, error => error.status === 62);
    else run();
  }
  const rows = readFileSync(join(dir, 'runs.txt'), 'utf8').trim().split('\n').map(s => s.split(' '));
  assert.deepEqual(rows.map(([day, step]) => [Number(day), Number(step)]), [[1, 1], [4, 2], [10, 3], [11, 3]]);
  assert.equal(new Set(rows.map(row => row[2])).size, 4);
});
