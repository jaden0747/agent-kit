import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { files, configureAgents, configureHerdrTabs, findHerdrBin, languageConfig, resolveRootDir } from '../kit.mjs';

test('Herdr placement migrates kit paths on macOS and Linux, not native Windows', () => {
  const managed = new Set(['pi-subagents', 'pi-lsp-adapter', 'pi-web-access', 'pi-openai-codex-compat']);
  for (const platform of ['darwin', 'linux', 'win32']) {
    const settings = {};
    configureAgents(settings, managed, platform);
    const original = structuredClone(settings);
    configureHerdrTabs(settings, platform);
    if (platform === 'win32') {
      assert.deepEqual(settings, original);
      continue;
    }
    const roles = settings.subagents.agentOverrides;
    assert.equal(Object.values(roles).filter(r => r.machine === 'local').length, 7);
    assert.equal(roles['html-doc-writer'].machine, 'local');
    for (const name of ['worker', 'scout', 'reviewer', 'delegate', 'researcher', 'evidence-auditor'])
      assert.deepEqual(roles[name].skills, ['graphify']);
    assert.equal(roles['antigravity-agent'], undefined);
    assert.equal(roles['antigravity-agent-writer'], undefined);
    assert.deepEqual(roles.worker.subagentOnlyExtensions, ['npm:pi-lsp-adapter', 'npm:pi-openai-codex-compat']);
    assert.deepEqual(roles.researcher.subagentOnlyExtensions, ['npm:pi-web-access']);
    assert.ok(!roles.scout.tools.some(t => t.includes('/')));
    const snapshot = structuredClone(settings);
    for (const name of ['worker', 'scout', 'reviewer', 'delegate', 'oracle']) {
      assert.ok(roles[name].tools.includes('crg_enable'));
      assert.ok(roles[name].tools.includes('crg_callers'));
      assert.ok(roles[name].tools.includes('lsp_enable'));
    }
    for (const name of ['worker', 'scout', 'reviewer'])
      roles[name].tools = roles[name].tools.filter(tool => !tool.startsWith('crg_'));
    configureAgents(settings, managed, platform);
    configureHerdrTabs(settings, platform);
    assert.deepEqual(settings, snapshot);
  }
  const roles = {
    scout: { machine: false },
    worker: { machine: 'remote' },
    reviewer: { extensions: ['/custom'] },
    'html-doc-writer': { machine: false },
  };
  configureHerdrTabs({ subagents: { agentOverrides: roles } }, 'linux');
  assert.equal(roles.scout.machine, false);
  assert.equal(roles.worker.machine, 'remote');
  assert.equal(roles.reviewer.machine, undefined);
  assert.equal(roles['html-doc-writer'].machine, false);
});

test('all built-ins get Graphify without tool providers and keep explicit skill choices', () => {
  const settings = { subagents: { agentOverrides: { scout: { skills: ['custom'] }, reviewer: { skills: [] } } } };
  configureAgents(settings, new Set(['pi-subagents']));
  assert.deepEqual(settings.subagents.agentOverrides, {
    delegate: { skills: ['graphify'] }, worker: { skills: ['graphify'] },
    scout: { skills: ['custom'] }, reviewer: { skills: [] }, oracle: { skills: ['graphify'] },
    researcher: { skills: ['graphify'] }, 'evidence-auditor': { skills: ['graphify'] },
    'claude-code': { skills: ['graphify'] }, 'claude-code-writer': { skills: ['graphify'] },
    'codex-exec': { skills: ['graphify'] }, 'codex-exec-writer': { skills: ['graphify'] },
    'cursor-agent': { skills: ['graphify'] }, 'cursor-agent-writer': { skills: ['graphify'] },
  });
});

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
    if (!role.tools) continue;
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
  custom.delegate.excludeTools = ['crg_enable'];
  custom.oracle.extensions = [];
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
  const tools = roles.worker.tools.slice(0, -2).filter(name => !name.startsWith('crg_'));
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

function copyKit(dest) {
  const kit = join(dest, 'kit.mjs');
  copyFileSync(new URL('../kit.mjs', import.meta.url), kit);
  cpSync(new URL('../lib', import.meta.url), join(dest, 'lib'), { recursive: true });
  return kit;
}

test('syncs imageGeneration, defaults web-search to dynamic, and strips legacy subagent toolActivation without capturing private settings', t => {
  const home = makeTempDir(t);
  const kit = copyKit(home);
  const manifest = join(home, 'kit.json');
  const codex = join(home, '.pi/agent/openai-codex-compat.json');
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
  writeFileSync(join(root, 'assets', 'kit.css'), ':root {}\n');
  writeFileSync(join(root, 'assets', 'defs.svg'), '<svg></svg>\n');
  writeFileSync(join(root, 'assets', 'page.html'), '<!doctype html>\n');
  writeFileSync(join(root, '.DS_Store'), 'ignored');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), '');
  writeFileSync(join(root, 'scripts', '__pycache__', 'mod.cpython-314.pyc'), '');

  const found = [...files(root)].map(rel => rel.replaceAll('\\', '/')).sort();
  assert.deepEqual(found, [
    'SKILL.md',
    'assets/defs.svg',
    'assets/hooks/config.json',
    'assets/hooks/pre-commit',
    'assets/kit.css',
    'assets/page.html',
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
  const kit = copyKit(home);
  const manifest = join(home, 'kit.json');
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
  cpSync(new URL('../lib', import.meta.url), join(home, 'lib'), { recursive: true });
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
    err => err.status === 1 && /unknown argument/i.test(err.stderr) && !/\bat\s+/.test(err.stderr),
  );
  assert.throws(
    () => execFileSync(process.execPath, [join(home, 'update.mjs'), '--capture', '--no-pull'], { env, stdio: 'pipe' }),
    err => err.status === 1 && /unexpected arguments with --capture/i.test(err.stderr) && !/\bat\s+/.test(err.stderr),
  );
  assert.throws(
    () => execFileSync(process.execPath, [join(home, 'kit.mjs'), 'update', '--capture', '--no-pull'], { env, stdio: 'pipe' }),
    err => err.status === 1 && /unexpected arguments with --capture/i.test(err.stderr) && !/\bat\s+/.test(err.stderr),
  );

  const kitHelp = execFileSync(process.execPath, [join(home, 'kit.mjs'), 'update', '--help'], { env, encoding: 'utf8' });
  const updateHelp = execFileSync(process.execPath, [join(home, 'update.mjs'), '--help'], { env, encoding: 'utf8' });
  const updateShortHelp = execFileSync(process.execPath, [join(home, 'update.mjs'), '-h'], { env, encoding: 'utf8' });
  assert.equal(updateHelp, kitHelp);
  assert.equal(updateShortHelp, kitHelp);
  assert.match(kitHelp, /--capture/);

  const updateSource = readFileSync(new URL('../update.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(updateSource, /--[a-z]/, 'update.mjs must stay a thin wrapper with no flag names');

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
    assert.match(content, /^command: env KIT_HC_CHILD=1 pi --no-session /m);
    assert.match(content, /--exclude-tools '[^']*subagent\*,contact_supervisor,openui\*,render_widget[^']*'/);
    assert.doesNotMatch(content, /subagents_enable/);
    if (name !== 'worker') {
      assert.match(content, /edit,write,apply_patch/);
      assert.match(content, /web_enable,web_search,fetch_content,source_check,get_search_content,kit_tasks/);
    }
  }

  const home = makeTempDir(t);
  const kit = copyKit(home);
  const manifest = join(home, 'kit.json');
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
  const kit = copyKit(home);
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

test('resolveRootDir maps Herdr TUI config to APPDATA on Windows and ~/.config on Unix', () => {
  assert.equal(
    resolveRootDir('.config/herdr', '/Users/dev', 'darwin', {}),
    '/Users/dev/.config/herdr',
  );
  assert.equal(
    resolveRootDir('.config/herdr', '/home/dev', 'linux', {}),
    '/home/dev/.config/herdr',
  );
  assert.equal(
    resolveRootDir('.config/herdr', 'C:\\Users\\jaden', 'win32', { APPDATA: 'C:\\Users\\jaden\\AppData\\Roaming' }),
    'C:\\Users\\jaden\\AppData\\Roaming\\herdr',
  );
  assert.equal(
    resolveRootDir('.config/herdr', 'C:\\Temp\\isolated-home', 'win32', { APPDATA: 'C:\\Users\\jaden\\AppData\\Roaming' }),
    'C:\\Temp\\isolated-home\\AppData\\Roaming\\herdr',
  );
});

test('files() isolates config.toml inside .config/herdr and skips herdr-agent-state.ts in extensions', t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'config.toml'), 'onboarding = false\n');
  writeFileSync(join(dir, 'herdr.log'), 'runtime log\n');
  writeFileSync(join(dir, 'herdr.sock'), '');
  mkdirSync(join(dir, 'session-snapshots'));
  writeFileSync(join(dir, 'session-snapshots', 'latest.json'), '{}');
  assert.deepEqual([...files(dir, '.config/herdr')], ['config.toml']);

  const emptyDir = makeTempDir(t);
  assert.deepEqual([...files(emptyDir, '.config/herdr')], []);

  const extDir = makeTempDir(t);
  writeFileSync(join(extDir, 'herdr-agent-state.ts'), '// managed by herdr\n');
  writeFileSync(join(extDir, 'custom.ts'), '// user extension\n');
  assert.deepEqual([...files(extDir, '.pi/agent/extensions')], ['custom.ts']);
});

test('findHerdrBin detects herdr across Unix and Windows default locations', t => {
  const home = makeTempDir(t);
  if (process.platform === 'win32') {
    const localAppData = join(home, 'AppData', 'Local');
    const binDir = join(localAppData, 'Programs', 'Herdr', 'bin');
    mkdirSync(binDir, { recursive: true });
    const exe = join(binDir, 'herdr.exe');
    writeFileSync(exe, '');
    assert.equal(findHerdrBin(home, 'win32', { PATH: '', LOCALAPPDATA: localAppData }), exe);

    const relHome = makeTempDir(t);
    const relDir = join(relHome, '.herdr', 'packages', 'standalone', 'releases', '0.9.5-x86_64-pc-windows-msvc');
    const stagingDir = join(relHome, '.herdr', 'packages', 'standalone', 'releases', '.staging.tmp');
    mkdirSync(relDir, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    const relExe = join(relDir, 'herdr.exe');
    writeFileSync(relExe, '');
    writeFileSync(join(stagingDir, 'herdr.exe'), '');
    assert.equal(findHerdrBin(relHome, 'win32', { PATH: '' }), relExe);
  } else {
    const binDir = join(home, '.local', 'bin');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, 'herdr');
    writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(findHerdrBin(home, 'darwin', { PATH: '' }), bin);
    assert.equal(findHerdrBin(home, 'linux', { PATH: '' }), bin);

    const customDir = makeTempDir(t);
    const customBin = join(customDir, 'herdr');
    writeFileSync(customBin, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(findHerdrBin(home, 'linux', { PATH: '', HERDR_INSTALL_DIR: customDir }), customBin);
  }
});

test('install runs herdr integration install pi, respects --no-herdr, and capture preserves herdr config and config.toml', { skip: process.platform === 'win32' }, t => {
  const home = makeTempDir(t);
  const kit = copyKit(home);
  const manifest = join(home, 'kit.json');
  const logFile = join(home, 'herdr.log');
  writeFileSync(join(home, 'pi'), '#!/bin/sh\necho 1.10.0\n', { mode: 0o755 });
  writeFileSync(
    join(home, 'herdr'),
    `#!/bin/sh\necho "$*" >> "${logFile}"\nif [ "$1" = "integration" ] && [ "$2" = "install" ] && [ "$3" = "pi" ]; then\n  mkdir -p "${home}/.pi/agent/extensions"\n  echo "// herdr v2" > "${home}/.pi/agent/extensions/herdr-agent-state.ts"\nfi\necho "herdr 0.9.5"\n`,
    { mode: 0o755 },
  );
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '', PATH: home + delimiter + process.env.PATH };
  const run = (...args) => execFileSync(process.execPath, [kit, ...args], { env });
  const herdrSection = { tui: true, integrations: ['pi'] };
  writeFileSync(manifest, JSON.stringify({ pi: '1.10.0', herdr: herdrSection, settings: { packages: [] } }));
  mkdirSync(join(home, 'resources/herdrConfig'), { recursive: true });
  writeFileSync(join(home, 'resources/herdrConfig/config.toml'), 'onboarding = false\n');

  run('install', '--no-herdr');
  assert.equal(existsSync(logFile), false);
  assert.equal(readFileSync(join(home, '.config/herdr/config.toml'), 'utf8'), 'onboarding = false\n');

  run('install');
  assert.equal(readFileSync(logFile, 'utf8').trim(), 'integration install pi');
  assert.equal(existsSync(join(home, '.pi/agent/extensions/herdr-agent-state.ts')), true);

  writeFileSync(join(home, '.config/herdr/runtime.log'), 'ignore me\n');
  run('capture');
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).herdr, herdrSection);
  assert.equal(existsSync(join(home, 'resources/herdrConfig/runtime.log')), false);
  assert.equal(existsSync(join(home, 'resources/extensions/herdr-agent-state.ts')), false);

  const agent = join(home, '.pi/agent');
  const settings = join(agent, 'settings.json');
  writeFileSync(settings, JSON.stringify({ packages: ['npm:pi-subagents@0.91.0'], theme: 'custom' }));
  mkdirSync(join(agent, 'pi-subagents'), { recursive: true, mode: 0o755 });
  unlinkSync(join(agent, 'extensions/herdr-agent-state.ts'));
  const plugin = join(agent, 'npm/node_modules/pi-subagents');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ version: '0.90.0' }));
  assert.throws(() => run('repair-herdr'), /requires pi-subagents >=0.91.0/);
  assert.equal(JSON.parse(readFileSync(settings)).subagents, undefined);
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ version: '0.91.0' }));
  const config = join(agent, 'extensions/subagent/config.json');
  mkdirSync(join(agent, 'extensions/subagent'), { recursive: true });
  writeFileSync(config, JSON.stringify({ toolActivation: 'dynamic', keep: true }));
  mkdirSync(join(agent, 'agents'), { recursive: true });
  writeFileSync(join(agent, 'agents/html-doc-writer.md'), '---\nname: html-doc-writer\n---\n');
  writeFileSync(join(agent, 'agents/antigravity-agent.md'), '---\nname: antigravity-agent\n---\n');
  writeFileSync(join(agent, 'agents/delegate.md'), '---\nname: delegate\n---\n');
  run('repair-herdr');
  assert.deepEqual(JSON.parse(readFileSync(config)), { keep: true });
  const repaired = JSON.parse(readFileSync(settings));
  assert.equal(repaired.theme, 'custom');
  assert.equal(repaired.subagents.agentOverrides.scout.machine, 'local');
  assert.equal(repaired.subagents.agentOverrides['html-doc-writer'].machine, 'local');
  assert.equal(repaired.subagents.agentOverrides['antigravity-agent'], undefined);
  assert.equal(repaired.subagents.agentOverrides.delegate, undefined);
  assert.equal(statSync(join(agent, 'pi-subagents')).mode & 0o777, 0o700);
  assert.equal(existsSync(join(agent, 'extensions/herdr-agent-state.ts')), true);
  assert.doesNotMatch(run('repair-herdr').toString(), /Backing up/);
});

test('doctor reports Herdr TUI status and warns without failing when missing', async t => {
  const { doctor } = await import('../doctor.mjs');
  const home = makeTempDir(t);
  const agent = join(home, '.pi/agent');
  mkdirSync(join(agent, 'extensions'), { recursive: true });
  writeFileSync(join(home, 'kit.json'), JSON.stringify({ pi: '1.10.0', herdr: { tui: true, integrations: ['pi'] }, settings: { theme: 'dark', packages: [] } }));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ theme: 'dark', packages: [] }));

  const runDoctor = async (findHerdrImpl) => {
    const logs = [];
    const prevExit = process.exitCode;
    const origLog = console.log;
    console.log = (...parts) => logs.push(parts.join(' '));
    process.exitCode = undefined;
    let exitCode;
    try {
      await doctor({
        args: [],
        repo: home,
        home,
        agent,
        roots: {},
        findHerdr: findHerdrImpl,
        exec: (_cmd, argv) => (argv[0] === '--version' ? '0.9.5' : 'ready'),
        json: p => JSON.parse(readFileSync(p, 'utf8')),
        files,
        pkgName: s => s,
        pluginVersion: () => '1.0.0',
      });
      exitCode = process.exitCode;
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
    return { output: logs.join('\n'), exitCode };
  };

  const missing = await runDoctor(() => undefined);
  assert.equal(missing.exitCode, undefined);
  assert.match(missing.output, /\[WARN\] herdr not found/);

  const noIntegration = await runDoctor(() => '/fake/herdr');
  assert.equal(noIntegration.exitCode, undefined);
  assert.match(noIntegration.output, /\[OK\] herdr 0\.9\.5/);
  assert.match(noIntegration.output, /\[WARN\] Herdr Pi integration missing/);

  writeFileSync(join(agent, 'extensions/herdr-agent-state.ts'), '// herdr\n');
  const ready = await runDoctor(() => '/fake/herdr');
  assert.equal(ready.exitCode, undefined);
  assert.match(ready.output, /\[OK\] herdr 0\.9\.5/);
  assert.match(ready.output, /\[OK\] Herdr Pi integration installed/);
});
