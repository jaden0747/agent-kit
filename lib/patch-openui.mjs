import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmDir } from './context.mjs';
import { assertNoSymlink, json, stat, write } from './fsutil.mjs';

export const SUPPORTED_VERSION = '0.5.0';

// Failed widget draws stay visible to the model through execute() error paths; only the user-facing
// render paths are quieted to a dim count-only one-liner.
const renderResultErrorBefore = `\t\t\tif (ctx.isError) {
\t\t\t\t// the model gets the whole list; show a person the same thing
\t\t\t\tconst lines = String(result?.content?.[0]?.text ?? "failed").split("\\n").slice(0, 9);
\t\t\t\treturn new Text(lines.map((l) => theme.fg("error", l)).join("\\n"), 0, 0);
\t\t\t}`;
const renderResultErrorAfter = `\t\t\tif (ctx.isError) {
\t\t\t\t// the model gets the whole list; the user gets a quiet count-only line
\t\t\t\tconst text = String(result?.content?.[0]?.text ?? "");
\t\t\t\tconst m = text.match(/(\\d+) error/);
\t\t\t\tconst label = m ? \`render_widget: \${m[1]} error\${m[1] === "1" ? "" : "s"} — fixing and retrying\` : "render_widget: draw failed — fixing and retrying";
\t\t\t\treturn new Text(theme.fg("dim", label), 0, 0);
\t\t\t}`;
const drawToastBefore = '\t\tif (!c.ok) return ctx.ui.notify(`${title}: ${c.errors.slice(0, 3).join(" | ")}`, "error");';
const drawToastAfter = '\t\tif (!c.ok) return ctx.ui.notify(`${title}: ${c.errors.length} error${c.errors.length === 1 ? "" : "s"}`, "info");';
const restoredFallbackBefore = '\tif (!c.ok || !c.root) return new Text(fallbackLines(source, c.errors, lang).map((l) => theme.fg("warning", l)).join("\\n"), 0, 0);';
const restoredFallbackAfter = '\tif (!c.ok || !c.root) return new Text(theme.fg("dim", `widget unavailable (${c.errors.length} error${c.errors.length === 1 ? "" : "s"})`), 0, 0);';

// Named before/after pairs are the source of truth; the test can import a specific region
// (e.g. drawToastPatch) without reaching into the patches tuple structure.
const renderResultErrorPatch = [renderResultErrorBefore, renderResultErrorAfter];
export const drawToastPatch = [drawToastBefore, drawToastAfter];
const restoredFallbackPatch = [restoredFallbackBefore, restoredFallbackAfter];

const patches = [
  ['pi/extension.ts', [
    renderResultErrorPatch,
    drawToastPatch,
    restoredFallbackPatch,
  ]],
];

// Exported so tests can reverse-apply the quieted renders to reconstruct the genuine pre-patch
// source; the live install is already patched, so a temp copy alone no longer validates the Before strings.
export const openuiPatches = patches;

export function checkOpenuiPatch(root = join(npmDir, 'node_modules/pi-openui'), { allowAnyVersion = false } = {}) {
  const packagePath = join(root, 'package.json');
  if (!existsSync(packagePath)) {
    return {
      ok: false,
      status: 'missing-file',
      version: null,
      supportedVersion: SUPPORTED_VERSION,
      versionSupported: false,
      file: 'package.json',
      error: 'Missing package.json in pi-openui',
    };
  }
  assertNoSymlink(packagePath, root);
  const { version } = json(packagePath);
  const versionSupported = version === SUPPORTED_VERSION;
  if (!allowAnyVersion && !versionSupported) {
    return {
      ok: false,
      status: 'unsupported-version',
      version,
      supportedVersion: SUPPORTED_VERSION,
      versionSupported: false,
      file: null,
      error: `Quiet widget errors do not support pi-openui ${version}`,
    };
  }

  let hunksMatched = 0;
  let hunksAlreadyApplied = 0;
  for (const [file, replacements] of patches) {
    const path = join(root, 'src', file);
    if (!existsSync(path)) {
      return {
        ok: false,
        status: 'missing-file',
        version,
        supportedVersion: SUPPORTED_VERSION,
        versionSupported,
        file: `src/${file}`,
        error: `Missing pi-openui source file src/${file}`,
      };
    }
    assertNoSymlink(path, root);
    let source = readFileSync(path, 'utf8');
    for (const [before, after] of replacements) {
      if (source.includes(after)) {
        hunksAlreadyApplied++;
        continue;
      }
      if (source.split(before).length !== 2) {
        return {
          ok: false,
          status: 'mismatch',
          version,
          supportedVersion: SUPPORTED_VERSION,
          versionSupported,
          file: `src/${file}`,
          error: `Unexpected pi-openui source in ${file}`,
        };
      }
      source = source.replace(before, () => after);
      hunksMatched++;
    }
  }
  return {
    ok: true,
    status: hunksMatched === 0 ? 'already-patched' : 'patchable',
    version,
    supportedVersion: SUPPORTED_VERSION,
    versionSupported,
    hunksMatched,
    hunksAlreadyApplied,
  };
}

export function patchOpenui(root = join(npmDir, 'node_modules/pi-openui')) {
  const packagePath = join(root, 'package.json');
  assertNoSymlink(packagePath);
  const { version } = json(packagePath);
  if (version !== SUPPORTED_VERSION) throw Error(`Quiet widget errors do not support pi-openui ${version}`);

  const changes = patches.map(([file, replacements]) => {
    const path = join(root, 'src', file);
    assertNoSymlink(path);
    const original = readFileSync(path, 'utf8');
    let source = original;
    for (const [before, after] of replacements) {
      if (source.includes(after)) continue;
      if (source.split(before).length !== 2) throw Error(`Unexpected pi-openui source in ${file}`);
      source = source.replace(before, () => after);
    }
    return { path, source, original, mode: stat(path).mode & 0o777 };
  });
  for (const { path, source, original, mode } of changes) {
    if (source !== original) write(path, source, mode);
  }
}
