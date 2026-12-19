import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

export async function doctor({ args, repo, home, agent, roots, exec, json, files, pkgName, pluginVersion }) {
  const managedRoots = roots ?? {
    extensions: '.pi/agent/extensions',
    themes: '.pi/agent/themes',
    agents: '.pi/agent/agents',
    skills: '.agents/skills',
    piSkills: '.pi/agent/skills',
  };
  const kit = json(join(repo, 'kit.json'));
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
  const [major, minor] = process.versions.node.split('.').map(Number);
  check(major > 22 || (major === 22 && minor >= 19), `Node ${process.version}`, 'install Node 22.19+');
  let piReady = false;
  for (const cmd of ['git', 'npm', 'pi']) {
    try {
      const version = run(cmd, ['--version']).match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0];
      if (!version) throw Error();
      const mismatch = cmd === 'pi' && version !== kit.pi;
      report(mismatch ? 'WARN' : 'OK', `${cmd} ${version}${mismatch ? ` (kit tested with ${kit.pi})` : ''}`);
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
      try { return !readFileSync(join(srcDir, file)).equals(readFileSync(join(home, relRoot, file))); }
      catch { return true; }
    });
    check(!changed.length, `${key}: ${expected.length - changed.length}/${expected.length} files match`, `missing or different: ${changed.join(', ')}`);
  }
  if (settings.theme !== kit.settings.theme) report('WARN', `Kit theme ${kit.settings.theme} is not selected`);
  const configured = new Set((settings.packages ?? []).map(p => pkgName(p?.source ?? p)));
  const missing = kit.settings.packages.filter(spec => {
    const name = pkgName(spec);
    try { return !configured.has(name) || !spec.endsWith('@' + pluginVersion(name)); } catch { return true; }
  });
  check(!missing.length, 'Pinned plugins installed and configured', `verify ${missing.join(', ')}`);
  const provider = settings.defaultProvider ?? kit.settings.defaultProvider;
  if (piReady && typeof provider === 'string' && /^[a-z0-9][\w.-]*$/i.test(provider)) {
    try {
      const result = run('pi', ['auth', 'check', '--provider', provider, '--no-refresh']);
      report(result === 'ready' ? 'OK' : 'WARN', `${provider}: ${result === 'ready' ? 'credentials ready (not a model availability check)' : 'could not confirm credentials'}`);
    } catch (e) {
      report('WARN', e.status === 1 ? `${provider}: credentials not ready. Try ${pi} auth login ${provider}` : `${provider}: auth check failed. Try /login in Pi.`);
    }
  }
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
