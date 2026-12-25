#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const repo = import.meta.dirname;
const args = process.argv.slice(2);

if (args.includes('-h') || args.includes('--help')) {
  console.log(`Usage:
  node update.mjs                 Pull latest agent-kit, update Pi/extensions, and remove retired ones
  node update.mjs --no-pull       Apply local agent-kit changes without running git pull
  node update.mjs --no-pi-update  Skip running pi update --self
  node update.mjs --no-herdr      Skip installing Herdr TUI and its integrations
  node update.mjs --offline       Skip git pull, pi update --self, and Herdr TUI setup
  node update.mjs --capture       Capture newly installed extensions and prune removed ones into this repo`);
  process.exit(0);
}

const allowedUpdateFlags = new Set(['--no-pull', '--no-pi-update', '--no-herdr', '--offline']);
const kit = join(repo, 'kit.mjs');
if (args.includes('--capture')) {
  const extra = args.filter(a => a !== '--capture');
  if (extra.length) {
    console.error(`Error: unexpected arguments with --capture: ${extra.join(' ')}`);
    process.exit(1);
  }
  execFileSync(process.execPath, [kit, 'capture'], { stdio: 'inherit' });
} else {
  const unknown = args.filter(a => !allowedUpdateFlags.has(a));
  if (unknown.length) {
    console.error(`Error: unknown argument(s): ${unknown.join(' ')}\nRun "node update.mjs --help" for usage.`);
    process.exit(1);
  }
  execFileSync(process.execPath, [kit, 'update', ...args], { stdio: 'inherit' });
}
