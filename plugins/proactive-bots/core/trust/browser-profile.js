/** The owner can create exactly one private profile per on-disk vault. Never
 * adopt an existing directory, follow a link, or accept a path over HTTP. */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const unsafe = () => new Error('Dedicated browser profile unavailable');
const stat = p => lstatSync(p, { throwIfNoEntry: false });
const privateToOwner = s => !(s.mode & 0o077) && s.uid === process.getuid?.();

export class BrowserProfile {
  constructor(vault) {
    this.vault = vault;
    this.supported = Boolean(vault?.dataDir && process.getuid);
    if (!this.supported) return;
    this.dir = join(realpathSync(vault.dataDir), 'dots-chrome');
    this.marker = join(this.dir, '.dots-owner');
  }

  _seal(id, st) {
    return this.vault.browserIdentity('dots-chrome', id, [this.dir, st.dev, st.ino]);
  }

  read() {
    if (!this.supported) return null;
    const st = stat(this.dir);
    if (!st) return null;
    if (!st.isDirectory() || !privateToOwner(st) || realpathSync(this.dir) !== this.dir) throw unsafe();
    const marker = stat(this.marker);
    if (!marker?.isFile() || !privateToOwner(marker) || marker.size > 256 || marker.nlink !== 1) throw unsafe();
    const { id, seal } = JSON.parse(readFileSync(this.marker, 'utf8'));
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || seal !== this._seal(id, st)) throw unsafe();
    // Chrome creates these paths on first use. Never follow a substituted profile.
    for (const [name, dir] of [['Default', true], ['Local State', false]]) {
      const file = stat(join(this.dir, name));
      if (file && (dir ? !file.isDirectory() : !file.isFile())) throw unsafe();
    }
    return { dir: this.dir, id };
  }

  create() {
    if (!this.supported || this.read()) throw unsafe();
    mkdirSync(this.dir, { mode: 0o700 });
    const id = randomUUID();
    writeFileSync(this.marker, JSON.stringify({ id, seal: this._seal(id, stat(this.dir)) }),
      { flag: 'wx', mode: 0o600 });
    return this.read();
  }

  async remove(id) {
    if (!id || this.read()?.id !== id || stat(join(this.dir, 'SingletonLock'))) throw unsafe();
    await rm(this.dir, { recursive: true, maxRetries: 2 });
  }
}
