import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { home, settings } from './context.mjs';

export const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
export const format = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
export const stat = path => lstatSync(path, { throwIfNoEntry: false });
export const normalize = path => path.replaceAll('\\', '/');

export function assertNoSymlink(path, stopAt = home) {
  const stop = resolve(stopAt);
  for (let p = resolve(path); p !== stop && p !== dirname(p); p = dirname(p)) {
    if (stat(p)?.isSymbolicLink()) throw Error(`Refusing to modify through a link: ${p}`);
  }
}

export function removeEmptyDirs(dir, stopAt) {
  const stop = resolve(stopAt);
  for (let p = resolve(dir); p !== stop && p.startsWith(`${stop}${sep}`); p = dirname(p)) {
    if (!stat(p)?.isDirectory() || readdirSync(p).length > 0) break;
    rmdirSync(p);
  }
}

export function write(path, content, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tempPath, content, { flag: 'wx', mode });
    renameSync(tempPath, path);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function packageSettings(rel) {
  const path = join(home, rel);
  assertNoSymlink(path);
  const config = existsSync(path) ? json(path) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error(`Expected a JSON object: ${path}`);
  return config;
}

export function collectBackupEntries(changes, filesToRemove, packagesToRemove) {
  const backupEntries = [];
  for (const change of changes) if (change.old) backupEntries.push({ rel: change.rel, old: change.old });
  for (const file of filesToRemove) backupEntries.push({ rel: file.rel, old: file.old });
  if (packagesToRemove.length && existsSync(settings) && !backupEntries.some(entry => entry.rel === '.pi/agent/settings.json')) {
    backupEntries.push({ rel: '.pi/agent/settings.json', old: readFileSync(settings) });
  }
  return backupEntries;
}

export function backupPlannedChanges(changes, filesToRemove, packagesToRemove) {
  const backupEntries = collectBackupEntries(changes, filesToRemove, packagesToRemove);
  if (!backupEntries.length) return;
  const backup = join(home, '.agent-kit-backups', new Date().toISOString().replaceAll(':', '-'));
  console.log(`Backing up changed/removed files to ${backup}`);
  for (const entry of backupEntries) write(join(backup, entry.rel), entry.old, 0o600);
}
