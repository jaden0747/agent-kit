import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const isWin = process.platform === 'win32';
const repoRoot = join(import.meta.dirname, '..');

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-status-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function makeFakeRepo(t, manifestObj = {
  pi: '1.10.0',
  settings: {
    theme: 'dark',
    compaction: { enabled: true },
    packages: ['npm:pi-openui@0.5.0'],
  },
}) {
  const repo = makeTempDir(t);
  for (const file of ['kit.mjs', 'doctor.mjs', 'update.mjs']) {
    copyFileSync(join(repoRoot, file), join(repo, file));
  }
  cpSync(join(repoRoot, 'lib'), join(repo, 'lib'), { recursive: true });
  writeFileSync(join(repo, 'kit.json'), JSON.stringify(manifestObj, null, 2) + '\n');
  return repo;
}

function snapshotTree(dir, prefix = '') {
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      entries.push(`D ${rel}`);
      entries.push(...snapshotTree(full, rel));
    } else {
      const content = readFileSync(full, 'base64');
      entries.push(`F ${rel} ${statSync(full).size} ${content}`);
    }
  }
  return entries;
}

function writeShims(binDir, logFile, { piVersion = '1.10.0', npmVersion = '10.9.0', includeGit = true } = {}) {
  writeExecutable(join(binDir, 'npm'), `#!/bin/sh
echo "npm $*" >> "${logFile}"
if [ "$1" = "--version" ]; then
  echo "${npmVersion}"
  exit 0
fi
exit 0
`);
  writeExecutable(join(binDir, 'pi'), `#!/bin/sh
echo "pi $*" >> "${logFile}"
if [ "$1" = "--version" ]; then
  echo "${piVersion}"
  exit 0
fi
if [ "$1" = "install" ]; then
  spec="$2"
  rest="\${spec#npm:}"
  ver="\${rest##*@}"
  name="\${rest%@*}"
  pkgdir="$HOME/.pi/agent/npm/node_modules/$name"
  /bin/mkdir -p "$pkgdir"
  printf '{"name":"%s","version":"%s"}\\n' "$name" "$ver" > "$pkgdir/package.json"
  if [ "$name" = "pi-openui" ] && [ "$ver" = "0.5.0" ]; then
    /bin/mkdir -p "$pkgdir/src/pi"
    /bin/cat > "$pkgdir/src/pi/extension.ts" <<'OPENUI_EOF'
function restoredWidget(details: any) {
	if (!c.ok || !c.root) return new Text(fallbackLines(source, c.errors, lang).map((l) => theme.fg("warning", l)).join("\\n"), 0, 0);
}
		renderResult(result: any, _opts: any, theme: any, ctx: any) {
			if (ctx.isError) {
				// the model gets the whole list; show a person the same thing
				const lines = String(result?.content?.[0]?.text ?? "failed").split("\\n").slice(0, 9);
				return new Text(lines.map((l) => theme.fg("error", l)).join("\\n"), 0, 0);
			}
		}
		if (!c.ok) return ctx.ui.notify(\`\${title}: \${c.errors.slice(0, 3).join(" | ")}\`, "error");
OPENUI_EOF
  fi
  exit 0
fi
exit 0
`);
  if (includeGit) {
    writeExecutable(join(binDir, 'git'), `#!/bin/sh
echo "git $*" >> "${logFile}"
exit 1
`);
  }
}

function readLog(logFile) {
  return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function runKit(repo, args, env) {
  return spawnSync(process.execPath, [join(repo, 'kit.mjs'), ...args], {
    env,
    encoding: 'utf8',
  });
}

test('fresh install in fake HOME -> status exits 0 (in sync), --json has stable keys, and is strictly read-only', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t);
  mkdirSync(join(repo, 'resources/extensions'), { recursive: true });
  writeFileSync(join(repo, 'resources/extensions/foo.ts'), 'export const foo = 1;\n');

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Add an unmanaged plugin in local settings and an extra key inside compaction (neither should be drift)
  const settingsPath = join(home, '.pi/agent/settings.json');
  const localSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  localSettings.packages.push('npm:local-extra@1.2.3');
  localSettings.compaction.reserveTokens = 4096;
  writeFileSync(settingsPath, JSON.stringify(localSettings, null, 2) + '\n');

  // Add excluded files under managed roots (must NOT be flagged as untracked)
  writeFileSync(join(home, '.pi/agent/extensions/herdr-agent-state.ts'), '// herdr\n');
  mkdirSync(join(home, '.pi/agent/extensions/subagent'), { recursive: true });
  writeFileSync(join(home, '.pi/agent/extensions/subagent/config.json'), '{}\n');
  mkdirSync(join(home, '.agents/skills/orca-demo'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/orca-demo/SKILL.md'), '# Orca\n');

  rmSync(logFile, { force: true });
  const before = snapshotTree(home);

  const res = runKit(repo, ['status'], env);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /^Status: in sync$/m);
  assert.match(res.stdout, /Pi: 1\.10\.0 \(matches kit 1\.10\.0\)/);
  assert.match(res.stdout, /npm:pi-openui@0\.5\.0\s+ok/);
  assert.match(res.stdout, /unmanaged \(1\): npm:local-extra@1\.2\.3/);
  assert.match(res.stdout, /Files:\n  in sync/);
  assert.match(res.stdout, /Settings:\n  in sync/);

  const jsonRes = runKit(repo, ['status', '--json'], env);
  assert.equal(jsonRes.status, 0);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.deepEqual(Object.keys(parsed), ['inSync', 'repo', 'pi', 'plugins', 'files', 'settings']);
  assert.equal(parsed.inSync, true);
  assert.equal(parsed.pi.status, 'ok');
  assert.deepEqual(parsed.plugins.unmanaged, ['npm:local-extra@1.2.3']);
  assert.deepEqual(parsed.plugins.retired, []);
  assert.deepEqual(parsed.files.outdated, []);
  assert.deepEqual(parsed.files.missing, []);
  assert.deepEqual(parsed.files.orphaned, []);
  assert.deepEqual(parsed.files.untracked, []);
  assert.deepEqual(parsed.settings.drift, []);

  assert.deepEqual(snapshotTree(home), before, 'HOME must be identical before and after status');
  const calls = readLog(logFile);
  assert.ok(!calls.some(c => /^pi (install|update|remove)\b/.test(c)), `unexpected mutating pi call: ${calls.join(', ')}`);
  assert.ok(!calls.some(c => /^npm\b/.test(c)), `unexpected npm call: ${calls.join(', ')}`);
  assert.ok(!calls.some(c => /^git\b.*\b(fetch|pull|push|checkout|reset|clean)\b/.test(c)), `unexpected mutating git call: ${calls.join(', ')}`);
});

test('editing installed file (mtime > state) reports outdated with local edit hint; kit change reports kit ahead', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t);
  mkdirSync(join(repo, 'resources/extensions'), { recursive: true });
  const repoFile = join(repo, 'resources/extensions/foo.ts');
  const repoFile2 = join(repo, 'resources/extensions/bar.ts');
  writeFileSync(repoFile, 'export const foo = 1;\n');
  writeFileSync(repoFile2, 'export const bar = 1;\n');

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Local edit: edit target and ensure target mtime > state mtime
  const installedFoo = join(home, '.pi/agent/extensions/foo.ts');
  const stateMtime = statSync(join(home, '.agent-kit-state.json')).mtimeMs;
  writeFileSync(installedFoo, 'export const foo = 2;\n');
  const futureTime = new Date(stateMtime + 5000);
  utimesSync(installedFoo, futureTime, futureTime);

  // Kit ahead: edit repo file while target mtime <= state mtime
  writeFileSync(repoFile2, 'export const bar = 2;\n');
  const pastTime = new Date(stateMtime - 5000);
  utimesSync(join(home, '.pi/agent/extensions/bar.ts'), pastTime, pastTime);

  const res = runKit(repo, ['status'], env);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /Status: drift detected/);
  assert.match(res.stdout, /\.pi\/agent\/extensions\/foo\.ts \(local edit - likely capture\)/);
  assert.match(res.stdout, /\.pi\/agent\/extensions\/bar\.ts \(kit ahead - run update\)/);

  const jsonRes = runKit(repo, ['status', '--json'], env);
  assert.equal(jsonRes.status, 1);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.deepEqual(parsed.files.outdated, [
    { path: '.pi/agent/extensions/bar.ts', hint: 'kit ahead' },
    { path: '.pi/agent/extensions/foo.ts', hint: 'local edit' },
  ]);
});

test('adding a local file under managed root reports untracked; removing from repo reports orphaned', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t);
  mkdirSync(join(repo, 'resources/extensions'), { recursive: true });
  const repoExt = join(repo, 'resources/extensions/keep-then-remove.ts');
  writeFileSync(repoExt, 'export const x = 1;\n');

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Add untracked file under ~/.pi/agent/extensions/
  writeFileSync(join(home, '.pi/agent/extensions/new-local.ts'), 'export const local = true;\n');
  // Remove resource from fake repo -> orphaned
  rmSync(repoExt);

  const res = runKit(repo, ['status', '--json'], env);
  assert.equal(res.status, 1);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.inSync, false);
  assert.deepEqual(parsed.files.untracked, ['.pi/agent/extensions/new-local.ts']);
  assert.deepEqual(parsed.files.orphaned, ['.pi/agent/extensions/keep-then-remove.ts']);
});

test('changing kit.json pin reports plugin version drift; retired plugin and settings drift report exit 1', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    settings: {
      theme: 'dark',
      compaction: { enabled: true },
      packages: ['npm:pi-openui@0.5.0', 'npm:pi-old@1.0.0'],
    },
  });

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Bump pin for pi-openui and retire pi-old in kit.json
  writeFileSync(join(repo, 'kit.json'), JSON.stringify({
    pi: '1.10.0',
    settings: {
      theme: 'dark',
      compaction: { enabled: true },
      packages: ['npm:pi-openui@0.6.0'],
    },
    removed: {
      packages: ['npm:pi-old'],
    },
  }, null, 2) + '\n');

  // Drift local settings
  const settingsPath = join(home, '.pi/agent/settings.json');
  const localSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  localSettings.theme = 'light';
  localSettings.compaction = { enabled: false };
  writeFileSync(settingsPath, JSON.stringify(localSettings, null, 2) + '\n');

  const res = runKit(repo, ['status'], env);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /npm:pi-openui@0\.6\.0\s+version drift \(installed 0\.5\.0, kit 0\.6\.0\)/);
  assert.match(res.stdout, /retired \(1\): npm:pi-old/);
  assert.match(res.stdout, /theme: local "light", kit "dark"/);
  assert.match(res.stdout, /compaction: local \{"enabled":false\}, kit \{"enabled":true\}/);

  const jsonRes = runKit(repo, ['status', '--json'], env);
  assert.equal(jsonRes.status, 1);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.plugins.managed[0].status, 'version drift');
  assert.equal(parsed.plugins.managed[0].installed, '0.5.0');
  assert.equal(parsed.plugins.managed[0].kit, '0.6.0');
  assert.deepEqual(parsed.plugins.retired, ['npm:pi-old']);
  assert.deepEqual(parsed.settings.drift, [
    { key: 'theme', local: 'light', kit: 'dark' },
    { key: 'compaction', local: { enabled: false }, kit: { enabled: true } },
  ]);
});

test('works when Pi is not installed and reports not installed without crashing', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const emptyBin = makeTempDir(t);
  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    settings: {
      theme: 'dark',
      packages: ['npm:pi-openui@0.5.0'],
    },
  });

  const before = snapshotTree(home);
  const env = { HOME: home, PATH: emptyBin, PI_CODING_AGENT_DIR: '' };
  const res = runKit(repo, ['status'], env);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /Pi: not installed \(kit 1\.10\.0\)/);
  assert.match(res.stdout, /npm:pi-openui@0\.5\.0\s+missing/);
  assert.deepEqual(snapshotTree(home), before);
});

test('invalid manifest or bad flag exits with code 2; --help exits 0', t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '' };

  const helpRes = runKit(repo, ['status', '--help'], env);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /node kit\.mjs status --json/);

  const badFlag = runKit(repo, ['status', '--bogus'], env);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown argument\(s\) for status: --bogus/);

  // Corrupt kit.json -> exit 2
  writeFileSync(join(repo, 'kit.json'), JSON.stringify({ pi: 'not-semver', settings: { packages: [] } }));
  const badManifest = runKit(repo, ['status'], env);
  assert.equal(badManifest.status, 2);
  assert.match(badManifest.stderr, /kit\.json: pi:/);

  // PI_CODING_AGENT_DIR set -> exit 2 for status
  const customDir = runKit(repo, ['status'], { ...env, PI_CODING_AGENT_DIR: join(home, 'custom') });
  assert.equal(customDir.status, 2);
  assert.match(customDir.stderr, /Unset PI_CODING_AGENT_DIR/);
});

test('doctor prints status hint when package mismatch is detected', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    settings: {
      theme: 'dark',
      packages: ['npm:pi-openui@0.5.0'],
    },
  });
  mkdirSync(join(home, '.pi/agent'), { recursive: true });
  writeFileSync(join(home, '.pi/agent/settings.json'), JSON.stringify({ theme: 'dark', packages: [] }, null, 2) + '\n');

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  const res = runKit(repo, ['doctor'], env);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[INFO\] Run node kit\.mjs status for drift details/);
});

test('status flags managed-root warnings as drift, detects codex local edits, and reads real git repo metadata', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);
  // Remove stub git so real git can be used for probeRepo()
  rmSync(join(binDir, 'git'));

  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    imageGeneration: false,
    settings: { theme: 'dark', packages: [] },
  });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

  const env = { HOME: home, PATH: `${binDir}:/usr/bin:/bin`, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Edit openai-codex-compat.json with newer mtime -> local edit hint
  const codexPath = join(home, '.pi/agent/openai-codex-compat.json');
  writeFileSync(codexPath, JSON.stringify({ imageGeneration: true }, null, 2) + '\n');
  const future = new Date(Date.now() + 60_000);
  utimesSync(codexPath, future, future);

  const codexRes = runKit(repo, ['status', '--json'], env);
  assert.equal(codexRes.status, 1);
  const codexParsed = JSON.parse(codexRes.stdout);
  assert.equal(codexParsed.repo.isGitRepo, true);
  assert.equal(codexParsed.repo.branch, 'main');
  assert.equal(codexParsed.repo.dirty, 0);
  assert.deepEqual(codexParsed.files.outdated, [
    { path: '.pi/agent/openai-codex-compat.json', hint: 'local edit' },
  ]);

  // Restore codex file and introduce an unsupported file in a managed root -> warning must set inSync: false
  writeFileSync(codexPath, JSON.stringify({ imageGeneration: false }, null, 2) + '\n');
  mkdirSync(join(home, '.pi/agent/extensions'), { recursive: true });
  writeFileSync(join(home, '.pi/agent/extensions/unsupported.exe'), 'nope');

  const warnRes = runKit(repo, ['status', '--json'], env);
  assert.equal(warnRes.status, 1);
  const warnParsed = JSON.parse(warnRes.stdout);
  assert.equal(warnParsed.inSync, false);
  assert.equal(warnParsed.files.warnings.length, 1);
  assert.match(warnParsed.files.warnings[0], /Review unsupported file or symlink/);
});

test('plugin installed at pinned version on disk but absent from settings.json reports not configured', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    settings: {
      theme: 'dark',
      packages: ['npm:pi-openui@0.5.0'],
    },
  });

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Remove the pinned package from settings.json while leaving it installed at 0.5.0 on disk
  const settingsPath = join(home, '.pi/agent/settings.json');
  const localSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  localSettings.packages = [];
  writeFileSync(settingsPath, JSON.stringify(localSettings, null, 2) + '\n');

  const res = runKit(repo, ['status'], env);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /npm:pi-openui@0\.5\.0\s+not configured/);

  const jsonRes = runKit(repo, ['status', '--json'], env);
  assert.equal(jsonRes.status, 1);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.inSync, false);
  assert.equal(parsed.plugins.managed[0].status, 'not configured');
  assert.equal(parsed.plugins.managed[0].installed, '0.5.0');
  assert.equal(parsed.plugins.managed[0].kit, '0.5.0');
});
