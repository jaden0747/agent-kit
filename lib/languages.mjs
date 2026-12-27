import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { agent, home, lspConfig, npmDir, npmPackageJson } from './context.mjs';
import { exec } from './exec.mjs';
import { json, normalize } from './fsutil.mjs';

const bashls = {
  id: 'bashls', displayName: 'Bash Language Server', filetypes: ['shellscript'], rootMarkers: ['.git'],
  install: { type: 'npm', packages: { 'bash-language-server': '5.8.1' }, bin: 'bash-language-server' },
  command: ['{installBin}/bash-language-server', 'start'], env: {}, settings: {}, initializationOptions: {}, lazy: true,
};
const systemClang = { install: { type: 'system', command: ['clangd', '--background-index'] }, command: ['clangd', '--background-index'] };

export function languageConfig(config, hasClang) {
  const result = structuredClone(config);
  const servers = result.servers ??= {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw Error('Expected an object for lsp.json servers');
  // Retire the previous kit's system TypeScript override only when its CLI is absent.
  const oldTs = servers.vtsls?.command;
  if (Array.isArray(oldTs) && oldTs.length === 3 && oldTs[0] === process.execPath &&
      oldTs[2] === '--stdio' && typeof oldTs[1] === 'string' &&
      normalize(oldTs[1]).endsWith('/typescript-language-server/lib/cli.mjs') && !existsSync(oldTs[1]) &&
      JSON.stringify(servers.vtsls) === JSON.stringify({ install: { type: 'system', command: oldTs }, command: oldTs })) {
    delete servers.vtsls;
  }
  servers.bashls ??= bashls;
  if (hasClang) servers.clangd ??= systemClang;
  else if (JSON.stringify(servers.clangd) === JSON.stringify(systemClang)) delete servers.clangd;
  const rules = result.filetypeOverrides ??= {};
  rules.extensions = { '.sh': 'shellscript', '.bash': 'shellscript', '.pyi': 'python',
    '.mts': 'typescript', '.cts': 'typescript', '.mjs': 'javascript', '.cjs': 'javascript', ...rules.extensions };
  rules.exactFilenames = { '.bashrc': 'shellscript', '.bash_profile': 'shellscript', ...rules.exactFilenames };
  return result;
}

export async function installLanguages() {
  const { servers } = json(lspConfig);
  const lock = join(agent, 'lsp/lsp.lock.json');
  const installed = existsSync(lock) ? json(lock).servers : {};
  const missing = ['pyright', 'vtsls', 'bashls', 'clangd'].filter(id => {
    const command = installed?.[id]?.resolvedCommand;
    if (command?.[0] && existsSync(command[0]) &&
        (!command[1] || !isAbsolute(command[1]) || existsSync(command[1]))) return false;
    const override = servers[id];
    return !override || JSON.stringify(override) === JSON.stringify(id === 'bashls' ? bashls : id === 'clangd' ? systemClang : null);
  });
  if (!missing.length) return;
  // Use the pinned adapter's installers and lockfile writer, not a second package layout.
  const root = exec('npm', ['root', '-g'], { cwd: home, encoding: 'utf8' }).trim();
  const pi = createRequire(join(root, '@earendil-works/pi-coding-agent/package.json'));
  const plugins = createRequire(npmPackageJson);
  const load = plugins('jiti').createJiti(import.meta.filename, {
    alias: { 'typebox/value': pi.resolve('typebox/value'), typebox: pi.resolve('typebox') },
  });
  const src = join(npmDir, 'node_modules/pi-lsp-adapter/src');
  const { LspInstallManager } = load(join(src, 'install/manager.ts'));
  const { BUILTIN_CATALOG } = load(join(src, 'registry/builtin.ts'));
  const catalog = structuredClone(BUILTIN_CATALOG);
  catalog.servers.bashls = bashls;
  if (servers.clangd && missing.includes('clangd')) Object.assign(catalog.servers.clangd, systemClang);
  const manager = new LspInstallManager({ catalog });
  for (const id of missing) {
    console.log(`Installing LSP server ${id}...`);
    try { await manager.installServer(id); }
    catch (error) { console.warn(`LSP ${id}: ${error.message}. Retry with /lsp install ${id}`); }
  }
}
