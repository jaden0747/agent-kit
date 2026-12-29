import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkGraphify, ensureGraphify, installGraphify, probeGraphify } from '../lib/graphify.mjs';

test('installGraphify runs only the pinned uv tool install and surfaces missing uv', () => {
  const calls = [];
  installGraphify((...args) => calls.push(args));
  assert.deepEqual(calls, [['uv', ['tool', 'install', '--no-config', '--default-index', 'https://pypi.org/simple', 'graphifyy==0.9.137']]]);
  assert.throws(() => installGraphify(() => { throw Object.assign(Error(), { code: 'ENOENT' }); }), /Install uv/);
});

test('install-graphify rejects --offline before invoking uv', () => {
  const result = spawnSync(process.execPath, ['kit.mjs', 'install-graphify', '--offline'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { ...process.env, PI_CODING_AGENT_DIR: '', PATH: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown argument\(s\) for install-graphify: --offline/);
});

test('checkGraphify probes only --version and warns on missing, unknown or mismatched versions', () => {
  const okOutputs = new Set(['graphify 0.9.137', 'graphifyy 0.9.137', 'v0.9.137', 'graphify v0.9.137', '0.9.137']);
  for (const output of [...okOutputs, 'graphify 0.9.138', 'unknown', null]) {
    const calls = [], reports = [];
    checkGraphify((...args) => {
      calls.push(args);
      if (!output) throw Error('missing');
      return output;
    }, (...args) => reports.push(args));
    assert.deepEqual(calls, [['graphify', ['--version']]]);
    assert.deepEqual(reports.map(([status]) => status), [okOutputs.has(output) ? 'OK' : 'WARN']);
  }
});

test('probeGraphify and ensureGraphify skip when skip is true', () => {
  const calls = [], warnings = [];
  const execute = (...args) => { calls.push(args); return ''; };
  assert.deepEqual(probeGraphify({ execute, skip: true }), { action: 'skipped' });
  ensureGraphify({ execute, skip: true, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, []);
  assert.deepEqual(warnings, []);
});

test('probeGraphify and ensureGraphify skip uv when pinned version is installed (including v-prefix)', () => {
  for (const output of ['graphify 0.9.137', 'v0.9.137']) {
    const calls = [], warnings = [];
    const execute = (...args) => { calls.push(args); return output; };
    assert.deepEqual(probeGraphify({ execute }), { action: 'ready', version: '0.9.137' });
    ensureGraphify({ execute, warn: msg => warnings.push(msg) });
    assert.deepEqual(calls, [
      ['graphify', ['--version']],
      ['graphify', ['--version']],
    ]);
    assert.deepEqual(warnings, []);
  }
});

test('probeGraphify and ensureGraphify leave a mismatched version alone and skip uv', () => {
  const calls = [], warnings = [];
  const execute = (...args) => { calls.push(args); return 'graphify 0.9.138'; };
  assert.deepEqual(probeGraphify({ execute }), { action: 'ready', version: '0.9.138', outdated: true });
  ensureGraphify({ execute, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, [
    ['graphify', ['--version']],
    ['graphify', ['--version']],
  ]);
  assert.deepEqual(warnings, []);
});

test('probeGraphify and ensureGraphify warn without throwing when uv is missing', () => {
  const calls = [], warnings = [];
  const execute = (cmd, args) => {
    calls.push([cmd, args]);
    throw Object.assign(Error(`${cmd} not found`), { code: 'ENOENT' });
  };
  assert.deepEqual(probeGraphify({ execute }), { action: 'no-uv' });
  assert.doesNotThrow(() => ensureGraphify({ execute, warn: msg => warnings.push(msg) }));
  assert.deepEqual(warnings, ['Graphify setup skipped: install uv and run node kit.mjs install-graphify later.']);
  assert.deepEqual(calls, [
    ['graphify', ['--version']],
    ['uv', ['--version']],
    ['graphify', ['--version']],
    ['uv', ['--version']],
  ]);
});

test('ensureGraphify installs pinned Graphify when CLI is missing and uv is available', () => {
  const calls = [], warnings = [];
  const execute = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'graphify') throw Object.assign(Error('missing'), { code: 'ENOENT' });
    return 'uv 0.5.0';
  };
  assert.deepEqual(probeGraphify({ execute }), { action: 'install' });
  calls.length = 0;
  ensureGraphify({ execute, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, [
    ['graphify', ['--version']],
    ['uv', ['--version']],
    ['uv', ['tool', 'install', '--no-config', '--default-index', 'https://pypi.org/simple', 'graphifyy==0.9.137']],
  ]);
  assert.deepEqual(warnings, []);
});

test('ensureGraphify warns without throwing when installGraphify fails', () => {
  const warnings = [];
  const execute = (cmd, args) => {
    if (cmd === 'graphify') throw Object.assign(Error('missing'), { code: 'ENOENT' });
    if (args[0] === '--version') return 'uv 0.5.0';
    throw Error('network down');
  };
  assert.doesNotThrow(() => ensureGraphify({ execute, warn: msg => warnings.push(msg) }));
  assert.deepEqual(warnings, ['Graphify setup skipped: network down. Run node kit.mjs install-graphify to retry.']);
});
