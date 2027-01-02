import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { checkPiCoreSync } from '../lib/plugin-contracts.mjs';

const root = join(import.meta.dirname, '..');
const read = rel => readFileSync(join(root, rel), 'utf8');

test('package.json is dev-only: no runtime dependencies or module type', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.private, true);
  assert.equal('dependencies' in pkg, false, 'runtime scripts must run without npm install');
  assert.equal('type' in pkg, false, 'a "type" field would change Node module detection for kit scripts');
  for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must be pinned to an exact version`);
  }
});

test('kit.json pi version matches @earendil-works/pi-* devDependencies in package.json', () => {
  const kit = JSON.parse(read('kit.json'));
  const pkg = JSON.parse(read('package.json'));
  const sync = checkPiCoreSync(kit, pkg);
  assert.equal(sync.ok, true, `Pi version drift between kit.json (${sync.kitPi}) and package.json: ${JSON.stringify(sync.mismatches)}`);
});

test('runtime scripts and lib/*.mjs import only node:* builtins or relative paths (and lib never imports kit.mjs)', () => {
  const specifier = /\b(?:import|export)(?:\s+|(?=[{*]))(?:[^'"();]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  const libFiles = readdirSync(join(root, 'lib'))
    .filter(name => name.endsWith('.mjs'))
    .sort()
    .map(name => `lib/${name}`);
  assert.ok(libFiles.length > 0, 'expected lib/*.mjs modules');
  for (const file of ['kit.mjs', 'doctor.mjs', 'update.mjs', ...libFiles]) {
    const source = read(file);
    const specs = [...source.matchAll(specifier)].map(m => m[1] ?? m[2] ?? m[3]);
    assert.ok(specs.length > 0, `${file}: expected to find imports`);
    for (const spec of specs) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'), `${file} imports non-builtin module: ${spec}`);
      if (file.startsWith('lib/')) {
        assert.ok(!/(?:^|\/)kit\.mjs$/.test(spec), `${file} must not import kit.mjs (${spec})`);
      }
    }
  }
});
