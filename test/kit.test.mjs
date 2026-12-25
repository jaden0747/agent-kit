import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { files, configureAgents, languageConfig, resolveRootDir } from '../kit.mjs';

test('language setup preserves overrides and selects managed clangd when missing', () => {
  const defaults = languageConfig({}, false);
  assert.equal(defaults.servers.clangd, undefined);
  assert.equal(defaults.servers.bashls.command.at(-1), 'start');
  assert.equal(defaults.filetypeOverrides.extensions['.sh'], 'shellscript');
  assert.equal(defaults.filetypeOverrides.extensions['.mts'], 'typescript');
  const system = languageConfig({}, true);
  assert.equal(system.servers.clangd.install.type, 'system');
  assert.deepEqual(languageConfig(system, false), defaults);
  const custom = { servers: { clangd: { command: ['/custom/clangd'] }, pyright: { settings: {} } },
    filetypeOverrides: { extensions: { '.sh': 'custom' } } };
  const merged = languageConfig(custom, true);
  assert.deepEqual(merged.servers.clangd, custom.servers.clangd);
  assert.deepEqual(merged.servers.pyright, custom.servers.pyright);
  assert.equal(merged.filetypeOverrides.extensions['.sh'], 'custom');
  assert.deepEqual(languageConfig(merged, true), merged);
  assert.throws(() => languageConfig({ servers: [] }, false));
});

test('role defaults preserve model, thinking, custom restrictions and reviewer isolation', () => {
  const roles = { worker: { model: 'custom', thinking: 'low' }, scout: { tools: ['read'] } };
  const settings = { subagents: { agentOverrides: roles } };
  const managed = new Set(['pi-subagents', 'pi-lsp-adapter', 'pi-openai-codex-compat']);
  configureAgents(settings, managed, 'win32');
  const snapshot = structuredClone(settings);
  configureAgents(settings, managed, 'win32');
  assert.deepEqual(settings, snapshot);
  assert.equal(roles.worker.model, 'custom');
  assert.equal(roles.worker.thinking, 'low');
  for (const name of ['powershell', 'apply_patch', 'kit_tasks', 'kit_worker_status', 'lsp_definition'])
    assert.ok(roles.worker.tools.includes(name));
  assert.deepEqual(roles.scout.tools, ['read']);
  assert.ok(roles.reviewer.tools.includes('lsp_references'));
  assert.ok(roles.worker.tools.includes('lsp_more'));
  assert.ok(roles.reviewer.tools.includes('lsp_document_symbols'));
  assert.ok(!roles.reviewer.tools.some(name => ['powershell', 'bash', 'edit', 'write', 'apply_patch'].includes(name)));
});

test('restores missing Windows kit providers without modifying custom or restricted profiles', () => {
  const managed = new Set(['pi-subagents', 'pi-lsp-adapter', 'pi-openai-codex-compat']);
  const settings = { subagents: { agentOverrides: { scout: { model: 'custom', thinking: 'low' } } } };
  configureAgents(settings, managed, 'win32');
  const roles = settings.subagents.agentOverrides;
  const expected = structuredClone(roles);
  for (const role of Object.values(roles)) {
    delete role.subagentOnlyExtensions;
    role.tools.pop();
  }
  const broken = structuredClone(settings);
  configureAgents(settings, managed, 'win32');
  configureAgents(settings, managed, 'win32');
  assert.deepEqual(roles, expected);
  const custom = broken.subagents.agentOverrides;
  custom.scout.excludeTools = ['lsp_hover'];
  custom.worker.tools.splice(0, 1);
  custom.reviewer.subagentOnlyExtensions = [];
  const before = structuredClone(broken);
  configureAgents(broken, managed, 'win32');
  assert.deepEqual(broken, before);
});

test('lazy LSP migrates kit roles but not restricted profiles', () => {
  const managed = new Set(['pi-subagents', 'pi-lsp-adapter']);
  const settings = {};
  configureAgents(settings, managed);
  const roles = settings.subagents.agentOverrides;
  const expected = structuredClone(roles);
  for (const role of ['worker', 'scout', 'reviewer']) {
    const path = roles[role].tools.pop();
    assert.match(path, /lsp-lazy\.ts$/);
    assert.equal(roles[role].tools.at(-1), 'lsp_enable');
    roles[role].subagentOnlyExtensions.push(path);
  }
  configureAgents(settings, managed);
  assert.deepEqual(roles, expected);
  roles.scout.tools = ['read', 'lsp_hover'];
  roles.scout.subagentOnlyExtensions.pop();
  const restricted = structuredClone(roles.scout);
  configureAgents(settings, managed);
  assert.deepEqual(roles.scout, restricted);
});

test('lazy LSP follows custom profile capabilities without granting access', () => {
  const managed = new Set(['pi-subagents', 'pi-lsp-adapter']);
  const settings = {};
  configureAgents(settings, managed);
  const roles = settings.subagents.agentOverrides;
  const tools = roles.worker.tools.slice(0, -2);
  const adapter = roles.worker.subagentOnlyExtensions.find(path => path.includes('pi-lsp-adapter'));
  roles.architect = { tools: [...tools], extensions: [adapter], excludeTools: false };
  roles.mapper = { tools: [...tools], subagentOnlyExtensions: [adapter] };
  roles.partial = { tools: tools.slice(0, -1), extensions: [adapter] };
  roles.blocked = { tools, excludeTools: [' lsp_hover '], extensions: [adapter] };
  roles.plain = { tools, extensions: [] };
  const before = structuredClone(roles);
  configureAgents(settings, managed);
  configureAgents(settings, managed);
  for (const key of ['partial', 'blocked', 'plain']) assert.deepEqual(roles[key], before[key]);
  for (const key of ['architect', 'mapper']) {
    assert.deepEqual(roles[key].tools.slice(0, -2), tools);
    const project = { ...roles[key], extensions: [adapter], subagentOnlyExtensions: [] };
    assert.ok(project.tools.includes('lsp_enable'));
    assert.match(project.tools.at(-1), /lsp-lazy\.ts$/);
    const paths = roles[key].extensions ?? roles[key].subagentOnlyExtensions;
    assert.deepEqual(paths, [adapter]);
  }
});

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('syncs imageGeneration, defaults web-search to dynamic, and strips legacy subagent toolActivation without capturing private settings', t => {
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
  assert.equal(existsSync(sub), false);
  mkdirSync(join(agent, 'extensions/subagent'), { recursive: true });
  writeFileSync(sub, '{"toolActivation":"dynamic","localOnly":true}');
  assert.deepEqual(read(codex), { imageGeneration: false });
  writeFileSync(codex, JSON.stringify({ imageGeneration: true, speed: 'fast' }));
  run('update', '--no-pull');
  assert.deepEqual(read(sub), { localOnly: true });
  assert.deepEqual(read(codex), { imageGeneration: false, speed: 'fast' });
  run('capture');
  assert.deepEqual([...files(join(home, 'resources/extensions'))], []);
  assert.equal(read(manifest).imageGeneration, false);
  assert.ok(!readFileSync(manifest, 'utf8').includes('fast'));
});

test('collects supported resource extensions and pre-commit hooks while skipping dotfiles, node_modules, and __pycache__', t => {
  const root = makeTempDir(t);
  mkdirSync(join(root, 'assets', 'hooks'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(root, 'scripts', '__pycache__'), { recursive: true });
  writeFileSync(join(root, 'SKILL.md'), '# skill\n');
  writeFileSync(join(root, 'assets', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  writeFileSync(join(root, 'assets', 'hooks', 'config.json'), '{}\n');
  writeFileSync(join(root, '.DS_Store'), 'ignored');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), '');
  writeFileSync(join(root, 'scripts', '__pycache__', 'mod.cpython-314.pyc'), '');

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
  try {
    symlinkSync(join(withLink, 'SKILL.md'), join(withLink, 'alias.md'));
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    // Junctions exercise the same isSymbolicLink guard without Developer Mode.
    symlinkSync(makeTempDir(t), join(withLink, 'alias'), 'junction');
  }
  assert.throws(() => [...files(withLink)], /Review unsupported file or symlink/);
});

test('returns empty for missing directories and rejects non-directory roots', t => {
  const root = makeTempDir(t);
  assert.deepEqual([...files(join(root, 'missing'))], []);

  const filePath = join(root, 'SKILL.md');
  writeFileSync(filePath, '');
  assert.throws(() => [...files(filePath)], /Not a real directory/);
});

test('installs, captures, and prunes subagent profiles under ~/.pi/agent/agents', t => {
  const home = makeTempDir(t);
  const kit = join(home, 'kit.mjs');
  const manifest = join(home, 'kit.json');
  copyFileSync(new URL('../kit.mjs', import.meta.url), kit);
  const win = process.platform === 'win32';
  writeFileSync(join(home, win ? 'pi.cmd' : 'pi'), win ? '@echo 1.10.0\r\n' : '#!/bin/sh\necho 1.10.0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '', PATH: home + delimiter + process.env.PATH };
  const run = (...args) => execFileSync(process.execPath, [kit, ...args], { env });
  const repoAgents = join(home, 'resources/agents');
  const installedAgents = join(home, '.pi/agent/agents');
  mkdirSync(repoAgents, { recursive: true });
  writeFileSync(join(repoAgents, 'antigravity-agent.md'), '---\nname: antigravity-agent\n---\nRead-only.\n');
  writeFileSync(manifest, JSON.stringify({ pi: '1.10.0', settings: { packages: [] } }));

  run('install');
  assert.equal(readFileSync(join(installedAgents, 'antigravity-agent.md'), 'utf8'), '---\nname: antigravity-agent\n---\nRead-only.\n');

  writeFileSync(join(installedAgents, 'antigravity-agent-writer.md'), '---\nname: antigravity-agent-writer\n---\nWriter.\n');
  run('capture');
  assert.equal(readFileSync(join(repoAgents, 'antigravity-agent-writer.md'), 'utf8'), '---\nname: antigravity-agent-writer\n---\nWriter.\n');

  run('install', '--offline'); // Capture alone does not claim ownership.
  unlinkSync(join(installedAgents, 'antigravity-agent-writer.md'));
  run('capture');
  assert.equal(existsSync(join(repoAgents, 'antigravity-agent-writer.md')), false);
  const captured = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.deepEqual(captured.removed?.files, ['.pi/agent/agents/antigravity-agent-writer.md']);

  writeFileSync(join(installedAgents, 'antigravity-agent-writer.md'), 'stale');
  run('install');
  assert.equal(existsSync(join(installedAgents, 'antigravity-agent-writer.md')), false);
});

test('bundles read-only and writer Antigravity CLI subagent profiles', () => {
  const readOnly = readFileSync(new URL('../resources/agents/antigravity-agent.md', import.meta.url), 'utf8');
  const writer = readFileSync(new URL('../resources/agents/antigravity-agent-writer.md', import.meta.url), 'utf8');

  for (const [name, content, mode] of [
    ['antigravity-agent', readOnly, 'plan'],
    ['antigravity-agent-writer', writer, 'accept-edits'],
  ]) {
    assert.match(content, new RegExp(`^name: ${name}$`, 'm'));
    assert.match(content, /^  type: external-cli$/m);
    assert.match(content, /^  command: agy$/m);
    assert.match(content, new RegExp(`^    - --mode\\r?\\n    - ${mode}$`, 'm'));
    assert.match(content, /^    - --input-format\r?\n    - text$/m);
    assert.match(content, /^    - --output-format\r?\n    - text$/m);
    assert.match(content, /^  promptDelivery: stdin$/m);
    assert.match(content, /^async: true$/m);
    assert.match(content, /^systemPromptMode: replace$/m);
    assert.match(content, /^inheritProjectContext: true$/m);
    assert.match(content, /^inheritSkills: false$/m);
  }
  assert.match(readOnly, /^    - --model\r?\n    - gemini-4-neon-high$/m);
  assert.match(writer, /^    - --model\r?\n    - gemini-4-hydrogen-high$/m);
  assert.doesNotMatch(readOnly, /^acceptanceRole:/m);
  assert.match(writer, /^acceptanceRole: writer$/m);
});

test('rejects unknown CLI flags across kit.mjs, update.mjs, and setup.sh', t => {
  const home = makeTempDir(t);
  for (const file of ['kit.mjs', 'doctor.mjs', 'update.mjs', 'setup.sh']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(home, file));
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '' };

  for (const args of [
    ['install', '--unknown-flag'],
    ['update', '--unknown-flag'],
    ['capture', '--unexpected'],
    ['doctor', '--bogus'],
  ]) {
    assert.throws(
      () => execFileSync(process.execPath, [join(home, 'kit.mjs'), ...args], { env, stdio: 'pipe' }),
      /Unknown argument\(s\)/,
      `kit.mjs should reject ${args.join(' ')}`,
    );
  }

  assert.throws(
    () => execFileSync(process.execPath, [join(home, 'update.mjs'), '--bogus'], { env, stdio: 'pipe' }),
    /unknown argument/i,
  );
  assert.throws(
    () => execFileSync(process.execPath, [join(home, 'update.mjs'), '--capture', '--no-pull'], { env, stdio: 'pipe' }),
    /unexpected arguments with --capture/i,
  );

  if (process.platform !== 'win32') {
    assert.throws(
      () => execFileSync('/bin/sh', [join(home, 'setup.sh'), '--bogus'], { env, stdio: 'pipe' }),
      /unknown option: --bogus/i,
    );
    assert.throws(
      () => execFileSync('/bin/sh', [join(home, 'setup.sh'), '--ensure-npm', '--extra'], { env, stdio: 'pipe' }),
      /unexpected arguments with --ensure-npm/i,
    );
    assert.throws(
      () => execFileSync('/bin/sh', [join(home, 'setup.sh'), 'bogus-cmd'], { env, stdio: 'pipe' }),
      /unknown command: bogus-cmd/i,
    );
  }
});

test('doctor verifies skills and piSkills roots and skips Orca skills via root-aware files()', async t => {
  const { doctor } = await import('../doctor.mjs');
  const home = makeTempDir(t);
  const repo = makeTempDir(t);
  const agent = join(home, '.pi/agent');
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(repo, 'kit.json'), JSON.stringify({ pi: '1.10.0', settings: { theme: 'dark', packages: [] } }));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ theme: 'dark', packages: [] }));

  // Populate skills + Orca skill (which must be skipped) + piSkills in repo
  mkdirSync(join(repo, 'resources/skills/demo'), { recursive: true });
  writeFileSync(join(repo, 'resources/skills/demo/SKILL.md'), '# Demo skill\n');
  mkdirSync(join(repo, 'resources/skills/orca-cli'), { recursive: true });
  writeFileSync(join(repo, 'resources/skills/orca-cli/SKILL.md'), '# Orca skill\n');
  mkdirSync(join(repo, 'resources/piSkills/local-demo'), { recursive: true });
  writeFileSync(join(repo, 'resources/piSkills/local-demo/SKILL.md'), '# Pi skill\n');

  // Install only skills/demo (omit piSkills/local-demo to verify doctor catches drift)
  mkdirSync(join(home, '.agents/skills/demo'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/demo/SKILL.md'), '# Demo skill\n');

  const logs = [];
  const origLog = console.log;
  const prevExitCode = process.exitCode;
  console.log = (...parts) => logs.push(parts.join(' '));
  try {
    await doctor({
      args: [],
      repo,
      home,
      agent,
      exec: (_cmd, argv) => (argv[0] === '--version' ? '1.10.0' : 'ready'),
      json: p => JSON.parse(readFileSync(p, 'utf8')),
      files,
      pkgName: s => s,
      pluginVersion: () => '1.0.0',
    });
  } finally {
    console.log = origLog;
    process.exitCode = prevExitCode;
  }

  const output = logs.join('\n');
  assert.match(output, /\[OK\] skills: 1\/1 files match/);
  assert.match(output, /\[FAIL\] piSkills: 0\/1 files match: missing or different: local-demo[\\/]SKILL\.md/);
  assert.doesNotMatch(output, /orca-cli/);
});

test('doctor detects mismatched configured pins and incomplete foreground profiles', async t => {
  const { doctor } = await import('../doctor.mjs');
  const home = makeTempDir(t);
  const logs = [];
  const prev = process.exitCode;
  t.mock.method(console, 'log', s => logs.push(s));
  try {
    await doctor({
      args: [], repo: home, home, agent: home, roots: {},
      exec: () => '1.10.0',
      json: path => path.endsWith('kit.json')
        ? { pi: '1.10.0', settings: { packages: ['npm:pi-subagents@0.91.0'] } }
        : { packages: [{ source: 'npm:pi-subagents@0.90.0' }],
            subagents: { agentOverrides: { scout: { tools: ['lsp_enable', 'lsp_hover'] } } } },
      pkgName: spec => spec.split('@')[0], pluginVersion: () => '0.91.0',
    });
    assert.equal(process.exitCode, 1);
    assert.match(logs.join('\n'), /\[FAIL\] Pinned plugins.*0\.91\.0/);
    assert.match(logs.join('\n'), /scout:.*pi-lsp-adapter/);
    assert.match(logs.join('\n'), /scout:.*lsp-lazy/);
  } finally { process.exitCode = prev; }
});

test('resolveRootDir maps Herdr Core templates to APPDATA on Windows and ~/.config on Unix', () => {
  assert.equal(
    resolveRootDir('.config/herdr-core/templates', '/Users/dev', 'darwin', {}),
    '/Users/dev/.config/herdr-core/templates',
  );
  assert.equal(
    resolveRootDir('.config/herdr-core/templates', 'C:\\Users\\jaden', 'win32', { APPDATA: 'C:\\Users\\jaden\\AppData\\Roaming' }),
    'C:\\Users\\jaden\\AppData\\Roaming\\herdr-core\\templates',
  );
  assert.equal(
    resolveRootDir('.config/herdr-core/templates', 'C:\\Temp\\isolated-home', 'win32', { APPDATA: 'C:\\Users\\jaden\\AppData\\Roaming' }),
    'C:\\Temp\\isolated-home\\AppData\\Roaming\\herdr-core\\templates',
  );
  assert.equal(
    resolveRootDir('.pi/agent/extensions', 'C:\\Users\\jaden', 'win32', { APPDATA: 'C:\\Users\\jaden\\AppData\\Roaming' }),
    'C:\\Users\\jaden\\.pi\\agent\\extensions',
  );
});

test('installs, captures, and prunes Herdr Core templates and bundles scout/reviewer/worker', t => {
  for (const name of ['scout', 'reviewer', 'worker']) {
    const content = readFileSync(new URL(`../resources/herdrTemplates/${name}.md`, import.meta.url), 'utf8');
    assert.match(content, new RegExp(`^name: ${name}$`, 'm'));
    assert.match(content, /^command: pi --no-session /m);
    assert.match(content, /subagent,subagent_workflow/);
    assert.doesNotMatch(content, /subagents_enable/);
    if (name !== 'worker') assert.match(content, /edit,write,apply_patch/);
  }

  const home = makeTempDir(t);
  const kit = join(home, 'kit.mjs');
  const manifest = join(home, 'kit.json');
  copyFileSync(new URL('../kit.mjs', import.meta.url), kit);
  const win = process.platform === 'win32';
  writeFileSync(join(home, win ? 'pi.cmd' : 'pi'), win ? '@echo 1.10.0\r\n' : '#!/bin/sh\necho 1.10.0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '', PATH: home + delimiter + process.env.PATH };
  const run = (...args) => execFileSync(process.execPath, [kit, ...args], { env });
  const repoTemplates = join(home, 'resources/herdrTemplates');
  const installedTemplates = resolveRootDir('.config/herdr-core/templates', home, process.platform, env);
  mkdirSync(repoTemplates, { recursive: true });
  writeFileSync(join(repoTemplates, 'scout.md'), '---\nname: scout\ncommand: pi --no-session\n---\nScout.\n');
  writeFileSync(manifest, JSON.stringify({ pi: '1.10.0', settings: { packages: [] } }));

  run('install');
  assert.equal(readFileSync(join(installedTemplates, 'scout.md'), 'utf8'), '---\nname: scout\ncommand: pi --no-session\n---\nScout.\n');

  writeFileSync(join(installedTemplates, 'worker.md'), '---\nname: worker\ncommand: pi --no-session\n---\nWorker.\n');
  run('capture');
  assert.equal(readFileSync(join(repoTemplates, 'worker.md'), 'utf8'), '---\nname: worker\ncommand: pi --no-session\n---\nWorker.\n');

  run('install', '--offline');
  unlinkSync(join(installedTemplates, 'worker.md'));
  run('capture');
  assert.equal(existsSync(join(repoTemplates, 'worker.md')), false);
  const captured = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.deepEqual(captured.removed?.files, ['.config/herdr-core/templates/worker.md']);

  writeFileSync(join(installedTemplates, 'worker.md'), 'stale');
  run('install');
  assert.equal(existsSync(join(installedTemplates, 'worker.md')), false);
});

test('capture keeps uninstalled upstream additions; retirements cannot claim personal files or plugins', t => {
  const home = makeTempDir(t);
  const kit = join(home, 'kit.mjs');
  copyFileSync(new URL('../kit.mjs', import.meta.url), kit);
  const win = process.platform === 'win32';
  writeFileSync(join(home, win ? 'pi.cmd' : 'pi'), win ? '@echo 1.10.0\r\n' : '#!/bin/sh\necho 1.10.0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '', PATH: home + delimiter + process.env.PATH };
  const run = (...args) => execFileSync(process.execPath, [kit, ...args], { env, stdio: 'pipe' });
  const manifest = join(home, 'kit.json');
  const settings = join(home, '.pi/agent/settings.json');
  const upstream = join(home, 'resources/extensions');
  mkdirSync(upstream, { recursive: true });
  mkdirSync(join(home, '.pi/agent'), { recursive: true });
  const config = { pi: '1.10.0', settings: { packages: ['npm:new-plugin@1.0.0'] } };
  writeFileSync(manifest, JSON.stringify(config));
  writeFileSync(settings, '{"packages":[]}');
  writeFileSync(join(upstream, 'new.ts'), 'new');
  run('capture');
  assert.equal(readFileSync(join(upstream, 'new.ts'), 'utf8'), 'new');
  assert.deepEqual(JSON.parse(readFileSync(manifest)).settings.packages, config.settings.packages);
  const personal = join(home, '.pi/agent/extensions');
  mkdirSync(personal);
  writeFileSync(join(personal, 'old.ts'), 'mine');
  writeFileSync(settings, '{"packages":["npm:mine@1.2.3"]}');
  config.settings.packages = [];
  config.removed = { files: ['.pi/agent/extensions/old.ts'], packages: ['npm:mine'] };
  writeFileSync(manifest, JSON.stringify(config));
  run('install', '--offline');
  run('install', '--offline');
  assert.equal(readFileSync(join(personal, 'old.ts'), 'utf8'), 'mine');
  assert.deepEqual(JSON.parse(readFileSync(settings)).packages, ['npm:mine@1.2.3']);
});
