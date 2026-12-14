import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { files } from '../kit.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('collects supported resource extensions and pre-commit hooks while skipping dotfiles and node_modules', t => {
  const root = makeTempDir(t);
  mkdirSync(join(root, 'assets', 'hooks'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'SKILL.md'), '# skill\n');
  writeFileSync(join(root, 'assets', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  writeFileSync(join(root, 'assets', 'hooks', 'config.json'), '{}\n');
  writeFileSync(join(root, '.DS_Store'), 'ignored');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), '');

  const found = [...files(root)].map(rel => rel.replaceAll('\\', '/')).sort();
  assert.deepEqual(found, [
    'SKILL.md',
    'assets/hooks/config.json',
    'assets/hooks/pre-commit',
  ]);
});

test('skips Orca skills in both skill roots but keeps Orca extensions', t => {
  const dir = makeTempDir(t);
  for (const name of ['orca-cli', 'orca-future', 'orchestration', 'tdd']) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'SKILL.md'), '');
  }
  for (const root of ['.agents/skills', '.pi/agent/skills']) {
    assert.deepEqual([...files(dir, root)], [join('tdd', 'SKILL.md')]);
  }
  writeFileSync(join(dir, 'orca-prefill.ts'), '');
  assert.ok([...files(dir, '.pi/agent/extensions')].includes('orca-prefill.ts'));
});

test('rejects unsupported files and symlinks inside resource trees', t => {
  const withBinary = makeTempDir(t);
  writeFileSync(join(withBinary, 'archive.tar'), '');
  assert.throws(() => [...files(withBinary)], /Review unsupported file or symlink/);

  const withLink = makeTempDir(t);
  writeFileSync(join(withLink, 'SKILL.md'), '');
  symlinkSync(join(withLink, 'SKILL.md'), join(withLink, 'alias.md'));
  assert.throws(() => [...files(withLink)], /Review unsupported file or symlink/);
});

test('returns empty for missing directories and rejects non-directory roots', t => {
  const root = makeTempDir(t);
  assert.deepEqual([...files(join(root, 'missing'))], []);

  const filePath = join(root, 'SKILL.md');
  writeFileSync(filePath, '');
  assert.throws(() => [...files(filePath)], /Not a real directory/);
});
