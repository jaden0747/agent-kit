#!/usr/bin/env node
// Thin alias for `node kit.mjs update ...` (kept for README/muscle-memory compatibility).
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
try {
  execFileSync(process.execPath, [join(import.meta.dirname, 'kit.mjs'), 'update', ...process.argv.slice(2)], { stdio: 'inherit' });
} catch (e) { process.exit(e.status ?? 1); }
