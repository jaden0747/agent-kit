import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { home, repo } from './context.mjs';
import { exec, hasNpm, piVersion, prependPath, run } from './exec.mjs';

export function ensureNpm() {
  if (hasNpm()) return false;
  const win = process.platform === 'win32';
  const script = join(repo, win ? 'setup.ps1' : 'setup.sh');
  if (!existsSync(script)) throw Error(`npm is not installed and ${script} was not found.`);
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-kit-npm-'));
  const binDirFile = join(tempDir, 'bin-dir');
  try {
    if (win) {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-EnsureNpmOnly', '-BinDirFile', binDirFile], { cwd: home, stdio: 'inherit' });
    } else {
      execFileSync('/bin/sh', [script, '--ensure-npm', '--write-bin-dir', binDirFile], { cwd: home, stdio: 'inherit' });
    }
    if (existsSync(binDirFile)) prependPath(readFileSync(binDirFile, 'utf8').replace(/^\uFEFF/, '').trim());
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  if (!hasNpm()) throw Error('npm is still not available on PATH after setup.');
  return true;
}

export function ensurePiOnPath() {
  try {
    return piVersion();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const prefix = exec('npm', ['prefix', '-g'], { cwd: home, encoding: 'utf8' }).trim();
    if (prefix) prependPath(process.platform === 'win32' ? prefix : join(prefix, 'bin'));
    return piVersion();
  }
}

export function ensurePi(snapshotPi, { skipUpdate = false } = {}) {
  let installed = false;
  try {
    piVersion();
    installed = true;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }

  if (!installed) {
    run('npm', ['install', '--global', '@earendil-works/pi-coding-agent@latest']);
    const current = ensurePiOnPath();
    if (current !== snapshotPi) console.warn(`Installed Pi ${current}; snapshot used ${snapshotPi}.`);
    return;
  }

  if (!skipUpdate) {
    try {
      run('pi', ['update', '--self', '--no-approve']);
    } catch (e) {
      console.warn(`Warning: pi self-update failed (${e.message}); continuing with existing Pi.`);
    }
  }
  const current = piVersion();
  if (current !== snapshotPi) console.warn(`Pi is ${current}; snapshot used ${snapshotPi}.`);
}
