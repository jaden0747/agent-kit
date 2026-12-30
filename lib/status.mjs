import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { probePi } from './bootstrap.mjs';
import { codexRel, preferences, repo, roots, stateFile } from './context.mjs';
import { normalize, stat } from './fsutil.mjs';
import { packageFilterMatches, pkgName, pluginVersion } from './packages.mjs';
import { resolveRootDir } from './paths.mjs';
import { computeInstallPlan } from './plan.mjs';
import { files } from './resources.mjs';

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function gitRead(args) {
  return execFileSync('git', ['-C', repo, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function probeRepo() {
  try {
    if (gitRead(['rev-parse', '--is-inside-work-tree']) !== 'true') {
      return { isGitRepo: false, branch: null, dirty: 0, hasUpstream: false, ahead: null, behind: null };
    }
  } catch {
    return { isGitRepo: false, branch: null, dirty: 0, hasUpstream: false, ahead: null, behind: null };
  }

  let branch = null;
  try {
    branch = gitRead(['rev-parse', '--abbrev-ref', 'HEAD']) || null;
  } catch {
    try {
      branch = gitRead(['symbolic-ref', '--short', 'HEAD']) || null;
    } catch {
      branch = null;
    }
  }

  let dirty = 0;
  try {
    const out = execFileSync('git', ['-C', repo, 'status', '--porcelain'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    dirty = out.split(/\r?\n/).filter(Boolean).length;
  } catch {
    dirty = 0;
  }

  let hasUpstream = false;
  let ahead = null;
  let behind = null;
  try {
    const counts = gitRead(['rev-list', '--left-right', '--count', '@{u}...HEAD']);
    const [behindStr, aheadStr] = counts.split(/\s+/);
    const b = Number(behindStr);
    const a = Number(aheadStr);
    if (Number.isInteger(b) && Number.isInteger(a)) {
      hasUpstream = true;
      behind = b;
      ahead = a;
    }
  } catch {
    hasUpstream = false;
  }

  return { isGitRepo: true, branch, dirty, hasUpstream, ahead, behind };
}

function preferenceDiffers(key, localVal, kitVal) {
  if (key === 'compaction' && isPlainObject(kitVal)) {
    if (!isPlainObject(localVal)) return true;
    return !isDeepStrictEqual(localVal, { ...localVal, ...kitVal });
  }
  return !isDeepStrictEqual(localVal, kitVal);
}

export function computeStatus() {
  const plan = computeInstallPlan(['--offline'], { warn: false });
  const repoInfo = probeRepo();

  const piProbe = probePi(plan.pi, { skipUpdate: true });
  const piInfo = {
    installed: piProbe.version,
    kit: plan.pi,
    status: !piProbe.found ? 'not installed' : piProbe.matchesKit ? 'ok' : 'version drift',
  };

  const rawPackages = Array.isArray(plan.local.packages) ? plan.local.packages : [];
  const configuredSpecs = rawPackages.map(pkg => pkg?.source ?? pkg);
  const managedPlugins = [];
  for (const spec of plan.config.packages) {
    const name = pkgName(spec);
    const kitVersion = spec.slice(`npm:${name}@`.length);
    let installedVersion = null;
    try {
      installedVersion = pluginVersion(name);
    } catch {
      installedVersion = null;
    }
    const matchingEntries = rawPackages.filter(pkg => pkgName(pkg?.source ?? pkg) === name);
    const configured = matchingEntries.length === 1 &&
      (matchingEntries[0]?.source ?? matchingEntries[0]) === spec &&
      packageFilterMatches(matchingEntries[0], name);
    let status;
    if (!installedVersion) status = 'missing';
    else if (installedVersion !== kitVersion) status = 'version drift';
    else if (!configured) status = 'not configured';
    else status = 'ok';
    managedPlugins.push({ spec, name, kit: kitVersion, installed: installedVersion, status });
  }

  const unmanagedPlugins = configuredSpecs
    .filter(src => {
      const name = pkgName(src);
      return !name || (!plan.managed.has(name) && !plan.retiredPackages.has(name));
    })
    .map(src => (typeof src === 'string' ? src : JSON.stringify(src)))
    .sort();

  const retiredPlugins = plan.packagesToRemove.map(name => `npm:${name}`);

  const stateMtimeMs = stat(stateFile)?.mtimeMs ?? null;
  const outdated = [];
  const missing = [];
  for (const change of plan.changes) {
    if (change.rel === '.pi/agent/settings.json') continue;
    if (change.old === undefined) {
      missing.push(change.rel);
    } else {
      const targetMtimeMs = stat(change.path)?.mtimeMs ?? null;
      const isUserEditable = plan.currentFileSet.has(change.rel) || change.rel === codexRel;
      const hint = isUserEditable && stateMtimeMs !== null && targetMtimeMs !== null && targetMtimeMs > stateMtimeMs
        ? 'local edit'
        : 'kit ahead';
      outdated.push({ path: change.rel, hint });
    }
  }
  outdated.sort((a, b) => a.path.localeCompare(b.path));
  missing.sort();

  const orphaned = plan.filesToRemove.map(file => file.rel).sort();

  const stateFiles = new Set((plan.prevState.files ?? []).map(normalize));
  const untracked = [];
  const warnings = [];
  for (const root of Object.values(roots)) {
    const dir = resolveRootDir(root);
    try {
      for (const file of files(dir, root)) {
        const rel = normalize(join(root, file));
        if (!plan.currentFileSet.has(rel) && !stateFiles.has(rel)) {
          untracked.push(rel);
        }
      }
    } catch (error) {
      warnings.push(`${root}: ${error?.message ?? String(error)}`);
    }
  }
  untracked.sort();

  const settingsDrift = [];
  for (const key of preferences) {
    if (!Object.hasOwn(plan.config, key) || plan.config[key] === undefined) continue;
    const hasLocal = Object.hasOwn(plan.local, key);
    const localVal = hasLocal ? plan.local[key] : undefined;
    const kitVal = plan.config[key];
    if (preferenceDiffers(key, localVal, kitVal)) {
      settingsDrift.push({ key, local: hasLocal ? localVal : null, kit: kitVal });
    }
  }

  const hasDrift =
    piInfo.status !== 'ok' ||
    managedPlugins.some(p => p.status !== 'ok') ||
    retiredPlugins.length > 0 ||
    outdated.length > 0 ||
    missing.length > 0 ||
    orphaned.length > 0 ||
    untracked.length > 0 ||
    warnings.length > 0 ||
    settingsDrift.length > 0;

  return {
    inSync: !hasDrift,
    repo: repoInfo,
    pi: piInfo,
    plugins: {
      managed: managedPlugins,
      unmanaged: unmanagedPlugins,
      retired: retiredPlugins,
    },
    files: {
      outdated,
      missing,
      orphaned,
      untracked,
      warnings,
    },
    settings: {
      drift: settingsDrift,
    },
  };
}

function formatValue(value) {
  if (value === null || value === undefined) return '(unset)';
  return JSON.stringify(value);
}

export function formatStatusReport(report) {
  const lines = [`Status: ${report.inSync ? 'in sync' : 'drift detected'}`];

  if (!report.repo.isGitRepo) {
    lines.push('Repo: not a git repository');
  } else {
    const branch = report.repo.branch ?? 'HEAD';
    const dirtyText = report.repo.dirty === 0 ? 'clean' : `${report.repo.dirty} dirty`;
    const upstreamText = report.repo.hasUpstream
      ? `${report.repo.ahead} ahead, ${report.repo.behind} behind upstream (as of last fetch)`
      : 'no upstream configured';
    lines.push(`Repo: ${branch} | ${dirtyText} | ${upstreamText}`);
  }

  if (report.pi.status === 'ok') {
    lines.push(`Pi: ${report.pi.installed} (matches kit ${report.pi.kit})`);
  } else if (report.pi.status === 'not installed') {
    lines.push(`Pi: not installed (kit ${report.pi.kit})`);
  } else {
    lines.push(`Pi: ${report.pi.installed} (kit ${report.pi.kit}; version drift)`);
  }

  lines.push('Plugins:');
  if (!report.plugins.managed.length && !report.plugins.unmanaged.length && !report.plugins.retired.length) {
    lines.push('  (none)');
  } else {
    for (const plugin of report.plugins.managed) {
      if (plugin.status === 'version drift') {
        lines.push(`  ${plugin.spec}  version drift (installed ${plugin.installed}, kit ${plugin.kit})`);
      } else {
        lines.push(`  ${plugin.spec}  ${plugin.status}`);
      }
    }
    if (report.plugins.unmanaged.length) {
      lines.push(`  unmanaged (${report.plugins.unmanaged.length}): ${report.plugins.unmanaged.join(', ')}`);
    }
    if (report.plugins.retired.length) {
      lines.push(`  retired (${report.plugins.retired.length}): ${report.plugins.retired.join(', ')}`);
    }
  }

  const { outdated, missing, orphaned, untracked, warnings } = report.files;
  lines.push('Files:');
  if (!outdated.length && !missing.length && !orphaned.length && !untracked.length && !warnings.length) {
    lines.push('  in sync');
  } else {
    if (outdated.length) {
      lines.push(`  outdated (${outdated.length}):`);
      for (const item of outdated) {
        const detail = item.hint === 'local edit' ? 'local edit - likely capture' : 'kit ahead - run update';
        lines.push(`    ${item.path} (${detail})`);
      }
    }
    if (missing.length) {
      lines.push(`  missing (${missing.length}):`);
      for (const rel of missing) lines.push(`    ${rel}`);
    }
    if (orphaned.length) {
      lines.push(`  orphaned (${orphaned.length}):`);
      for (const rel of orphaned) lines.push(`    ${rel}`);
    }
    if (untracked.length) {
      lines.push(`  untracked (${untracked.length}):`);
      for (const rel of untracked) lines.push(`    ${rel}`);
    }
    if (warnings.length) {
      lines.push(`  warnings (${warnings.length}):`);
      for (const warning of warnings) lines.push(`    ${warning}`);
    }
  }

  lines.push('Settings:');
  if (!report.settings.drift.length) {
    lines.push('  in sync');
  } else {
    for (const item of report.settings.drift) {
      lines.push(`  ${item.key}: local ${formatValue(item.local)}, kit ${formatValue(item.kit)}`);
    }
  }

  return lines.join('\n');
}

export function status(args = []) {
  const jsonOutput = args.includes('--json');
  const report = computeStatus();
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatStatusReport(report));
  }
  return report.inSync ? 0 : 1;
}
