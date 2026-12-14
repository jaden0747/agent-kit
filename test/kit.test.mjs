import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { files } from '../kit.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('syncs imageGeneration and defaults optional tools to dynamic without capturing private settings', t => {
  const home = makeTempDir(t);
  const kit = join(home, 'kit.mjs');
  const manifest = join(home, 'kit.json');
  const codex = join(home, '.pi/agent/openai-codex-compat.json');
  copyFileSync(new URL('../kit.mjs', import.meta.url), kit);
  const win = process.platform === 'win32';
  writeFileSync(join(home, win ? 'pi.cmd' : 'pi'), win ? '@echo 1.10.0\r\n' : '#!/bin/sh\necho 1.10.0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '', PATH: home + delimiter + process.env.PATH };
  const run = (...args) => execFileSync(process.execPath, [kit, ...args], { env });
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const agent = join(home, '.pi/agent');
  const web = join(agent, 'web-search.json');
  const sub = join(agent, 'extensions/subagent/config.json');
  const packages = ['pi-web-access', 'pi-subagents'].map(name => {
    const dir = join(agent, 'npm/node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"version":"1.0.0"}');
    return `npm:${name}@1.0.0`;
  });
  writeFileSync(web, '{"localOnly":true}');
  writeFileSync(manifest, JSON.stringify({ pi: '1.10.0', imageGeneration: false, settings: { packages } }));
  run('install');
  assert.deepEqual(read(web), { localOnly: true, toolActivation: 'dynamic' });
  assert.deepEqual(read(sub), { toolActivation: 'dynamic' });
  writeFileSync(sub, '{"toolActivation":"auto","localOnly":true}');
  assert.deepEqual(read(codex), { imageGeneration: false });
  writeFileSync(codex, JSON.stringify({ imageGeneration: true, speed: 'fast' }));
  run('update', '--no-pull');
  assert.deepEqual(read(sub), { toolActivation: 'auto', localOnly: true });
  assert.deepEqual(read(codex), { imageGeneration: false, speed: 'fast' });
  run('capture');
  assert.deepEqual([...files(join(home, 'resources/extensions'))], []);
  assert.equal(read(manifest).imageGeneration, false);
  assert.ok(!readFileSync(manifest, 'utf8').includes('fast'));
});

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
