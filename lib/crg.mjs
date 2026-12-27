import { run } from './exec.mjs';

const version = '2.4.0.1';

export function installCrg(execute = run) {
  try {
    execute('uv', ['tool', 'install', `code-review-graph==${version}`]);
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('Install uv and make sure it is on PATH before running install-crg.');
    throw error;
  }
}

export function checkCrg(execute, report) {
  let installed;
  try {
    installed = execute('code-review-graph', ['--version']).match(/^(?:code-review-graph\s+)?(\d+(?:\.\d+)+\S*)$/)?.[1];
  } catch {
    report('WARN', 'Optional code-review-graph --version failed. Check PATH or run node kit.mjs install-crg.');
    return;
  }
  if (installed === version) report('OK', `code-review-graph ${version}`);
  else report('WARN', `Optional code-review-graph ${installed ?? 'version unknown'} (kit tested with ${version})`);
}
