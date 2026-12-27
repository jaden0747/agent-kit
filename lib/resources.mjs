import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { roots, subagentRel } from './context.mjs';
import { normalize, stat } from './fsutil.mjs';

export const isSupportedFile = name => name === 'pre-commit' || /\.(?:[cm]?[jt]s|json|md|sh|py|txt|toml|ya?ml|css|html?|svg)$/i.test(name);

export function isOrcaSkill(root, name) {
  return (root === roots.skills || root === roots.piSkills) &&
    (name.startsWith('orca-') || name === 'orchestration');
}

export function* files(dir, root, prefix = '') {
  if (!stat(dir)) return;
  if (!stat(dir).isDirectory()) throw Error(`Not a real directory: ${dir}`);
  // ~/.config/herdr (and %APPDATA%\herdr) also stores runtime sockets, logs, and sessions.
  if (root === roots.herdrConfig) {
    if (prefix) return;
    const cfgPath = join(dir, 'config.toml');
    const cfgStat = stat(cfgPath);
    if (!cfgStat) return;
    if (cfgStat.isFile()) yield 'config.toml';
    else throw Error(`Review unsupported file or symlink: ${cfgPath}`);
    return;
  }
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.name === 'node_modules' || item.name === '__pycache__') continue;
    if (!prefix && isOrcaSkill(root, item.name)) continue;
    // Managed per-machine by `herdr integration install pi`.
    if (root === roots.extensions && !prefix && item.name === 'herdr-agent-state.ts') continue;
    const path = join(dir, item.name);
    const rel = join(prefix, item.name);
    // Package settings may contain private values. Never snapshot them as resources.
    if (root === roots.extensions && normalize(join(root, rel)) === subagentRel) continue;
    if (item.isDirectory()) yield* files(path, root, rel);
    else if (item.isFile() && isSupportedFile(item.name)) yield rel;
    else throw Error(`Review unsupported file or symlink: ${path}`);
  }
}
