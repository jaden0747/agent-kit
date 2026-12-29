import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkCrg, ensureCrg, installCrg, probeCrg } from '../lib/crg.mjs';

test('installCrg runs only the pinned uv tool install and surfaces missing uv', () => {
  const calls = [];
  installCrg((...args) => calls.push(args));
  assert.deepEqual(calls, [['uv', ['tool', 'install', '--no-config', '--default-index', 'https://pypi.org/simple', 'code-review-graph==2.4.0.1']]]);
  assert.throws(() => installCrg(() => { throw Object.assign(Error(), { code: 'ENOENT' }); }), /Install uv/);
});

test('install-crg rejects --offline before invoking uv', () => {
  const result = spawnSync(process.execPath, ['kit.mjs', 'install-crg', '--offline'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { ...process.env, PI_CODING_AGENT_DIR: '', PATH: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown argument\(s\) for install-crg: --offline/);
});

test('checkCrg probes only --version and warns on missing, unknown or mismatched versions', () => {
  for (const output of ['code-review-graph 2.4.0.1', 'code-review-graph 2.4.0.2', 'unknown', null]) {
    const calls = [], reports = [];
    checkCrg((...args) => {
      calls.push(args);
      if (!output) throw Error('missing');
      return output;
    }, (...args) => reports.push(args));
    assert.deepEqual(calls, [['code-review-graph', ['--version']]]);
    assert.deepEqual(reports.map(([status]) => status), [output === 'code-review-graph 2.4.0.1' ? 'OK' : 'WARN']);
  }
});

test('probeCrg and ensureCrg skip when skip is true', () => {
  const calls = [], warnings = [];
  const execute = (...args) => { calls.push(args); return ''; };
  assert.deepEqual(probeCrg({ execute, skip: true }), { action: 'skipped' });
  ensureCrg({ execute, skip: true, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, []);
  assert.deepEqual(warnings, []);
});

test('probeCrg and ensureCrg skip uv when pinned version is installed', () => {
  const calls = [], warnings = [];
  const execute = (...args) => { calls.push(args); return 'code-review-graph 2.4.0.1'; };
  assert.deepEqual(probeCrg({ execute }), { action: 'ready', version: '2.4.0.1' });
  ensureCrg({ execute, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, [
    ['code-review-graph', ['--version']],
    ['code-review-graph', ['--version']],
  ]);
  assert.deepEqual(warnings, []);
});

test('probeCrg and ensureCrg leave a mismatched version alone and skip uv', () => {
  const calls = [], warnings = [];
  const execute = (...args) => { calls.push(args); return 'code-review-graph 2.4.0.2'; };
  assert.deepEqual(probeCrg({ execute }), { action: 'ready', version: '2.4.0.2', outdated: true });
  ensureCrg({ execute, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, [
    ['code-review-graph', ['--version']],
    ['code-review-graph', ['--version']],
  ]);
  assert.deepEqual(warnings, []);
});

test('probeCrg and ensureCrg warn without throwing when uv is missing', () => {
  const calls = [], warnings = [];
  const execute = (cmd, args) => {
    calls.push([cmd, args]);
    throw Object.assign(Error(`${cmd} not found`), { code: 'ENOENT' });
  };
  assert.deepEqual(probeCrg({ execute }), { action: 'no-uv' });
  assert.doesNotThrow(() => ensureCrg({ execute, warn: msg => warnings.push(msg) }));
  assert.deepEqual(warnings, ['CRG setup skipped: install uv and run node kit.mjs install-crg later.']);
  assert.deepEqual(calls, [
    ['code-review-graph', ['--version']],
    ['uv', ['--version']],
    ['code-review-graph', ['--version']],
    ['uv', ['--version']],
  ]);
});

test('ensureCrg installs pinned CRG when CLI is missing and uv is available', () => {
  const calls = [], warnings = [];
  const execute = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'code-review-graph') throw Object.assign(Error('missing'), { code: 'ENOENT' });
    return 'uv 0.5.0';
  };
  assert.deepEqual(probeCrg({ execute }), { action: 'install' });
  calls.length = 0;
  ensureCrg({ execute, warn: msg => warnings.push(msg) });
  assert.deepEqual(calls, [
    ['code-review-graph', ['--version']],
    ['uv', ['--version']],
    ['uv', ['tool', 'install', '--no-config', '--default-index', 'https://pypi.org/simple', 'code-review-graph==2.4.0.1']],
  ]);
  assert.deepEqual(warnings, []);
});

test('ensureCrg warns without throwing when installCrg fails', () => {
  const warnings = [];
  const execute = (cmd, args) => {
    if (cmd === 'code-review-graph') throw Object.assign(Error('missing'), { code: 'ENOENT' });
    if (args[0] === '--version') return 'uv 0.5.0';
    throw Error('network down');
  };
  assert.doesNotThrow(() => ensureCrg({ execute, warn: msg => warnings.push(msg) }));
  assert.deepEqual(warnings, ['CRG setup skipped: network down. Run node kit.mjs install-crg to retry.']);
});
