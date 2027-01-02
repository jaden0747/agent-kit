import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { npmDir } from '../lib/context.mjs';
import { SUPPORTED_VERSION, drawToastPatch, openuiPatches, patchOpenui } from '../lib/patch-openui.mjs';

const extensionPath = root => join(root, 'src', 'pi', 'extension.ts');

// Model-facing contract lines, checkSource-shaped: the model must keep receiving the full error
// text, so these survive patching unchanged even though the user-facing renders are quieted.
const errorTextLine = '\t\tconst errorText = `The widget was not drawn: ${errors.length} error(s). Fix these and ${again}.`;\n\t\treturn { ok: false, errors, help: "", warnings: [], errorText };';
const errorThrowLine = '\t\tif (!check.ok) throw new Error(check.errorText);';

// Full valid pre-patch source: contains every patch region exactly once plus the contract lines.
const prePatchSource = [
  'function restoredWidget(details: any) {',
  '\tif (!c.ok || !c.root) return new Text(fallbackLines(source, c.errors, lang).map((l) => theme.fg("warning", l)).join("\\n"), 0, 0);',
  '\treturn new OpenUIWidget(id, c.root, theme, mode, c.notes);',
  '}',
  'export function checkSource(source: string, again = "call render_widget again with the full corrected source"): SourceCheck {',
  '\tconst fail = (errors: string[]): SourceCheck => {',
  errorTextLine,
  '\t};',
  '\treturn { ok: true, errors: [], help: "", warnings: [], errorText: "" };',
  '}',
  errorThrowLine,
  '\t\trenderResult(result: any, _opts: any, theme: any, ctx: any) {',
  '\t\t\tif (ctx.isError) {',
  '\t\t\t\t// the model gets the whole list; show a person the same thing',
  '\t\t\t\tconst lines = String(result?.content?.[0]?.text ?? "failed").split("\\n").slice(0, 9);',
  '\t\t\t\treturn new Text(lines.map((l) => theme.fg("error", l)).join("\\n"), 0, 0);',
  '\t\t\t}',
  '\t\t}',
  '\t\tif (!c.ok) return ctx.ui.notify(`${title}: ${c.errors.slice(0, 3).join(" | ")}`, "error");',
  '',
].join('\n');

function fixtureRoot(t, source = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-openui-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: SUPPORTED_VERSION }));
  mkdirSync(join(root, 'src/pi'), { recursive: true });
  writeFileSync(extensionPath(root), source);
  return root;
}

test('patchOpenui rejects unsupported versions and incompatible pinned sources', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-openui-guard-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, 'package.json'), '{"version":"99.99.99"}');
  assert.throws(() => patchOpenui(root), /do not support/);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: SUPPORTED_VERSION }));
  mkdirSync(join(root, 'src/pi'), { recursive: true });
  writeFileSync(extensionPath(root), 'unexpected');
  assert.throws(() => patchOpenui(root), /Unexpected pi-openui source/);
});

test('patchOpenui quiets user-facing widget errors and is idempotent', (t) => {
  const root = fixtureRoot(t, prePatchSource);
  const path = extensionPath(root);

  patchOpenui(root);
  const patched = readFileSync(path, 'utf8');
  // User-facing render paths are quieted.
  assert.match(patched, /theme\.fg\("dim", label\)/);
  assert.match(patched, /text\.match\(\/\(\\d\+\) error\/\)/);
  assert.match(patched, /ctx\.ui\.notify\(`\$\{title\}: \$\{c\.errors\.length\} error\$\{c\.errors\.length === 1 \? "" : "s"\}`, "info"\)/);
  assert.match(patched, /widget unavailable \(\$\{c\.errors\.length\} error/);
  // The old loud user-facing renders are gone.
  assert.doesNotMatch(patched, /theme\.fg\("error", l\)/);
  assert.doesNotMatch(patched, /fallbackLines\(source, c\.errors, lang\)/);
  assert.doesNotMatch(patched, /"error"\);/);
  // The model keeps the full error text: the checkSource-shaped contract lines are untouched.
  assert.ok(patched.includes(errorTextLine), 'errorText construction must survive patching');
  assert.ok(patched.includes(errorThrowLine), 'throw new Error(check.errorText) must survive patching');
  // Verification is string-level only: extension.ts imports @earendil-works/pi-tui, typebox and
  // sibling modules, so executing the patched file is infeasible here. The structural smoke check
  // below (every quiet marker present, every loud marker gone) stands in for a runtime check.
  for (const [, replacements] of openuiPatches) {
    for (const [before, after] of replacements) {
      assert.ok(patched.includes(after), 'expected quiet marker in patched output');
      assert.ok(!patched.includes(before), 'expected loud marker gone from patched output');
    }
  }

  patchOpenui(root); // Double apply must be a no-op.
  assert.equal(readFileSync(path, 'utf8'), patched);
});

test('patchOpenui rejects a source where a patch region is ambiguous', (t) => {
  // Full valid source plus a second copy of the draw() notify region: the first region applies
  // cleanly, then the duplicated region trips the duplicate (not missing) detection branch.
  const [drawToastBefore] = drawToastPatch;
  const root = fixtureRoot(t, `${prePatchSource}\n${drawToastBefore}\n`);
  assert.throws(() => patchOpenui(root), /Unexpected pi-openui source/);
});

const modules = join(npmDir, 'node_modules');
const installed = join(modules, 'pi-openui');
test('patchOpenui upgrades a temporary copy of the pinned live plugin without touching the install', {
  skip: !existsSync(join(installed, 'src/pi/extension.ts')) && 'Pinned live plugin is not installed',
}, async (t) => {
  if (JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version !== SUPPORTED_VERSION) {
    return t.skip('Live plugin does not match the pinned version');
  }
  const liveBefore = readFileSync(extensionPath(installed), 'utf8');
  // The reverse-apply below assumes the live install is already patched; a fresh machine (plain
  // `pi install`, no kit update) has the untouched 0.5.0 source, so skip instead of failing.
  const unpatched = openuiPatches.some(([, replacements]) =>
    replacements.some(([, after]) => !liveBefore.includes(after)));
  if (unpatched) return t.skip('live install is not patched');
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'kit-live-openui-')));
  t.after(() => rmSync(temp, { force: true, recursive: true }));
  const copy = join(temp, 'plugin');
  cpSync(installed, copy, { recursive: true });
  // The live install is already patched, so reverse-apply each quieted render inside the temp copy
  // to reconstruct the genuine pre-patch 0.5.0 source; re-patching must then restore it exactly.
  const copyPath = extensionPath(copy);
  let source = readFileSync(copyPath, 'utf8');
  for (const [, replacements] of openuiPatches) {
    for (const [before, after] of replacements) {
      assert.equal(source.split(after).length, 2, 'live copy should contain exactly one quiet marker');
      source = source.replace(after, () => before);
    }
  }
  writeFileSync(copyPath, source);
  patchOpenui(copy);
  const patched = readFileSync(copyPath, 'utf8');
  assert.match(patched, /the user gets a quiet count-only line/);
  assert.match(patched, /ctx\.ui\.notify\(`\$\{title\}: \$\{c\.errors\.length\} error/, 'quiet notify level');
  // Re-patching the reconstructed pre-patch source reproduces the live install byte-for-byte.
  assert.equal(patched, liveBefore);
  patchOpenui(copy); // Double apply must be a no-op.
  assert.equal(readFileSync(copyPath, 'utf8'), patched);
  // The live install must be untouched by the whole temp-copy workflow.
  assert.equal(readFileSync(extensionPath(installed), 'utf8'), liveBefore);
});