#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const sources = [
  'Protocol.swift',
  'ScreenStream.swift',
  'DesktopOverlay.swift',
  'FloatingCapsule.swift',
  'InputEngine.swift',
  'AudioCapture.swift',
  'main.swift',
];
const inputs = [...sources.map(s => join(here, s)), join(here, 'Info.plist'), fileURLToPath(import.meta.url)];
export const executable = 'Contents/MacOS/DeepDiveAgent';
export const defaultAppPath = join(homedir(), '.dsh', 'deep-dive', 'DeepDiveAgent.app');

const compilerEnv = () => ({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  HOME: process.env.HOME || homedir(),
  TMPDIR: process.env.TMPDIR || '/tmp',
});

export async function buildId() {
  const digest = createHash('sha256').update(process.arch);
  for (const file of inputs) digest.update(await readFile(file));
  return digest.digest('hex').slice(0, 20);
}

export async function verify(app, signal) {
  await run('/usr/bin/codesign', ['--verify', '--strict', app], {
    timeout: 5000,
    signal,
    env: compilerEnv(),
  });
}

export async function build(app = defaultAppPath, signal) {
  if (process.platform !== 'darwin' || !['x64', 'arm64'].includes(process.arch) || basename(app) !== 'DeepDiveAgent.app') {
    throw new Error('deepdive_platform_unsupported');
  }
  const opts = { timeout: 120_000, signal, env: compilerEnv(), maxBuffer: 256 * 1024 };
  await run('/usr/bin/xcode-select', ['-p'], opts);
  await mkdir(dirname(app), { mode: 0o700, recursive: true });
  const dir = await mkdtemp(join(dirname(app), '.deepdive-agent-'));
  const staging = join(dir, 'DeepDiveAgent.app');
  try {
    await mkdir(dirname(join(staging, executable)), { mode: 0o700, recursive: true });
    await writeFile(join(staging, 'Contents/Info.plist'), await readFile(join(here, 'Info.plist')));
    await mkdir(join(staging, 'Contents/Resources'), { recursive: true });
    await writeFile(join(staging, 'Contents/Resources/Build-ID'), await buildId());
    await run('/usr/bin/xcrun', [
      'swiftc',
      '-swift-version', '5',
      '-target', (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx15.2',
      '-module-name', 'DeepDiveAgent',
      '-O',
      '-whole-module-optimization',
      ...sources.map(s => join(here, s)),
      '-o', join(staging, executable),
    ], opts);
    await run('/usr/bin/codesign', [
      '--force', '--sign', '-', '--identifier', 'io.yuzuru.dsh.DeepDiveAgent', staging,
    ], opts);
    await verify(staging, signal);
    await rm(app, { recursive: true, force: true });
    await rename(staging, app);
    return app;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ? resolve(process.argv[2]) : defaultAppPath;
  const out = await build(target);
  console.log(`Built ${out} (Build-ID ${await buildId()})`);
}
