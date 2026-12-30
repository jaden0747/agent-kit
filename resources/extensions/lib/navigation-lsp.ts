import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

type AdapterSync = (fingerprint: string) => Promise<void>;
type VerificationPhase = "ready" | "diagnostics";
type AdapterVerify = (file: string, phase: VerificationPhase) => Promise<string>;
const bridge = Symbol.for("agent-kit.lsp-sync.v1");
const verificationBridge = Symbol.for("agent-kit.lsp-verify.v1");
const queries = new Set([
  "lsp_diagnostics", "lsp_hover", "lsp_definition", "lsp_references",
  "lsp_document_symbols", "lsp_workspace_symbols", "lsp_more",
]);
const pendingByRoot = new Map<string, Promise<void>>();

async function queueLsp<T>(root: string, callback: () => Promise<T>): Promise<T> {
  const run = (pendingByRoot.get(root) ?? Promise.resolve()).then(callback);
  const settled = run.then(() => {}, () => {});
  pendingByRoot.set(root, settled);
  try { return await run; }
  finally { if (pendingByRoot.get(root) === settled) pendingByRoot.delete(root); }
}

export async function syncLsp(cwd: string, fingerprint: string, toolName: string): Promise<void> {
  if (toolName && !queries.has(toolName)) return;
  const root = await realpath(cwd);
  return queueLsp(root, async () => {
    const callbacks = (globalThis as Record<symbol, Map<string, Set<AdapterSync>> | undefined>)[bridge]?.get(root);
    if (!callbacks?.size) {
      if (!toolName) return;
      throw Error("LSP synchronization is unavailable. Update Agent Kit and restart Pi.");
    }
    for (const sync of callbacks) await sync(fingerprint);
  });
}

export async function verifyLsp(cwd: string, file: string, phase: VerificationPhase): Promise<string> {
  if (!isAbsolute(file)) throw Error(`LSP verification requires an absolute file path: ${file}`);
  const root = await realpath(cwd);
  return queueLsp(root, async () => {
    const target = await realpath(file);
    const path = relative(root, target);
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw Error(`LSP verification target is outside workspace ${root}: ${file}`);
    }
    if (!(await stat(target)).isFile()) throw Error(`LSP verification target is not a file: ${file}`);
    const callbacks = (globalThis as Record<symbol, Map<string, Set<AdapterVerify>> | undefined>)[verificationBridge]?.get(root);
    const verify = callbacks && [...callbacks].at(-1);
    if (!verify) throw Error("LSP verification is unavailable. Update Agent Kit and restart Pi.");
    // The adapter resolves this against its own workspace spelling, which may be a symlink.
    return verify(path, phase);
  });
}
