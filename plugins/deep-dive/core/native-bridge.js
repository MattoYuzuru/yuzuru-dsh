import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, buildId, defaultAppPath, executable } from '../native/macos/build.mjs';

export class NativeBridge extends EventEmitter {
  constructor({ appPath = defaultAppPath, platform = process.platform, autoBuild = true } = {}) {
    super();
    this.appPath = appPath;
    this.platform = platform;
    this.autoBuild = autoBuild;
    this.child = null;
    this.ready = false;
    this.pending = new Map();
    this.carry = '';
    this.lastReadyPayload = null;
  }

  capabilities() {
    if (this.platform === 'darwin') {
      return {
        supported: true,
        platform: 'darwin',
        backend: 'screencapturekit+cgevent+ax',
        features: {
          fullDisplayCapture: true,
          multiMonitor: true,
          desktopOverlay: true,
          floatingCapsule: true,
          fullInputSynthesis: true,
          axSetOfMark: true,
          globalHotkey: true,
          hardwareTakeover: true,
          nativeAudio: true,
        },
      };
    }
    return {
      supported: false,
      platform: this.platform,
      backend: 'pass2_pending',
      features: {
        fullDisplayCapture: false,
        multiMonitor: false,
        desktopOverlay: false,
        floatingCapsule: false,
        fullInputSynthesis: false,
        axSetOfMark: false,
        globalHotkey: false,
        hardwareTakeover: false,
        nativeAudio: false,
      },
    };
  }

  async ensureBinary() {
    if (this.platform !== 'darwin') {
      throw new Error('deepdive_platform_unsupported');
    }
    const binPath = join(this.appPath, executable);
    const idFile = join(this.appPath, 'Contents', 'Resources', 'Build-ID');
    const wanted = await buildId();
    const current = existsSync(idFile) ? readFileSync(idFile, 'utf8').trim() : '';
    if (!existsSync(binPath) || current !== wanted) {
      if (!this.autoBuild) throw new Error('deepdive_binary_missing');
      await build(this.appPath);
    }
    return binPath;
  }

  async start() {
    if (this.child && this.ready) return this.lastReadyPayload;
    const binPath = await this.ensureBinary();
    return new Promise((resolve, reject) => {
      const child = spawn(binPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      this.child = child;
      this.carry = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error('deepdive_native_timeout'));
        }
      }, 15_000);
      timer.unref?.();

      const failAll = (err) => {
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(err);
          this.pending.delete(id);
        }
      };

      child.on('error', (err) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        failAll(err);
        if (!settled) { settled = true; reject(err); }
        this.emit('close', { error: err.message });
      });

      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        failAll(new Error(`deepdive_native_exit_${code ?? signal}`));
        if (!settled) { settled = true; reject(new Error(`deepdive_native_exit_${code ?? signal}`)); }
        this.emit('close', { code, signal });
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.carry += chunk;
        let idx;
        while ((idx = this.carry.indexOf('\n')) >= 0) {
          const line = this.carry.slice(0, idx).trim();
          this.carry = this.carry.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.kind === 'ready' && !settled) {
            clearTimeout(timer);
            settled = true;
            this.ready = true;
            this.lastReadyPayload = msg;
            resolve(msg);
            this.emit('ready', msg);
            continue;
          }
          if (msg.kind === 'rpc' && msg.reqId && this.pending.has(msg.reqId)) {
            const entry = this.pending.get(msg.reqId);
            this.pending.delete(msg.reqId);
            clearTimeout(entry.timer);
            entry.resolve(msg);
            continue;
          }
          this.emit('event', msg);
          if (msg.kind) this.emit(msg.kind, msg);
        }
      });
    });
  }

  async call(cmd, payload = {}, timeoutMs = 12_000) {
    if (!this.child || !this.ready || !this.child.stdin?.writable) {
      await this.start();
    }
    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`deepdive_rpc_timeout:${cmd}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ ...payload, cmd, reqId }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err);
      }
    });
  }

  stop() {
    this.ready = false;
    const c = this.child;
    this.child = null;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('deepdive_stopped'));
      this.pending.delete(id);
    }
    if (c && c.exitCode == null) {
      try { c.kill('SIGTERM'); } catch {}
    }
  }
}
