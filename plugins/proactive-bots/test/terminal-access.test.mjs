import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateManifestToolCall } from '../core/execution/bot-runner.js';
import { READ_COMMANDS } from '../core/trust/terminal-access.js';

function setup(t) {
  const parent = mkdtempSync(join(tmpdir(), 'dots-terminal-policy-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  const vault = join(root, 'vault');
  for (const dir of [root, vault, join(parent, 'next')]) mkdirSync(dir);
  writeFileSync(join(root, 'notes.txt'), 'public');
  writeFileSync(join(root, 'тема.md'), 'public');
  writeFileSync(join(root, '.env.local'), 'placeholder');
  writeFileSync(join(vault, 'store'), 'placeholder');
  writeFileSync(join(parent, 'next', 'other'), 'not shared');
  if (process.platform !== 'win32') {
    symlinkSync(vault, join(root, 'alias'));
    symlinkSync(join(parent, 'next'), join(root, 'elsewhere'));
    symlinkSync(join(parent, 'missing'), join(root, 'dangling'));
  }
  const bot = { capabilities: {
    filesystem: { mode: 'workspace_write', allowedRoots: [root] },
    shell: { enabled: true, mode: 'read_only', commandAllowlist: [...READ_COMMANDS, 'node'] },
  } };
  const check = (toolName, toolArgs) => evaluateManifestToolCall({ bot, toolName, toolArgs,
    preferredCwd: root, privateDataDir: vault }).allowed;
  return { root, bot, check, shell: (command, opt = {}) => check('bash', { command, ...opt }) };
}

test('read mode accepts a small positive grammar and checks individual operands through file permissions', t => {
  const { shell, bot } = setup(t);
  for (const command of ['pwd', 'ls -la', 'git status -sb', 'git branch --show-current', 'git rev-parse --short HEAD',
    'cat notes.txt тема.md', 'head -n 50 notes.txt', 'tail -- notes.txt', 'wc -l notes.txt', 'date -u']) {
    assert.equal(shell(command), true, command);
  }
  for (const command of ['cat .env.local', 'cat notes.txt vault/store', 'ls ../next', 'cat /dev/null',
    'ls -R', 'ls *', 'head -n 10000 notes.txt', 'date -s 12:00', 'git diff', 'git status --untrusted',
    'node notes.txt', 'pwd && date', 'pwd\n', 'cat $HOME/notes.txt', 'ls/ls', './pwd', 'git push', ['pwd other']]) {
    assert.equal(shell(command), false, String(command));
  }
  assert.equal(shell('pwd', { cwd: '.', description: 'current dir' }), true);
  for (const fields of [{ cwd: '../next' }, { cwd: 'dangling/..' }, { cmd: 'other' }, { env: {} }, { args: ['extra'] }]) {
    assert.equal(shell('pwd', fields), false);
  }
  bot.capabilities.filesystem.mode = 'none';
  assert.equal(shell('cat notes.txt'), false);
  assert.equal(shell('ls'), false);
  assert.equal(shell('date'), true);
});

test('named commands need an explicit program grant and full shell access stays opt-in', t => {
  const { bot, shell } = setup(t);
  bot.capabilities.shell = { mode: 'workspace_write', enabled: true, commandAllowlist: [] };
  assert.equal(shell('pwd'), false);
  bot.capabilities.shell.commandAllowlist = ['git'];
  assert.equal(shell('git add notes.txt'), true);
  assert.equal(shell('/repo/git status'), false);
  assert.equal(shell('git status\npwd'), false);
  bot.capabilities.shell = { mode: 'unrestricted', enabled: true, commandAllowlist: [] };
  assert.equal(shell('pwd && date'), true);
  bot.capabilities.shell.enabled = false;
  assert.equal(shell('pwd'), false);
});

test('file guard handles both ends of a move, protected directories and a missing symlink ancestor', {
  skip: process.platform === 'win32',
}, t => {
  const { check, shell } = setup(t);
  assert.equal(shell('cat alias/store'), false);
  assert.equal(shell('cat elsewhere/other'), false);
  assert.equal(check('move_file', { source: 'notes.txt', destination: 'elsewhere/next' }), false);
  assert.equal(check('write', { path: 'dangling/deep/new.txt' }), false);
  assert.equal(check('write', { path: 'elsewhere/new.txt' }), false);
  assert.equal(check('write', { path: 'safe/new/sub.txt' }), true);
  assert.equal(check('read', { path: 'notes.txt\0' }), false);
});
