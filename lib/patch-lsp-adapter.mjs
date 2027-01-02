import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmDir } from './context.mjs';
import { assertNoSymlink, json, stat, write } from './fsutil.mjs';

export const SUPPORTED_VERSION = '0.2.1';

const previousPublicationHandler = `        const document = this.documents.get(params.uri);
        if (!document) return;
        // An unversioned publication cannot distinguish a delayed result from
        // diagnostics for an edit or reopen. Only accept it on the first open.
        if (params.version === undefined ? this.versions.get(params.uri) !== 1 : params.version !== document.version) return;
        this.diagnosticsByUri.set(params.uri, params.diagnostics);`;

const readinessMethod = `  async readyForFile(filePath: string): Promise<string> {
    const target = await this.prepareFileTarget(filePath, false);
    if (target.client.isExited) throw new Error(\`LSP server \${target.client.serverId} exited during readiness check.\`);
    return \`LSP ready (\${target.client.serverId}) for \${target.filePath}.\`;
  }

`;
const diagnosticsHeader = `  async diagnostics(filePath: string): Promise<LspDiagnosticsResult> {
    const target = await this.prepareFileTarget(filePath, false);`;
const diagnosticsWait = `
    const deadline = Date.now() + this.diagnosticsWaitMs;
    let diagnostics = target.client.getVerifiedDiagnostics(target.uri, target.text);
    while (diagnostics === undefined && Date.now() < deadline) {
      await delay(Math.min(25, Math.max(0, deadline - Date.now())));
      diagnostics = target.client.getVerifiedDiagnostics(target.uri, target.text);
    }
    if (diagnostics === undefined) {
      throw new Error(\`LSP diagnostics unverified for \${target.filePath}: \${target.client.serverId} did not publish diagnostics for the current document within \${this.diagnosticsWaitMs}ms.\`);
    }
    if (await readFile(target.filePath, "utf8") !== target.text) {
      throw new Error(\`LSP diagnostics unverified for \${target.filePath}: the file changed during verification.\`);
    }
    diagnostics = target.client.getVerifiedDiagnostics(target.uri, target.text);
    if (diagnostics === undefined) {
      throw new Error(\`LSP diagnostics unverified for \${target.filePath}: diagnostics were invalidated during verification.\`);
    }`;

const patches = [
  ['lsp/client.ts', [
    ['  DidChangeTextDocumentNotification,', '  DidChangeTextDocumentNotification,\n  DidCloseTextDocumentNotification,'],
    ['  private readonly documents =', `  // Keep versions monotonic even when a URI is closed and reopened.
  private readonly versions = new Map<string, number>();
  private readonly documents =`],
    ['  private readonly disposables:', `  private readonly unversionedDiagnosticUris = new Set<string>();
  private readonly disposables:`],
    [`      const document: LspClientDocument = { uri, filePath, languageId, text, version: 1 };
      this.documents.set(uri, document);
      await this.connection.sendNotification(DidOpenTextDocumentNotification.method, {
        textDocument: { uri, languageId, version: document.version, text },
      });`, `      const version = this.nextDocumentVersion(uri);
      const document: LspClientDocument = { uri, filePath, languageId, text, version };
      this.documents.set(uri, document);
      try {
        await this.connection.sendNotification(DidOpenTextDocumentNotification.method, {
          textDocument: { uri, languageId, version, text },
        });
      } catch (error) {
        if (this.documents.get(uri) === document && document.version === version) {
          this.documents.delete(uri);
          this.diagnosticsByUri.delete(uri);
        }
        throw error;
      }`],
    ['  getDiagnostics(uri: string): Diagnostic[] {', `  // Agent Kit: refresh this server's already-open documents from disk.
  async refreshOpenFiles(): Promise<void> {
    for (const document of [...this.documents.values()]) {
      const text = await readFile(document.filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return undefined;
      });
      if (text === undefined) {
        await this.connection.sendNotification(DidCloseTextDocumentNotification.method, {
          textDocument: { uri: document.uri },
        });
        this.documents.delete(document.uri);
        this.diagnosticsByUri.delete(document.uri);
      } else {
        await this.syncFile(document.filePath, document.languageId, text);
      }
    }
  }

  getDiagnostics(uri: string): Diagnostic[] {`],
    ['  async hover(uri:', `  getVerifiedDiagnostics(uri: string, text: string): Diagnostic[] | undefined {
    if (this.exited) throw new Error(\`LSP server \${this.serverId} exited before diagnostics could be verified.\`);
    if (this.documents.get(uri)?.text !== text) {
      throw new Error(\`LSP document changed while verifying diagnostics for \${uri}.\`);
    }
    return this.diagnosticsByUri.get(uri);
  }

  private nextDocumentVersion(uri: string): number {
    const version = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, version);
    return version;
  }

  async hover(uri:`],
    ['  private registerConnectionHandlers():', `  needsFreshDiagnosticsClient(uri: string): boolean {
    return this.unversionedDiagnosticUris.has(uri) && (this.versions.get(uri) ?? 0) > 1;
  }

  private registerConnectionHandlers():`],
    [`      existing.version += 1;
      existing.text = text;
      existing.languageId = languageId;
      await this.connection.sendNotification(DidChangeTextDocumentNotification.method, {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text }],
      });`, `      const previous = { ...existing };
      const version = existing.version = this.nextDocumentVersion(uri);
      existing.text = text;
      existing.languageId = languageId;
      this.diagnosticsByUri.delete(uri);
      try {
        await this.connection.sendNotification(DidChangeTextDocumentNotification.method, {
          textDocument: { uri, version },
          contentChanges: [{ text }],
        });
      } catch (error) {
        if (existing.version === version) {
          Object.assign(existing, previous);
          this.diagnosticsByUri.delete(uri);
        }
        throw error;
      }`, `      const previous = { ...existing };
      const version = ++existing.version;
      existing.text = text;
      existing.languageId = languageId;
      this.diagnosticsByUri.delete(uri);
      try {
        await this.connection.sendNotification(DidChangeTextDocumentNotification.method, {
          textDocument: { uri, version },
          contentChanges: [{ text }],
        });
      } catch (error) {
        if (existing.version === version) Object.assign(existing, previous);
        throw error;
      }`],
    ['publishDiagnostics: { relatedInformation: true,', 'publishDiagnostics: { versionSupport: true, relatedInformation: true,'],
    ['        this.diagnosticsByUri.set(params.uri, params.diagnostics);', `        const document = this.documents.get(params.uri);
        if (!document) return;
        if (params.version === undefined) {
          this.unversionedDiagnosticUris.add(params.uri);
          if (this.versions.get(params.uri) !== 1) return;
        } else if (params.version !== document.version) {
          return;
        }
        this.diagnosticsByUri.set(params.uri, params.diagnostics);`, previousPublicationHandler],
    ['value is { uri: string; diagnostics: Diagnostic[] }', 'value is { uri: string; version?: number; diagnostics: Diagnostic[] }'],
    ['    typeof value.uri === "string" &&', '    typeof value.uri === "string" &&\n    (!("version" in value) || typeof value.version === "number") &&'],
    ['import { spawn', 'import { readFile } from "node:fs/promises";\nimport { spawn'],
  ]],
  ['lsp/runtimeManager.ts', [
    ['import { readFile }', 'import { randomUUID } from "node:crypto";\nimport { readFile }'],
    ['this.diagnosticsWaitMs = options.diagnosticsWaitMs ?? 350;', 'this.diagnosticsWaitMs = options.diagnosticsWaitMs ?? 5_000;'],
    [`  async diagnostics(filePath: string): Promise<LspDiagnosticsResult> {
    const target = await this.prepareFileTarget(filePath);
    await delay(this.diagnosticsWaitMs);`, `${readinessMethod}${diagnosticsHeader}
    return (await this.waitForDiagnostics(target, true)) ?? this.diagnosticsWithFreshClient(target);
  }

  private async diagnosticsWithFreshClient(selected: SelectedServer): Promise<LspDiagnosticsResult> {
    // A new connection has no earlier document snapshot that could produce a late unversioned result.
    const { client } = await this.startClient({
      key: \`diagnostics:\${randomUUID()}\`,
      server: selected.server,
      rootDir: selected.rootDir,
      rootMarker: selected.rootMarker,
      allowPromptInstall: false,
      allowAutoInstall: false,
    }, false);
    try {
      const uri = await client.syncFile(selected.filePath, selected.filetype, selected.text);
      const result = await this.waitForDiagnostics({ ...selected, client, uri }, false);
      if (!result) throw new Error(\`LSP diagnostics unverified for \${selected.filePath}.\`);
      return result;
    } finally {
      if (!(await client.shutdown())) {
        throw new Error(\`Could not stop the temporary LSP server \${client.serverId} after diagnostics.\`);
      }
    }
  }

  private async waitForDiagnostics(
    target: SelectedServer & { client: LspClient; uri: string },
    allowFreshClient: boolean,
  ): Promise<LspDiagnosticsResult | undefined> {${diagnosticsWait.replace(
    '      await delay(',
    '      if (allowFreshClient && target.client.needsFreshDiagnosticsClient(target.uri)) return undefined;\n      await delay(',
  ).replace(
    '    if (diagnostics === undefined) {',
    '    if (diagnostics === undefined && allowFreshClient && target.client.needsFreshDiagnosticsClient(target.uri)) return undefined;\n    if (diagnostics === undefined) {',
  )}`, `${readinessMethod}${diagnosticsHeader}${diagnosticsWait}`],
    ['private async startClient(input: StartClientInput):', 'private async startClient(input: StartClientInput, retain = true):'],
    ['      this.clients.set(input.key, client);', '      if (retain) this.clients.set(input.key, client);'],
    ['      diagnostics: target.client.getDiagnostics(target.uri),', '      diagnostics,'],
    ['private async prepareFileTarget(filePath: string):', 'private async prepareFileTarget(filePath: string, allowAutoInstall = true):'],
    [`    const selected = await this.selectServerForFile(filePath);
    return this.attachClient(selected);`, `    const selected = await this.selectServerForFile(filePath);
    return this.attachClient(selected, allowAutoInstall);`],
    ['private async attachClient(selected: SelectedServer):', 'private async attachClient(selected: SelectedServer, allowAutoInstall = true):'],
    [`      allowPromptInstall: false,
    });
    const uri = await target.client.syncFile`, `      allowPromptInstall: false,
      allowAutoInstall,
    });
    const uri = await target.client.syncFile`],
    ['  activeClients(): Array<', `  async refreshOpenFiles(): Promise<void> {
    for (const client of this.clients.values()) {
      if (!client.isExited) await client.refreshOpenFiles();
    }
  }

  activeClients(): Array<`],
  ]],
  ['index.ts', [
    ['import { randomUUID }', 'import { realpath } from "node:fs/promises";\nimport { randomUUID }'],
    ['  let generation = 0;', `  let generation = 0;
  let unregisterSync: (() => void) | undefined;`],
    ['    const previousState = state;', `    unregisterSync?.();
    unregisterSync = undefined;
    const previousState = state;`],
    ['      if (currentGeneration !== generation) {', `      const root = await realpath(ctx.cwd);
      if (currentGeneration !== generation) {`],
    ['      state = nextState;', `      // Agent Kit's workflow delivers the shared workspace fingerprint before queries.
      const bridge = Symbol.for("agent-kit.lsp-sync.v1");
      type Sync = (fingerprint: string) => Promise<void>;
      const globals = globalThis as Record<symbol, Map<string, Set<Sync>> | undefined>;
      const roots = globals[bridge] ??= new Map();
      const callbacks = roots.get(root) ?? new Set();
      roots.set(root, callbacks);
      let lastFingerprint: string | undefined;
      const sync: Sync = async (fingerprint) => {
        if (fingerprint === lastFingerprint) return;
        resultCache.clear();
        await runtimeManager.refreshOpenFiles();
        lastFingerprint = fingerprint;
      };
      callbacks.add(sync);
      unregisterSync = () => {
        callbacks.delete(sync);
        if (!callbacks.size) roots.delete(root);
      };
      state = nextState;`],
    ['    const currentState = state;', `    unregisterSync?.();
    unregisterSync = undefined;
    const currentState = state;`],
    ['      setLspStatusLine(ctx, nextState);', `      type Verify = (file: string, phase: "ready" | "diagnostics") => Promise<string>;
      const verifyGlobals = globalThis as Record<symbol, Map<string, Set<Verify>> | undefined>;
      const verifyRoots = verifyGlobals[Symbol.for("agent-kit.lsp-verify.v1")] ??= new Map();
      const verifiers = verifyRoots.get(root) ?? new Set();
      verifyRoots.set(root, verifiers);
      const verify: Verify = async (file, phase) => {
        if (phase === "ready") return runtimeManager.readyForFile(file);
        await runtimeManager.refreshOpenFiles();
        const { diagnostics, serverId, filePath } = await runtimeManager.diagnostics(file);
        if (!diagnostics.length) return \`LSP diagnostics confirmed clean (\${serverId}) for \${filePath}.\`;
        const findings = diagnostics.slice(0, 20).map(({ range, severity, message }) =>
          \`\${range.start.line + 1}:\${range.start.character + 1} \${["", "error", "warning", "information", "hint"][severity ?? 0] || "diagnostic"}: \${message}\`);
        if (diagnostics.length > findings.length) findings.push("Additional diagnostics omitted.");
        return [\`LSP diagnostics (\${serverId}) for \${filePath}: \${diagnostics.length} finding(s).\`, ...findings].join("\\n");
      };
      verifiers.add(verify);
      const unregisterFingerprintSync = unregisterSync;
      unregisterSync = () => {
        unregisterFingerprintSync();
        verifiers.delete(verify);
        if (!verifiers.size) verifyRoots.delete(root);
      };
      setLspStatusLine(ctx, nextState);`],
  ]],
];

export function checkLspAdapterPatch(root = join(npmDir, 'node_modules/pi-lsp-adapter'), { allowAnyVersion = false } = {}) {
  const packagePath = join(root, 'package.json');
  if (!existsSync(packagePath)) {
    return {
      ok: false,
      status: 'missing-file',
      version: null,
      supportedVersion: SUPPORTED_VERSION,
      versionSupported: false,
      file: 'package.json',
      error: 'Missing package.json in pi-lsp-adapter',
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
      error: `LSP synchronization does not support pi-lsp-adapter ${version}`,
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
        error: `Missing pi-lsp-adapter source file src/${file}`,
      };
    }
    assertNoSymlink(path, root);
    let source = readFileSync(path, 'utf8');
    for (const [before, after, previous] of replacements) {
      if (source.includes(after)) {
        hunksAlreadyApplied++;
        continue;
      }
      const match = previous && source.includes(previous) ? previous : before;
      if (source.split(match).length !== 2) {
        return {
          ok: false,
          status: 'mismatch',
          version,
          supportedVersion: SUPPORTED_VERSION,
          versionSupported,
          file: `src/${file}`,
          error: `Unexpected pi-lsp-adapter source in ${file}`,
        };
      }
      source = source.replace(match, () => after);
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

export function patchLspAdapter(root = join(npmDir, 'node_modules/pi-lsp-adapter')) {
  const packagePath = join(root, 'package.json');
  assertNoSymlink(packagePath);
  const { version } = json(packagePath);
  if (version !== SUPPORTED_VERSION) throw Error(`LSP synchronization does not support pi-lsp-adapter ${version}`);

  const changes = patches.map(([file, replacements]) => {
    const path = join(root, 'src', file);
    assertNoSymlink(path);
    const original = readFileSync(path, 'utf8');
    let source = original;
    for (const [before, after, previous] of replacements) {
      if (source.includes(after)) continue;
      const match = previous && source.includes(previous) ? previous : before;
      if (source.split(match).length !== 2) throw Error(`Unexpected pi-lsp-adapter source in ${file}`);
      source = source.replace(match, () => after);
    }
    return { path, source, original, mode: stat(path).mode & 0o777 };
  });
  for (const { path, source, original, mode } of changes) {
    if (source !== original) write(path, source, mode);
  }
}
