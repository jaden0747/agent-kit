import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { npmDir } from '../lib/context.mjs';
import { SUPPORTED_VERSION, patchLspAdapter } from '../lib/patch-lsp-adapter.mjs';
import { syncLsp, verifyLsp } from '../resources/extensions/lib/navigation-lsp.ts';

test('syncLsp delivers fingerprints after edits and before queries using canonical workspace paths', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'kit-lsp-'));
  const root = realpathSync(temp);
  const alias = join(temp, 'alias');
  symlinkSync(root, alias, 'junction');
  const bridge = Symbol.for('agent-kit.lsp-sync.v1');
  t.after(() => {
    delete globalThis[bridge];
    rmSync(temp, { force: true, recursive: true });
  });
  await syncLsp(join(temp, 'missing'), 'old', 'read');
  await syncLsp(root, 'old', '');
  await assert.rejects(syncLsp(root, 'old', 'lsp_hover'), /synchronization is unavailable/);
  const fingerprints = [];
  let fail = false;
  globalThis[bridge] = new Map([[root, new Set([async (fingerprint) => {
    if (fail) throw Error('refresh failed');
    fingerprints.push(fingerprint);
  }])]]);
  await syncLsp(root, 'old', 'lsp_hover');
  fail = true;
  await assert.rejects(syncLsp(root, 'new', 'lsp_more'), /refresh failed/);
  fail = false;
  await syncLsp(root, 'new', 'lsp_more');
  await syncLsp(alias, 'newer', '');
  await syncLsp(root, 'newer', 'lsp_references');
  assert.deepEqual(fingerprints, ['old', 'new', 'newer', 'newer']);
});

test('patchLspAdapter rejects unsupported versions and incompatible pinned sources', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-adapter-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, 'package.json'), '{"version":"99.99.99"}');
  assert.throws(() => patchLspAdapter(root), /does not support/);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: SUPPORTED_VERSION }));
  mkdirSync(join(root, 'src/lsp'), { recursive: true });
  writeFileSync(join(root, 'src/lsp/client.ts'), 'unexpected');
  assert.throws(() => patchLspAdapter(root), /Unexpected pi-lsp-adapter source/);
});

test('verifyLsp validates targets and preserves verification results and errors across workspace aliases', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'kit-verify-lsp-'));
  const root = realpathSync(temp);
  const file = join(root, 'sample.ts');
  const alias = join(root, 'alias');
  const outside = join(root, 'outside');
  const bridge = Symbol.for('agent-kit.lsp-verify.v1');
  t.after(() => {
    delete globalThis[bridge];
    rmSync(temp, { force: true, recursive: true });
  });
  writeFileSync(file, '');
  symlinkSync(root, alias, 'junction');
  symlinkSync(tmpdir(), outside, 'junction');
  await assert.rejects(verifyLsp(root, file, 'ready'), /verification is unavailable/);
  await assert.rejects(verifyLsp(root, 'sample.ts', 'ready'), /absolute file path/);
  await assert.rejects(verifyLsp(root, join(root, 'gone.ts'), 'ready'), { code: 'ENOENT' });
  await assert.rejects(verifyLsp(root, root, 'ready'), /not a file/);
  await assert.rejects(verifyLsp(root, outside, 'ready'), /outside workspace/);
  let diagnostics = 'LSP diagnostics confirmed clean';
  globalThis[bridge] = new Map([[root, new Set([async (path, phase) => {
    assert.equal(path, 'sample.ts');
    if (phase === 'ready') return 'LSP ready';
    if (!diagnostics) throw Error('LSP diagnostics unverified');
    return diagnostics;
  }])]]);
  assert.equal(await verifyLsp(alias, join(alias, 'sample.ts'), 'ready'), 'LSP ready');
  assert.match(await verifyLsp(root, file, 'diagnostics'), /confirmed clean/);
  diagnostics = 'LSP diagnostics: 1 finding';
  assert.match(await verifyLsp(root, file, 'diagnostics'), /1 finding/);
  diagnostics = '';
  await assert.rejects(verifyLsp(root, file, 'diagnostics'), /diagnostics unverified/);
  assert.equal(await verifyLsp(root, file, 'ready'), 'LSP ready');
});

const modules = join(npmDir, 'node_modules');
const installed = join(modules, 'pi-lsp-adapter');
test('patchLspAdapter upgrades a temporary copy of the pinned live adapter and checks diagnostic publications', {
  skip: !existsSync(join(installed, 'src/index.ts')) && 'Pinned live adapter is not installed',
}, async (t) => {
  if (JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version !== SUPPORTED_VERSION) {
    return t.skip('Live adapter does not match the pinned version');
  }
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'kit-live-lsp-')));
  t.after(() => rmSync(temp, { force: true, recursive: true }));
  const copy = join(temp, 'adapter');
  cpSync(installed, copy, { recursive: true });
  patchLspAdapter(copy);
  const paths = ['index.ts', 'lsp/client.ts', 'lsp/runtimeManager.ts'].map((file) => join(copy, 'src', file));
  const once = paths.map((path) => readFileSync(path, 'utf8'));
  patchLspAdapter(copy);
  assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), once);

  const { createJiti } = await import('jiti').catch(() => ({}));
  if (!createJiti) return t.skip('Jiti is unavailable (idempotence checked)');
  const deps = join(temp, 'node_modules');
  mkdirSync(deps);
  for (const dependency of ['vscode-jsonrpc', 'vscode-languageserver-protocol', 'vscode-uri']) {
    symlinkSync(join(modules, dependency), join(deps, dependency), 'junction');
  }
  symlinkSync(fileURLToPath(new URL('../node_modules/typebox', import.meta.url)), join(deps, 'typebox'), 'junction');
  const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false });
  const { LspClient } = await jiti.import(paths[1]);
  const { LspRuntimeManager } = await jiti.import(paths[2]);
  let publish;
  let opened;
  const createClient = (onPublish, onDocument) => new LspClient({
    id: 'fake', ownerId: 'fake', config: { server: { id: 'fake' }, rootDir: temp },
    processRegistry: {},
    spawner: () => ({ pid: 1, once() {} }),
    connectionFactory: () => ({
      onNotification(method, handler) {
        assert.equal(method, 'textDocument/publishDiagnostics');
        onPublish(handler);
        return { dispose() {} };
      },
      onRequest: () => ({ dispose() {} }),
      async sendNotification(method, params) {
        onDocument(method, params);
      },
    }),
  });
  const client = createClient((handler) => { publish = handler; }, (method, { textDocument }) => {
    if (method !== 'textDocument/didClose') opened = textDocument;
  });
  const filePath = join(temp, 'source.ts');
  writeFileSync(filePath, 'initial');
  const runtime = new LspRuntimeManager({ cwd: temp, diagnosticsWaitMs: 35 });
  runtime.selectServerForFile = async () => ({
    filePath, rootDir: temp, server: { id: 'fake' }, filetype: 'typescript',
    text: readFileSync(filePath, 'utf8'),
  });
  runtime.ensureClient = async ({ allowAutoInstall, allowPromptInstall }) => {
    assert.equal(allowAutoInstall, false);
    assert.equal(allowPromptInstall, false);
    return { client };
  };
  assert.match(await runtime.readyForFile(filePath), /LSP ready \(fake\)/);
  const { uri } = opened;
  await assert.rejects(runtime.diagnostics(filePath), /did not publish diagnostics/);
  publish({ uri, version: 1, diagnostics: [] });
  assert.deepEqual((await runtime.diagnostics(filePath)).diagnostics, []);

  const finding = { message: 'sample error', severity: 1 };
  writeFileSync(filePath, 'edited');
  await client.refreshOpenFiles();
  await assert.rejects(runtime.diagnostics(filePath), /did not publish diagnostics/);
  assert.equal(opened.version, 2);
  publish({ uri, version: 1, diagnostics: [] });
  await assert.rejects(runtime.diagnostics(filePath), /did not publish diagnostics/);
  const pending = runtime.diagnostics(filePath);
  const publication = setTimeout(() => publish({ uri, version: 2, diagnostics: [finding] }), 5);
  t.after(() => clearTimeout(publication));
  assert.deepEqual((await pending).diagnostics, [finding]);
  publish({ uri, version: 2, diagnostics: [] });
  assert.deepEqual((await runtime.diagnostics(filePath)).diagnostics, []);

  rmSync(filePath);
  await client.refreshOpenFiles();
  writeFileSync(filePath, 'reopened');
  await runtime.readyForFile(filePath);
  assert.equal(opened.version, 3);
  publish({ uri, version: 2, diagnostics: [] });
  await assert.rejects(runtime.diagnostics(filePath), /did not publish diagnostics/);
  publish({ uri, version: 3, diagnostics: [] });
  assert.deepEqual((await runtime.diagnostics(filePath)).diagnostics, []);

  const keys = new Set();
  let shutdowns = 0;
  let freshDiagnostics = [finding];
  runtime.startClient = async ({ key, allowAutoInstall, allowPromptInstall }, retain) => {
    assert.equal(allowAutoInstall, false);
    assert.equal(allowPromptInstall, false);
    assert.equal(retain, false);
    assert.ok(!keys.has(key));
    keys.add(key);
    let freshPublish;
    const fresh = createClient((handler) => { freshPublish = handler; }, (method, { textDocument }) => {
      assert.equal(method, 'textDocument/didOpen');
      assert.equal(textDocument.text, readFileSync(filePath, 'utf8'));
      assert.equal(textDocument.version, 1);
      if (freshDiagnostics !== undefined) freshPublish({ uri: textDocument.uri, diagnostics: freshDiagnostics });
    });
    fresh.shutdown = async () => { shutdowns += 1; return true; };
    return { client: fresh };
  };

  writeFileSync(filePath, 'another edit');
  await client.refreshOpenFiles();
  const afterEdit = runtime.diagnostics(filePath);
  publish({ uri, diagnostics: [] }); // Ambiguous publication on the old connection must not win.
  assert.deepEqual((await afterEdit).diagnostics, [finding]);
  assert.equal(shutdowns, 1);

  writeFileSync(filePath, 'known unversioned server');
  freshDiagnostics = [];
  assert.deepEqual((await runtime.diagnostics(filePath)).diagnostics, []);
  assert.equal(shutdowns, 2);
  freshDiagnostics = undefined;
  await assert.rejects(runtime.diagnostics(filePath), /did not publish diagnostics/);
  assert.equal(shutdowns, 3);
});
