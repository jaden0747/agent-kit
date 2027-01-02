import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probePi } from './bootstrap.mjs';
import { home, manifest, npmDir, repo } from './context.mjs';
import { execAsync, run } from './exec.mjs';
import { format, json, stat, write } from './fsutil.mjs';
import { loadManifest, validateManifest } from './manifest.mjs';
import { computeOutdated, fetchNpmLatestVersion, fetchNpmVersionExists } from './outdated.mjs';
import { EXACT_VERSION_RE, pkgName } from './packages.mjs';
import {
  PI_CLI_PACKAGE,
  PI_CORE_PACKAGES,
  checkPiCoreSync,
  classifySemverBump,
  getPluginContract,
  verifyPluginDirectory,
} from './plugin-contracts.mjs';

const PI_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const BUMP_FLAGS = new Set(['--all-safe', '--dry-run', '--no-check']);

export function parseBumpArgs(args = []) {
  const targets = [];
  let allSafe = false;
  let dryRun = false;
  let noCheck = false;

  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (!BUMP_FLAGS.has(arg)) throw Error(`Unknown argument(s) for bump: ${arg}`);
      if (arg === '--all-safe') allSafe = true;
      else if (arg === '--dry-run') dryRun = true;
      else if (arg === '--no-check') noCheck = true;
    } else {
      targets.push(arg);
    }
  }

  if (allSafe && targets.length) {
    throw Error('Cannot combine --all-safe with explicit targets.');
  }
  if (!allSafe && !targets.length) {
    throw Error('Specify one or more targets (e.g. pi, pi-openui, pi-vimify@0.11.0) or pass --all-safe.');
  }

  return { targets, allSafe, dryRun, noCheck };
}

export function parseTargetSpec(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw Error(`Invalid target spec: ${raw}`);
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith('npm:') ? trimmed.slice(4) : trimmed;

  const atIdx = stripped.lastIndexOf('@');
  let name;
  let requestedVersion = null;
  if (atIdx > 0) {
    name = stripped.slice(0, atIdx);
    requestedVersion = stripped.slice(atIdx + 1);
  } else {
    name = stripped;
  }

  if (name === 'pi' || name === PI_CLI_PACKAGE) {
    if (requestedVersion !== null && !PI_SEMVER_RE.test(requestedVersion)) {
      throw Error(`Invalid Pi version ${JSON.stringify(requestedVersion)} (expected exact "<x.y.z>")`);
    }
    return { kind: 'pi', name: 'pi', requestedVersion };
  }

  const parsedName = pkgName(`npm:${name}`);
  if (!parsedName || parsedName !== name) {
    throw Error(`Invalid plugin target: ${raw}`);
  }
  if (requestedVersion !== null && !EXACT_VERSION_RE.test(requestedVersion)) {
    throw Error(`Invalid exact version for ${parsedName}: ${JSON.stringify(requestedVersion)}`);
  }
  return { kind: 'plugin', name: parsedName, requestedVersion };
}

export function rewritePatchSupportedVersion(source, oldVersion, newVersion) {
  const before = `export const SUPPORTED_VERSION = '${oldVersion}';`;
  const after = `export const SUPPORTED_VERSION = '${newVersion}';`;
  if (source.includes(after)) return source;
  if (source.split(before).length !== 2) {
    throw Error(`Could not locate SUPPORTED_VERSION = '${oldVersion}' for update`);
  }
  return source.replace(before, () => after);
}

export async function stagePluginPackage(name, version, { execFn = execAsync, timeout = 120000 } = {}) {
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-kit-stage-')));
  try {
    await execFn(
      'npm',
      [
        'install',
        '--prefix',
        '.',
        '--no-save',
        '--no-package-lock',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        `${name}@${version}`,
      ],
      { cwd: tempDir, encoding: 'utf8', timeout },
    );
    const pkgDir = join(tempDir, 'node_modules', ...name.split('/'));
    if (!existsSync(join(pkgDir, 'package.json'))) {
      throw Error(`Staged package ${name}@${version} did not produce node_modules/${name}/package.json`);
    }
    return { tempDir, pkgDir };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function captureSnapshot(filePath) {
  if (!existsSync(filePath)) return { path: filePath, existed: false, content: null, mode: 0o600 };
  return {
    path: filePath,
    existed: true,
    content: readFileSync(filePath),
    mode: stat(filePath).mode & 0o777,
  };
}

function restoreSnapshots(snapshots) {
  const errors = [];
  for (const snap of snapshots) {
    try {
      if (snap.existed) {
        write(snap.path, snap.content, snap.mode);
      } else if (existsSync(snap.path)) {
        unlinkSync(snap.path);
      }
    } catch (error) {
      errors.push(`restore ${snap.path}: ${error?.message ?? String(error)}`);
    }
  }
  return errors;
}

export async function bump(args = [], deps = {}) {
  const { targets, allSafe, dryRun, noCheck } = parseBumpArgs(args);

  const repoDir = deps.repoDir ?? repo;
  const manifestPath = deps.manifestPath ?? manifest;
  const packageJsonPath = deps.packageJsonPath ?? join(repoDir, 'package.json');
  const packageLockPath = deps.packageLockPath ?? join(repoDir, 'package-lock.json');
  const npmModulesDir = deps.npmModulesDir ?? join(npmDir, 'node_modules');
  const fetchLatest = deps.fetchLatest ?? fetchNpmLatestVersion;
  const verifyNpmVersion = deps.verifyNpmVersion ?? fetchNpmVersionExists;
  const stagePlugin = deps.stagePlugin ?? stagePluginPackage;
  const runCmd = deps.runCmd ?? run;
  const probePiFn = deps.probePiFn ?? probePi;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const applyInstall = deps.applyInstall ?? (() =>
    runCmd(process.execPath, [join(repoDir, 'kit.mjs'), 'install', '--no-pi-update', '--no-herdr', '--no-rtk'], repoDir));

  const kit = loadManifest(manifestPath, { warn: false });
  const pinnedMap = new Map();
  for (let i = 0; i < kit.settings.packages.length; i++) {
    const spec = kit.settings.packages[i];
    const name = pkgName(spec);
    pinnedMap.set(name, { index: i, spec, version: spec.slice(`npm:${name}@`.length) });
  }

  const plan = { pi: null, plugins: [] };
  const skipped = [];

  if (allSafe) {
    const report = await computeOutdated({ manifestPath, packageJsonPath, fetchLatest, probePiFn });
    if (report.hasErrors) {
      const failed = [
        ...(report.pi.status === 'error' ? [`pi (${report.pi.error})`] : []),
        ...report.plugins.filter(p => p.status === 'error').map(p => `${p.name} (${p.error})`),
      ];
      throw Error(`Failed to query npm versions for: ${failed.join(', ')}`);
    }
    const safePlugins = report.plugins.filter(p => p.safeAutoBump);
    if (!safePlugins.length) {
      log('All safe plugins are already up to date.');
      const otherOutdated = report.plugins.filter(p => p.status === 'outdated' && !p.safeAutoBump);
      if (report.pi.status === 'outdated' || otherOutdated.length) {
        log('Run `node kit.mjs outdated` to inspect coupled, patched, major, or Pi core updates.');
      }
      return { ok: true, dryRun, changed: [], skipped: [] };
    }
    for (const p of safePlugins) {
      plan.plugins.push({
        name: p.name,
        from: p.current,
        to: p.latest,
        updateType: p.updateType,
        contract: getPluginContract(p.name),
        verification: null,
      });
    }
  } else {
    const seen = new Set();
    for (const rawTarget of targets) {
      const parsed = parseTargetSpec(rawTarget);
      if (seen.has(parsed.name)) throw Error(`Duplicate target: ${parsed.name}`);
      seen.add(parsed.name);

      if (parsed.kind === 'pi') {
        const toVersion = parsed.requestedVersion ?? await fetchLatest(PI_CLI_PACKAGE);
        if (!PI_SEMVER_RE.test(toVersion)) {
          throw Error(`Latest Pi version ${JSON.stringify(toVersion)} is not an exact "<x.y.z>" release`);
        }
        const pkgJson = existsSync(packageJsonPath) ? json(packageJsonPath) : null;
        const alreadySynced = !pkgJson || checkPiCoreSync({ pi: toVersion }, pkgJson).ok;
        if (toVersion === kit.pi && alreadySynced) {
          skipped.push({ name: 'pi', version: kit.pi, reason: 'already at target version' });
          continue;
        }
        plan.pi = {
          from: kit.pi,
          to: toVersion,
          updateType: classifySemverBump(kit.pi, toVersion),
        };
      } else {
        const currentEntry = pinnedMap.get(parsed.name);
        if (!currentEntry) {
          throw Error(`Plugin ${JSON.stringify(parsed.name)} is not managed in kit.json settings.packages`);
        }
        const toVersion = parsed.requestedVersion ?? await fetchLatest(parsed.name);
        if (toVersion === currentEntry.version) {
          skipped.push({ name: parsed.name, version: currentEntry.version, reason: 'already at target version' });
          continue;
        }
        plan.plugins.push({
          name: parsed.name,
          from: currentEntry.version,
          to: toVersion,
          updateType: classifySemverBump(currentEntry.version, toVersion),
          contract: getPluginContract(parsed.name),
          verification: null,
        });
      }
    }
  }

  if (!plan.pi && !plan.plugins.length) {
    for (const item of skipped) log(`Skipping ${item.name}: ${item.reason} (${item.version})`);
    log('Nothing to bump.');
    return { ok: true, dryRun, changed: [], skipped };
  }

  // Phase 1: Isolated staging and pre-flight verification (zero mutations to repo or ~/.pi/agent).
  const preflightErrors = [];
  log(`Pre-flight staging (${dryRun ? 'dry-run' : 'live'}):`);

  if (plan.pi) {
    if (plan.pi.updateType === 'downgrade') {
      warn(`Warning: downgrading Pi from ${plan.pi.from} to ${plan.pi.to}`);
    }
    if (!existsSync(packageJsonPath)) {
      preflightErrors.push(`pi: missing ${packageJsonPath}`);
    } else {
      try {
        json(packageJsonPath);
      } catch (error) {
        preflightErrors.push(`pi: invalid package.json (${error.message})`);
      }
    }
    for (const corePkg of PI_CORE_PACKAGES) {
      try {
        await verifyNpmVersion(corePkg, plan.pi.to);
      } catch (error) {
        preflightErrors.push(`pi: ${corePkg}@${plan.pi.to} unavailable (${error.message})`);
      }
    }
    const piOk = !preflightErrors.some(msg => msg.startsWith('pi:'));
    log(`  pi  ${plan.pi.from} -> ${plan.pi.to}  [${plan.pi.updateType}]  ${piOk ? 'OK (all 3 @earendil-works/pi-* packages found)' : 'FAIL'}`);
  }

  for (const item of plan.plugins) {
    if (item.updateType === 'downgrade') {
      warn(`Warning: downgrading ${item.name} from ${item.from} to ${item.to}`);
    }
    let staged;
    try {
      staged = await stagePlugin(item.name, item.to);
      const verification = verifyPluginDirectory(item.name, staged.pkgDir, {
        expectedVersion: item.to,
        allowAnyPatchVersion: true,
      });
      item.verification = verification;
      if (!verification.ok) {
        for (const errMsg of verification.errors) preflightErrors.push(`${item.name}: ${errMsg}`);
        log(`  ${item.name}  ${item.from} -> ${item.to}  [${item.updateType}] (${item.contract.risk})  FAIL`);
        for (const errMsg of verification.errors) log(`    - ${errMsg}`);
      } else {
        const patchNote = verification.patchResult
          ? verification.patchResult.versionSupported
            ? `, patch ok`
            : `, patch matches cleanly (will update ${item.contract.patch.moduleRel})`
          : '';
        log(`  ${item.name}  ${item.from} -> ${item.to}  [${item.updateType}] (${item.contract.risk})  OK${patchNote}`);
      }
    } catch (error) {
      const msg = error?.message ?? String(error);
      preflightErrors.push(`${item.name}: staging failed (${msg})`);
      log(`  ${item.name}  ${item.from} -> ${item.to}  [${item.updateType}] (${item.contract.risk})  FAIL`);
      log(`    - staging failed: ${msg}`);
    } finally {
      if (staged?.tempDir) rmSync(staged.tempDir, { recursive: true, force: true });
    }
  }

  if (preflightErrors.length) {
    throw Error(`Pre-flight failed (${preflightErrors.length} issue${preflightErrors.length === 1 ? '' : 's'}); no files or plugins were modified.\n  - ${preflightErrors.join('\n  - ')}`);
  }

  if (dryRun) {
    log('Dry run: all pre-flight checks passed; no files modified.');
    return { ok: true, dryRun: true, changed: [], skipped, plan };
  }

  // Phase 2: Snapshot, apply, verify, and automatically roll back on any failure.
  const snapshots = [captureSnapshot(manifestPath)];
  const patchUpdates = [];
  for (const item of plan.plugins) {
    const patch = item.contract.patch;
    const pr = item.verification?.patchResult;
    if (patch && pr?.ok && !pr.versionSupported) {
      const patchPath = join(repoDir, patch.moduleRel);
      snapshots.push(captureSnapshot(patchPath));
      patchUpdates.push({
        name: item.name,
        path: patchPath,
        oldVersion: pr.supportedVersion,
        newVersion: item.to,
      });
    }
  }
  const lockExistedBefore = existsSync(packageLockPath);
  if (plan.pi) {
    snapshots.push(captureSnapshot(packageJsonPath));
    if (lockExistedBefore) snapshots.push(captureSnapshot(packageLockPath));
  }

  let prevInstalledPi = null;
  if (plan.pi) {
    try {
      prevInstalledPi = probePiFn(kit.pi, { skipUpdate: true }).version;
    } catch {
      prevInstalledPi = null;
    }
  }

  let mutatedLockOrModules = false;
  let mutatedLivePi = false;
  let mutatedLivePlugins = false;

  try {
    // 1. Update kit.json
    const updatedKit = structuredClone(kit);
    if (plan.pi) updatedKit.pi = plan.pi.to;
    for (const item of plan.plugins) {
      const idx = pinnedMap.get(item.name).index;
      updatedKit.settings.packages[idx] = `npm:${item.name}@${item.to}`;
    }
    const { errors: manifestErrors } = validateManifest(updatedKit);
    if (manifestErrors.length) throw Error(manifestErrors.join('\n'));
    write(manifestPath, format(updatedKit), 0o600);

    // 2. Update patch version allowlist for cleanly-matching patched plugins
    for (const upd of patchUpdates) {
      const src = readFileSync(upd.path, 'utf8');
      const nextSrc = rewritePatchSupportedVersion(src, upd.oldVersion, upd.newVersion);
      write(upd.path, nextSrc, stat(upd.path).mode & 0o777);
    }

    // 3. Sync package.json, lockfile, node_modules, and global Pi CLI if bumping Pi
    if (plan.pi) {
      const pkg = json(packageJsonPath);
      pkg.devDependencies = pkg.devDependencies ?? {};
      for (const corePkg of PI_CORE_PACKAGES) {
        pkg.devDependencies[corePkg] = plan.pi.to;
      }
      write(packageJsonPath, format(pkg), stat(packageJsonPath).mode & 0o777);

      mutatedLockOrModules = true;
      runCmd('npm', ['install', '--no-audit', '--no-fund'], repoDir);

      mutatedLivePi = true;
      runCmd('npm', ['install', '--global', `${PI_CLI_PACKAGE}@${plan.pi.to}`], home);
    }

    // 4. Apply kit install in a fresh process so updated kit.json and patch modules take effect
    mutatedLivePlugins = true;
    await applyInstall();

    // 5. Verify live installed plugin directories & applied patches
    for (const item of plan.plugins) {
      const liveDir = join(npmModulesDir, ...item.name.split('/'));
      const liveCheck = verifyPluginDirectory(item.name, liveDir, {
        expectedVersion: item.to,
        allowAnyPatchVersion: true,
      });
      if (!liveCheck.ok) {
        throw Error(`Live verification failed for ${item.name}: ${liveCheck.errors.join('; ')}`);
      }
      if (item.contract.patch && liveCheck.patchResult?.status !== 'already-patched') {
        throw Error(`Live patch verification failed for ${item.name}: expected already-patched, got ${liveCheck.patchResult?.status ?? 'none'}`);
      }
    }

    // 6. Run repo verification (typecheck + tests when node_modules exists, else tests)
    if (!noCheck) {
      if (existsSync(join(repoDir, 'node_modules'))) {
        runCmd('npm', ['run', 'check'], repoDir);
      } else {
        warn('Warning: node_modules not found in repo; running npm test only (run npm ci && npm run check for typecheck).');
        runCmd('npm', ['test'], repoDir);
      }
    }
  } catch (applyError) {
    warn(`Bump failed (${applyError?.message ?? String(applyError)}); rolling back...`);
    const rollbackErrors = restoreSnapshots(snapshots);

    if (mutatedLivePi && prevInstalledPi) {
      try {
        runCmd('npm', ['install', '--global', `${PI_CLI_PACKAGE}@${prevInstalledPi}`], home);
      } catch (e) {
        rollbackErrors.push(`restore global Pi ${prevInstalledPi}: ${e?.message ?? String(e)}`);
      }
    }

    if (mutatedLockOrModules) {
      try {
        if (lockExistedBefore) {
          runCmd('npm', ['ci', '--no-audit', '--no-fund'], repoDir);
        } else {
          runCmd('npm', ['install', '--no-audit', '--no-fund'], repoDir);
        }
      } catch (e) {
        rollbackErrors.push(`restore repo node_modules: ${e?.message ?? String(e)}`);
      }
    }

    if (mutatedLivePlugins) {
      try {
        await applyInstall();
      } catch (e) {
        rollbackErrors.push(`reinstall prior plugins: ${e?.message ?? String(e)}`);
      }
    }

    if (rollbackErrors.length) {
      throw Error(
        `Bump failed: ${applyError?.message ?? String(applyError)}\nRollback encountered errors:\n  - ${rollbackErrors.join('\n  - ')}`,
      );
    }
    log('Rollback complete: restored prior files and pinned versions.');
    throw applyError;
  }

  const changed = [
    ...(plan.pi ? [{ name: 'pi', from: plan.pi.from, to: plan.pi.to }] : []),
    ...plan.plugins.map(p => ({ name: p.name, from: p.from, to: p.to })),
  ];
  log(
    `Bumped ${changed.length} target${changed.length === 1 ? '' : 's'}: ` +
    `${changed.map(c => `${c.name} ${c.from} -> ${c.to}`).join(', ')}. Restart Pi to load updated packages.`,
  );
  return { ok: true, dryRun: false, changed, skipped, plan };
}
