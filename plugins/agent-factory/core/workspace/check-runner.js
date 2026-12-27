import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { redactSecrets } from '../domain/redaction.js';

const execFileAsync = promisify(execFile);

const MAX_JSON_SCHEMA_BYTES = 8 * 1024 * 1024;
const MAX_REGEX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_REGEX_PATTERN_LENGTH = 512;
const MAX_PATTERN_DATA_CHARS = 1_000_000;
const MAX_CITATION_TARGET_BYTES = 4 * 1024 * 1024;
const MAX_CITED_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CITATIONS = 5000;
const MAX_DISTINCT_CITED_FILES = 300;
const REGEX_TIMEOUT_MS = 1500;
const VALID_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const MAX_REQUIRED_SCAN_BYTES = 4 * 1024 * 1024;

function extractShellOutput(stream) {
  if (typeof stream === 'string') return stream;
  if (Buffer.isBuffer(stream)) return stream.toString('utf8');
  if (stream && typeof stream === 'object') {
    if (typeof stream.text === 'string') return stream.text;
    if (Buffer.isBuffer(stream.text)) return stream.text.toString('utf8');
  }
  return '';
}

function trimTail(text, maxBytes) {
  const clean = String(text ?? '').trim();
  if (!clean) return '';
  const buf = Buffer.from(clean, 'utf8');
  if (buf.length <= maxBytes) return clean;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return `...[truncated]\n${buf.subarray(start).toString('utf8')}`;
}

function isContained(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Resolve a relative path under `root` and, when it exists, verify the canonical
 * (symlink-resolved) target still stays inside the canonical root.
 */
async function resolveContainedPath(root, rel, label = 'path') {
  const raw = String(rel ?? '');
  if (!raw.trim() || raw.includes('\0')) {
    throw new Error(`Invalid ${label} "${raw}"`);
  }
  const rootReal = await realpath(root);
  const target = resolve(rootReal, raw);
  if (!isContained(rootReal, target)) {
    throw new Error(`Path "${raw}" escapes workspace root`);
  }
  let realTarget;
  try {
    realTarget = await realpath(target);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new Error(`Path "${raw}" does not exist`);
    }
    throw error;
  }
  if (!isContained(rootReal, realTarget)) {
    throw new Error(`Path "${raw}" traverses a symlink outside workspace root`);
  }
  return { rootReal, target, realTarget };
}

async function openContainedFile(root, rel, options = {}) {
  const { realTarget } = await resolveContainedPath(root, rel, options.label ?? 'path');
  const preStat = await lstat(realTarget);
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new Error(`Path "${rel}" is not a regular file`);
  }
  const flags = fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW || 0)
    | (fsConstants.O_NONBLOCK || 0);
  let handle;
  try {
    handle = await open(realTarget, flags);
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw new Error(`Path "${rel}" resolved to a symlink during open`);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Path "${rel}" is not a regular file`);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  return handle;
}

async function readBoundedUtf8File(root, rel, maxBytes, label) {
  const handle = await openContainedFile(root, rel, { label });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Path "${rel}" is not a regular file`);
    if (info.size > maxBytes) {
      throw new Error(`Path "${rel}" exceeds ${label} size limit (${maxBytes} bytes)`);
    }
    const toRead = Math.min(info.size + 1, maxBytes + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      throw new Error(`Path "${rel}" exceeds ${label} size limit (${maxBytes} bytes)`);
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}

async function fileHasNonWhitespaceContent(root, rel) {
  const handle = await openContainedFile(root, rel);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return false;
    const buf = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    let total = 0;
    const scanLimit = Math.min(info.size, MAX_REQUIRED_SCAN_BYTES);
    while (total < scanLimit) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, scanLimit - total), position);
      if (bytesRead <= 0) break;
      if (/[^\s]/.test(buf.subarray(0, bytesRead).toString('utf8'))) return true;
      position += bytesRead;
      total += bytesRead;
    }
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Execute a regular expression against a string inside a fresh V8 context with a
 * wall-clock timeout, preventing catastrophic backtracking (ReDoS) from blocking the host.
 * Only primitive strings/numbers cross the boundary; no host objects are exposed.
 */
function runRegexTimed(pattern, text, { flags = '', timeoutMs = REGEX_TIMEOUT_MS, maxMatches = null } = {}) {
  const p = JSON.stringify(String(pattern));
  const t = JSON.stringify(String(text));
  const f = JSON.stringify(String(flags));
  const script = maxMatches === null
    ? `const re = new RegExp(${p}, ${f}); re.test(${t});`
    : `const re = new RegExp(${p}, ${f}); const text = ${t}; const cap = ${Number(maxMatches)}; let count = 0; let m; while ((m = re.exec(text)) !== null) { count += 1; if (count >= cap) break; if (m[0].length === 0) re.lastIndex += 1; } count;`;
  try {
    const result = runInNewContext(script, Object.create(null), { timeout: timeoutMs, displayErrors: false });
    return maxMatches === null ? Boolean(result) : Number(result);
  } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(error?.message ?? '')) {
      throw new Error(`Regex evaluation timed out after ${timeoutMs}ms (possible catastrophic backtracking)`);
    }
    throw error;
  }
}

/** Lightweight zero-dependency JSON Schema validator covering the structural invariants needed for non-code checks. */
function validateJsonSchema(data, schema, path = '$', errors = []) {
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.type) {
    const actual = Array.isArray(data) ? 'array' : (data === null ? 'null' : typeof data);
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = allowed.some(t => (t === 'integer' ? Number.isInteger(data) : actual === t));
    if (!ok) {
      errors.push(`${path}: expected ${allowed.join('|')}, got ${actual}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(data)) {
    // Never echo raw artifact values into check tails/prompts (they may contain secrets).
    errors.push(`${path}: value of type ${data === null ? 'null' : typeof data} not in enum ${JSON.stringify(schema.enum)}`);
  }
  if (typeof data === 'string') {
    if (Number.isInteger(schema.minLength) && data.length < schema.minLength) {
      errors.push(`${path}: length ${data.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.pattern === 'string') {
      if (schema.pattern.length > MAX_REGEX_PATTERN_LENGTH) {
        errors.push(`${path}: schema pattern exceeds maximum length (${MAX_REGEX_PATTERN_LENGTH})`);
      } else if (data.length > MAX_PATTERN_DATA_CHARS) {
        errors.push(`${path}: string is too long to validate against a regex pattern`);
      } else if (!runRegexTimed(schema.pattern, data, { flags: '' })) {
        errors.push(`${path}: does not match pattern ${schema.pattern}`);
      }
    }
  }
  if (typeof data === 'number') {
    if (typeof schema.minimum === 'number' && data < schema.minimum) errors.push(`${path}: ${data} < minimum ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && data > schema.maximum) errors.push(`${path}: ${data} > maximum ${schema.maximum}`);
  }
  if (Array.isArray(data)) {
    if (Number.isInteger(schema.minItems) && data.length < schema.minItems) {
      errors.push(`${path}: length ${data.length} < minItems ${schema.minItems}`);
    }
    if (schema.items) {
      data.forEach((item, idx) => validateJsonSchema(item, schema.items, `${path}[${idx}]`, errors));
    }
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!(req in data)) errors.push(`${path}: missing required property "${req}"`);
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (k in data) validateJsonSchema(data[k], propSchema, `${path}.${k}`, errors);
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const k of Object.keys(data)) {
        if (!(k in schema.properties)) errors.push(`${path}: unexpected property "${k}"`);
      }
    }
  }
  return errors;
}

/**
 * Run one deterministic shell command via DSH `ctx.shell` + sandbox policy.
 * Fails closed when the sandboxed shell service or parent session is unavailable.
 * `allowUnsandboxedShell` is an explicit test/benchmark-only escape hatch; it is
 * never enabled by production configuration.
 */
async function runShellCheck(check, { ctx, parent, cwd, maxOutputBytes, signal, allowUnsandboxedShell = false }) {
  const startedAt = Date.now();
  const shellSvc = typeof ctx?.get === 'function' ? ctx.get('shell') : ctx?.shell;
  const sandboxSvc = typeof ctx?.get === 'function' ? ctx.get('sandboxPolicy') : ctx?.sandboxPolicy;
  const checkEnv = {
    PYTHONDONTWRITEBYTECODE: '1',
    PYTEST_ADDOPTS: `-o cache_dir=${join(tmpdir(), 'dsh-factory-pytest-cache')}`,
  };
  if (shellSvc && sandboxSvc && parent?.session) {
    try {
      // Verify that the configured executor is a sandboxing executor before spawning
      // anything. DSH SandboxBashExecutor advertises a valid `sandboxMode`; the local
      // executor ignores sandboxPolicy and must never run checks unsandboxed.
      const advertisedMode = shellSvc.sandboxMode;
      if (typeof advertisedMode !== 'string' || !VALID_SANDBOX_MODES.has(advertisedMode)) {
        return {
          kind: 'shell',
          name: check.name,
          passed: false,
          exitCode: 1,
          timedOut: false,
          denied: true,
          runnerFailed: true,
          durationMs: Date.now() - startedAt,
          outputTail: 'Refused shell check: the configured shell executor does not advertise a sandboxed mode (fail-closed).',
        };
      }
      const sandboxPolicy = sandboxSvc.resolve({ session: parent.session });
      const spec = shellSvc.resolve({
        command: check.command,
        workdir: cwd,
        timeoutMs: check.timeoutMs ?? 180_000,
        onExpiry: 'kill',
        stdoutMaxBytes: maxOutputBytes,
        sandboxPolicy,
        signal,
      });
      const res = await (await shellSvc.execute(spec)).result();
      signal?.throwIfAborted?.();
      const stdout = extractShellOutput(res.stdout);
      const stderr = extractShellOutput(res.stderr);
      const combined = redactSecrets([stdout.trimEnd(), stderr.trim() ? `[stderr]\n${stderr.trimEnd()}` : ''].filter(Boolean).join('\n'));
      const runnerFailed = Boolean(res.sandbox?.runnerFailed);
      const sandboxInfo = res.sandbox && typeof res.sandbox === 'object' ? res.sandbox : null;
      const sandboxMissing = !sandboxInfo || typeof sandboxInfo.mode !== 'string' || !VALID_SANDBOX_MODES.has(sandboxInfo.mode);
      if (sandboxMissing) {
        return {
          kind: 'shell',
          name: check.name,
          passed: false,
          exitCode: res.exitCode,
          timedOut: Boolean(res.timedOut),
          denied: true,
          runnerFailed: true,
          durationMs: Date.now() - startedAt,
          outputTail: trimTail(redactSecrets([
            'Refused shell check: the configured shell executor did not report sandbox enforcement metadata (possible unsandboxed executor).',
            combined,
          ].filter(Boolean).join('\n')), maxOutputBytes),
        };
      }
      const passed = res.exitCode === 0 && !res.timedOut && !res.aborted && !sandboxInfo.denied && !runnerFailed;
      return {
        kind: 'shell',
        name: check.name,
        passed,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        denied: Boolean(sandboxInfo.denied),
        ...(runnerFailed ? { runnerFailed: true } : {}),
        durationMs: Date.now() - startedAt,
        ...(combined ? { outputTail: trimTail(combined, maxOutputBytes) } : {}),
      };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      return {
        kind: 'shell',
        name: check.name,
        passed: false,
        exitCode: 1,
        timedOut: false,
        denied: false,
        durationMs: Date.now() - startedAt,
        outputTail: trimTail(redactSecrets(error?.message ?? String(error)), maxOutputBytes),
      };
    }
  }

  if (!allowUnsandboxedShell) {
    return {
      kind: 'shell',
      name: check.name,
      passed: false,
      exitCode: 1,
      timedOut: false,
      denied: true,
      durationMs: Date.now() - startedAt,
      outputTail: 'Refused shell check: the sandboxed DSH shell service and parent session are unavailable (fail-closed).',
    };
  }

  // Explicit test/benchmark-only fallback (never reachable from production settings).
  try {
    const { stdout, stderr } = await execFileAsync('sh', ['-c', check.command], {
      cwd,
      signal,
      timeout: check.timeoutMs ?? 180_000,
      maxBuffer: Math.max(1024 * 1024, maxOutputBytes * 4),
      env: { ...process.env, ...checkEnv },
    });
    const combined = redactSecrets([stdout?.trimEnd(), stderr?.trim() ? `[stderr]\n${stderr.trimEnd()}` : ''].filter(Boolean).join('\n'));
    return {
      kind: 'shell',
      name: check.name,
      passed: true,
      exitCode: 0,
      timedOut: false,
      denied: false,
      durationMs: Date.now() - startedAt,
      ...(combined ? { outputTail: trimTail(combined, maxOutputBytes) } : {}),
    };
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    const combined = redactSecrets([error.stdout?.trimEnd?.(), error.stderr?.trim?.() ? `[stderr]\n${error.stderr.trimEnd()}` : '', error.message]
      .filter(Boolean).join('\n'));
    return {
      kind: 'shell',
      name: check.name,
      passed: false,
      exitCode: typeof error.code === 'number' ? error.code : 1,
      timedOut: Boolean(error.killed && error.signal === 'SIGTERM'),
      denied: false,
      durationMs: Date.now() - startedAt,
      outputTail: trimTail(combined, maxOutputBytes),
    };
  }
}

/** Run built-in zero-token deterministic JS validators for non-code / hybrid artifact workflows. */
async function runJsValidator(check, { cwd, sourceRoot, maxOutputBytes }) {
  const startedAt = Date.now();
  try {
    if (check.kind === 'required-files') {
      const files = check.files ?? (check.target ? [check.target] : []);
      const missing = [];
      for (const f of files) {
        try {
          if (!(await fileHasNonWhitespaceContent(cwd, f))) missing.push(`${f} (empty)`);
        } catch (error) {
          if (/escapes workspace root|traverses a symlink outside|Invalid path/.test(error?.message ?? '')) {
            missing.push(`${f} (${error.message})`);
          } else {
            missing.push(f);
          }
        }
      }
      return {
        kind: check.kind,
        name: check.name,
        passed: missing.length === 0,
        exitCode: missing.length === 0 ? 0 : 1,
        durationMs: Date.now() - startedAt,
        ...(missing.length > 0 ? { outputTail: `Missing or empty required files: ${missing.join(', ')}` } : {}),
      };
    }

    if (check.kind === 'json-schema') {
      const raw = await readBoundedUtf8File(cwd, check.target, MAX_JSON_SCHEMA_BYTES, 'JSON schema validation');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Do not forward JSON.parse message snippets: they can echo arbitrary artifact content/secrets.
        throw new Error(`Invalid JSON in "${check.target}"`);
      }
      const errs = validateJsonSchema(parsed, check.schema);
      return {
        kind: check.kind,
        name: check.name,
        passed: errs.length === 0,
        exitCode: errs.length === 0 ? 0 : 1,
        durationMs: Date.now() - startedAt,
        ...(errs.length > 0 ? { outputTail: trimTail(errs.join('\n'), maxOutputBytes) } : {}),
      };
    }

    if (check.kind === 'regex-match') {
      if (typeof check.pattern !== 'string' || check.pattern.length > MAX_REGEX_PATTERN_LENGTH) {
        throw new Error(`Regex pattern must be a string up to ${MAX_REGEX_PATTERN_LENGTH} characters`);
      }
      const raw = await readBoundedUtf8File(cwd, check.target, MAX_REGEX_INPUT_BYTES, 'regex input');
      const mustMatch = check.mustMatch !== false;
      const minMatches = check.minMatches ?? 1;
      const cap = mustMatch ? Math.max(1, minMatches) : 1;
      const matched = runRegexTimed(check.pattern, raw, { flags: 'gm', maxMatches: cap });
      const passed = mustMatch ? matched >= minMatches : matched === 0;
      return {
        kind: check.kind,
        name: check.name,
        passed,
        exitCode: passed ? 0 : 1,
        durationMs: Date.now() - startedAt,
        ...(!passed ? { outputTail: mustMatch
          ? `Pattern /${check.pattern}/ matched fewer than ${minMatches} time(s) in ${check.target}`
          : `Pattern /${check.pattern}/ unexpectedly matched content in ${check.target}` } : {}),
      };
    }

    if (check.kind === 'citation-check') {
      const raw = await readBoundedUtf8File(cwd, check.target, MAX_CITATION_TARGET_BYTES, 'citation target');
      let baseDir;
      if (check.sourceRoot) {
        baseDir = (await resolveContainedPath(cwd, check.sourceRoot, 'citation sourceRoot')).realTarget;
      } else if (sourceRoot) {
        baseDir = await realpath(sourceRoot);
      } else {
        baseDir = await realpath(cwd);
      }
      // Extract `path/to/file.ext:12` or `file.md:L12` citations
      const citeRe = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}):L?(\d+)/g;
      const citations = [...raw.matchAll(citeRe)];
      const invalid = [];
      const lineCountCache = new Map();
      const toCheck = citations.slice(0, MAX_CITATIONS);
      if (citations.length > MAX_CITATIONS) {
        invalid.push(`Too many citations to verify deterministically (${citations.length} > ${MAX_CITATIONS})`);
      }
      for (const [, filePath, lineStr] of toCheck) {
        if (/^https?:/i.test(filePath)) continue;
        const lineNum = Number.parseInt(lineStr, 10);
        let lineCount = lineCountCache.get(filePath);
        if (lineCount === undefined) {
          if (lineCountCache.size >= MAX_DISTINCT_CITED_FILES) {
            invalid.push(`Too many distinct cited files (limit ${MAX_DISTINCT_CITED_FILES})`);
            continue;
          }
          try {
            const text = await readBoundedUtf8File(baseDir, filePath, MAX_CITED_FILE_BYTES, 'cited file');
            lineCount = text.split('\n').length;
          } catch {
            lineCount = -1;
          }
          lineCountCache.set(filePath, lineCount);
        }
        if (lineCount < 0) {
          invalid.push(`Cited file not found: ${filePath}:${lineNum}`);
        } else if (lineNum < 1 || lineNum > lineCount) {
          invalid.push(`Cited line out of range: ${filePath}:${lineNum} (file has ${lineCount} lines)`);
        }
      }
      const minMatches = check.minMatches ?? 1;
      if (citations.length < minMatches) {
        invalid.push(`Found only ${citations.length} verifiable file:line citations (minimum ${minMatches})`);
      }
      return {
        kind: check.kind,
        name: check.name,
        passed: invalid.length === 0,
        exitCode: invalid.length === 0 ? 0 : 1,
        durationMs: Date.now() - startedAt,
        ...(invalid.length > 0 ? { outputTail: trimTail(invalid.join('\n'), maxOutputBytes) } : {}),
      };
    }

    return {
      kind: check.kind,
      name: check.name,
      passed: false,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      outputTail: `Unsupported check kind "${check.kind}"`,
    };
  } catch (error) {
    return {
      kind: check.kind,
      name: check.name,
      passed: false,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      outputTail: trimTail(redactSecrets(error?.message ?? String(error)), maxOutputBytes),
    };
  }
}

/** Execute a list of shell and/or deterministic JS checks, returning rich pass/fail + outputTail records. */
export async function runChecks(checks, {
  ctx = null,
  parent = null,
  cwd,
  sourceRoot = null,
  includeGitWhitespace = false,
  maxOutputBytes = 16_384,
  signal,
  allowUnsandboxedShell = false,
  allowShell = true,
} = {}) {
  const list = [];
  if (includeGitWhitespace) {
    list.push({ kind: 'shell', name: 'Git whitespace', command: 'git diff --check HEAD --', timeoutMs: 15_000 });
  }
  for (const c of checks ?? []) list.push(c);

  const results = [];
  for (const check of list) {
    signal?.throwIfAborted?.();
    let result;
    if (check.kind === 'shell' || (!check.kind && check.command)) {
      if (allowShell === false) {
        result = {
          kind: 'shell',
          name: check.name,
          passed: false,
          skipped: true,
          reason: 'shell-disabled',
          exitCode: null,
          timedOut: false,
          denied: true,
          durationMs: 0,
          outputTail: 'Skipped shell check: shell execution disabled by intake permissions (allowRunServers=false).',
        };
      } else {
        result = await runShellCheck(check, { ctx, parent, cwd, maxOutputBytes, signal, allowUnsandboxedShell });
      }
    } else {
      result = await runJsValidator(check, { cwd, sourceRoot, maxOutputBytes });
    }
    if (typeof result?.outputTail === 'string' && result.outputTail) {
      result = { ...result, outputTail: trimTail(redactSecrets(result.outputTail), maxOutputBytes) };
    }
    results.push(result);
  }
  return results;
}
