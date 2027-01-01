import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { preferences } from '../lib/context.mjs';
import {
  HERDR_INTEGRATIONS,
  HERDR_KEYS,
  loadManifest,
  REMOVED_KEYS,
  RTK_KEYS,
  TOP_LEVEL_KEYS,
  validateManifest,
} from '../lib/manifest.mjs';

const isWin = process.platform === 'win32';
const repoRoot = join(import.meta.dirname, '..');

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-manifest-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function copyKitRepo(dest) {
  for (const file of ['kit.mjs', 'doctor.mjs', 'update.mjs']) {
    copyFileSync(join(repoRoot, file), join(dest, file));
  }
  cpSync(join(repoRoot, 'lib'), join(dest, 'lib'), { recursive: true });
}

function validBase(overrides = {}) {
  return {
    $schema: './kit.schema.json',
    pi: '1.10.0',
    imageGeneration: false,
    herdr: { tui: true, integrations: ['pi'] },
    settings: {
      theme: 'vscode-dark-modern',
      packages: ['npm:pi-subagents@0.91.0', 'npm:@scope/pkg@1.2.3'],
    },
    removed: {
      packages: ['npm:pi-lsp'],
      files: ['.pi/agent/extensions/old.ts'],
    },
    ...overrides,
  };
}

test('current kit.json validates with zero errors and zero warnings', () => {
  const raw = JSON.parse(readFileSync(join(repoRoot, 'kit.json'), 'utf8'));
  assert.equal(raw.$schema, './kit.schema.json');
  assert.deepEqual(validateManifest(raw), { errors: [], warnings: [] });
  const loaded = loadManifest(join(repoRoot, 'kit.json'), { warn: false });
  assert.equal(loaded.pi, raw.pi);
});

test('kit.schema.json stays in sync with validateManifest allowed keys', () => {
  const schema = JSON.parse(readFileSync(join(repoRoot, 'kit.schema.json'), 'utf8'));
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(Object.keys(schema.properties).sort(), [...TOP_LEVEL_KEYS].sort());
  assert.deepEqual(Object.keys(schema.properties.herdr.properties).sort(), [...HERDR_KEYS].sort());
  assert.deepEqual(schema.properties.herdr.properties.integrations.items.enum, HERDR_INTEGRATIONS);
  assert.deepEqual(Object.keys(schema.properties.rtk.properties).sort(), [...RTK_KEYS].sort());
  assert.equal(schema.properties.memory.type, 'boolean');
  assert.deepEqual(Object.keys(schema.properties.removed.properties).sort(), [...REMOVED_KEYS].sort());
  assert.deepEqual(Object.keys(schema.properties.settings.properties).sort(), [...preferences, 'packages'].sort());
});

test('validateManifest enforces each schema rule', () => {
  // Non-object root
  assert.match(validateManifest(null).errors[0], /expected a JSON object/);
  assert.match(validateManifest([]).errors[0], /expected a JSON object/);

  // Unknown top-level key
  const unknownTop = validateManifest(validBase({ bogusKey: true }));
  assert.equal(unknownTop.errors.length, 1);
  assert.match(unknownTop.errors[0], /kit\.json: unknown top-level key "bogusKey"/);

  // Invalid $schema
  const badSchema = validateManifest(validBase({ $schema: '' }));
  assert.equal(badSchema.errors.length, 1);
  assert.match(badSchema.errors[0], /kit\.json: \$schema:/);

  // Bad pi semver
  for (const badPi of ['1.10', '^1.10.0', '1.10.0-rc.1', 110, undefined]) {
    const res = validateManifest(validBase({ pi: badPi }));
    assert.equal(res.errors.length, 1, `expected 1 error for pi=${String(badPi)}`);
    assert.match(res.errors[0], /kit\.json: pi: expected exact semver/);
  }

  // Non-boolean imageGeneration
  const badImg = validateManifest(validBase({ imageGeneration: 'false' }));
  assert.equal(badImg.errors.length, 1);
  assert.match(badImg.errors[0], /kit\.json: imageGeneration: expected boolean/);

  // Invalid herdr
  const badHerdr = validateManifest(validBase({
    herdr: { tui: 'yes', integrations: ['pi', 'tmux', 'pi'], extra: 1 },
  }));
  assert.equal(badHerdr.errors.length, 4);
  assert.ok(badHerdr.errors.some(e => /herdr\.extra: unknown key/.test(e)));
  assert.ok(badHerdr.errors.some(e => /herdr\.tui: expected boolean/.test(e)));
  assert.ok(badHerdr.errors.some(e => /herdr\.integrations\[1\]: expected one of pi/.test(e)));
  assert.ok(badHerdr.errors.some(e => /herdr\.integrations\[2\]: duplicate integration "pi"/.test(e)));

  // Invalid rtk
  const badRtk = validateManifest(validBase({ rtk: { enabled: 'yes', extra: 1 } }));
  assert.equal(badRtk.errors.length, 2);
  assert.ok(badRtk.errors.some(e => /rtk\.extra: unknown key/.test(e)));
  assert.ok(badRtk.errors.some(e => /rtk\.enabled: expected boolean/.test(e)));

  // memory toggle: booleans pass, non-boolean rejected, absent key valid (disabled default, like herdr/rtk)
  for (const memory of [true, false]) {
    const res = validateManifest(validBase({ memory }));
    assert.deepEqual(res.errors, [], `expected no errors for memory=${String(memory)}`);
  }
  const badMemory = validateManifest(validBase({ memory: 'yes' }));
  assert.equal(badMemory.errors.length, 1);
  assert.match(badMemory.errors[0], /kit\.json: memory: expected boolean, got "yes"/);
  const absentMemory = validateManifest(validBase({ memory: undefined }));
  assert.deepEqual(absentMemory.errors, []);

  // Caret range and unpinned specs in settings.packages (including scoped unpinned)
  const badPkgs = validateManifest(validBase({
    settings: {
      packages: [
        'npm:pi-subagents@0.91.0',
        'npm:foo@^1.0.0',
        'npm:@scope/pkg',
        'git:someone/repo',
      ],
    },
  }));
  assert.equal(badPkgs.errors.length, 3);
  assert.equal(
    badPkgs.errors[0],
    'kit.json: settings.packages[1]: expected "npm:<name>@<x.y.z>", got "npm:foo@^1.0.0"',
  );
  assert.match(badPkgs.errors[1], /settings\.packages\[2\]: expected "npm:<name>@<x\.y\.z>"/);
  assert.match(badPkgs.errors[2], /settings\.packages\[3\]: expected "npm:<name>@<x\.y\.z>"/);

  // Duplicate package name
  const dupPkg = validateManifest(validBase({
    settings: {
      packages: ['npm:pi-subagents@0.91.0', 'npm:pi-subagents@0.92.0'],
    },
  }));
  assert.equal(dupPkg.errors.length, 1);
  assert.match(dupPkg.errors[0], /settings\.packages\[1\]: duplicate package "pi-subagents"/);

  // Unknown settings.* key -> warning, NOT error
  const unknownSetting = validateManifest(validBase({
    settings: {
      theme: 'dark',
      futurePiFlag: true,
      packages: ['npm:pi-subagents@0.91.0'],
    },
  }));
  assert.deepEqual(unknownSetting.errors, []);
  assert.equal(unknownSetting.warnings.length, 1);
  assert.match(unknownSetting.warnings[0], /kit\.json: settings\.futurePiFlag: unknown setting key/);

  // Overlap between removed.packages and settings.packages
  const overlap = validateManifest(validBase({
    removed: { packages: ['npm:pi-subagents', 'npm:@scope/pkg@1.0.0'] },
  }));
  assert.equal(overlap.errors.length, 2);
  assert.match(overlap.errors[0], /removed\.packages\[0\]: package "pi-subagents" overlaps with settings\.packages/);
  assert.match(overlap.errors[1], /removed\.packages\[1\]: package "@scope\/pkg" overlaps with settings\.packages/);

  // Invalid removed.packages spec
  const badRemovedPkg = validateManifest(validBase({
    removed: { packages: ['not-npm'] },
  }));
  assert.equal(badRemovedPkg.errors.length, 1);
  assert.match(badRemovedPkg.errors[0], /removed\.packages\[0\]: expected "npm:<name>"/);

  // Unmanaged removed.files path
  const badRemovedFile = validateManifest(validBase({
    removed: { files: ['.ssh/id_rsa', '../outside.txt', '.pi/agent/settings.json'] },
  }));
  assert.equal(badRemovedFile.errors.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.match(badRemovedFile.errors[i], new RegExp(`removed\\.files\\[${i}\\]: unmanaged path`));
  }

  // Duplicate removed.packages and removed.files
  const dupRemoved = validateManifest(validBase({
    removed: {
      packages: ['npm:old-pkg', 'npm:old-pkg@1.0.0'],
      files: ['.pi/agent/extensions/old.ts', '.pi/agent/extensions/old.ts'],
    },
  }));
  assert.equal(dupRemoved.errors.length, 2);
  assert.match(dupRemoved.errors[0], /removed\.packages\[1\]: duplicate package "old-pkg"/);
  assert.match(dupRemoved.errors[1], /removed\.files\[1\]: duplicate path/);

  // Mistyped known settings.* preference keys
  const badSettingTypes = validateManifest(validBase({
    settings: {
      theme: 123,
      quietStartup: 'yes',
      compaction: [],
      packages: ['npm:pi-subagents@0.91.0'],
    },
  }));
  assert.equal(badSettingTypes.errors.length, 3);
  assert.match(badSettingTypes.errors[0], /settings\.theme: expected string/);
  assert.match(badSettingTypes.errors[1], /settings\.quietStartup: expected boolean/);
  assert.match(badSettingTypes.errors[2], /settings\.compaction: expected an object/);
});

test('loadManifest aggregates multiple errors into a single throw', t => {
  const dir = makeTempDir(t);
  const path = join(dir, 'kit.json');
  writeFileSync(path, JSON.stringify({
    pi: '1.10',
    unknownTop: 1,
    imageGeneration: 'nope',
    settings: {
      packages: ['npm:foo@^1.0.0', 'npm:bar@1.0.0', 'npm:bar@2.0.0'],
    },
    removed: {
      packages: ['npm:bar'],
      files: ['.ssh/config'],
    },
  }));

  assert.throws(
    () => loadManifest(path, { warn: false }),
    err => {
      const msg = err.message;
      assert.match(msg, /kit\.json: unknown top-level key "unknownTop"/);
      assert.match(msg, /kit\.json: pi: expected exact semver/);
      assert.match(msg, /kit\.json: imageGeneration: expected boolean/);
      assert.match(msg, /kit\.json: settings\.packages\[0\]: expected "npm:<name>@<x\.y\.z>"/);
      assert.match(msg, /kit\.json: settings\.packages\[2\]: duplicate package "bar"/);
      assert.match(msg, /kit\.json: removed\.packages\[0\]: package "bar" overlaps/);
      assert.match(msg, /kit\.json: removed\.files\[0\]: unmanaged path/);
      return true;
    },
  );
});

test('doctor reports invalid kit.json as [FAIL] instead of throwing and warns on unknown settings keys', async t => {
  const { doctor } = await import('../doctor.mjs');
  const home = makeTempDir(t);
  const repo = makeTempDir(t);
  const agent = join(home, '.pi/agent');
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ packages: [] }));

  const runDoctor = async (manifestObj) => {
    writeFileSync(join(repo, 'kit.json'), JSON.stringify(manifestObj));
    const logs = [];
    const origLog = console.log;
    const prevExit = process.exitCode;
    console.log = (...parts) => logs.push(parts.join(' '));
    process.exitCode = undefined;
    let exitCode;
    try {
      await doctor({
        args: [],
        repo,
        home,
        agent,
        roots: {},
        exec: (_cmd, argv) => (argv[0] === '--version' ? '1.10.0' : 'ready'),
        json: p => JSON.parse(readFileSync(p, 'utf8')),
      });
      exitCode = process.exitCode;
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
    return { output: logs.join('\n'), exitCode };
  };

  const invalid = await runDoctor({
    pi: '1.10',
    extra: true,
    settings: { packages: ['npm:foo@^1.0.0'] },
  });
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.output, /\[FAIL\] kit\.json: unknown top-level key "extra"/);
  assert.match(invalid.output, /\[FAIL\] kit\.json: pi: expected exact semver/);
  assert.match(invalid.output, /\[FAIL\] kit\.json: settings\.packages\[0\]: expected "npm:<name>@<x\.y\.z>"/);

  const warningOnly = await runDoctor({
    pi: '1.10.0',
    settings: { futureSetting: 42, packages: [] },
  });
  assert.equal(warningOnly.exitCode, undefined);
  assert.match(warningOnly.output, /\[WARN\] kit\.json: settings\.futureSetting: unknown setting key/);
});

test('capture preserves $schema in kit.json', t => {
  const home = makeTempDir(t);
  copyKitRepo(home);
  const manifestPath = join(home, 'kit.json');
  const agent = join(home, '.pi/agent');
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ theme: 'dark', packages: [] }));
  writeFileSync(manifestPath, JSON.stringify({
    $schema: './kit.schema.json',
    pi: '1.10.0',
    settings: { theme: 'dark', packages: [] },
  }));
  writeFileSync(
    join(home, isWin ? 'pi.cmd' : 'pi'),
    isWin ? '@echo 1.10.0\r\n' : '#!/bin/sh\necho 1.10.0\n',
    { mode: 0o755 },
  );
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '', PATH: home + delimiter + process.env.PATH };
  execFileSync(process.execPath, [join(home, 'kit.mjs'), 'capture'], { env, stdio: 'pipe' });

  const captured = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(captured.$schema, './kit.schema.json');
  assert.equal(Object.keys(captured)[0], '$schema');
  assert.deepEqual(validateManifest(captured), { errors: [], warnings: [] });
});

test('install with invalid manifest fails before calling any pi or npm shim', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeTempDir(t);
  copyKitRepo(repo);
  const binDir = makeTempDir(t);
  const logFile = join(home, 'shim.log');

  for (const name of ['pi', 'npm']) {
    const shim = join(binDir, name);
    writeFileSync(shim, `#!/bin/sh\necho "${name} $*" >> "${logFile}"\necho "1.10.0"\n`, { mode: 0o755 });
    chmodSync(shim, 0o755);
  }

  writeFileSync(join(repo, 'kit.json'), JSON.stringify({
    pi: 'bad-version',
    bogus: 1,
    settings: { packages: ['npm:foo@^1.0.0'] },
  }));

  const env = {
    HOME: home,
    PATH: binDir,
    PI_CODING_AGENT_DIR: '',
  };

  assert.throws(
    () => execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install'], { env, stdio: 'pipe' }),
    err => {
      assert.notEqual(err.status, 0);
      const stderr = err.stderr.toString();
      assert.match(stderr, /kit\.json: unknown top-level key "bogus"/);
      assert.match(stderr, /kit\.json: pi: expected exact semver/);
      assert.match(stderr, /kit\.json: settings\.packages\[0\]: expected "npm:<name>@<x\.y\.z>"/);
      return true;
    },
  );
  assert.equal(existsSync(logFile), false, 'neither pi nor npm shim should be called when manifest is invalid');
});
