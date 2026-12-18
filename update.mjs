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
  node update.mjs --offline       Skip git pull and pi update --self
  node update.mjs --capture       Capture newly installed extensions and prune removed ones into this repo`);
  process.exit(0);
}

const kit = join(repo, 'kit.mjs');
if (args.includes('--capture')) {
  execFileSync(process.execPath, [kit, 'capture'], { stdio: 'inherit' });
} else {
  const pass = args.filter(a => a === '--no-pull' || a === '--no-pi-update' || a === '--offline');
  execFileSync(process.execPath, [kit, 'update', ...pass], { stdio: 'inherit' });
}
