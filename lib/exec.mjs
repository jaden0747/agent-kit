import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { home } from './context.mjs';

function resolveExecCommand(bin, args, options) {
  if (process.platform !== 'win32' || (bin !== 'pi' && bin !== 'npm')) return { cmd: bin, argv: args, opts: options };
  // Windows npm and managed Pi installs use .cmd launchers. Look only on PATH,
  // not in the current directory, and preserve ENOENT for first-time Pi installs.
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir)) continue;
    const exe = join(dir, `${bin}.exe`);
    if (existsSync(exe)) return { cmd: exe, argv: args, opts: options };
    const shim = join(dir, `${bin}.cmd`);
    if (!existsSync(shim)) continue;
    // Only fixed flags and validated package specs go into the command line.
    // Pass the shim path through the environment so spaces and % stay literal.
    if (args.some(arg => !/^[\w@./:+-]+$/.test(arg))) throw Error(`Invalid ${bin} argument`);
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/v:off', '/s', '/c', `""%AGENT_KIT_SHIM%" ${args.join(' ')}"`],
      opts: {
        ...options,
        windowsVerbatimArguments: true,
        env: { ...(options?.env ?? process.env), AGENT_KIT_SHIM: shim },
      },
    };
  }
  throw Object.assign(Error(`${bin} not found on PATH`), { code: 'ENOENT' });
}

export function exec(bin, args, options) {
  const { cmd, argv, opts } = resolveExecCommand(bin, args, options);
  return execFileSync(cmd, argv, opts);
}

export function execAsync(bin, args, options) {
  return new Promise((resolve, reject) => {
    let resolved;
    try {
      resolved = resolveExecCommand(bin, args, options);
    } catch (error) {
      reject(error);
      return;
    }
    execFile(resolved.cmd, resolved.argv, resolved.opts, (error, stdout, stderr) => {
      if (error) {
        if (stdout !== undefined && error.stdout === undefined) error.stdout = stdout;
        if (stderr !== undefined && error.stderr === undefined) error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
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
