/**
 * One owner-started Chrome per runtime. No debugging socket, user-selected
 * executable, command-line URLs or inherited application environment.
 */
import { isIP } from 'node:net';
import { BackgroundBudget } from '../trust/browser-budget.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const LIMIT = 8 * 1024 * 1024;
const failure = () => new Error('Dedicated browser unavailable');

function installed() {
  if (process.platform !== 'darwin') return false;
  try {
    accessSync(CHROME, constants.X_OK);
    return realpathSync(CHROME) === CHROME;
  } catch { return false; }
}

// The pipe is browser-wide. Callers own a logical connection and only receive
// events from flattened target sessions they themselves attached.
class Pipe {
  constructor(child, lost) {
    this.input = child.stdio[3];
    this.output = child.stdio[4];
    this.lost = lost;
    this.serial = 0;
    this.pending = new Map();
    this.owners = new Map();
    this.partial = [];
    this.size = 0;
    this.input.on('error', lost);
    this.input.once('close', lost);
    this.output.on('error', lost);
    this.output.once('end', lost);
    this.output.once('close', lost);
    this.output.on('data', chunk => {
      try { this.receive(chunk); } catch { lost(); }
    });
  }

  receive(chunk) {
    while (!this.closed && chunk.length) {
      const end = chunk.indexOf(0);
      const slice = end < 0 ? chunk : chunk.subarray(0, end);
      this.size += slice.length;
      if (this.size > LIMIT) throw failure();
      this.partial.push(slice);
      if (end < 0) return;
      const msg = JSON.parse(Buffer.concat(this.partial, this.size).toString('utf8'));
      this.partial = [];
      this.size = 0;
      chunk = chunk.subarray(end + 1);
      if (!msg.id) {
        this.owners.get(msg.sessionId)?.onEvent?.(msg);
        continue;
      }
      const call = this.pending.get(msg.id);
      if (!call) continue;
      this.pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error || call.sessionId !== msg.sessionId) {
        call.reject(failure());
        continue;
      }
      if (call.method === 'Target.attachToTarget' && msg.result?.sessionId) {
        this.owners.set(msg.result.sessionId, call.owner);
      }
      call.resolve(msg.result ?? {});
    }
  }

  reject(id, call) {
    clearTimeout(call.timer);
    this.pending.delete(id);
    call.reject(failure());
  }

  connect() {
    let closed = false;
    const owner = {
      send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        if (closed || this.closed || this.pending.size >= 256
          || (sessionId && this.owners.get(sessionId) !== owner)) return reject(failure());
        const id = ++this.serial;
        const frame = JSON.stringify({ id, method, params, sessionId }) + '\0';
        if (Buffer.byteLength(frame) > LIMIT || this.input.writableLength > LIMIT) return reject(failure());
        // A timed-out target creation can leave a tab behind. Shut down the
        // owned process if we can no longer account for its targets.
        const timer = setTimeout(this.lost, 10000);
        this.pending.set(id, { resolve, reject, timer, owner, method, sessionId });
        try { this.input.write(frame); } catch { this.lost(); }
      }),
      close: () => {
        closed = true;
        for (const [id, call] of this.pending) if (call.owner === owner) this.reject(id, call);
        for (const [id, listener] of this.owners) if (listener === owner) this.owners.delete(id);
      },
    };
    return owner;
  }

  close() {
    this.closed = true;
    for (const [id, call] of this.pending) this.reject(id, call);
    this.partial = [];
    this.owners.clear();
    this.input.destroy();
    this.output.destroy();
  }
}

async function exited(proc, ms) {
  let timer;
  try {
    return await Promise.race([proc.done.promise, new Promise(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export class ManagedChrome {
  constructor({ spawnImpl = spawn, available = installed, budget = new BackgroundBudget() } = {}) {
    this.spawn = spawnImpl;
    this.available = available;
    this.budget = budget;
    this.current = null;
  }

  get endpoint() { return this.current?.ready ? this.current.endpoint : ''; }

  connect() {
    if (!this.endpoint) throw failure();
    return this.current.pipe.connect();
  }

  async open(onStopped, { profile = null, background = false, pin } = {}) {
    if (this.current || !this.available() || (background && pin && this.budget.limited)) return false;
    if (pin && (!background || !/^[a-z0-9.-]{1,253}$/.test(pin.host) || !isIP(pin.address) || pin.address.includes('%'))) return false;
    const address = pin && (isIP(pin.address) === 6 ? '[' + pin.address + ']' : pin.address);
    const rules = (pin ? 'MAP ' + pin.host + ' ' + address + ', ' : '') + 'MAP * ~NOTFOUND';
    const proc = { profile, background, pin, done: Promise.withResolvers(), endpoint: 'pipe:' + randomUUID(), onStopped };
    this.current = proc;
    try {
      const dir = proc.dir = profile?.dir ?? mkdtempSync(process.platform === 'darwin' ? '/private/tmp/dots-chrome-' : '/tmp/dots-chrome-');
      const child = proc.child = this.spawn(CHROME, [
        '--user-data-dir=' + dir, '--remote-debugging-pipe', '--no-first-run',
        '--no-default-browser-check', '--disable-sync', '--disable-extensions',
        '--disable-background-networking', '--disable-background-mode',
        '--disable-breakpad', '--disable-notifications',
        ...(profile ? ['--disk-cache-size=33554432', '--media-cache-size=8388608'] : ['--use-mock-keychain']),
        ...(background ? ['--headless', '--disable-quic', '--no-proxy-server', '--host-resolver-rules=' + rules] : []), 'about:blank',
      ], {
        shell: false, detached: false, cwd: dir,
        env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      });
      const lost = () => { void this.stop(proc); };
      const finished = () => {
        proc.done.resolve(true);
        lost();
      };
      child.once('exit', finished);
      child.once('close', finished);
      child.on('error', () => child.pid ? lost() : finished());
      proc.pipe = new Pipe(child, lost);
      const client = proc.pipe.connect();
      const version = await client.send('Browser.getVersion');
      client.close();
      if (!version.product?.startsWith('Chrome/') || proc.stopping || this.current !== proc) throw failure();
      proc.ready = true;
      this.monitor();
      return true;
    } catch {
      await this.stop(proc);
      return false;
    }
  }

  monitor() {
    const proc = this.current;
    if (proc?.ready && this.budget.watch?.proc !== proc) {
      this.budget.start(proc, () => { if (proc === this.current) void this.stop(proc); });
    }
  }

  stop(proc = this.current) {
    if (!proc) return Promise.resolve(true);
    if (!proc.stopping) {
      proc.ready = false;
      this.budget.stop(proc);
      proc.stopping = Promise.resolve().then(async () => {
        try { proc.onStopped?.(); } catch {}
        if (proc.child) {
          if (proc.pipe) {
            void proc.pipe.connect().send('Browser.close').catch(() => {});
            proc.pipe.close();
          }
          for (const signal of ['SIGTERM', 'SIGKILL']) {
            if (await exited(proc, 1200)) break;
            try { proc.child.kill(signal); } catch {}
          }
          if (!await exited(proc, 1500)) {
            // Never remove a profile while its browser can still be writing.
            void proc.done.promise.then(() => this.cleanup(proc));
            return false;
          }
        }
        return this.cleanup(proc);
      });
    }
    return proc.stopping;
  }

  async cleanup(proc) {
    try {
      if (proc.dir && !proc.profile) await rm(proc.dir, { recursive: true, force: true, maxRetries: 3 });
      return true;
    } catch { return false; }
    finally { if (this.current === proc) this.current = null; }
  }
}
