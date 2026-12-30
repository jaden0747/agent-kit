import { existsSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { agent as defaultAgent, home as defaultHome, repo as defaultRepo, roots as defaultRoots } from './lib/context.mjs';
import { exec as defaultExec } from './lib/exec.mjs';
import { checkCrg } from './lib/crg.mjs';
import { checkGraphify } from './lib/graphify.mjs';
import { json as defaultJson } from './lib/fsutil.mjs';
import { findHerdrBin as defaultFindHerdr } from './lib/herdr.mjs';
import { validateManifest } from './lib/manifest.mjs';
import { packageFilterMatches, pkgName as defaultPkgName, pluginVersion as defaultPluginVersion } from './lib/packages.mjs';
import { resolveRootDir as defaultResolveRoot } from './lib/paths.mjs';
import { files as defaultFiles } from './lib/resources.mjs';
import { findRtkBin as defaultFindRtk } from './lib/rtk.mjs';

// One sample only. Never echo or persist unknown input (including pasted text).
async function testEnter() {
  const input = process.stdin;
  const wasRaw = input.isRaw;
  let timeout;
  let onData;
  try {
    input.setRawMode(true);
    console.log('Press Enter once within 15 seconds (Ctrl+C cancels)...');
    const key = await new Promise(resolve => {
      onData = chunk => resolve(chunk.toString());
      timeout = setTimeout(() => resolve(null), 15000);
      input.once('data', onData);
      input.resume();
    });
    if (key === '\r' || key === '\r\n' || key === '\x1bOM' || /^\x1b\[(?:13|57414)(?:;1)?u$/.test(key)) return 'Enter received';
    if (key === '\n') return 'Line feed received (usually Ctrl+J, not plain Enter)';
    if (key === '\x1b[13;2u') return 'Shift+Enter received instead of plain Enter';
    if (key === '\x03') return 'Enter test cancelled';
    return key === null ? 'No input received' : 'Unexpected input; check terminal key mappings';
  } finally {
    clearTimeout(timeout);
    if (onData) input.off('data', onData);
    input.pause();
    input.setRawMode(wasRaw);
  }
}

export async function doctor({
  args = [],
  repo = defaultRepo,
  home = defaultHome,
  agent = defaultAgent,
  roots = defaultRoots,
  resolveRoot = relRoot => defaultResolveRoot(relRoot, home),
  findHerdr = defaultFindHerdr,
  findRtk = defaultFindRtk,
  exec = defaultExec,
  json = defaultJson,
  files = defaultFiles,
  pkgName = defaultPkgName,
  pluginVersion = defaultPluginVersion,
} = {}) {
  const managedRoots = roots;
  const rootDir = resolveRoot;
  const win = process.platform === 'win32';
  const pi = win ? 'pi.cmd' : 'pi';
  let failures = 0, warnings = 0;
  function report(status, message) {
    if (status === 'FAIL') failures++;
    if (status === 'WARN') warnings++;
    console.log(`[${status}] ${message}`);
  }
  const check = (ok, message, fix) => report(ok ? 'OK' : 'FAIL', ok ? message : `${message}: ${fix}`);
  const run = (cmd, argv) => exec(cmd, argv, {
    cwd: home, encoding: 'utf8', timeout: 12000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PI_OFFLINE: '1' },
  }).trim();
  console.log(`Agent Kit Doctor | ${win ? 'Windows' : process.env.WSL_DISTRO_NAME ? 'WSL' : process.platform} ${process.arch}`);
  let kit = null;
  let manifestValid = false;
  try {
    kit = json(join(repo, 'kit.json'));
    const result = validateManifest(kit);
    for (const warning of result.warnings) report('WARN', warning);
    for (const err of result.errors) report('FAIL', err);
    manifestValid = result.errors.length === 0;
  } catch (error) {
    report('FAIL', `kit.json: failed to read or parse JSON (${error.message})`);
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  check(major > 22 || (major === 22 && minor >= 19), `Node ${process.version}`, 'install Node 22.19+');
  let piReady = false;
  const kitPi = typeof kit?.pi === 'string' ? kit.pi : undefined;
  for (const cmd of ['git', 'npm', 'pi']) {
    try {
      const version = run(cmd, ['--version']).match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0];
      if (!version) throw Error();
      const mismatch = cmd === 'pi' && Boolean(kitPi) && version !== kitPi;
      report(mismatch ? 'WARN' : 'OK', `${cmd} ${version}${mismatch ? ` (kit tested with ${kitPi})` : ''}`);
      if (cmd === 'pi') piReady = true;
    } catch { report('FAIL', `${cmd} --version failed. Check installation and PATH.`); }
  }
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  report(tty && process.env.TERM !== 'dumb' ? 'OK' : 'WARN', tty ? `Interactive terminal, ${process.stdout.columns} columns` : 'Not an interactive terminal');
  if (win) {
    if (!process.env.WT_SESSION) report('INFO', 'Try Windows Terminal if input or fullscreen rendering fails.');
    if (existsSync(join(home, '.pi', 'agent', 'keybindings.json'))) report('INFO', 'Custom Pi keybindings detected. Check /hotkeys for Submit input.');
    report('INFO', 'Native Windows and WSL normally use separate Pi homes and logins.');
  }
  let settings;
  try {
    settings = json(join(agent, 'settings.json'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Array.isArray(settings.packages ?? [])) throw Error();
    report('OK', 'Pi settings readable');
  } catch {
    settings = {};
    report('FAIL', 'Missing or invalid ~/.pi/agent/settings.json. Check JSON before reinstalling.');
  }
  for (const [key, relRoot] of Object.entries(managedRoots)) {
    const srcDir = join(repo, 'resources', key);
    const expected = [...files(srcDir, relRoot)];
    const changed = expected.filter(file => {
      try { return !readFileSync(join(srcDir, file)).equals(readFileSync(join(rootDir(relRoot), file))); }
      catch { return true; }
    });
    check(!changed.length, `${key}: ${expected.length - changed.length}/${expected.length} files match`, `missing or different: ${changed.join(', ')}`);
  }
  if (kit?.settings?.theme !== undefined && settings.theme !== kit.settings.theme) report('WARN', `Kit theme ${kit.settings.theme} is not selected`);
  const rawPackages = Array.isArray(settings.packages) ? settings.packages : [];
  const configured = rawPackages.map(p => p?.source ?? p);
  if (manifestValid && Array.isArray(kit?.settings?.packages)) {
    const missing = kit.settings.packages.filter(spec => {
      const name = pkgName(spec);
      const matches = rawPackages.filter(entry => pkgName(entry?.source ?? entry) === name);
      try {
        return matches.length !== 1 ||
          (matches[0]?.source ?? matches[0]) !== spec ||
          !packageFilterMatches(matches[0], name) ||
          !spec.endsWith('@' + pluginVersion(name));
      } catch {
        return true;
      }
    });
    check(!missing.length, 'Pinned plugins installed and configured', `verify ${missing.join(', ')}`);
    if (missing.length) report('INFO', 'Run node kit.mjs status for drift details');
  }
  const subagents = settings.subagents;
  for (const [role, profile] of Object.entries(subagents?.agentOverrides ?? {})) {
    if (!Array.isArray(profile?.tools)) continue;
    const paths = [profile.tools, profile.extensions, profile.subagentOnlyExtensions ?? subagents.defaultSubagentOnlyExtensions]
      .filter(Array.isArray).flat().filter(p => typeof p === 'string').map(p => normalize(p));
    const required = [];
    if (profile.tools.some(tool => typeof tool === 'string' && tool.startsWith('lsp_')))
      required.push('npm/node_modules/pi-lsp-adapter/src/index.ts');
    if (profile.tools.some(tool => tool === 'kit_tasks' || tool === 'kit_worker_status')) required.push('extensions/workflow.ts');
    if (profile.tools.includes('apply_patch')) required.push('npm/node_modules/pi-openai-codex-compat/extensions/index.ts');
    for (const rel of required) {
      const path = join(agent, rel);
      if (!paths.includes(path) || !existsSync(path))
        report('WARN', `${role}: could not confirm foreground tool provider ${rel}; check tools and subagentOnlyExtensions`);
    }
  }
  const provider = settings.defaultProvider ?? kit?.settings?.defaultProvider;
  if (piReady && typeof provider === 'string' && /^[a-z0-9][\w.-]*$/i.test(provider)) {
    try {
      const result = run('pi', ['auth', 'check', '--provider', provider, '--no-refresh']);
      report(result === 'ready' ? 'OK' : 'WARN', `${provider}: ${result === 'ready' ? 'credentials ready (not a model availability check)' : 'could not confirm credentials'}`);
    } catch (e) {
      report('WARN', e.status === 1 ? `${provider}: credentials not ready. Try ${pi} auth login ${provider}` : `${provider}: auth check failed. Try /login in Pi.`);
    }
  }
  if (kit?.herdr?.tui) {
    const herdrBin = findHerdr?.(home, process.platform, process.env);
    if (!herdrBin) {
      report('WARN', 'herdr not found (run kit.mjs install or see https://herdr.dev/tui/docs/install/)');
    } else {
      try {
        const version = run(herdrBin, ['--version']).match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0];
        report('OK', version ? `herdr ${version} (${herdrBin})` : `herdr (${herdrBin})`);
      } catch {
        report('WARN', `herdr --version failed (${herdrBin})`);
      }
      if (Array.isArray(kit.herdr.integrations) && kit.herdr.integrations.includes('pi')) {
        const extPath = join(agent, 'extensions', 'herdr-agent-state.ts');
        report(
          existsSync(extPath) ? 'OK' : 'WARN',
          existsSync(extPath)
            ? 'Herdr Pi integration installed'
            : 'Herdr Pi integration missing (run: herdr integration install pi)',
        );
      }
    }
  }
  if (kit?.rtk?.enabled) {
    const rtkBin = findRtk?.(home, process.platform, process.env);
    if (!rtkBin) {
      report('WARN', 'rtk not found (run kit.mjs install or install from https://github.com/rtk-ai/rtk)');
    } else {
      try {
        const version = run(rtkBin, ['--version']).match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0];
        report('OK', version ? `rtk ${version} (${rtkBin})` : `rtk (${rtkBin})`);
      } catch {
        report('WARN', `rtk --version failed (${rtkBin})`);
      }
    }
  }
  checkCrg(run, report);
  checkGraphify(run, report);
  const duplicateAgentMemory = configured.some(source => typeof source === 'string' && /(?:^|[\\/])\.pi[\\/]agent[\\/]agentmemory(?:[\\/]|$)/.test(source));
  if (duplicateAgentMemory) {
    report('WARN', 'Duplicate ~/.pi/agent/agentmemory package detected in settings.json; remove it so it does not bypass agent-kit filtering (do not run agentmemory connect pi).');
  }
  let memoryEnabled = false;
  let memorySource = 'default';
  if (process.env.KIT_AGENTMEMORY === '1') {
    memoryEnabled = true;
    memorySource = 'env';
  } else if (process.env.KIT_AGENTMEMORY === '0') {
    memoryEnabled = false;
    memorySource = 'env';
  } else {
    const memoryStatePath = join(agent, 'kit-memory.json');
    if (existsSync(memoryStatePath)) {
      try {
        const memState = json(memoryStatePath);
        if (memState && typeof memState === 'object' && memState.enabled === true) {
          memoryEnabled = true;
          memorySource = 'state';
        }
      } catch {
        report('WARN', 'Invalid ~/.pi/agent/kit-memory.json; treating AgentMemory as disabled.');
      }
    }
  }
  report('INFO', `AgentMemory: ${memoryEnabled ? 'enabled' : 'disabled'} (${memorySource}; opt-in via /memory on or KIT_AGENTMEMORY=1)`);
  if (args.includes('--keys')) {
    if (!tty) report('WARN', 'Run doctor --keys directly in an interactive terminal');
    else {
      const result = await testEnter();
      report(result === 'Enter received' ? 'OK' : 'WARN', result);
    }
  }
  if (win) report('INFO', `If Enter fails in Pi, compare /login in ${pi} --offline --no-extensions --no-session`);
  console.log(`${failures} failures, ${warnings} warnings. Files checked on disk; extension startup not tested.`);
  if (failures) process.exitCode = 1;
}
