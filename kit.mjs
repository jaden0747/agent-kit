import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const home = homedir();
const repo = import.meta.dirname;
const agent = join(home, '.pi/agent');
const settings = join(agent, 'settings.json');
const manifest = join(repo, 'kit.json');
const roots = { extensions: '.pi/agent/extensions', themes: '.pi/agent/themes', skills: '.agents/skills', piSkills: '.pi/agent/skills' };
const preferences = ['theme', 'defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'tuiMode', 'quietStartup', 'compaction', 'hideThinkingBlock', 'showHardwareCursor'];
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const format = obj => Buffer.from(JSON.stringify(obj, null, 2) + '\n');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const pkgName = spec => typeof spec === 'string' && /^npm:((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@[^/]+)?$/.exec(spec)?.[1];
const run = (bin, args) => execFileSync(bin, args, { cwd: home, stdio: 'inherit' });
const piVersion = () => execFileSync('pi', ['--version'], { cwd: home, encoding: 'utf8' }).trim();
const pluginVersion = name => json(join(agent, 'npm/node_modules', name, 'package.json')).version;
const version = value => {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value)) throw Error(`Expected an exact version: ${value}`);
  return value;
};

function* files(dir, prefix = '') {
  if (!stat(dir)) return;
  if (!stat(dir).isDirectory()) throw Error(`Not a real directory: ${dir}`);
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.name === 'node_modules') continue;
    const path = join(dir, item.name);
    const rel = join(prefix, item.name);
    if (item.isDirectory()) yield* files(path, rel);
    else if (item.isFile() && /\.(?:[cm]?[jt]s|json|md|sh|py|txt|ya?ml)$/i.test(item.name)) yield rel;
    else throw Error(`Review unsupported file or symlink: ${path}`);
  }
}

function write(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { flag: 'wx', mode });
  renameSync(tmp, path);
}

function capture() {
  const local = json(settings);
  const config = Object.fromEntries(preferences.filter(k => k in local).map(k => [k, local[k]]));
  config.packages = (local.packages ?? []).map(source => {
    const name = pkgName(source);
    if (!name) throw Error('Review non-npm or filtered packages manually before capture.');
    return `npm:${name}@${version(pluginVersion(name))}`;
  });
  const snapshot = { pi: version(piVersion()), settings: config };
  for (const [key, root] of Object.entries(roots)) {
    const src = join(home, root);
    for (const file of files(src)) {
      const path = join(src, file);
      const data = readFileSync(path);
      if (/(?:^|\/)(?:auth|credentials|secrets|settings)\.json$/i.test(file) || /BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[\w]{30,}|sk-[\w-]{24,}/.test(data.toString())) throw Error(`Review sensitive file: ${path}`);
      write(join(repo, 'resources', key, file), data, stat(path).mode & 0o777);
    }
  }
  write(manifest, format(snapshot), 0o600);
  console.log('Snapshot ready. Review git status and diffs before pushing. Removed files are not pruned.');
}

function install() {
  const { pi, settings: config } = json(manifest);
  const local = existsSync(settings) ? json(settings) : {};
  const managed = new Set(config.packages.map(pkgName));
  const extra = (local.packages ?? []).filter(p => !managed.has(pkgName(p.source ?? p)));
  const merged = { ...local, ...config, compaction: { ...local.compaction, ...config.compaction }, packages: [...config.packages, ...extra] };
  const changes = [];
  function plan(rel, data, mode) {
    const path = join(home, rel);
    for (let p = path; p !== home; p = dirname(p)) {
      if (stat(p)?.isSymbolicLink()) throw Error(`Refusing to overwrite through a link: ${p}`);
    }
    const old = existsSync(path) ? readFileSync(path) : undefined;
    if (!old?.equals(data)) changes.push({ rel, path, data, old, mode });
  }
  for (const [key, root] of Object.entries(roots)) {
    const dir = join(repo, 'resources', key);
    for (const file of files(dir)) {
      const path = join(dir, file);
      plan(join(root, file), readFileSync(path), stat(path).mode & 0o777);
    }
  }
  plan('.pi/agent/settings.json', format(merged), 0o600);
  try {
    const current = piVersion();
    if (current !== pi) console.warn(`Keeping existing Pi ${current}; snapshot used ${pi}.`);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    run('npm', ['install', '--global', `@earendil-works/pi-coding-agent@${version(pi)}`]);
    piVersion();
  }
  const backup = join(home, '.agent-kit-backups', new Date().toISOString().replaceAll(':', '-'));
  if (changes.some(c => c.old)) console.log(`Backing up changed files to ${backup}`);
  for (const c of changes) if (c.old) write(join(backup, c.rel), c.old, 0o600);
  for (const c of changes) write(c.path, c.data, c.mode);
  const missing = config.packages.filter(source => {
    try { return !source.endsWith('@' + pluginVersion(pkgName(source))); } catch { return true; }
  });
  // Pi skips pinned sources during update, even when not yet installed.
  for (const source of missing) run('pi', ['install', source, '--no-approve']);
  for (const source of config.packages) {
    if (!source.endsWith('@' + pluginVersion(pkgName(source)))) throw Error(`Check package: ${source}`);
  }
  console.log(`Ready: ${changes.length} files changed; ${config.packages.length} plugins verified. Start pi and use /login if needed.`);
}

if (process.env.PI_CODING_AGENT_DIR) throw Error('Unset PI_CODING_AGENT_DIR to use the standard Pi home.');
if (process.argv[2] === 'capture') capture();
else if (process.argv[2] === 'install') install();
else throw Error('Usage: node kit.mjs install|capture');
