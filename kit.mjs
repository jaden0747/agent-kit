import { existsSync, realpathSync } from 'node:fs';
import { install, update } from './lib/apply.mjs';
import { bump } from './lib/bump.mjs';
import { capture } from './lib/capture.mjs';
import { installCrg } from './lib/crg.mjs';
import { installGraphify } from './lib/graphify.mjs';
import { repairHerdr } from './lib/herdr.mjs';
import { outdated } from './lib/outdated.mjs';
import { status } from './lib/status.mjs';

export { configureAgents } from './lib/agents.mjs';
export { configureHerdrTabs, findHerdrBin } from './lib/herdr.mjs';
export { findRtkBin } from './lib/rtk.mjs';
export { languageConfig } from './lib/languages.mjs';
export { resolveRootDir } from './lib/paths.mjs';
export { files } from './lib/resources.mjs';

const USAGE = 'Usage: node kit.mjs install [--no-pi-update|--no-herdr|--no-rtk|--offline|--dry-run|--diff]|update [--no-pull|--no-pi-update|--no-herdr|--no-rtk|--offline|--dry-run|--diff|--capture]|outdated [--json]|bump <target...|--all-safe> [--dry-run|--no-check]|install-crg|install-graphify|status [--json]|repair-herdr|capture|doctor [--keys]';
const COMMAND_HELP = {
  update: `Usage:
  node kit.mjs update                 Pull latest agent-kit, update Pi/extensions, and remove retired ones
  node kit.mjs update --no-pull       Apply local agent-kit changes without running git pull
  node kit.mjs update --no-pi-update  Skip running pi update --self
  node kit.mjs update --no-herdr      Skip installing Herdr TUI and its integrations
  node kit.mjs update --no-rtk        Skip installing RTK (Rust Token Killer)
  node kit.mjs update --offline       Skip git pull, pi update --self, Herdr TUI, and RTK setup
  node kit.mjs update --dry-run       Preview planned changes without modifying anything
  node kit.mjs update --dry-run --diff
                                      Preview planned changes with unified diffs for modified text files
  node kit.mjs update --capture       Capture newly installed extensions and prune removed ones into this repo
(Alias: node update.mjs [flags])`,
  status: `Usage:
  node kit.mjs status          Show drift between this machine and agent-kit (read-only)
  node kit.mjs status --json   Output drift report as JSON
Exit codes: 0 in sync, 1 drift found, 2 error`,
  outdated: `Usage:
  node kit.mjs outdated          Check npm for newer Pi and pinned plugin versions (read-only)
  node kit.mjs outdated --json   Output outdated report as JSON
Exit codes: 0 up to date, 1 updates available, 2 error`,
  bump: `Usage:
  node kit.mjs bump <target...> [--dry-run] [--no-check]
                                 Stage-verify, apply, and verify version bumps with auto-rollback
                                 Targets: pi[@x.y.z], <plugin>[@x.y.z]
  node kit.mjs bump --all-safe [--dry-run] [--no-check]
                                 Bump all outdated standard/light plugins (non-major only)
  --dry-run                      Run isolated staging and contract/patch checks without mutating files
  --no-check                     Skip running npm run check after applying`,
};

function assertAllowedFlags(cmd, args, allowed) {
  const allowedSet = new Set(allowed);
  const unknown = args.filter(arg => !allowedSet.has(arg));
  if (unknown.length) throw Error(`Unknown argument(s) for ${cmd}: ${unknown.join(' ')}\n${COMMAND_HELP[cmd] ?? USAGE}`);
}

const isMain = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(import.meta.filename);
if (isMain) {
  try {
    const cmd = process.argv[2];
    const args = process.argv.slice(3);
    if (process.env.PI_CODING_AGENT_DIR) {
      const err = Error('Unset PI_CODING_AGENT_DIR to use the standard Pi home.');
      if (cmd === 'status' || cmd === 'outdated') err.status = 2;
      throw err;
    }
    const wantsHelp = args.includes('-h') || args.includes('--help');
    if (cmd === '-h' || cmd === '--help') {
      console.log(USAGE);
    } else if (cmd === 'install-crg') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, []); installCrg(); }
    } else if (cmd === 'install-graphify') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, []); installGraphify(); }
    } else if (cmd === 'repair-herdr') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, []); repairHerdr(); }
    } else if (cmd === 'capture') {
      if (wantsHelp) console.log(USAGE);
      else { assertAllowedFlags(cmd, args, []); capture(); }
    } else if (cmd === 'install') {
      if (wantsHelp) console.log(USAGE);
      else {
        assertAllowedFlags(cmd, args, ['--no-pi-update', '--no-herdr', '--no-rtk', '--offline', '--dry-run', '--diff']);
        if (args.includes('--diff') && !args.includes('--dry-run')) throw Error('--diff can only be used with --dry-run');
        await install(args);
      }
    } else if (cmd === 'update') {
      if (wantsHelp) {
        console.log(COMMAND_HELP.update);
      } else if (args.includes('--capture')) {
        const extra = args.filter(arg => arg !== '--capture');
        if (extra.length) throw Error(`Unexpected arguments with --capture: ${extra.join(' ')}`);
        capture();
      } else {
        assertAllowedFlags(cmd, args, ['--no-pull', '--no-pi-update', '--no-herdr', '--no-rtk', '--offline', '--dry-run', '--diff']);
        if (args.includes('--diff') && !args.includes('--dry-run')) throw Error('--diff can only be used with --dry-run');
        update(args);
      }
    } else if (cmd === 'outdated') {
      if (wantsHelp) {
        console.log(COMMAND_HELP.outdated);
      } else {
        try {
          assertAllowedFlags(cmd, args, ['--json']);
          const exitCode = await outdated(args);
          if (exitCode) process.exitCode = exitCode;
        } catch (error) {
          const err = error instanceof Error ? error : Error(String(error));
          err.status = 2;
          throw err;
        }
      }
    } else if (cmd === 'bump') {
      if (wantsHelp) {
        console.log(COMMAND_HELP.bump);
      } else {
        const flagArgs = args.filter(arg => arg.startsWith('-'));
        assertAllowedFlags(cmd, flagArgs, ['--all-safe', '--dry-run', '--no-check']);
        await bump(args);
      }
    } else if (cmd === 'status') {
      if (wantsHelp) {
        console.log(COMMAND_HELP.status);
      } else {
        try {
          assertAllowedFlags(cmd, args, ['--json']);
          const exitCode = status(args);
          if (exitCode) process.exitCode = exitCode;
        } catch (error) {
          const err = error instanceof Error ? error : Error(String(error));
          err.status = 2;
          throw err;
        }
      }
    } else if (cmd === 'doctor') {
      if (wantsHelp) console.log(USAGE);
      else {
        assertAllowedFlags(cmd, args, ['--keys']);
        const { doctor } = await import('./doctor.mjs');
        await doctor({ args });
      }
    } else {
      throw Error(USAGE);
    }
  } catch (error) {
    const message = error?.message ?? String(error);
    console.error(message.startsWith('Usage:') ? message : `Error: ${message}`);
    process.exit(typeof error?.status === 'number' && error.status > 0 ? error.status : 1);
  }
}
