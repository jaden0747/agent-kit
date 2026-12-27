import { isAbsolute, join, posix, win32 } from 'node:path';
import { home, roots, rootValues } from './context.mjs';
import { normalize } from './fsutil.mjs';

export function withinHome(candidate, userHome, p) {
  const homeResolved = p.resolve(userHome);
  const resolved = p.resolve(candidate);
  const homeNorm = p === win32 ? homeResolved.toLowerCase() : homeResolved;
  const resNorm = p === win32 ? resolved.toLowerCase() : resolved;
  return resNorm === homeNorm || resNorm.startsWith(`${homeNorm}${p.sep}`);
}

export function managedRootFor(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || isAbsolute(rel)) return undefined;
  const clean = normalize(rel);
  if (clean.split('/').some(part => !part || part === '.' || part === '..')) return undefined;
  return rootValues.find(root => clean.startsWith(`${root}/`));
}

export function resolveRootDir(relRoot, userHome = home, platform = process.platform, env = process.env) {
  const p = platform === 'win32' ? win32 : posix;
  if ((relRoot === roots.herdrTemplates || relRoot === roots.herdrConfig) && platform === 'win32') {
    const appData = env.APPDATA ? p.resolve(env.APPDATA) : undefined;
    const base = appData && withinHome(appData, userHome, p)
      ? appData
      : p.join(userHome, 'AppData', 'Roaming');
    return relRoot === roots.herdrTemplates
      ? p.join(base, 'herdr-core', 'templates')
      : p.join(base, 'herdr');
  }
  return p.join(userHome, relRoot);
}

export function resolveManagedPath(rel, userHome = home, platform = process.platform, env = process.env) {
  const clean = normalize(rel);
  const root = managedRootFor(clean);
  if (!root) return join(userHome, rel);
  return join(resolveRootDir(root, userHome, platform, env), clean.slice(root.length + 1));
}
