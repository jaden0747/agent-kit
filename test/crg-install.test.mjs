import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkCrg, installCrg } from '../lib/crg.mjs';

test('installCrg runs only the pinned uv tool install and surfaces missing uv', () => {
  const calls = [];
  installCrg((...args) => calls.push(args));
  assert.deepEqual(calls, [['uv', ['tool', 'install', 'code-review-graph==2.4.0.1']]]);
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
