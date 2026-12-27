import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';

const home = homedir();
const repo = import.meta.dirname;
const agent = join(home, '.pi/agent');
const npmDir = join(agent, 'npm');
const npmPackageJson = join(npmDir, 'package.json');
const settings = join(agent, 'settings.json');
const codexRel = '.pi/agent/openai-codex-compat.json';
const subagentRel = '.pi/agent/extensions/subagent/config.json';
const activationConfigs = [
  ['pi-web-access', '.pi/agent/web-search.json'],
];
const stateFile = join(home, '.agent-kit-state.json');
const manifest = join(repo, 'kit.json');
const roots = {
  extensions: '.pi/agent/extensions',
  themes: '.pi/agent/themes',
  agents: '.pi/agent/agents',
  skills: '.agents/skills',
  piSkills: '.pi/agent/skills',
  herdrTemplates: '.config/herdr-core/templates',
  herdrConfig: '.config/herdr',
};
const rootValues = Object.values(roots);
const preferences = ['theme', 'defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'tuiMode', 'quietStartup', 'compaction', 'hideThinkingBlock', 'showHardwareCursor'];
const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const format = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const normalize = path => path.replaceAll('\\', '/');
const pkgName = spec => typeof spec === 'string' && /^npm:((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@[^/]+)?$/.exec(spec)?.[1];
function exec(bin, args, options) {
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
const run = (bin, args, cwd = home) => exec(bin, args, { cwd, stdio: 'inherit' });
const piVersion = () => exec('pi', ['--version'], { cwd: home, encoding: 'utf8' }).trim();
function hasNpm() {
  try {
    exec('npm', ['--version'], { cwd: home, stdio: 'ignore' });
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}
function prependPath(dir) {
  if (!dir) return;
  const entries = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  if (!entries.includes(dir)) process.env.PATH = [dir, ...entries].join(delimiter);
}
function ensureNpm() {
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
function ensurePiOnPath() {
  try {
    return piVersion();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const prefix = exec('npm', ['prefix', '-g'], { cwd: home, encoding: 'utf8' }).trim();
    if (prefix) prependPath(process.platform === 'win32' ? prefix : join(prefix, 'bin'));
    return piVersion();
  }
}
function ensurePi(snapshotPi, { skipUpdate = false } = {}) {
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
function withinHome(candidate, userHome, p) {
  const homeResolved = p.resolve(userHome);
  const resolved = p.resolve(candidate);
  const homeNorm = p === win32 ? homeResolved.toLowerCase() : homeResolved;
  const resNorm = p === win32 ? resolved.toLowerCase() : resolved;
  return resNorm === homeNorm || resNorm.startsWith(`${homeNorm}${p.sep}`);
}
export function findHerdrBin(userHome = home, platform = process.platform, env = process.env) {
  const win = platform === 'win32';
  const p = win ? win32 : posix;
  const binName = win ? 'herdr.exe' : 'herdr';
  const sepChar = win ? ';' : ':';
  for (const entry of (env.PATH ?? '').split(sepChar)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !p.isAbsolute(dir)) continue;
    const candidate = p.join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }
  const candidates = [];
  if (env.HERDR_INSTALL_DIR?.trim()) {
    candidates.push(p.join(env.HERDR_INSTALL_DIR.trim(), binName));
  }
  if (win) {
    if (env.LOCALAPPDATA?.trim() && withinHome(env.LOCALAPPDATA.trim(), userHome, p)) {
      candidates.push(p.join(env.LOCALAPPDATA.trim(), 'Programs', 'Herdr', 'bin', binName));
    }
    const herdrHome = env.HERDR_HOME?.trim() && withinHome(env.HERDR_HOME.trim(), userHome, p)
      ? env.HERDR_HOME.trim()
      : p.join(userHome, '.herdr');
    const standaloneRoot = p.join(herdrHome, 'packages', 'standalone');
    candidates.push(p.join(standaloneRoot, 'current', binName));
    const foundDirect = candidates.find(candidate => existsSync(candidate));
    if (foundDirect) return foundDirect;
    const releasesDir = p.join(standaloneRoot, 'releases');
    if (existsSync(releasesDir)) {
      const releases = readdirSync(releasesDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.staging.') && !entry.name.startsWith('.backup.'))
        .map(entry => {
          const exe = p.join(releasesDir, entry.name, binName);
          if (!existsSync(exe)) return null;
          return { exe, mtimeMs: stat(p.join(releasesDir, entry.name))?.mtimeMs ?? 0 };
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (releases.length) return releases[0].exe;
    }
    return undefined;
  }
  candidates.push(p.join(userHome, '.local', 'bin', binName));
  return candidates.find(candidate => existsSync(candidate));
}
function ensureHerdrTui(herdrConfig, { skipHerdr = false } = {}) {
  if (!herdrConfig?.tui || skipHerdr) return;
  let herdrBin = findHerdrBin();
  if (!herdrBin) {
    console.log('Installing Herdr TUI...');
    try {
      if (process.platform === 'win32') {
        execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          "$ErrorActionPreference='Stop'; irm https://herdr.dev/install.ps1 | iex",
        ], { cwd: home, stdio: 'inherit' });
      } else if (process.platform === 'darwin' || process.platform === 'linux') {
        const tempDir = mkdtempSync(join(tmpdir(), 'agent-kit-herdr-'));
        const script = join(tempDir, 'install.sh');
        try {
          execFileSync('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '10', '--max-time', '30', 'https://herdr.dev/install.sh', '-o', script], { cwd: home, stdio: 'inherit' });
          execFileSync('/bin/sh', [script], { cwd: home, stdio: 'inherit' });
        } finally {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } else {
        console.warn(`Warning: unsupported platform for automatic Herdr TUI install (${process.platform}).`);
        return;
      }
    } catch (e) {
      console.warn(`Warning: Herdr TUI install failed (${e.message}). Install manually from https://herdr.dev/tui/docs/install/`);
      return;
    }
    herdrBin = findHerdrBin();
    if (!herdrBin) {
      console.warn('Warning: Herdr TUI installer finished, but herdr binary was not found. Check PATH or reopen your terminal.');
      return;
    }
    const herdrDir = dirname(herdrBin);
    const onPath = (process.env.PATH ?? '').split(delimiter).some(entry => entry.trim().replace(/^"(.*)"$/, '$1') === herdrDir);
    if (!onPath) {
      prependPath(herdrDir);
      console.log(
        process.platform === 'win32'
          ? 'Note: Open a new PowerShell window to use herdr in future sessions.'
          : `Note: Add "${herdrDir}" to your PATH (e.g. export PATH="${herdrDir}:$PATH") to run herdr in future shells.`,
      );
    }
  } else {
    prependPath(dirname(herdrBin));
  }
  const integrations = Array.isArray(herdrConfig.integrations) ? herdrConfig.integrations : [];
  for (const name of integrations) {
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name)) {
      console.warn(`Warning: skipping invalid Herdr integration name: ${String(name)}`);
      continue;
    }
    try {
      execFileSync(herdrBin, ['integration', 'install', name], { cwd: home, stdio: 'inherit' });
    } catch (e) {
      console.warn(`Warning: failed to install Herdr ${name} integration (${e.message}). Retry with: herdr integration install ${name}`);
    }
  }
}
const pluginVersion = name => json(join(npmDir, 'node_modules', name, 'package.json')).version;
const version = value => {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value)) throw Error(`Expected an exact version: ${value}`);
  return value;
};
const installedNpmDeps = () => new Set(existsSync(npmPackageJson) ? Object.keys(json(npmPackageJson).dependencies ?? {}) : []);

function managedRootFor(rel) {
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

function resolveManagedPath(rel, userHome = home, platform = process.platform, env = process.env) {
  const clean = normalize(rel);
  const root = managedRootFor(clean);
  if (!root) return join(userHome, rel);
  return join(resolveRootDir(root, userHome, platform, env), clean.slice(root.length + 1));
}

function assertNoSymlink(path, stopAt = home) {
  const stop = resolve(stopAt);
  for (let p = resolve(path); p !== stop && p !== dirname(p); p = dirname(p)) {
    if (stat(p)?.isSymbolicLink()) throw Error(`Refusing to modify through a link: ${p}`);
  }
}

function removeEmptyDirs(dir, stopAt) {
  const stop = resolve(stopAt);
  for (let p = resolve(dir); p !== stop && p.startsWith(`${stop}${sep}`); p = dirname(p)) {
    if (!stat(p)?.isDirectory() || readdirSync(p).length > 0) break;
    rmdirSync(p);
  }
}

const isSupportedFile = name => name === 'pre-commit' || /\.(?:[cm]?[jt]s|json|md|sh|py|txt|toml|ya?ml|css|html?|svg)$/i.test(name);

function isOrcaSkill(root, name) {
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

function write(path, content, mode) {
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

function packageSettings(rel) {
  const path = join(home, rel);
  assertNoSymlink(path);
  const config = existsSync(path) ? json(path) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error(`Expected a JSON object: ${path}`);
  return config;
}

function capture() {
  const prevManifest = existsSync(manifest) ? json(manifest) : {};
  const installed = existsSync(stateFile) ? json(stateFile) : {};
  const ownedFiles = new Set(installed.files ?? []);
  const ownedPackages = new Set((installed.packages ?? []).map(pkgName).filter(Boolean));
  const { imageGeneration = prevManifest.imageGeneration } = packageSettings(codexRel);
  if (imageGeneration !== undefined && typeof imageGeneration !== 'boolean') throw Error('Expected boolean imageGeneration');
  const prevPackages = new Set((prevManifest.settings?.packages ?? []).map(pkgName).filter(Boolean));
  const prevRemovedPackages = new Set((prevManifest.removed?.packages ?? []).map(pkgName).filter(Boolean));
  const prevRemovedFiles = new Set((prevManifest.removed?.files ?? []).filter(rel => managedRootFor(rel)));

  const prevFiles = new Map();
  for (const [key, root] of Object.entries(roots)) {
    const dir = join(repo, 'resources', key);
    for (const file of files(dir, root)) {
      prevFiles.set(normalize(join(root, file)), join(dir, file));
    }
  }

  const local = json(settings);
  const config = Object.fromEntries(preferences.filter(k => k in local).map(k => [k, local[k]]));
  config.packages = (local.packages ?? []).map(source => {
    const name = pkgName(source);
    if (!name) throw Error('Review non-npm or filtered packages manually before capture.');
    return `npm:${name}@${version(pluginVersion(name))}`;
  });
  // A pull can bring in resources and pins this machine has never installed.
  const localNames = new Set(config.packages.map(pkgName));
  for (const source of prevManifest.settings?.packages ?? []) {
    const name = pkgName(source);
    if (name && !localNames.has(name) && !ownedPackages.has(name)) {
      console.warn(`Keeping untracked package absent locally: ${source}`);
      config.packages.push(source);
    }
  }

  const currentFiles = new Set();
  let filesAdded = 0;
  let filesUpdated = 0;
  for (const [key, root] of Object.entries(roots)) {
    const src = resolveRootDir(root);
    for (const file of files(src, root)) {
      const path = join(src, file);
      const content = readFileSync(path);
      if (/(?:^|\/)(?:auth|credentials|secrets|settings)\.json$/i.test(normalize(file)) || /BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[\w]{30,}|sk-[\w-]{24,}/.test(content.toString())) {
        throw Error(`Review sensitive file: ${path}`);
      }
      const rel = normalize(join(root, file));
      currentFiles.add(rel);
      const dest = join(repo, 'resources', key, file);
      const mode = stat(path).mode & 0o777;
      const old = existsSync(dest) ? readFileSync(dest) : undefined;
      if (!old) filesAdded++;
      else if (!old.equals(content) || (stat(dest).mode & 0o777) !== mode) filesUpdated++;
      if (!old || !old.equals(content) || (stat(dest).mode & 0o777) !== mode) write(dest, content, mode);
    }
  }

  const prunedFiles = [];
  for (const [rel, repoPath] of prevFiles) {
    if (currentFiles.has(rel)) continue;
    if (!ownedFiles.has(rel)) {
      console.warn(`Keeping untracked resource absent locally: ${rel}`);
      currentFiles.add(rel);
      continue;
    }
    unlinkSync(repoPath);
    removeEmptyDirs(dirname(repoPath), join(repo, 'resources'));
    prunedFiles.push(rel);
  }

  const removedFiles = [...new Set([...prevRemovedFiles, ...prunedFiles])].filter(rel => !currentFiles.has(rel)).sort();
  const currentPackageNames = new Set(config.packages.map(pkgName));
  const newlyRemovedPackages = [...prevPackages].filter(name => !currentPackageNames.has(name));
  const newlyAddedPackages = [...currentPackageNames].filter(name => !prevPackages.has(name));
  const removedPackages = [...new Set([...prevRemovedPackages, ...newlyRemovedPackages])]
    .filter(name => !currentPackageNames.has(name))
    .sort()
    .map(name => `npm:${name}`);

  const removed = {};
  if (removedFiles.length) removed.files = removedFiles;
  if (removedPackages.length) removed.packages = removedPackages;
  const snapshot = {
    pi: version(piVersion()),
    imageGeneration,
    ...(prevManifest.herdr !== undefined ? { herdr: prevManifest.herdr } : {}),
    settings: config,
    ...(Object.keys(removed).length ? { removed } : {}),
  };
  write(manifest, format(snapshot), 0o600);

  console.log(
    `Snapshot ready: ${filesAdded} files added, ${filesUpdated} updated, ${prunedFiles.length} pruned; ` +
    `${newlyAddedPackages.length} plugins added, ${newlyRemovedPackages.length} removed (${config.packages.length} total).`
  );
  if (newlyAddedPackages.length) console.log(`  + plugins: ${newlyAddedPackages.join(', ')}`);
  if (newlyRemovedPackages.length) console.log(`  - plugins: ${newlyRemovedPackages.join(', ')}`);
  if (prunedFiles.length) console.log(`  - files: ${prunedFiles.join(', ')}`);
  console.log('Review git status and diffs before pushing.');
}

function validatePinnedPackages(packages) {
  for (const source of packages) {
    const name = pkgName(source);
    if (!name || !source.includes('@')) throw Error(`Invalid pinned package in kit.json: ${source}`);
    version(source.slice(source.lastIndexOf('@') + 1));
  }
}

function collectRetiredPackages(prevState, managed) {
  const retiredPackages = new Set();
  for (const spec of prevState.packages ?? []) {
    const name = pkgName(spec);
    if (!name) throw Error(`Invalid retired package spec: ${spec}`);
    if (!managed.has(name)) retiredPackages.add(name);
  }
  return retiredPackages;
}

export function configureAgents(settings, managed, platform = process.platform) {
  if (!managed.has('pi-subagents') || !managed.has('pi-lsp-adapter')) return;
  const overrides = ((settings.subagents ??= {}).agentOverrides ??= {});
  const shared = settings.subagents.defaultSubagentOnlyExtensions ?? [];
  if (managed.has('pi-web-access')) {
    for (const role of ['researcher', 'evidence-auditor']) {
      const profile = overrides[role] ??= {};
      if (profile.tools === undefined && profile.extensions === undefined &&
          profile.subagentOnlyExtensions === undefined && !existsSync(join(agent, 'agents', `${role}.md`))) {
        profile.subagentOnlyExtensions = [...shared, join(npmDir, 'node_modules/pi-web-access/dist/index.js')];
      }
    }
  }
  const legacy = join(npmDir, 'node_modules/pi-lsp/extensions/pi-lsp/index.ts');
  const lsp = join(npmDir, 'node_modules/pi-lsp-adapter/src/index.ts');
  const workflow = join(agent, 'extensions/workflow.ts');
  const lazyLsp = join(agent, 'extensions/lsp-lazy.ts');
  const compat = managed.has('pi-openai-codex-compat');
  const symbols = ['lsp_document_symbols', 'lsp_workspace_symbols', 'lsp_more'];
  const navigation = ['lsp_diagnostics', 'lsp_hover', 'lsp_definition', 'lsp_references', ...symbols];
  const read = ['read', 'grep', 'find', 'ls'];
  const shell = platform === 'win32' ? 'powershell' : 'bash';
  const roles = {
    worker: [...read, shell, 'edit', 'write', 'contact_supervisor', 'kit_tasks', 'kit_worker_status',
      ...(compat ? ['apply_patch'] : [])],
    scout: [...read, shell, 'write', 'contact_supervisor'],
    reviewer: [...read, 'watchdog_diff', 'contact_supervisor'],
  };
  for (const [role, tools] of Object.entries(roles)) {
    const profile = overrides[role] ??= {};
    if (Array.isArray(profile.subagentOnlyExtensions) && profile.subagentOnlyExtensions.includes(legacy)) {
      profile.subagentOnlyExtensions = profile.subagentOnlyExtensions.map(p => p === legacy ? lsp : p);
      if (Array.isArray(profile.tools))
        profile.tools = [...new Set(profile.tools.flatMap(t => t === 'lsp_symbols' ? symbols : [t]))];
    }
    if (profile.extensions !== undefined || profile.subagentOnlyExtensions !== undefined ||
        existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const defaults = [...tools, ...navigation];
    if (profile.tools !== undefined) {
      // Older kit profiles could retain the tool names but lose both provider paths.
      // Match the complete ordered signature; never expand a custom allowlist.
      const legacyTools = [...defaults, 'lsp_enable'];
      if (profile.excludeTools !== undefined || shared.length ||
          JSON.stringify(profile.tools) !== JSON.stringify(legacyTools)) continue;
    } else {
      profile.tools = defaults;
    }
    profile.subagentOnlyExtensions = [
      ...shared, lsp, workflow,
      ...(role === 'worker' && compat ? [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts')] : []),
    ];
  }
  // Match capabilities, not role names. Never add the adapter or infer permissions.
  for (const profile of Object.values(overrides)) {
    if (!Array.isArray(profile?.tools) || !navigation.every(name => profile.tools.includes(name))) continue;
    const excluded = profile.excludeTools === false ? [] : profile.excludeTools ?? [];
    if (!Array.isArray(excluded) || excluded.some(name => typeof name !== 'string' ||
        name.trim() === 'lsp_enable' || navigation.includes(name.trim()))) continue;
    const extensions = [profile.subagentOnlyExtensions, profile.extensions]
      .find(list => Array.isArray(list) && list.includes(lsp));
    if (!extensions) continue;
    // A path in tools loads its provider even if a project replaces extensions.
    // Keep both in the same override field so they are inherited together.
    for (const field of ['subagentOnlyExtensions', 'extensions']) {
      if (Array.isArray(profile[field]) && profile[field].includes(lazyLsp))
        profile[field] = profile[field].filter(path => path !== lazyLsp);
    }
    profile.tools = [...new Set([...profile.tools, 'lsp_enable', lazyLsp])];
  }
}

const bashls = {
  id: 'bashls', displayName: 'Bash Language Server', filetypes: ['shellscript'], rootMarkers: ['.git'],
  install: { type: 'npm', packages: { 'bash-language-server': '5.8.1' }, bin: 'bash-language-server' },
  command: ['{installBin}/bash-language-server', 'start'], env: {}, settings: {}, initializationOptions: {}, lazy: true,
};
const systemClang = { install: { type: 'system', command: ['clangd', '--background-index'] }, command: ['clangd', '--background-index'] };
const lspConfig = join(agent, 'lsp.json');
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

async function installLanguages() {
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

export function configureHerdrTabs(settings, platform = process.platform) {
  if (!['darwin', 'linux'].includes(platform)) return;
  const roles = ((settings.subagents ??= {}).agentOverrides ??= {});
  const packages = new Map([
    [join(npmDir, 'node_modules/pi-lsp-adapter/src/index.ts'), 'npm:pi-lsp-adapter'],
    [join(npmDir, 'node_modules/pi-web-access/dist/index.js'), 'npm:pi-web-access'],
    [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts'), 'npm:pi-openai-codex-compat'],
  ]);
  const workflow = join(agent, 'extensions/workflow.ts');
  const lazy = join(agent, 'extensions/lsp-lazy.ts');
  const builtins = new Set(['delegate', 'worker', 'scout', 'reviewer', 'researcher', 'evidence-auditor']);
  // Kit-managed native Pi agents under ~/.pi/agent/agents/ (exclude external-cli agents).
  const bundled = ['html-doc-writer'];
  for (const role of [...builtins, ...bundled]) {
    if (builtins.has(role) && existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const profile = roles[role] ??= {};
    if (profile.machine !== undefined && profile.machine !== 'local') continue;
    // A placed Pi resolves package sources itself and rejects local extension paths.
    const sources = profile.subagentOnlyExtensions ?? [];
    if (profile.extensions !== undefined || !Array.isArray(sources) ||
        sources.some(s => s !== workflow && !packages.has(s) && !/^npm:/.test(s))) continue;
    if (Array.isArray(profile.tools)) {
      const tools = profile.tools.filter(t => t !== lazy);
      if (tools.some(t => typeof t !== 'string' || t.includes('/') || t.includes('\\'))) continue;
      profile.tools = tools;
    }
    if (sources.length) profile.subagentOnlyExtensions = sources.filter(s => s !== workflow).map(s => packages.get(s) ?? s);
    profile.machine = 'local';
  }
}

function prepareHerdrLocks() {
  for (const dir of [agent, join(agent, 'pi-subagents')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid())
      throw Error(`Expected an owned, non-symlink directory: ${dir}`);
    chmodSync(dir, 0o700);
  }
}

function planSubagentMigration(plan) {
  if (!existsSync(join(home, subagentRel))) return;
  const options = packageSettings(subagentRel);
  if (Object.hasOwn(options, 'toolActivation')) {
    const { toolActivation: _removed, ...rest } = options;
    plan(subagentRel, format(rest), 0o600);
  }
}

// Repair an existing installation over SSH without running a full kit update.
function repairHerdr() {
  const bin = findHerdrBin();
  if (!bin) throw Error('Install Herdr TUI first.');
  const integration = join(agent, 'extensions/herdr-agent-state.ts');
  assertNoSymlink(integration);
  assertNoSymlink(settings);
  const tabs = ['linux', 'darwin'].includes(process.platform);
  const changes = [];
  if (tabs) {
    const local = json(settings);
    if (!local.packages?.some(p => pkgName(p?.source ?? p) === 'pi-subagents'))
      throw Error('Install pi-subagents first.');
    const [major, minor] = pluginVersion('pi-subagents').split('.').map(Number);
    if (!(major > 0 || (major === 0 && minor >= 91)))
      throw Error('Herdr placement requires pi-subagents >=0.91.0. Run: pi install npm:pi-subagents@0.91.0 --no-approve');
    const before = format(local);
    configureHerdrTabs(local);
    const data = format(local);
    if (!before.equals(data)) changes.push({ rel: '.pi/agent/settings.json', old: readFileSync(settings), data });
    planSubagentMigration((rel, data) => changes.push({ rel, data, old: readFileSync(join(home, rel)) }));
  }
  backupPlannedChanges(changes, [], []);
  if (tabs) prepareHerdrLocks();
  execFileSync(bin, ['integration', 'install', 'pi'], { cwd: home, stdio: 'inherit' });
  if (!existsSync(integration)) throw Error(`Missing Herdr integration: ${integration}`);
  for (const change of changes) write(join(home, change.rel), change.data, 0o600);
  console.log(tabs ? 'Herdr integration and local tab setup complete.' : 'Herdr integration installed. Use WSL for Pi subagent tabs.');
}

function planInstallChanges(imageGeneration, managed, merged, tabs) {
  const currentFileSet = new Set();
  const changes = [];
  function plan(rel, content, mode) {
    const path = resolveManagedPath(rel);
    assertNoSymlink(path);
    const old = existsSync(path) ? readFileSync(path) : undefined;
    if (!old?.equals(content)) changes.push({ rel, path, data: content, old, mode });
  }
  for (const [key, root] of Object.entries(roots)) {
    const dir = join(repo, 'resources', key);
    for (const file of files(dir, root)) {
      const path = join(dir, file);
      const rel = normalize(join(root, file));
      currentFileSet.add(rel);
      plan(rel, readFileSync(path), stat(path).mode & 0o777);
    }
  }
  configureAgents(merged, managed);
  if (tabs) configureHerdrTabs(merged);
  plan('.pi/agent/settings.json', format(merged), 0o600);
  if (managed.has('pi-lsp-adapter')) {
    assertNoSymlink(lspConfig);
    const config = existsSync(lspConfig) ? json(lspConfig) : { warmup: false, installMode: 'off' };
    const clang = (process.env.PATH ?? '').split(delimiter).some(dir =>
      isAbsolute(dir) && existsSync(join(dir, process.platform === 'win32' ? 'clangd.exe' : 'clangd')));
    plan('.pi/agent/lsp.json', format(languageConfig(config, clang)), 0o600);
  }
  if (imageGeneration !== undefined) {
    if (typeof imageGeneration !== 'boolean') throw Error('Expected boolean imageGeneration in kit.json');
    const codex = packageSettings(codexRel);
    if (codex.imageGeneration !== imageGeneration) plan(codexRel, format({ ...codex, imageGeneration }), 0o600);
  }
  for (const [name, rel] of activationConfigs) {
    if (!managed.has(name)) continue;
    const options = packageSettings(rel);
    if (!Object.hasOwn(options, 'toolActivation')) {
      plan(rel, format({ ...options, toolActivation: 'dynamic' }), 0o600);
    }
  }
  if (managed.has('pi-subagents')) planSubagentMigration(plan);
  return { currentFileSet, changes };
}

function planRetiredFileRemovals(prevState, removed, currentFileSet) {
  const filesToRemove = [];
  const retiredFiles = new Set(prevState.files ?? []);
  // A retirement in a shared manifest is not proof of local ownership.
  for (const rel of removed?.files ?? []) {
    if (!managedRootFor(rel)) throw Error(`Refusing to remove unmanaged path: ${rel}`);
    if (!retiredFiles.has(rel) && !currentFileSet.has(rel) && existsSync(resolveManagedPath(rel)))
      console.warn(`Keeping unmanaged local file: ${rel}`);
  }
  for (const rel of [...retiredFiles].sort()) {
    if (currentFileSet.has(rel) || normalize(rel) === subagentRel) continue;
    const root = managedRootFor(rel);
    if (!root) throw Error(`Refusing to remove unmanaged path: ${rel}`);
    // Older installs tracked Orca skills; relinquish ownership without deleting them.
    if (isOrcaSkill(root, normalize(rel).slice(root.length + 1).split('/')[0])) continue;
    const path = resolveManagedPath(rel);
    assertNoSymlink(path);
    if (stat(path)?.isFile()) {
      filesToRemove.push({ rel, path, old: readFileSync(path), rootDir: resolveRootDir(root) });
    }
  }
  return filesToRemove;
}

function backupPlannedChanges(changes, filesToRemove, packagesToRemove) {
  const backupEntries = [];
  for (const change of changes) if (change.old) backupEntries.push({ rel: change.rel, old: change.old });
  for (const file of filesToRemove) backupEntries.push({ rel: file.rel, old: file.old });
  if (packagesToRemove.length && existsSync(settings) && !backupEntries.some(entry => entry.rel === '.pi/agent/settings.json')) {
    backupEntries.push({ rel: '.pi/agent/settings.json', old: readFileSync(settings) });
  }
  if (!backupEntries.length) return;
  const backup = join(home, '.agent-kit-backups', new Date().toISOString().replaceAll(':', '-'));
  console.log(`Backing up changed/removed files to ${backup}`);
  for (const entry of backupEntries) write(join(backup, entry.rel), entry.old, 0o600);
}

function verifyInstalledState(config, packagesToRemove) {
  for (const source of config.packages) {
    if (!source.endsWith('@' + pluginVersion(pkgName(source)))) throw Error(`Check package: ${source}`);
  }
  const finalSettingsPackages = new Set(
    ((existsSync(settings) ? json(settings).packages : []) ?? []).map(pkg => pkgName(pkg?.source ?? pkg)).filter(Boolean),
  );
  const finalNpmDeps = installedNpmDeps();
  for (const name of packagesToRemove) {
    if (finalSettingsPackages.has(name) || finalNpmDeps.has(name)) throw Error(`Failed to remove package: npm:${name}`);
  }
}

async function install(args = []) {
  const skipPiUpdate = process.env.PI_OFFLINE === '1' || args.includes('--offline') || args.includes('--no-pi-update');
  const skipHerdr = process.env.PI_OFFLINE === '1' || args.includes('--offline') || args.includes('--no-herdr');
  const { pi, imageGeneration, herdr, settings: config, removed } = json(manifest);
  validatePinnedPackages(config.packages);

  const prevState = existsSync(stateFile) ? json(stateFile) : {};
  const local = existsSync(settings) ? json(settings) : {};
  const managed = new Set(config.packages.map(pkgName));
  const retiredPackages = collectRetiredPackages(prevState, managed);

  const localPackageNames = new Set((local.packages ?? []).map(pkg => pkgName(pkg?.source ?? pkg)).filter(Boolean));
  const npmDeps = installedNpmDeps();
  for (const spec of removed?.packages ?? []) {
    const name = pkgName(spec);
    if (!name) throw Error(`Invalid retired package spec: ${spec}`);
    if (!managed.has(name) && !retiredPackages.has(name) && (localPackageNames.has(name) || npmDeps.has(name)))
      console.warn(`Keeping unmanaged local package: npm:${name}`);
  }
  const packagesToRemove = [...retiredPackages].filter(name => localPackageNames.has(name) || npmDeps.has(name)).sort();

  const extra = (local.packages ?? []).filter(pkg => {
    const name = pkgName(pkg?.source ?? pkg);
    return !managed.has(name) && !retiredPackages.has(name);
  });
  const merged = { ...local, ...config, compaction: { ...local.compaction, ...config.compaction }, packages: [...config.packages, ...extra] };

  const tabs = !skipHerdr && herdr?.tui && managed.has('pi-subagents') &&
    ['darwin', 'linux'].includes(process.platform) &&
    (process.env.AGENT_KIT_HERDR_TABS ?? process.env.HERDR_ENV) === '1';
  const { currentFileSet, changes } = planInstallChanges(imageGeneration, managed, merged, tabs);
  const filesToRemove = planRetiredFileRemovals(prevState, removed, currentFileSet);

  const installedNpm = ensureNpm();
  ensurePi(pi, { skipUpdate: skipPiUpdate });
  backupPlannedChanges(changes, filesToRemove, packagesToRemove);
  if (tabs) prepareHerdrLocks();

  for (const name of packagesToRemove) {
    if (localPackageNames.has(name)) run('pi', ['remove', `npm:${name}`, '--no-approve']);
    else if (npmDeps.has(name)) run('npm', ['uninstall', name, '--prefix', '.'], npmDir);
  }

  for (const change of changes) write(change.path, change.data, change.mode);
  for (const file of filesToRemove) {
    unlinkSync(file.path);
    removeEmptyDirs(dirname(file.path), file.rootDir);
  }

  const missing = config.packages.filter(source => {
    try { return !source.endsWith('@' + pluginVersion(pkgName(source))); } catch { return true; }
  });
  // Pi skips pinned sources during update, even when not yet installed.
  for (const source of missing) run('pi', ['install', source, '--no-approve']);
  verifyInstalledState(config, packagesToRemove);
  if (managed.has('pi-lsp-adapter') && !args.includes('--offline') && process.env.PI_OFFLINE !== '1') {
    try { await installLanguages(); }
    catch (error) { console.warn(`Language server setup skipped: ${error.message}. Use /lsp install <serverId> in Pi.`); }
  }
  ensureHerdrTui(herdr, { skipHerdr });

  write(stateFile, format({
    files: [...currentFileSet].sort(),
    packages: [...managed].sort().map(name => `npm:${name}`),
  }), 0o600);

  console.log(
    `Ready: ${changes.length} files changed, ${filesToRemove.length} files removed; ` +
    `${missing.length} plugins installed/updated, ${packagesToRemove.length} removed, ${config.packages.length} verified. ` +
    'Start pi and use /login if needed.'
  );
  if (installedNpm) {
    console.log(
      process.platform === 'win32'
        ? 'Note: Open a new PowerShell window to use nvm, node, and npm in future sessions.'
        : 'Note: Open a new terminal (or source your shell profile) to use nvm, node, and npm in future shells.'
    );
  }
}

function update(args) {
  if (!args.includes('--no-pull') && !args.includes('--offline')) {
    run('git', ['-C', repo, 'pull', '--ff-only'], repo);
  }
  const installArgs = args.filter(a => a === '--no-pi-update' || a === '--no-herdr' || a === '--offline');
  // Spawn a fresh process so any git-pulled updates to kit.mjs take effect immediately.
  try {
    run(process.execPath, [join(repo, 'kit.mjs'), 'install', ...installArgs]);
  } catch (e) {
    process.exit(e.status ?? 1);
  }
}

const USAGE = 'Usage: node kit.mjs install [--no-pi-update|--no-herdr|--offline]|update [--no-pull|--no-pi-update|--no-herdr|--offline|--capture]|repair-herdr|capture|doctor [--keys]';
const COMMAND_HELP = {
  update: `Usage:
  node kit.mjs update                 Pull latest agent-kit, update Pi/extensions, and remove retired ones
  node kit.mjs update --no-pull       Apply local agent-kit changes without running git pull
  node kit.mjs update --no-pi-update  Skip running pi update --self
  node kit.mjs update --no-herdr      Skip installing Herdr TUI and its integrations
  node kit.mjs update --offline       Skip git pull, pi update --self, and Herdr TUI setup
  node kit.mjs update --capture       Capture newly installed extensions and prune removed ones into this repo
(Alias: node update.mjs [flags])`,
};

function assertAllowedFlags(cmd, args, allowed) {
  const allowedSet = new Set(allowed);
  const unknown = args.filter(arg => !allowedSet.has(arg));
  if (unknown.length) throw Error(`Unknown argument(s) for ${cmd}: ${unknown.join(' ')}\n${COMMAND_HELP[cmd] ?? USAGE}`);
}

const isMain = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(import.meta.filename);
if (isMain) {
  try {
    if (process.env.PI_CODING_AGENT_DIR) throw Error('Unset PI_CODING_AGENT_DIR to use the standard Pi home.');
    const cmd = process.argv[2];
    const args = process.argv.slice(3);
    const wantsHelp = args.includes('-h') || args.includes('--help');
    if (cmd === '-h' || cmd === '--help') {
      console.log(USAGE);
    } else if (cmd === 'repair-herdr') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, []); repairHerdr(); }
    } else if (cmd === 'capture') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, []); capture(); }
    } else if (cmd === 'install') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, ['--no-pi-update', '--no-herdr', '--offline']); await install(args); }
    } else if (cmd === 'update') {
      if (wantsHelp) {
        console.log(COMMAND_HELP.update);
      } else if (args.includes('--capture')) {
        const extra = args.filter(arg => arg !== '--capture');
        if (extra.length) throw Error(`Unexpected arguments with --capture: ${extra.join(' ')}`);
        capture();
      } else {
        assertAllowedFlags(cmd, args, ['--no-pull', '--no-pi-update', '--no-herdr', '--offline']);
        update(args);
      }
    } else if (cmd === 'doctor') {
      if (wantsHelp) console.log(USAGE);
      else {
        assertAllowedFlags(cmd, args, ['--keys']);
        const { doctor } = await import('./doctor.mjs');
        await doctor({ args, repo, home, agent, roots, resolveRoot: resolveRootDir, findHerdr: findHerdrBin, exec, json, files, pkgName, pluginVersion });
      }
    } else {
      throw Error(USAGE);
    }
  } catch (error) {
    const message = error?.message ?? String(error);
    console.error(message.startsWith('Usage:') ? message : `Error: ${message}`);
    process.exit(typeof error?.status === 'number' && error.status > 0 ? error.status : 1);
  }
}
