/** Observe only a background Chrome child launched by this instance over its own pipe. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const mibLimit = 896;
const cpuLimit = 110; // 100% = one logical core.
const cooldownMs = 60_000;

export async function residentMiB(rootPid, pids, execute = run) {
  if (!Number.isSafeInteger(rootPid) || !pids.includes(rootPid) || pids.length > 128 ||
      !pids.every(pid => Number.isSafeInteger(pid) && pid > 1 && pid <= 2147483647)) return null;
  const { stdout } = await execute('/bin/ps', ['-p', pids.join(','), '-o', 'pid=,ppid=,rss='], {
    env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }, cwd: '/', timeout: 1200, maxBuffer: 16 * 1024,
  });
  const rows = new Map();
  for (const line of stdout.trim().split('\n')) {
    if (!/^\s*\d+\s+\d+\s+\d+\s*$/.test(line)) return null;
    const [pid, parent, kib] = line.trim().split(/\s+/).map(Number);
    if (!pids.includes(pid) || rows.has(pid) || !Number.isSafeInteger(kib)) return null;
    rows.set(pid, { parent, kib });
  }
  if (!rows.has(rootPid)) return null;
  let total = 0;
  for (const [pid, row] of rows) {
    let owner = pid;
    for (let i = 0; owner !== rootPid && rows.has(owner) && i < rows.size; i++) owner = rows.get(owner).parent;
    if (owner === rootPid) total += row.kib;
  }
  return Math.ceil(total / 1024);
}

export class BackgroundBudget {
  constructor({ clock = () => performance.now(), memory = residentMiB, intervalMs = 4000 } = {}) {
    this.now = clock;
    this.memory = memory;
    this.intervalMs = intervalMs;
    this.cooldown = 0;
  }
  get limited() { return this.cooldown > this.now(); }
  status() {
    return {
      cpuLimitPercent: cpuLimit, rssLimitMiB: mibLimit, maxTasks: 2,
      limitedBy: this.limited ? this.reason : null,
      cooldownSeconds: Math.max(0, Math.ceil((this.cooldown - this.now()) / 1000)),
      ...(this.watch?.sample || {}),
    };
  }
  stop(proc) {
    if (!this.watch || this.watch.proc !== proc) return;
    clearTimeout(this.watch.timer);
    this.watch.pipe.close();
    this.watch = null;
  }
  start(proc, onLimit) {
    if (!proc?.background || !proc.profile || !Number.isSafeInteger(proc.child?.pid) || proc.child.pid <= 1) return;
    const watch = { proc, pipe: proc.pipe.connect(), highCpu: 0, highRss: 0, onLimit };
    this.watch = watch;
    const tick = async () => {
      if (this.watch !== watch) return;
      try { await this.sample(watch); } catch { /* telemetry unavailable, idle and tab limits still apply */ }
      if (this.watch === watch) schedule();
    };
    const schedule = () => {
      watch.timer = setTimeout(tick, this.intervalMs);
      watch.timer.unref?.();
    };
    schedule();
  }
  async sample(watch = this.watch) {
    if (!watch || this.watch !== watch) return;
    const { processInfo } = await watch.pipe.send('SystemInfo.getProcessInfo');
    const root = watch.proc.child.pid;
    if (this.watch !== watch || !Array.isArray(processInfo) || processInfo.length > 128 ||
        !processInfo.some(row => row?.type === 'browser' && row.id === root)) return;
    const stamp = this.now();
    const counts = new Map();
    for (const row of processInfo) {
      if (Number.isSafeInteger(row?.id) && row.id > 1 && Number.isFinite(row.cpuTime) && row.cpuTime >= 0) {
        counts.set(row.id, row.cpuTime);
      }
    }
    const age = stamp - watch.previous?.stamp;
    let cpuPercent = null;
    if (age >= 1000 && age < 20_000) {
      let seconds = 0;
      for (const [pid, value] of counts) {
        if (watch.previous.counts.has(pid)) seconds += Math.max(0, value - watch.previous.counts.get(pid));
      }
      cpuPercent = Math.round(100_000 * seconds / age);
    }
    watch.previous = { counts, stamp };
    const rssMiB = await this.memory(root, [...counts.keys()]).catch(() => null);
    if (this.watch !== watch) return;
    watch.sample = { cpuPercent, rssMiB };
    watch.highCpu = cpuPercent !== null && cpuPercent > cpuLimit ? watch.highCpu + 1 : 0;
    watch.highRss = rssMiB !== null && rssMiB > mibLimit ? watch.highRss + 1 : 0;
    if (watch.highCpu < 2 && watch.highRss < 2) return;
    this.cooldown = this.now() + cooldownMs;
    this.reason = watch.highRss >= 2 ? 'memory' : 'cpu';
    this.stop(watch.proc);
    watch.onLimit();
  }
}
