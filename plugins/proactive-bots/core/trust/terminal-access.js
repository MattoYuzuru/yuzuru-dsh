// Command approval is a guard on the invocations sent to the host. DSH
// runs them with the operator's PATH and OS permissions, not inside a jail.
import path from 'node:path';

export const READ_COMMANDS = Object.freeze(['pwd', 'date', 'ls', 'cat', 'head', 'tail', 'wc', 'git']);
const commandKeys = ['command', 'cmd', 'script', 'shell', 'input', 'code'];
const metadata = new Set(['description', 'purpose', 'reason', 'justification', 'timeout', 'timeoutMs', 'timeout_ms',
  'yield_time_ms', 'max_output_tokens', 'cwd', 'workdir', 'working_directory', 'workingDirectory']);
const literal = /^[\p{L}\p{N}\p{M}._:/+=,@%-]+$/u;
const commandName = /^[a-z0-9][a-z0-9+_.-]{0,79}$/i;
const extensions = new Set(['cwd','workdir','working_directory','workingDirectory']);

function parse(input, cwd) {
  let tokens;
  if (typeof input === 'string') tokens = input;
  else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const keys = Object.keys(input);
    const commands = keys.filter(key => commandKeys.includes(key));
    if (commands.length !== 1) return null;
    for (const key of keys) {
      if (key === commands[0]) continue;
      if (!metadata.has(key) || !['number', 'string'].includes(typeof input[key])) return null;
      if (extensions.has(key) && (typeof input[key] !== 'string'
        || !['.', path.resolve(cwd)].includes(input[key]))) return null;
    }
    tokens = input[commands[0]];
  }
  if (typeof tokens === 'string') {
    if (tokens.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(tokens)) return null;
    tokens = tokens.trim().split(/ +/);
  }
  if (!Array.isArray(tokens) || !tokens.length || tokens.length > 64 ||
    !tokens.every(t => typeof t === 'string' && t.length <= 512 && literal.test(t)) || !commandName.test(tokens[0])) return null;
  return tokens;
}

function readArgs(cmd, args, checkPath) {
  // Reject arbitrary programs, subcommands and output flags in read mode.
  // Handle each argument using a positive grammar instead of shell parsing.
  if (cmd === 'pwd') return args.length === 0;
  if (cmd === 'date') return !args.length || (args.length === 1 && args[0] === '-u');
  if (cmd === 'git') {
    const [verb,...flags] = args;
    return (verb === 'status' && flags.every(t => ['-s','-b','-sb','-bs','--short','--branch','--porcelain','--porcelain=v1'].includes(t)))
      || (verb === 'branch' && flags.length === 1 && flags[0] === '--show-current')
      || (verb === 'rev-parse' && ['HEAD', '--short HEAD'].includes(flags.join(' ')));
  }
  if (!['ls','cat','head','tail','wc'].includes(cmd)) return false;
  const operands = [...args];
  if (['head','tail'].includes(cmd) && operands[0] === '-n') {
    if (!/^[1-9]\d{0,2}$/.test(operands[1] ?? '')) return false;
    operands.splice(0, 2);
  }
  const flags = cmd === 'ls' ? /^-[lahAtSr1]+$/ : cmd === 'wc' ? /^-[lwmc]+$/ : null;
  while (flags?.test(operands[0] ?? '')) operands.shift();
  if (operands[0] === '--') operands.shift();
  if (!operands.length && cmd === 'ls') operands.push('.');
  return operands.length > 0 && operands.every(file => !file.startsWith('-') && !file.includes(':') &&
    !file.split('/').includes('..') && checkPath(file, cmd));
}

export function terminalAccess({ shell = {}, input, cwd, checkPath }) {
  if (shell.enabled !== true) return 'disabled';
  const names = shell.commandAllowlist ?? [];
  if (!Array.isArray(names)) return 'allowlist_required';
  if (shell.mode === 'unrestricted' && !names.length) {
    const allowed = value => typeof value === 'string' && value.trim().length > 0;
    const valid = value => allowed(value) || (Array.isArray(value) && value.length && value.every(allowed));
    return (allowed(input) || commandKeys.some(key => valid(input?.[key]))) ? null : 'command_missing';
  }
  if (!names.length) return 'allowlist_required';
  const tokens = parse(input, cwd);
  if (!tokens) return 'invalid_arguments';
  const [cmd, ...args] = tokens;
  if (!names.includes(cmd)) return 'command_not_allowed';
  if (shell.mode === 'read_only') return readArgs(cmd, args, checkPath) ? null : 'read_only_command';
  if (shell.mode !== 'workspace_write' && shell.mode !== 'unrestricted') return 'disabled';
  // This is an explicit grant to a program. It can still interpret its own
  // arguments, use plugins or edit files. Never present it as read-only.
  return null;
}
