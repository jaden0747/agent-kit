import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { home } from './context.mjs';

export function exec(bin, args, options) {
  if (process.platform !== 'win32' || (bin !== 'pi' && bin !== 'npm')) return execFileSync(bin, args, options);
  // Windows npm and managed Pi installs use .cmd launchers. Look only on PATH,
  // not in the current directory, and preserve ENOENT for first-time Pi installs.
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir)) continue;
    const exe = join(dir, `${bin}.exe`);
    if (existsSync(exe)) return execFileSync(exe, args, options);
    const shim = join(dir, `${bin}.cmd`);
    if (!existsSync(shim)) continue;
    // Only fixed flags and validated package specs go into the command line.
    // Pass the shim path through the environment so spaces and % stay literal.
    if (args.some(arg => !/^[\w@./:+-]+$/.test(arg))) throw Error(`Invalid ${bin} argument`);
    return execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', `""%AGENT_KIT_SHIM%" ${args.join(' ')}"`], {
      ...options, windowsVerbatimArguments: true, env: { ...(options.env ?? process.env), AGENT_KIT_SHIM: shim },
    });
  }
  throw Object.assign(Error(`${bin} not found on PATH`), { code: 'ENOENT' });
}

export const run = (bin, args, cwd = home) => exec(bin, args, { cwd, stdio: 'inherit' });
export const piVersion = () => exec('pi', ['--version'], { cwd: home, encoding: 'utf8' }).trim();

export function hasNpm() {
  try {
    exec('npm', ['--version'], { cwd: home, stdio: 'ignore' });
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

export function prependPath(dir) {
  if (!dir) return;
  const entries = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  if (!entries.includes(dir)) process.env.PATH = [dir, ...entries].join(delimiter);
}
