import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatUnifiedDiff } from '../lib/apply.mjs';

const isWin = process.platform === 'win32';
const repoRoot = join(import.meta.dirname, '..');

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-dry-run-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function makeFakeRepo(t, manifestObj = { pi: '1.10.0', settings: { theme: 'dark', packages: [] } }) {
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

function writeShims(binDir, logFile, { piVersion = '1.10.0', npmVersion = '10.9.0' } = {}) {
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
exit 0
`);
  writeExecutable(join(binDir, 'git'), `#!/bin/sh
echo "git $*" >> "${logFile}"
exit 0
`);
}

function readLog(logFile) {
  return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
}

test('install --dry-run --offline on fresh HOME lists A entries, creates no files, and makes no mutating shim calls', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    herdr: { tui: true, integrations: ['pi'] },
    settings: {
      theme: 'dark',
      packages: ['npm:pi-openui@0.5.0'],
    },
  });
  mkdirSync(join(repo, 'resources/extensions'), { recursive: true });
  writeFileSync(join(repo, 'resources/extensions/foo.ts'), 'export const foo = 1;\n');
  mkdirSync(join(repo, 'resources/skills/demo'), { recursive: true });
  writeFileSync(join(repo, 'resources/skills/demo/SKILL.md'), '# Demo\n');

  const before = snapshotTree(home);
  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  const output = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--dry-run', '--offline'], {
    env,
    encoding: 'utf8',
  });

  assert.deepEqual(snapshotTree(home), before, 'HOME must be completely untouched in dry-run');
  assert.equal(existsSync(join(home, '.agent-kit-backups')), false);
  assert.match(output, /^Dry run: no changes made\./m);
  assert.match(output, /Files to write \(3\):/);
  assert.match(output, /  A \.pi\/agent\/extensions\/foo\.ts/);
  assert.match(output, /  A \.agents\/skills\/demo\/SKILL\.md/);
  assert.match(output, /  A \.pi\/agent\/settings\.json/);
  assert.match(output, /Files to remove \(0\):/);
  assert.match(output, /Plugins to install\/update \(1\):/);
  assert.match(output, /  npm:pi-openui@0\.5\.0 \(not installed\)/);
  assert.match(output, /Plugins to remove \(0\):/);
  assert.match(output, /Bootstrap: npm found \(10\.9\.0\); pi 1\.10\.0 matches kit; Herdr TUI skipped/);
  assert.match(output, /Backups: none/);

  const calls = readLog(logFile);
  assert.ok(!calls.some(c => /^pi (install|update|remove)\b/.test(c)), `unexpected mutating pi call: ${calls.join(', ')}`);
  assert.ok(!calls.some(c => /^npm (install|uninstall)\b/.test(c)), `unexpected mutating npm call: ${calls.join(', ')}`);
});

test('install --dry-run without npm/pi/herdr reports bootstrap actions without side effects', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const emptyBin = makeTempDir(t);
  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    herdr: { tui: true, integrations: ['pi'] },
    settings: { packages: [] },
  });

  const before = snapshotTree(home);
  const env = { HOME: home, PATH: emptyBin, PI_CODING_AGENT_DIR: '' };
  const output = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--dry-run'], {
    env,
    encoding: 'utf8',
  });

  assert.deepEqual(snapshotTree(home), before);
  assert.match(output, /Bootstrap: npm would be installed via nvm; pi would be installed \(kit 1\.10\.0\); Herdr TUI would be installed and configured/);
});

test('install --dry-run shows M for modified resource, supports --diff, and does not create backups', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t);
  mkdirSync(join(repo, 'resources/extensions'), { recursive: true });
  const extPath = join(repo, 'resources/extensions/foo.ts');
  writeFileSync(extPath, 'export const version = 1;\nexport const stable = true;\n');

  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--offline'], { env, stdio: 'pipe' });

  // Modify one resource in the fake repo
  writeFileSync(extPath, 'export const version = 2;\nexport const stable = true;\n');
  rmSync(logFile, { force: true });

  const before = snapshotTree(home);
  const output = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--dry-run', '--offline'], {
    env,
    encoding: 'utf8',
  });

  assert.deepEqual(snapshotTree(home), before, 'HOME must remain unchanged after dry-run');
  assert.equal(existsSync(join(home, '.agent-kit-backups')), false);
  assert.match(output, /Files to write \(1\):\n  M \.pi\/agent\/extensions\/foo\.ts/);
  assert.match(output, /Backups: 1 file would be backed up to ~\/\.agent-kit-backups\/<timestamp>\//);

  const diffOutput = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--dry-run', '--diff', '--offline'], {
    env,
    encoding: 'utf8',
  });
  assert.deepEqual(snapshotTree(home), before, 'HOME must remain unchanged after dry-run --diff');
  assert.match(diffOutput, /--- a\/\.pi\/agent\/extensions\/foo\.ts/);
  assert.match(diffOutput, /\+\+\+ b\/\.pi\/agent\/extensions\/foo\.ts/);
  assert.match(diffOutput, /-export const version = 1;/);
  assert.match(diffOutput, /\+export const version = 2;/);
});

test('install --dry-run reports retired files (D), retired plugins, and outdated plugins without deleting or modifying them', { skip: isWin }, t => {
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

  // Simulate an existing installation with a retired file, a retired plugin, and an outdated plugin.
  const extDir = join(home, '.pi/agent/extensions');
  const oldExt = join(extDir, 'old.ts');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(oldExt, '// retired\n');
  mkdirSync(join(home, '.pi/agent/npm/node_modules/pi-openui'), { recursive: true });
  writeFileSync(join(home, '.pi/agent/npm/node_modules/pi-openui/package.json'), JSON.stringify({ name: 'pi-openui', version: '0.4.2' }));
  writeFileSync(join(home, '.pi/agent/settings.json'), JSON.stringify({
    theme: 'dark',
    packages: ['npm:pi-openui@0.4.2', 'npm:pi-lsp@0.1.0'],
  }, null, 2) + '\n');
  writeFileSync(join(home, '.agent-kit-state.json'), JSON.stringify({
    files: ['.pi/agent/extensions/old.ts'],
    packages: ['npm:pi-openui', 'npm:pi-lsp'],
  }, null, 2) + '\n');

  const before = snapshotTree(home);
  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };
  const output = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install', '--dry-run', '--offline'], {
    env,
    encoding: 'utf8',
  });

  assert.deepEqual(snapshotTree(home), before);
  assert.equal(existsSync(oldExt), true, 'retired file must still exist after dry-run');
  assert.equal(existsSync(join(home, '.agent-kit-backups')), false);
  assert.match(output, /Files to remove \(1\):\n  D \.pi\/agent\/extensions\/old\.ts/);
  assert.match(output, /Plugins to install\/update \(1\):\n  npm:pi-openui@0\.5\.0 \(installed: 0\.4\.2\)/);
  assert.match(output, /Plugins to remove \(1\):\n  npm:pi-lsp/);
  assert.match(output, /Backups: 2 files would be backed up to ~\/\.agent-kit-backups\/<timestamp>\//);
});

test('update --dry-run and update.mjs --dry-run never call git pull and print planned pull command', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const logDir = makeTempDir(t);
  const logFile = join(logDir, 'calls.log');
  writeShims(binDir, logFile);

  const repo = makeFakeRepo(t, {
    pi: '1.10.0',
    settings: { theme: 'dark', packages: [] },
  });

  const before = snapshotTree(home);
  const env = { HOME: home, PATH: binDir, PI_CODING_AGENT_DIR: '' };

  const outKit = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'update', '--dry-run'], {
    env,
    encoding: 'utf8',
  });
  const outWrapper = execFileSync(process.execPath, [join(repo, 'update.mjs'), '--dry-run'], {
    env,
    encoding: 'utf8',
  });

  assert.equal(outWrapper, outKit);
  assert.match(outKit, new RegExp(`^Would run: git -C .* pull --ff-only`, 'm'));
  assert.match(outKit, /^Dry run: no changes made\./m);
  assert.match(outKit, /Bootstrap: npm found \(10\.9\.0\); pi 1\.10\.0 matches kit \(would run pi update --self\)/);

  const outNoPull = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'update', '--dry-run', '--no-pull'], {
    env,
    encoding: 'utf8',
  });
  assert.doesNotMatch(outNoPull, /Would run: git/);

  const calls = readLog(logFile);
  assert.ok(!calls.some(c => /^git\b/.test(c)), `git should never be invoked during update --dry-run, saw: ${calls.join(', ')}`);
  assert.ok(!calls.some(c => /^pi (install|update|remove)\b/.test(c)), `unexpected mutating pi call: ${calls.join(', ')}`);
  assert.deepEqual(snapshotTree(home), before);
  assert.equal(existsSync(join(home, '.agent-kit-backups')), false);
});

test('rejects --diff without --dry-run across install, update, and update.mjs', t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '' };

  for (const [script, args] of [
    ['kit.mjs', ['install', '--diff']],
    ['kit.mjs', ['update', '--diff']],
    ['update.mjs', ['--diff']],
  ]) {
    assert.throws(
      () => execFileSync(process.execPath, [join(repo, script), ...args], { env, stdio: 'pipe' }),
      err => err.status === 1 && /--diff can only be used with --dry-run/.test(err.stderr.toString()),
      `${script} ${args.join(' ')} should fail`,
    );
  }
});

test('formatUnifiedDiff handles binary buffers, line-ending-only diffs, and empty-file additions', () => {
  assert.equal(
    formatUnifiedDiff('bin.dat', Buffer.from([0, 1, 2]), Buffer.from([0, 1, 3])),
    'Binary files a/bin.dat and b/bin.dat differ',
  );
  assert.equal(
    formatUnifiedDiff('crlf.txt', Buffer.from('a\nb\n'), Buffer.from('a\r\nb\r\n')),
    '--- a/crlf.txt\n+++ b/crlf.txt\n# line endings or trailing newline differ',
  );
  assert.equal(
    formatUnifiedDiff('empty.txt', Buffer.from(''), Buffer.from('hello\nworld\n')),
    '--- a/empty.txt\n+++ b/empty.txt\n@@ -0,0 +1,2 @@\n+hello\n+world',
  );
});
