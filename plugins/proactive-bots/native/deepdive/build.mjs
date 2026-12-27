#!/usr/bin/env node
// Optional helper. Build only on owner request. Never install tools or ask for
// permissions from a package lifecycle script.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const sources = ['Island.swift', 'Overlay.swift', 'Capture.swift', 'Recognition.swift', 'VoiceWindow.swift', 'Exercise.swift', 'main.swift'];
const avatar = join(here, '../../client/src/02b-mascots.js');
const inputs = [...sources.map(s => join(here, s)), avatar, join(here, 'Info.plist'), fileURLToPath(import.meta.url)];
export const executable = 'Contents/MacOS/DeepDive';
const compilerEnv = () => ({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
});

export async function version() {
  const digest = createHash('sha256').update(process.arch);
  for (const file of inputs) digest.update(await readFile(file));
  return digest.digest('hex').slice(0, 20);
}

// Compile the same Dots artwork as the web client. Do not execute client source.
async function avatars() {
  const source = await readFile(avatar, 'utf8');
  const shapes = [...source.matchAll(/(\w+):\s*\{\s*back:\s*'([MLQACHVZ0-9 .-]+)',\s*body:\s*'([MLQACHVZ0-9 .-]+)',\s*eyes:\s*\[(\d+),\s*(\d+)\]/g)];
  const colors = [...source.matchAll(/id:\s*'([a-z]+)',\s*top:\s*'(#[A-F0-9]+)',\s*mid:\s*'(#[A-F0-9]+)',\s*deep:\s*'(#[A-F0-9]+)',\s*ink:\s*'(#[A-F0-9]+)'/gi)];
  if (!shapes.some(x => x[1] === 'whale') || !colors.some(x => x[1] === 'sapphire')) throw new Error('dive_artwork');
  const swift = (items) => items.map(([, k, ...values]) => JSON.stringify(k) + ': ' + JSON.stringify(values)).join(',\n');
  return 'let species: [String: [String]] = [' + swift(shapes) + ']\nlet swatches: [String: [String]] = [' + swift(colors) + ']\n';
}

export async function verify(app, signal) {
  await run('/usr/bin/codesign', ['--verify', '--strict', app], { timeout: 5000, signal, env: compilerEnv() });
}

export async function build(app, signal) {
  if (process.platform !== 'darwin' || !['x64', 'arm64'].includes(process.arch) || basename(app) !== 'DeepDive.app') {
    throw new Error('dive_platform');
  }
  const opts = { timeout: 120000, signal, env: compilerEnv(), maxBuffer: 150_000 };
  // Avoid xcrun's install prompt on a Mac without developer tools.
  await run('/usr/bin/xcode-select', ['-p'], opts);
  await mkdir(dirname(app), { mode: 0o700, recursive: true });
  const dir = await mkdtemp(join(dirname(app), '.deepdive-'));
  const staging = join(dir, 'DeepDive.app');
  try {
    await mkdir(dirname(join(staging, executable)), { mode: 0o700, recursive: true });
    await writeFile(join(staging, 'Contents/Info.plist'), await readFile(join(here, 'Info.plist')));
    await mkdir(join(staging, 'Contents/Resources'));
    await writeFile(join(staging, 'Contents/Resources/Build-ID'), await version());
    await writeFile(join(dir, 'Artwork.swift'), await avatars());
    await run('/usr/bin/xcrun', [
      'swiftc', '-swift-version', '5', '-target', (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx15.2',
      '-module-name', 'DeepDive', '-O', '-whole-module-optimization',
      ...sources.map(s => join(here, s)), join(dir, 'Artwork.swift'), '-o', join(staging, executable),
    ], opts);
    await run('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'io.yuzuru.dots.DeepDive', staging], opts);
    await verify(staging, signal);
    await rename(staging, app);
    return app;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Usage: node build.mjs /path/to/DeepDive.app');
  await build(resolve(process.argv[2]));
}
