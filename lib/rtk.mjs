import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, win32 } from 'node:path';
import { home } from './context.mjs';
import { prependPath } from './exec.mjs';
import { withinHome } from './paths.mjs';

function findOnPath(binName, platform = process.platform, env = process.env) {
  const win = platform === 'win32';
  const p = win ? win32 : posix;
  const sepChar = win ? ';' : ':';
  for (const entry of (env.PATH ?? '').split(sepChar)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !p.isAbsolute(dir)) continue;
    const candidate = p.join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function findRtkBin(userHome = home, platform = process.platform, env = process.env) {
  const win = platform === 'win32';
  const p = win ? win32 : posix;
  const binName = win ? 'rtk.exe' : 'rtk';
  const onPath = findOnPath(binName, platform, env);
  if (onPath) return onPath;

  const candidates = [];
  if (env.RTK_INSTALL_DIR?.trim()) {
    candidates.push(p.join(env.RTK_INSTALL_DIR.trim(), binName));
  }
  if (win) {
    if (env.LOCALAPPDATA?.trim() && withinHome(env.LOCALAPPDATA.trim(), userHome, p)) {
      candidates.push(p.join(env.LOCALAPPDATA.trim(), 'Microsoft', 'WinGet', 'Links', binName));
      candidates.push(p.join(env.LOCALAPPDATA.trim(), 'Programs', 'rtk', binName));
    }
    candidates.push(p.join(userHome, '.cargo', 'bin', binName));
    candidates.push(p.join(userHome, '.local', 'bin', binName));
    return candidates.find(candidate => existsSync(candidate));
  }
  candidates.push(
    p.join(userHome, '.local', 'bin', binName),
    p.join(userHome, '.cargo', 'bin', binName),
    '/opt/homebrew/bin/rtk',
    '/usr/local/bin/rtk',
  );
  return candidates.find(candidate => existsSync(candidate));
}

export function probeRtk(rtkConfig, { skipRtk = false } = {}) {
  if (!rtkConfig?.enabled) return { enabled: false, skipped: false, bin: null, action: 'disabled' };
  const bin = findRtkBin() ?? null;
  if (skipRtk) return { enabled: true, skipped: true, bin, action: 'skipped' };
  return { enabled: true, skipped: false, bin, action: bin ? 'ready' : 'install' };
}

export function ensureRtk(rtkConfig, { skipRtk = false } = {}) {
  if (!rtkConfig?.enabled || skipRtk) return;
  let rtkBin = findRtkBin();
  if (!rtkBin) {
    console.log('Installing RTK...');
    try {
      if (process.platform === 'win32') {
        execFileSync('winget', [
          'install', '--id', 'rtk-ai.rtk', '-e',
          '--accept-source-agreements', '--accept-package-agreements',
        ], { cwd: home, stdio: 'inherit' });
      } else if (process.platform === 'darwin' || process.platform === 'linux') {
        const brewBin = findOnPath('brew') ?? (existsSync('/opt/homebrew/bin/brew') ? '/opt/homebrew/bin/brew' : undefined);
        if (brewBin) {
          execFileSync(brewBin, ['install', 'rtk'], { cwd: home, stdio: 'inherit' });
        } else {
          const tempDir = mkdtempSync(join(tmpdir(), 'agent-kit-rtk-'));
          const script = join(tempDir, 'install.sh');
          try {
            execFileSync('curl', [
              '-fsSL', '--retry', '3', '--connect-timeout', '10', '--max-time', '30',
              'https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh',
              '-o', script,
            ], { cwd: home, stdio: 'inherit' });
            execFileSync('/bin/sh', [script], { cwd: home, stdio: 'inherit' });
          } finally {
            rmSync(tempDir, { recursive: true, force: true });
          }
        }
      } else {
        console.warn(`Warning: unsupported platform for automatic RTK install (${process.platform}).`);
        return;
      }
    } catch (e) {
      console.warn(`Warning: RTK install failed (${e.message}). Install manually from https://github.com/rtk-ai/rtk`);
      return;
    }
    rtkBin = findRtkBin();
    if (!rtkBin) {
      console.warn('Warning: RTK installer finished, but rtk binary was not found. Check PATH or reopen your terminal.');
      return;
    }
    const rtkDir = dirname(rtkBin);
    const onPath = (process.env.PATH ?? '').split(delimiter).some(entry => entry.trim().replace(/^"(.*)"$/, '$1') === rtkDir);
    if (!onPath) {
      prependPath(rtkDir);
      console.log(
        process.platform === 'win32'
          ? 'Note: Open a new PowerShell window to use rtk in future sessions.'
          : `Note: Add "${rtkDir}" to your PATH (e.g. export PATH="${rtkDir}:$PATH") to run rtk in future shells.`,
      );
    }
  } else {
    prependPath(dirname(rtkBin));
  }
}
