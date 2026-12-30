import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const providerNames = {
  graphify: /\bgraphify\b/i,
  crg: /\b(?:crg|code[-_ ]review[-_ ]graph)\b/i,
  lsp: /\b(?:lsp|language[-_ ]servers?|clangd|compile_commands\.json|typescript-language-server|rust-analyzer|pyright-langserver|vtsls|bashls|gopls)\b/i,
};
const recoveryVerb = "install|set up|configure|update|refresh|rebuild|build|initialize|enable|restart|start|generate";
const directive = new RegExp(`(?:^|[.!?;:]\\s+)\\s*(?:[-*>#|]+\\s*)*(?:\\d+\\.\\s*)?(?:${recoveryVerb})\\s+`, "i");
const setupName = new RegExp(`\\b(?:setup|recovery|${recoveryVerb.replace("set up", "set[-_ ]up")})\\b`, "i");
const safePath = /^[a-zA-Z0-9_. /-]+$/;
const maxBytes = 64 * 1024;
const maxResults = 8;
const doc = /\.(?:md|mdx|rst|txt|adoc)$/i;
const config = /\.(?:jsonc?|toml|ya?ml)$/i;
const scripts = /^(?:makefile|gnumakefile|justfile|package\.json)$/i;

export function repoRoot(cwd: string): string {
  let dir = cwd;
  for (let depth = 0; depth < 24; depth++) {
    try {
      const git = lstatSync(join(dir, ".git"));
      if (git.isFile() || git.isDirectory()) return dir;
    } catch { /* No repository marker here. */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return cwd;
}

function matchingLine(path: string, provider: RegExp, named: boolean, seen: Set<string>): number | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return;
    // Case-insensitive filesystems can resolve several conventional spellings to one file.
    const identity = `${stat.dev}:${stat.ino}`;
    if (seen.has(identity)) return;
    const bytes = Buffer.allocUnsafe(maxBytes);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const text = bytes.toString("utf8", 0, count);
    if (text.includes("\0")) return;
    const command = new RegExp(`(?:^\\s*\\$?\\s*|[\`"']\\s*|\\brun\\s+)/?${provider.source}\\s+(?:${recoveryVerb}|init|setup|index)(?=\\s|[\`"';|]|$)`, "i");
    const imperativeDoc = doc.test(path) || !config.test(path);
    for (const [index, line] of text.split("\n").entries()) {
      const text = line.replace(/`/g, "");
      const instruction = directive.exec(text);
      if (command.test(line) || (imperativeDoc && instruction &&
          provider.test(text.slice(instruction.index + instruction[0].length)
            .split(/[.!?](?=\s)|;|\band\s+(?:use|then|search|query|review|run)\b/i)[0]!))) {
        seen.add(identity);
        return index + 1;
      }
    }
    if (!named) return;
    seen.add(identity);
    return 0;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Locate recovery leads without returning repository text or running repository commands. */
export function findRecovery(cwd: string, provider: "graphify" | "crg" | "lsp", file?: string): string[] {
  let root: string;
  let base: string;
  try {
    base = realpathSync(cwd);
    root = repoRoot(base);
  } catch {
    return [];
  }
  const pattern = providerNames[provider];
  const candidates = new Map<string, number>();
  const ancestors: string[] = [];
  let dir = file ? dirname(resolve(base, file)) : base;
  const scope = relative(root, dir);
  if (scope === ".." || scope.startsWith(`..${sep}`) || isAbsolute(scope)) dir = base;
  try {
    if (realpathSync(dir) !== dir) dir = base;
  } catch { dir = base; }
  for (let depth = 0; dir !== root && depth < 24; depth++, dir = dirname(dir)) ancestors.push(dir);
  ancestors.push(root);

  function add(path: string, priority: number): void {
    const rel = relative(root, path).split(sep).join("/");
    if (safePath.test(rel) && !candidates.has(rel)) candidates.set(rel, priority);
  }

  for (const ancestor of ancestors) {
    add(join(ancestor, "AGENTS.md"), 0);
    for (const name of ["README.md", "CONTRIBUTING.md"]) add(join(ancestor, name), 2);
    for (const name of ["Makefile", "makefile", "GNUmakefile", "justfile", "package.json"]) {
      add(join(ancestor, name), 3);
    }
  }

  const queue = [".agents", ".pi", ".claude", ".github", "skills", "config", "docs", "doc", "references", "."]
    .map(name => ({ path: join(root, name), depth: name === "." ? 3 : 0 }));
  let remainingEntries = 640;
  for (let i = 0; i < queue.length && i < 48 && remainingEntries > 0; i++) {
    const { path, depth } = queue[i]!;
    try {
      if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) continue;
      const handle = opendirSync(path);
      try {
        for (let count = 0; count < 96 && remainingEntries > 0; count++, remainingEntries--) {
          const entry = handle.readSync();
          if (!entry) break;
          if (!safePath.test(entry.name)) continue;
          const child = join(path, entry.name);
          if (entry.isDirectory() && depth < 3 && queue.length < 48 && !entry.name.startsWith(".")) {
            queue.push({ path: child, depth: depth + 1 });
          } else if (entry.isFile() && entry.name !== "AGENTS.md") {
            if (scripts.test(entry.name)) add(child, 3);
            else if (config.test(entry.name) || entry.name === "SKILL.md") add(child, 1);
            else if (doc.test(entry.name)) add(child, 2);
          }
        }
      } finally { handle.closeSync(); }
    } catch { /* Missing, unreadable, or concurrently removed directory. */ }
  }

  const leads: string[] = [];
  const seen = new Set<string>();
  // Stable sorting keeps the nearest applicable instructions first.
  for (const [rel, priority] of [...candidates].sort((a, b) => a[1] - b[1]).slice(0, 192)) {
    const path = join(root, rel);
    try {
      if (realpathSync(dirname(path)) !== dirname(path)) continue;
    } catch { continue; }
    const name = basename(path).replace(/_/g, "-");
    const named = priority !== 0 && doc.test(name) && setupName.test(name) &&
      (pattern.test(name) || pattern.test(basename(dirname(path))));
    const line = matchingLine(path, pattern, named, seen);
    if (line !== undefined) leads.push(line ? `${rel}:${line}` : rel);
    if (leads.length >= maxResults) break;
  }
  return leads;
}
