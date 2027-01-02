import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bump, parseBumpArgs, parseTargetSpec, rewritePatchSupportedVersion } from '../lib/bump.mjs';
import { computeOutdated, formatOutdatedReport } from '../lib/outdated.mjs';
import { SUPPORTED_VERSION as OPENUI_VERSION, checkOpenuiPatch, openuiPatches } from '../lib/patch-openui.mjs';
import { SUPPORTED_VERSION as LSP_VERSION, checkLspAdapterPatch } from '../lib/patch-lsp-adapter.mjs';
import {
  PI_CLI_PACKAGE,
  PI_CORE_PACKAGES,
  checkPiCoreSync,
  classifySemverBump,
  compareSemver,
  getPluginContract,
  verifyPluginDirectory,
} from '../lib/plugin-contracts.mjs';

const repoRoot = join(import.meta.dirname, '..');

function makeTempDir(t, prefix = 'kit-bump-test-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openuiPrePatchSource() {
  return [
    'function restoredWidget(details: any) {',
    '\tif (!c.ok || !c.root) return new Text(fallbackLines(source, c.errors, lang).map((l) => theme.fg("warning", l)).join("\\n"), 0, 0);',
    '\treturn new OpenUIWidget(id, c.root, theme, mode, c.notes);',
    '}',
    '\t\trenderResult(result: any, _opts: any, theme: any, ctx: any) {',
    '\t\t\tif (ctx.isError) {',
    '\t\t\t\t// the model gets the whole list; show a person the same thing',
    '\t\t\t\tconst lines = String(result?.content?.[0]?.text ?? "failed").split("\\n").slice(0, 9);',
    '\t\t\t\treturn new Text(lines.map((l) => theme.fg("error", l)).join("\\n"), 0, 0);',
    '\t\t\t}',
    '\t\t}',
    '\t\tif (!c.ok) return ctx.ui.notify(`${title}: ${c.errors.slice(0, 3).join(" | ")}`, "error");',
    '',
  ].join('\n');
}

function openuiPatchedSource() {
  let src = openuiPrePatchSource();
  for (const [, replacements] of openuiPatches) {
    for (const [before, after] of replacements) {
      src = src.replace(before, () => after);
    }
  }
  return src;
}

function makeFixtureRepo(t, { packages, pi = '1.10.0', pkgPi = pi } = {}) {
  const dir = makeTempDir(t, 'kit-bump-repo-');
  const kitPath = join(dir, 'kit.json');
  const pkgPath = join(dir, 'package.json');
  const lockPath = join(dir, 'package-lock.json');
  const npmModules = join(dir, 'live-npm-modules');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  mkdirSync(npmModules, { recursive: true });

  const defaultPackages = packages ?? [
    'npm:pi-context-usage@2.1.1',
    'npm:pi-vimify@0.10.0',
    'npm:pi-subagents@0.91.0',
    'npm:pi-web-access@0.48.0',
    `npm:pi-openui@${OPENUI_VERSION}`,
  ];
  writeFileSync(kitPath, JSON.stringify({
    pi,
    settings: { packages: defaultPackages },
  }, null, 2) + '\n');

  const devDependencies = Object.fromEntries(PI_CORE_PACKAGES.map(name => [name, pkgPi]));
  writeFileSync(pkgPath, JSON.stringify({ name: 'fixture-kit', private: true, devDependencies }, null, 2) + '\n');
  writeFileSync(lockPath, JSON.stringify({ name: 'fixture-kit', lockfileVersion: 3 }, null, 2) + '\n');

  // Copy real lib/patch-openui.mjs into fixture repo so SUPPORTED_VERSION updates can be tested safely.
  writeFileSync(
    join(dir, 'lib/patch-openui.mjs'),
    readFileSync(join(repoRoot, 'lib/patch-openui.mjs'), 'utf8'),
  );

  return { dir, kitPath, pkgPath, lockPath, npmModules };
}

function writeStagedPackage(parentDir, name, version, files = {}) {
  const pkgDir = join(parentDir, 'node_modules', ...name.split('/'));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(pkgDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return pkgDir;
}

test('semver comparison, classification, and Pi core sync checks', () => {
  assert.equal(compareSemver('1.10.0', '1.10.0'), 0);
  assert.equal(compareSemver('1.10.1', '1.10.0'), 1);
  assert.equal(compareSemver('1.9.9', '1.10.0'), -1);
  assert.equal(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);

  assert.equal(classifySemverBump('1.10.0', '1.10.0'), 'none');
  assert.equal(classifySemverBump('1.10.0', '1.10.1'), 'patch');
  assert.equal(classifySemverBump('1.10.0', '1.11.0'), 'minor');
  assert.equal(classifySemverBump('1.10.0', '2.0.0'), 'major');
  assert.equal(classifySemverBump('1.10.0', '1.9.0'), 'downgrade');
  assert.equal(classifySemverBump('1.10.0', '1.11.0-beta.1'), 'prerelease');

  const okSync = checkPiCoreSync(
    { pi: '1.10.0' },
    { devDependencies: Object.fromEntries(PI_CORE_PACKAGES.map(n => [n, '1.10.0'])) },
  );
  assert.equal(okSync.ok, true);
  assert.deepEqual(okSync.mismatches, []);

  const badSync = checkPiCoreSync(
    { pi: '1.11.0' },
    { devDependencies: { '@earendil-works/pi-ai': '1.11.0', '@earendil-works/pi-coding-agent': '1.10.0' } },
  );
  assert.equal(badSync.ok, false);
  assert.equal(badSync.mismatches.length, 2);
});

test('checkOpenuiPatch and checkLspAdapterPatch dry-run matchers classify patchable, already-patched, unsupported, and mismatch', (t) => {
  const dir = makeTempDir(t, 'kit-patch-check-');
  const openuiDir = join(dir, 'pi-openui');
  mkdirSync(join(openuiDir, 'src/pi'), { recursive: true });
  writeFileSync(join(openuiDir, 'package.json'), JSON.stringify({ version: '0.5.9' }));
  writeFileSync(join(openuiDir, 'src/pi/extension.ts'), openuiPrePatchSource());

  // Strict version guard rejects 0.5.9 by default
  const strict = checkOpenuiPatch(openuiDir, { allowAnyVersion: false });
  assert.equal(strict.ok, false);
  assert.equal(strict.status, 'unsupported-version');

  // Staged check with allowAnyVersion verifies substrings cleanly without mutating disk
  const staged = checkOpenuiPatch(openuiDir, { allowAnyVersion: true });
  assert.equal(staged.ok, true);
  assert.equal(staged.status, 'patchable');
  assert.equal(staged.versionSupported, false);
  assert.equal(staged.hunksMatched, 3);
  assert.equal(readFileSync(join(openuiDir, 'src/pi/extension.ts'), 'utf8'), openuiPrePatchSource());

  // Already patched source reports already-patched
  writeFileSync(join(openuiDir, 'src/pi/extension.ts'), openuiPatchedSource());
  const already = checkOpenuiPatch(openuiDir, { allowAnyVersion: true });
  assert.equal(already.ok, true);
  assert.equal(already.status, 'already-patched');

  // Mismatched source fails with file detail
  writeFileSync(join(openuiDir, 'src/pi/extension.ts'), 'completely refactored upstream');
  const broken = checkOpenuiPatch(openuiDir, { allowAnyVersion: true });
  assert.equal(broken.ok, false);
  assert.equal(broken.status, 'mismatch');
  assert.equal(broken.file, 'src/pi/extension.ts');

  // LSP adapter missing file check
  const lspDir = join(dir, 'pi-lsp-adapter');
  mkdirSync(lspDir, { recursive: true });
  writeFileSync(join(lspDir, 'package.json'), JSON.stringify({ version: LSP_VERSION }));
  const lspMissing = checkLspAdapterPatch(lspDir, { allowAnyVersion: true });
  assert.equal(lspMissing.ok, false);
  assert.equal(lspMissing.status, 'missing-file');
});

test('computeOutdated classifies risk tiers, safeAutoBump, devDep drift, and lookup errors', async (t) => {
  const fixture = makeFixtureRepo(t, { pi: '1.10.0', pkgPi: '1.9.0' });
  const latestMap = {
    [PI_CLI_PACKAGE]: '1.11.0',
    'pi-context-usage': '3.0.0', // major -> not safeAutoBump
    'pi-vimify': '0.10.2', // light + patch -> safeAutoBump
    'pi-subagents': '0.92.0', // coupled -> not safeAutoBump
    'pi-web-access': '0.48.0', // up to date
    'pi-openui': '0.5.1', // patched -> not safeAutoBump
  };
  const report = await computeOutdated({
    manifestPath: fixture.kitPath,
    packageJsonPath: fixture.pkgPath,
    fetchLatest: async pkg => latestMap[pkg],
    probePiFn: () => ({ found: true, version: '1.10.0', matchesKit: true, action: 'keep' }),
  });

  assert.equal(report.hasUpdates, true);
  assert.equal(report.hasErrors, false);
  assert.equal(report.pi.status, 'outdated');
  assert.equal(report.pi.updateType, 'minor');
  assert.equal(report.pi.devDepsInSync, false);

  const byName = Object.fromEntries(report.plugins.map(p => [p.name, p]));
  assert.equal(byName['pi-vimify'].safeAutoBump, true);
  assert.equal(byName['pi-context-usage'].safeAutoBump, false);
  assert.equal(byName['pi-context-usage'].updateType, 'major');
  assert.equal(byName['pi-subagents'].safeAutoBump, false);
  assert.equal(byName['pi-openui'].safeAutoBump, false);
  assert.equal(byName['pi-web-access'].status, 'up-to-date');

  const formatted = formatOutdatedReport(report);
  assert.match(formatted, /Pi: 1\.10\.0 -> 1\.11\.0 \[minor\]/);
  assert.match(formatted, /package\.json devDependencies out of sync/);
  assert.match(formatted, /pi-vimify\s+0\.10\.0 -> 0\.10\.2\s+\[patch\]\s+\(light, safe\)/);
  assert.match(formatted, /bump --all-safe --dry-run/);
});

test('parseBumpArgs, parseTargetSpec, and rewritePatchSupportedVersion validate inputs strictly', () => {
  assert.deepEqual(parseBumpArgs(['pi-vimify', '--dry-run']), {
    targets: ['pi-vimify'], allSafe: false, dryRun: true, noCheck: false,
  });
  assert.deepEqual(parseBumpArgs(['--all-safe', '--no-check']), {
    targets: [], allSafe: true, dryRun: false, noCheck: true,
  });
  assert.throws(() => parseBumpArgs([]), /Specify one or more targets/);
  assert.throws(() => parseBumpArgs(['--all-safe', 'pi']), /Cannot combine --all-safe/);
  assert.throws(() => parseBumpArgs(['--bogus']), /Unknown argument/);

  assert.deepEqual(parseTargetSpec('pi'), { kind: 'pi', name: 'pi', requestedVersion: null });
  assert.deepEqual(parseTargetSpec('pi@1.11.0'), { kind: 'pi', name: 'pi', requestedVersion: '1.11.0' });
  assert.deepEqual(parseTargetSpec('npm:pi-openui@0.5.1'), { kind: 'plugin', name: 'pi-openui', requestedVersion: '0.5.1' });
  assert.deepEqual(parseTargetSpec('@scope/pkg@1.2.3'), { kind: 'plugin', name: '@scope/pkg', requestedVersion: '1.2.3' });
  assert.throws(() => parseTargetSpec('pi@1.11.0-rc.1'), /Invalid Pi version/);
  assert.throws(() => parseTargetSpec('pi-openui@latest'), /Invalid exact version/);

  const rewritten = rewritePatchSupportedVersion("export const SUPPORTED_VERSION = '0.5.0';\n", '0.5.0', '0.5.1');
  assert.equal(rewritten, "export const SUPPORTED_VERSION = '0.5.1';\n");
  assert.throws(() => rewritePatchSupportedVersion('no match', '0.5.0', '0.5.1'), /Could not locate/);
});

test('bump --dry-run runs staged verification without mutating kit.json', async (t) => {
  const fixture = makeFixtureRepo(t);
  const kitBefore = readFileSync(fixture.kitPath, 'utf8');
  const logs = [];

  const result = await bump(['pi-web-access@0.49.0', '--dry-run'], {
    repoDir: fixture.dir,
    manifestPath: fixture.kitPath,
    packageJsonPath: fixture.pkgPath,
    packageLockPath: fixture.lockPath,
    npmModulesDir: fixture.npmModules,
    stagePlugin: async (name, version) => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-mock-')));
      const pkgDir = writeStagedPackage(tempDir, name, version, { 'dist/index.js': 'export default {};' });
      return { tempDir, pkgDir };
    },
    log: msg => logs.push(msg),
    warn: msg => logs.push(msg),
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(readFileSync(fixture.kitPath, 'utf8'), kitBefore);
  assert.match(logs.join('\n'), /pi-web-access\s+0\.48\.0 -> 0\.49\.0.*OK/);
  assert.match(logs.join('\n'), /Dry run: all pre-flight checks passed/);
});

test('bump aborts cleanly during pre-flight when required internal files, minVersion, or patch substrings fail', async (t) => {
  const fixture = makeFixtureRepo(t);
  const kitBefore = readFileSync(fixture.kitPath, 'utf8');
  const patchBefore = readFileSync(join(fixture.dir, 'lib/patch-openui.mjs'), 'utf8');

  // 1. Missing dist/index.js in pi-web-access
  await assert.rejects(
    () => bump(['pi-web-access@0.49.0'], {
      repoDir: fixture.dir,
      manifestPath: fixture.kitPath,
      npmModulesDir: fixture.npmModules,
      stagePlugin: async (name, version) => {
        const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-fail-')));
        const pkgDir = writeStagedPackage(tempDir, name, version, {});
        return { tempDir, pkgDir };
      },
      log: () => {},
      warn: () => {},
    }),
    /Missing required internal path pi-web-access\/dist\/index\.js/,
  );

  // 2. Downgrade pi-subagents below minVersion 0.91.0
  await assert.rejects(
    () => bump(['pi-subagents@0.90.0'], {
      repoDir: fixture.dir,
      manifestPath: fixture.kitPath,
      npmModulesDir: fixture.npmModules,
      stagePlugin: async (name, version) => {
        const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-min-')));
        const pkgDir = writeStagedPackage(tempDir, name, version, {});
        return { tempDir, pkgDir };
      },
      log: () => {},
      warn: () => {},
    }),
    /below minimum required version 0\.91\.0/,
  );

  // 3. Patched plugin (pi-openui) with broken source substrings
  await assert.rejects(
    () => bump(['pi-openui@0.5.1'], {
      repoDir: fixture.dir,
      manifestPath: fixture.kitPath,
      npmModulesDir: fixture.npmModules,
      stagePlugin: async (name, version) => {
        const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-patch-fail-')));
        const pkgDir = writeStagedPackage(tempDir, name, version, { 'src/pi/extension.ts': 'upstream changed' });
        return { tempDir, pkgDir };
      },
      log: () => {},
      warn: () => {},
    }),
    /Unexpected pi-openui source/,
  );

  assert.equal(readFileSync(fixture.kitPath, 'utf8'), kitBefore);
  assert.equal(readFileSync(join(fixture.dir, 'lib/patch-openui.mjs'), 'utf8'), patchBefore);
});

test('bump promotes a patched plugin when substrings match cleanly and updates SUPPORTED_VERSION', async (t) => {
  const fixture = makeFixtureRepo(t);
  const calls = [];

  const result = await bump(['pi-openui@0.5.1'], {
    repoDir: fixture.dir,
    manifestPath: fixture.kitPath,
    packageJsonPath: fixture.pkgPath,
    packageLockPath: fixture.lockPath,
    npmModulesDir: fixture.npmModules,
    stagePlugin: async (name, version) => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-openui-ok-')));
      const pkgDir = writeStagedPackage(tempDir, name, version, { 'src/pi/extension.ts': openuiPrePatchSource() });
      return { tempDir, pkgDir };
    },
    applyInstall: async () => {
      calls.push('install');
      // Simulate kit install installing 0.5.1 and running patchOpenui()
      const liveDir = join(fixture.npmModules, 'pi-openui');
      mkdirSync(join(liveDir, 'src/pi'), { recursive: true });
      writeFileSync(join(liveDir, 'package.json'), JSON.stringify({ name: 'pi-openui', version: '0.5.1' }));
      writeFileSync(join(liveDir, 'src/pi/extension.ts'), openuiPatchedSource());
    },
    runCmd: (bin, args) => {
      calls.push(`${bin} ${args.join(' ')}`);
    },
    log: () => {},
    warn: () => {},
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.changed, [{ name: 'pi-openui', from: OPENUI_VERSION, to: '0.5.1' }]);
  assert.match(readFileSync(fixture.kitPath, 'utf8'), /"npm:pi-openui@0\.5\.1"/);
  assert.match(readFileSync(join(fixture.dir, 'lib/patch-openui.mjs'), 'utf8'), /export const SUPPORTED_VERSION = '0\.5\.1';/);
  assert.deepEqual(calls, ['install', 'npm run check']);
});

test('bump automatically rolls back kit.json, patch module, and live plugins when post-apply check fails', async (t) => {
  const fixture = makeFixtureRepo(t);
  const kitBefore = readFileSync(fixture.kitPath, 'utf8');
  const patchBefore = readFileSync(join(fixture.dir, 'lib/patch-openui.mjs'), 'utf8');
  let installCalls = 0;

  await assert.rejects(
    () => bump(['pi-openui@0.5.1'], {
      repoDir: fixture.dir,
      manifestPath: fixture.kitPath,
      packageJsonPath: fixture.pkgPath,
      packageLockPath: fixture.lockPath,
      npmModulesDir: fixture.npmModules,
      stagePlugin: async (name, version) => {
        const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-rollback-')));
        const pkgDir = writeStagedPackage(tempDir, name, version, { 'src/pi/extension.ts': openuiPrePatchSource() });
        return { tempDir, pkgDir };
      },
      applyInstall: async () => {
        installCalls++;
        const currentKit = JSON.parse(readFileSync(fixture.kitPath, 'utf8'));
        const spec = currentKit.settings.packages.find(s => s.startsWith('npm:pi-openui@'));
        const ver = spec.split('@').pop();
        const liveDir = join(fixture.npmModules, 'pi-openui');
        mkdirSync(join(liveDir, 'src/pi'), { recursive: true });
        writeFileSync(join(liveDir, 'package.json'), JSON.stringify({ name: 'pi-openui', version: ver }));
        writeFileSync(join(liveDir, 'src/pi/extension.ts'), openuiPatchedSource());
      },
      runCmd: (bin, args) => {
        if (bin === 'npm' && args[0] === 'run' && args[1] === 'check') {
          throw Error('typecheck failed');
        }
      },
      log: () => {},
      warn: () => {},
    }),
    /typecheck failed/,
  );

  // Both repo files AND live install (via second applyInstall call) must be rolled back!
  assert.equal(readFileSync(fixture.kitPath, 'utf8'), kitBefore);
  assert.equal(readFileSync(join(fixture.dir, 'lib/patch-openui.mjs'), 'utf8'), patchBefore);
  assert.equal(installCalls, 2);
  const restoredLive = JSON.parse(readFileSync(join(fixture.npmModules, 'pi-openui/package.json'), 'utf8'));
  assert.equal(restoredLive.version, OPENUI_VERSION);
});

test('bump pi syncs kit.json, package.json, global Pi CLI, and rolls back cleanly on failure', async (t) => {
  const fixture = makeFixtureRepo(t, { pi: '1.10.0', pkgPi: '1.10.0' });
  const kitBefore = readFileSync(fixture.kitPath, 'utf8');
  const pkgBefore = readFileSync(fixture.pkgPath, 'utf8');
  const cmds = [];

  // Success path
  const res = await bump(['pi@1.11.0'], {
    repoDir: fixture.dir,
    manifestPath: fixture.kitPath,
    packageJsonPath: fixture.pkgPath,
    packageLockPath: fixture.lockPath,
    npmModulesDir: fixture.npmModules,
    verifyNpmVersion: async (_pkg, ver) => ver,
    probePiFn: () => ({ found: true, version: '1.10.0', matchesKit: true, action: 'keep' }),
    applyInstall: async () => { cmds.push('kit install'); },
    runCmd: (bin, args) => { cmds.push(`${bin} ${args.join(' ')}`); },
    log: () => {},
    warn: () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(JSON.parse(readFileSync(fixture.kitPath, 'utf8')).pi, '1.11.0');
  const updatedPkg = JSON.parse(readFileSync(fixture.pkgPath, 'utf8'));
  for (const corePkg of PI_CORE_PACKAGES) assert.equal(updatedPkg.devDependencies[corePkg], '1.11.0');
  assert.deepEqual(cmds, [
    'npm install --no-audit --no-fund',
    `npm install --global ${PI_CLI_PACKAGE}@1.11.0`,
    'kit install',
    'npm run check',
  ]);

  // Failure + rollback path
  writeFileSync(fixture.kitPath, kitBefore);
  writeFileSync(fixture.pkgPath, pkgBefore);
  const rbCmds = [];
  await assert.rejects(
    () => bump(['pi@1.12.0'], {
      repoDir: fixture.dir,
      manifestPath: fixture.kitPath,
      packageJsonPath: fixture.pkgPath,
      packageLockPath: fixture.lockPath,
      npmModulesDir: fixture.npmModules,
      verifyNpmVersion: async (_pkg, ver) => ver,
      probePiFn: () => ({ found: true, version: '1.10.0', matchesKit: true, action: 'keep' }),
      applyInstall: async () => { rbCmds.push('kit install'); },
      runCmd: (bin, args) => {
        rbCmds.push(`${bin} ${args.join(' ')}`);
        if (bin === 'npm' && args[0] === 'run' && args[1] === 'check') throw Error('tests failed on 1.12.0');
      },
      log: () => {},
      warn: () => {},
    }),
    /tests failed on 1\.12\.0/,
  );

  assert.equal(readFileSync(fixture.kitPath, 'utf8'), kitBefore);
  assert.equal(readFileSync(fixture.pkgPath, 'utf8'), pkgBefore);
  assert.ok(rbCmds.includes(`npm install --global ${PI_CLI_PACKAGE}@1.10.0`));
  assert.ok(rbCmds.includes('npm ci --no-audit --no-fund'));
});

test('bump --all-safe updates only non-major standard/light plugins', async (t) => {
  const fixture = makeFixtureRepo(t);
  const latestMap = {
    [PI_CLI_PACKAGE]: '1.11.0',
    'pi-context-usage': '3.0.0', // major -> skipped
    'pi-vimify': '0.10.3', // light + patch -> included
    'pi-subagents': '0.92.0', // coupled -> skipped
    'pi-web-access': '0.49.0', // coupled -> skipped
    'pi-openui': '0.5.1', // patched -> skipped
  };

  const res = await bump(['--all-safe', '--no-check'], {
    repoDir: fixture.dir,
    manifestPath: fixture.kitPath,
    packageJsonPath: fixture.pkgPath,
    packageLockPath: fixture.lockPath,
    npmModulesDir: fixture.npmModules,
    fetchLatest: async pkg => latestMap[pkg],
    probePiFn: () => ({ found: true, version: '1.10.0', matchesKit: true, action: 'keep' }),
    stagePlugin: async (name, version) => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'stage-safe-')));
      const pkgDir = writeStagedPackage(tempDir, name, version, {});
      return { tempDir, pkgDir };
    },
    applyInstall: async () => {
      writeStagedPackage(join(fixture.dir, 'live-holder'), 'pi-vimify', '0.10.3', {});
      const liveDir = join(fixture.npmModules, 'pi-vimify');
      mkdirSync(liveDir, { recursive: true });
      writeFileSync(join(liveDir, 'package.json'), JSON.stringify({ name: 'pi-vimify', version: '0.10.3' }));
    },
    log: () => {},
    warn: () => {},
  });

  assert.deepEqual(res.changed, [{ name: 'pi-vimify', from: '0.10.0', to: '0.10.3' }]);
  const kitAfter = JSON.parse(readFileSync(fixture.kitPath, 'utf8'));
  assert.ok(kitAfter.settings.packages.includes('npm:pi-vimify@0.10.3'));
  assert.ok(kitAfter.settings.packages.includes('npm:pi-context-usage@2.1.1'));
  assert.ok(kitAfter.settings.packages.includes(`npm:pi-openui@${OPENUI_VERSION}`));
});

test('kit.mjs CLI help and flag validation for outdated and bump', () => {
  const outdatedHelp = execFileSync(process.execPath, [join(repoRoot, 'kit.mjs'), 'outdated', '--help'], { encoding: 'utf8' });
  assert.match(outdatedHelp, /node kit\.mjs outdated --json/);

  const bumpHelp = execFileSync(process.execPath, [join(repoRoot, 'kit.mjs'), 'bump', '--help'], { encoding: 'utf8' });
  assert.match(bumpHelp, /node kit\.mjs bump --all-safe/);

  assert.throws(
    () => execFileSync(process.execPath, [join(repoRoot, 'kit.mjs'), 'outdated', '--bogus'], { encoding: 'utf8', stdio: 'pipe' }),
    err => err.status === 2 && /Unknown argument\(s\) for outdated: --bogus/.test(err.stderr),
  );

  assert.throws(
    () => execFileSync(process.execPath, [join(repoRoot, 'kit.mjs'), 'bump', '--bogus'], { encoding: 'utf8', stdio: 'pipe' }),
    err => err.status === 1 && /Unknown argument\(s\) for bump: --bogus/.test(err.stderr),
  );

  assert.throws(
    () => execFileSync(process.execPath, [join(repoRoot, 'kit.mjs'), 'outdated'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, PI_CODING_AGENT_DIR: '/tmp/custom-pi' },
    }),
    err => err.status === 2 && /Unset PI_CODING_AGENT_DIR/.test(err.stderr),
  );
});

test('getPluginContract returns normalized metadata for known and unknown plugins', () => {
  assert.equal(getPluginContract('pi-openui').risk, 'patched');
  assert.equal(getPluginContract('pi-subagents').minVersion, '0.91.0');
  assert.equal(getPluginContract('pi-unknown-plugin').risk, 'standard');
  assert.deepEqual(getPluginContract('pi-unknown-plugin').requiredFiles, []);

  const missingDir = verifyPluginDirectory('pi-web-access', join(repoRoot, 'does-not-exist'));
  assert.equal(missingDir.ok, false);
});
