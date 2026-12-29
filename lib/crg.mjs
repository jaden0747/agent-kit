import { run } from './exec.mjs';

const version = '2.4.0.1';
const versionRe = /^(?:code-review-graph\s+)?(\d+(?:\.\d+)+\S*)$/;

export function installCrg(execute = run) {
  try {
    execute('uv', ['tool', 'install', '--no-config', '--default-index', 'https://pypi.org/simple', `code-review-graph==${version}`]);
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('Install uv and make sure it is on PATH before running install-crg.');
    throw error;
  }
}

export function probeCrg({ execute = run, skip = false } = {}) {
  if (skip) return { action: 'skipped' };
  let installed;
  try {
    installed = execute('code-review-graph', ['--version']).match(versionRe)?.[1];
  } catch {
    installed = undefined;
  }
  if (installed === version) return { action: 'ready', version: installed };
  if (installed) return { action: 'ready', version: installed, outdated: true };
  try {
    execute('uv', ['--version']);
  } catch {
    return { action: 'no-uv' };
  }
  return { action: 'install' };
}

export function ensureCrg({ execute = run, skip = false, warn = console.warn } = {}) {
  const probe = probeCrg({ execute, skip });
  if (probe.action === 'skipped' || probe.action === 'ready') return;
  if (probe.action === 'no-uv') {
    warn('CRG setup skipped: install uv and run node kit.mjs install-crg later.');
    return;
  }
  try {
    installCrg(execute);
  } catch (error) {
    warn(`CRG setup skipped: ${error.message}. Run node kit.mjs install-crg to retry.`);
  }
}

export function checkCrg(execute, report) {
  let installed;
  try {
    installed = execute('code-review-graph', ['--version']).match(versionRe)?.[1];
  } catch {
    report('WARN', 'Optional code-review-graph --version failed. Check PATH or run node kit.mjs install-crg.');
    return;
  }
  if (installed === version) report('OK', `code-review-graph ${version}`);
  else report('WARN', `Optional code-review-graph ${installed ?? 'version unknown'} (kit tested with ${version})`);
}
