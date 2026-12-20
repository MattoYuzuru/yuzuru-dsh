import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ValidationError } from '../domain/errors.js';

export function isPathInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function describeChain(segments, index) {
  return segments.slice(0, index + 1).join('/');
}

/**
 * Validate (and optionally create) a directory chain below `base`.
 * The base itself may be a user-supplied path with ordinary symlinked ancestors
 * (for example `/tmp` -> `/private/tmp` on macOS), but every component below it
 * must be a real directory, never a symlink. The canonical target is also checked
 * against the canonical base to defeat races and alternate mounts.
 */
export async function ensureSafeDirectoryChain(base, segments, { create = false } = {}) {
  const baseResolved = resolve(String(base ?? ''));
  if (!segments.length) throw new ValidationError('Directory chain requires at least one segment');
  let baseStat;
  try {
    baseStat = await lstat(baseResolved);
  } catch (error) {
    throw new ValidationError(`Base directory is unavailable: ${error?.message ?? error}`);
  }
  // A symlinked base path itself is allowed only when it resolves to a directory.
  let baseReal;
  try {
    baseReal = await realpath(baseResolved);
    if (!baseStat.isDirectory() && !baseStat.isSymbolicLink()) {
      throw new Error('base is not a directory');
    }
  } catch (error) {
    throw new ValidationError(`Base directory is not a usable directory: ${error?.message ?? error}`);
  }
  let current = baseResolved;
  let allExist = true;
  for (let i = 0; i < segments.length; i++) {
    const segment = String(segments[i] ?? '');
    if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      throw new ValidationError(`Unsafe path segment "${segment}"`);
    }
    const next = join(current, segment);
    let st = null;
    try {
      st = await lstat(next);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (!st) {
      allExist = false;
      if (!create) break;
      try {
        await mkdir(next);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      st = await lstat(next);
    }
    if (st.isSymbolicLink()) {
      throw new ValidationError(`Refusing symlinked path component "${describeChain(segments, i)}"`);
    }
    if (!st.isDirectory()) {
      throw new ValidationError(`Path component "${describeChain(segments, i)}" is not a directory`);
    }
    current = next;
  }
  if (allExist) {
    const expectedReal = join(baseReal, ...segments.map(String));
    const actualReal = await realpath(current);
    if (!isPathInside(baseReal, actualReal) || actualReal !== expectedReal) {
      throw new ValidationError(`Directory chain resolves outside its expected root: ${segments.join('/')}`);
    }
  }
  return { path: current, exists: allExist, base: baseResolved, baseReal };
}

/** Synchronous variant used by synchronous path resolvers. */
export function ensureSafeDirectoryChainSync(base, segments, { create = false } = {}) {
  const baseResolved = resolve(String(base ?? ''));
  if (!segments.length) throw new ValidationError('Directory chain requires at least one segment');
  let baseStat;
  try {
    baseStat = lstatSync(baseResolved);
  } catch (error) {
    throw new ValidationError(`Base directory is unavailable: ${error?.message ?? error}`);
  }
  let baseReal;
  try {
    baseReal = realpathSync(baseResolved);
    if (!baseStat.isDirectory() && !baseStat.isSymbolicLink()) {
      throw new Error('base is not a directory');
    }
  } catch (error) {
    throw new ValidationError(`Base directory is not a usable directory: ${error?.message ?? error}`);
  }
  let current = baseResolved;
  let allExist = true;
  for (let i = 0; i < segments.length; i++) {
    const segment = String(segments[i] ?? '');
    if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      throw new ValidationError(`Unsafe path segment "${segment}"`);
    }
    const next = join(current, segment);
    let st = null;
    try {
      st = lstatSync(next);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (!st) {
      allExist = false;
      if (!create) break;
      // Synchronous callers only validate existing paths; creation is async.
      break;
    }
    if (st.isSymbolicLink()) {
      throw new ValidationError(`Refusing symlinked path component "${describeChain(segments, i)}"`);
    }
    if (!st.isDirectory()) {
      throw new ValidationError(`Path component "${describeChain(segments, i)}" is not a directory`);
    }
    current = next;
  }
  if (allExist) {
    const expectedReal = join(baseReal, ...segments.map(String));
    const actualReal = realpathSync(current);
    if (!isPathInside(baseReal, actualReal) || actualReal !== expectedReal) {
      throw new ValidationError(`Directory chain resolves outside its expected root: ${segments.join('/')}`);
    }
  }
  return { path: current, exists: allExist, base: baseResolved, baseReal };
}


/**
 * Validate (and optionally create) any path whose components include the standard
 * `.dsh-factory/runs|worktrees` or `dsh-factory/runs|worktrees` marker chain.
 * Validates every component below the owning workspace/temp base, rejecting symlinks.
 * For generic test paths without a factory marker, validates the final directory itself
 * (and its parent chain below the parent) without following symlinks.
 */
export async function ensureSafeFactoryPath(targetPath, { create = false } = {}) {
  const resolved = resolve(String(targetPath ?? ''));
  const parts = resolved.split(sep).filter(Boolean);
  let markerIndex = -1;
  for (let i = 0; i < parts.length - 1; i++) {
    if ((parts[i] === '.dsh-factory' || parts[i] === 'dsh-factory') && (parts[i + 1] === 'runs' || parts[i + 1] === 'worktrees')) {
      markerIndex = i;
      break;
    }
  }
  if (markerIndex >= 0) {
    const base = resolve(sep, ...parts.slice(0, markerIndex));
    return ensureSafeDirectoryChain(base, parts.slice(markerIndex), { create });
  }
  const parent = dirname(resolved);
  return ensureSafeDirectoryChain(parent, [basename(resolved)], { create });
}

export function ensureSafeFactoryPathSync(targetPath) {
  const resolved = resolve(String(targetPath ?? ''));
  const parts = resolved.split(sep).filter(Boolean);
  let markerIndex = -1;
  for (let i = 0; i < parts.length - 1; i++) {
    if ((parts[i] === '.dsh-factory' || parts[i] === 'dsh-factory') && (parts[i + 1] === 'runs' || parts[i + 1] === 'worktrees')) {
      markerIndex = i;
      break;
    }
  }
  if (markerIndex >= 0) {
    const base = resolve(sep, ...parts.slice(0, markerIndex));
    return ensureSafeDirectoryChainSync(base, parts.slice(markerIndex), { create: false });
  }
  return ensureSafeDirectoryChainSync(dirname(resolved), [basename(resolved)], { create: false });
}
