import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { probePi } from './bootstrap.mjs';
import { home, manifest, repo } from './context.mjs';
import { execAsync } from './exec.mjs';
import { json } from './fsutil.mjs';
import { loadManifest } from './manifest.mjs';
import { EXACT_VERSION_RE, pkgName } from './packages.mjs';
import {
  PI_CLI_PACKAGE,
  RISK_ORDER,
  checkPiCoreSync,
  classifySemverBump,
  compareSemver,
  getPluginContract,
} from './plugin-contracts.mjs';

export async function fetchNpmLatestVersion(pkg, { execFn = execAsync, cwd = home, timeout = 15000 } = {}) {
  const raw = await execFn('npm', ['view', pkg, 'version'], {
    cwd,
    encoding: 'utf8',
    timeout,
  });
  const latest = String(raw ?? '').trim().split(/\r?\n/).pop()?.trim() ?? '';
  if (!EXACT_VERSION_RE.test(latest)) {
    throw Error(`Unexpected npm version output for ${pkg}: ${JSON.stringify(latest)}`);
  }
  return latest;
}

export async function fetchNpmVersionExists(pkg, ver, { execFn = execAsync, cwd = home, timeout = 15000 } = {}) {
  const raw = await execFn('npm', ['view', `${pkg}@${ver}`, 'version'], {
    cwd,
    encoding: 'utf8',
    timeout,
  });
  const found = String(raw ?? '').trim().split(/\r?\n/).pop()?.trim() ?? '';
  if (found !== ver) {
    throw Error(`Version ${pkg}@${ver} was not found on npm`);
  }
  return found;
}

function summarizeVersionStatus(current, latest) {
  const cmp = compareSemver(latest, current);
  if (cmp === 0) return { status: 'up-to-date', updateType: 'none' };
  if (cmp < 0) return { status: 'ahead', updateType: 'downgrade' };
  return { status: 'outdated', updateType: classifySemverBump(current, latest) };
}

export async function computeOutdated({
  manifestPath = manifest,
  packageJsonPath = join(repo, 'package.json'),
  fetchLatest = fetchNpmLatestVersion,
  probePiFn = probePi,
} = {}) {
  const kit = loadManifest(manifestPath, { warn: false });
  const pkgJson = existsSync(packageJsonPath) ? json(packageJsonPath) : null;
  const piSync = pkgJson ? checkPiCoreSync(kit, pkgJson) : { ok: true, kitPi: kit.pi, mismatches: [] };

  let installedPi = null;
  try {
    installedPi = probePiFn(kit.pi, { skipUpdate: true }).version;
  } catch {
    installedPi = null;
  }

  const piLookup = fetchLatest(PI_CLI_PACKAGE)
    .then(latest => ({ latest, error: null }))
    .catch(error => ({ latest: null, error: error?.message ?? String(error) }));

  const pluginEntries = kit.settings.packages.map(spec => {
    const name = pkgName(spec);
    const current = spec.slice(`npm:${name}@`.length);
    const contract = getPluginContract(name);
    return { spec, name, current, contract };
  });

  const [piResult, ...pluginResults] = await Promise.all([
    piLookup,
    ...pluginEntries.map(entry =>
      fetchLatest(entry.name)
        .then(latest => ({ entry, latest, error: null }))
        .catch(error => ({ entry, latest: null, error: error?.message ?? String(error) })),
    ),
  ]);

  let piReport;
  if (piResult.error) {
    piReport = {
      package: PI_CLI_PACKAGE,
      kit: kit.pi,
      installed: installedPi,
      latest: null,
      updateType: 'unknown',
      status: 'error',
      devDepsInSync: piSync.ok,
      devDepMismatches: piSync.mismatches,
      error: piResult.error,
    };
  } else {
    const { status, updateType } = summarizeVersionStatus(kit.pi, piResult.latest);
    piReport = {
      package: PI_CLI_PACKAGE,
      kit: kit.pi,
      installed: installedPi,
      latest: piResult.latest,
      updateType,
      status,
      devDepsInSync: piSync.ok,
      devDepMismatches: piSync.mismatches,
      error: null,
    };
  }

  const plugins = pluginResults.map(({ entry, latest, error }) => {
    const { spec, name, current, contract } = entry;
    if (error) {
      return {
        name,
        spec,
        current,
        latest: null,
        updateType: 'unknown',
        risk: contract.risk,
        safeAutoBump: false,
        status: 'error',
        notes: contract.notes,
        error,
      };
    }
    const { status, updateType } = summarizeVersionStatus(current, latest);
    const safeAutoBump =
      status === 'outdated' &&
      (contract.risk === 'standard' || contract.risk === 'light') &&
      (updateType === 'patch' || updateType === 'minor');
    return {
      name,
      spec,
      current,
      latest,
      updateType,
      risk: contract.risk,
      safeAutoBump,
      status,
      notes: contract.notes,
      error: null,
    };
  });

  plugins.sort((a, b) => {
    const outDiff = Number(b.status === 'outdated') - Number(a.status === 'outdated');
    if (outDiff) return outDiff;
    const riskDiff = (RISK_ORDER[a.risk] ?? 99) - (RISK_ORDER[b.risk] ?? 99);
    if (riskDiff) return riskDiff;
    return a.name.localeCompare(b.name);
  });

  const hasErrors = piReport.status === 'error' || plugins.some(p => p.status === 'error');
  const hasUpdates = piReport.status === 'outdated' || plugins.some(p => p.status === 'outdated');

  return {
    hasUpdates,
    hasErrors,
    pi: piReport,
    plugins,
  };
}

export function formatOutdatedReport(report) {
  const lines = [];
  const outdatedPlugins = report.plugins.filter(p => p.status === 'outdated');
  const safeCount = outdatedPlugins.filter(p => p.safeAutoBump).length;

  if (report.pi.status === 'outdated') {
    lines.push(`Pi: ${report.pi.kit} -> ${report.pi.latest} [${report.pi.updateType}]`);
  } else if (report.pi.status === 'error') {
    lines.push(`Pi: ${report.pi.kit} (lookup failed: ${report.pi.error})`);
  } else if (report.pi.status === 'ahead') {
    lines.push(`Pi: ${report.pi.kit} (ahead of npm latest ${report.pi.latest})`);
  } else {
    lines.push(`Pi: ${report.pi.kit} (up to date)`);
  }
  if (!report.pi.devDepsInSync) {
    const drift = report.pi.devDepMismatches.map(m => `${m.name}=${m.actual ?? 'missing'}`).join(', ');
    lines.push(`  Warning: package.json devDependencies out of sync with kit.json (${drift})`);
  }

  lines.push('Plugins:');
  if (!report.plugins.length) {
    lines.push('  (none)');
  } else {
    const nameWidth = Math.max(...report.plugins.map(p => p.name.length));
    for (const plugin of report.plugins) {
      const padName = plugin.name.padEnd(nameWidth);
      if (plugin.status === 'outdated') {
        const tag = plugin.safeAutoBump ? `${plugin.risk}, safe` : plugin.risk;
        lines.push(`  ${padName}  ${plugin.current} -> ${plugin.latest}  [${plugin.updateType}]  (${tag})`);
      } else if (plugin.status === 'error') {
        lines.push(`  ${padName}  ${plugin.current}  error (${plugin.error})`);
      } else if (plugin.status === 'ahead') {
        lines.push(`  ${padName}  ${plugin.current}  ahead of ${plugin.latest}  (${plugin.risk})`);
      } else {
        lines.push(`  ${padName}  ${plugin.current}  up to date  (${plugin.risk})`);
      }
    }
  }

  if (report.hasUpdates) {
    lines.push('');
    if (safeCount > 0) {
      lines.push(`Tip: preview safe bumps with: node kit.mjs bump --all-safe --dry-run`);
    }
    const manualTargets = outdatedPlugins.filter(p => !p.safeAutoBump).map(p => p.name);
    if (report.pi.status === 'outdated') manualTargets.unshift('pi');
    if (manualTargets.length) {
      lines.push(`Tip: preview coupled/patched/core bump with: node kit.mjs bump ${manualTargets[0]} --dry-run`);
    }
  } else if (!report.hasErrors) {
    lines.push('', 'All pinned packages and Pi are up to date.');
  }

  return lines.join('\n');
}

export async function outdated(args = [], opts = {}) {
  const jsonOutput = args.includes('--json');
  const report = await computeOutdated(opts);
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatOutdatedReport(report));
  }
  if (report.hasErrors) return 2;
  return report.hasUpdates ? 1 : 0;
}
