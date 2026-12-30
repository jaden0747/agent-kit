import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, win32 } from 'node:path';
import { agent, home, npmDir, settings, subagentRel } from './context.mjs';
import { prependPath } from './exec.mjs';
import { assertNoSymlink, backupPlannedChanges, format, json, packageSettings, stat, write } from './fsutil.mjs';
import { filteredPackageNames, pkgName, pluginVersion } from './packages.mjs';
import { withinHome } from './paths.mjs';
import { migrateReporter } from './agents.mjs';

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

export function probeHerdr(herdrConfig, { skipHerdr = false } = {}) {
  if (!herdrConfig?.tui) return { enabled: false, skipped: false, bin: null, integrations: [], action: 'disabled' };
  const bin = findHerdrBin() ?? null;
  const integrations = Array.isArray(herdrConfig.integrations) ? herdrConfig.integrations : [];
  if (skipHerdr) return { enabled: true, skipped: true, bin, integrations, action: 'skipped' };
  return { enabled: true, skipped: false, bin, integrations, action: bin ? 'configure' : 'install' };
}

export function ensureHerdrTui(herdrConfig, { skipHerdr = false } = {}) {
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

export function configureHerdrTabs(settings, platform = process.platform) {
  if (!['darwin', 'linux'].includes(platform)) return;
  const roles = ((settings.subagents ??= {}).agentOverrides ??= {});
  const packages = new Map([
    [join(npmDir, 'node_modules/pi-lsp-adapter/src/index.ts'), 'npm:pi-lsp-adapter'],
    [join(npmDir, 'node_modules/pi-web-access/dist/index.js'), 'npm:pi-web-access'],
    [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts'), 'npm:pi-openai-codex-compat'],
  ]);
  const workflow = join(agent, 'extensions/workflow.ts');
  const rtk = join(agent, 'extensions/rtk.ts');
  const globalKitExtensions = new Set([workflow, rtk, join(agent, 'extensions/crg.ts'), join(agent, 'extensions/crg-lazy.ts'), join(agent, 'extensions/graphify.ts')]);
  const filteredPackages = filteredPackageNames(settings.packages);
  const builtins = new Set(['delegate', 'worker', 'scout', 'reviewer', 'researcher', 'evidence-auditor']);
  const research = new Set(['researcher', 'evidence-auditor']);
  const web = join(npmDir, 'node_modules/pi-web-access/dist/index.js');
  // Kit-managed native Pi agents under ~/.pi/agent/agents/ (exclude external-cli agents).
  const bundled = ['reporter', 'maintainer'];
  migrateReporter(roles);
  for (const role of [...builtins, ...bundled]) {
    if (builtins.has(role) && existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const profile = roles[role] ??= {};
    if (profile.machine !== undefined && profile.machine !== 'local') continue;
    // A placed Pi resolves package sources itself and rejects local extension paths.
    const sources = profile.subagentOnlyExtensions ?? [];
    if (profile.extensions !== undefined || !Array.isArray(sources) ||
        sources.some(s => !globalKitExtensions.has(s) && !packages.has(s) && !/^npm:/.test(s))) continue;
    const mapped = sources.filter(s => !globalKitExtensions.has(s)).map(s => packages.get(s) ?? s);
    // pi-subagents rejects placed tabs when a subagentOnlyExtension package is not loaded globally.
    if (mapped.some(s => filteredPackages.has(s))) {
      if (profile.machine === 'local') delete profile.machine;
      // Filtered web packages cannot resolve for subagents; use the local provider path instead.
      if (research.has(role) && Array.isArray(sources))
        profile.subagentOnlyExtensions = sources.map(s => s === 'npm:pi-web-access' ? web : s);
      continue;
    }
    if (Array.isArray(profile.tools)) {
      const tools = profile.tools.filter(t => t !== 'lsp_enable' && t !== 'crg_enable');
      if (tools.some(t => typeof t !== 'string' || t.includes('/') || t.includes('\\'))) continue;
      profile.tools = tools;
    }
    if (sources.length) profile.subagentOnlyExtensions = mapped;
    profile.machine = 'local';
  }
}

export function prepareHerdrLocks() {
  for (const dir of [agent, join(agent, 'pi-subagents')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.uid !== process.getuid())
      throw Error(`Expected an owned, non-symlink directory: ${dir}`);
    chmodSync(dir, 0o700);
  }
}

export function planSubagentMigration(plan) {
  if (!existsSync(join(home, subagentRel))) return;
  const options = packageSettings(subagentRel);
  if (Object.hasOwn(options, 'toolActivation')) {
    const { toolActivation: _removed, ...rest } = options;
    plan(subagentRel, format(rest), 0o600);
  }
}

// Repair an existing installation over SSH without running a full kit update.
export function repairHerdr() {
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
