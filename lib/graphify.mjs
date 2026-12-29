import { run } from './exec.mjs';

const version = '0.9.137';
const versionRe = /^(?:graphify(?:y)?\s+)?v?(\d+(?:\.\d+)+\S*)$/;

export function installGraphify(execute = run) {
  try {
    execute('uv', ['tool', 'install', '--no-config', '--default-index', 'https://pypi.org/simple', `graphifyy==${version}`]);
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('Install uv and make sure it is on PATH before running install-graphify.');
    throw error;
  }
}

export function probeGraphify({ execute = run, skip = false } = {}) {
  if (skip) return { action: 'skipped' };
  let installed;
  try {
    installed = execute('graphify', ['--version']).match(versionRe)?.[1];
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

export function ensureGraphify({ execute = run, skip = false, warn = console.warn } = {}) {
  const probe = probeGraphify({ execute, skip });
  if (probe.action === 'skipped' || probe.action === 'ready') return;
  if (probe.action === 'no-uv') {
    warn('Graphify setup skipped: install uv and run node kit.mjs install-graphify later.');
    return;
  }
  try {
    installGraphify(execute);
  } catch (error) {
    warn(`Graphify setup skipped: ${error.message}. Run node kit.mjs install-graphify to retry.`);
  }
}

export function checkGraphify(execute, report) {
  let installed;
  try {
    installed = execute('graphify', ['--version']).match(versionRe)?.[1];
  } catch {
    report('WARN', 'Optional graphify --version failed. Check PATH or run node kit.mjs install-graphify.');
    return;
  }
  if (installed === version) report('OK', `graphify ${version}`);
  else report('WARN', `Optional graphify ${installed ?? 'version unknown'} (kit tested with ${version})`);
}
