import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { isChildSession } from "./child-compaction.ts";
import { crgDirStatus, isCrgWriteDisabled } from "./crg.ts";
import { graphifyDirStatus, isGraphifyWriteDisabled } from "./graphify.ts";
import { skipCrg, skipGraphify } from "./graph-intent.ts";
import { readSubagentStatusHint } from "./herdr-subagent-title.ts";
import { syncLsp, verifyLsp } from "./navigation-lsp.ts";
import { recoveryDeps, recoveryGate, type Provider } from "./navigation-recovery.ts";
import { audit, changedSince, ensureFresh, workspaceHead } from "./navigation-state.ts";

const providers = { graphify: graphifyDirStatus, crg: crgDirStatus };
const defaults = { audit, ensureFresh, changedSince, workspaceHead, syncLsp, verifyLsp, providers, ...recoveryDeps };
const shell = new Set(["bash", "exec_command", "write_stdin", "powershell", "shell_command"]);
const edits = new Set(["edit", "write", "apply_patch"]);
const navigation = /^(graphify|crg|lsp)_/;
const source = (path: string) => !!extname(path) && !/\.(?:mdx?|txt|rst|lock|log|csv|svg|png|jpg|gif|pdf|woff2?|map)$/i.test(path);

function targets(cwd: string, input: Record<string, unknown>) {
  const paths = typeof input.path === "string" ? [input.path] :
    [...String(input.patch ?? "").matchAll(/^\*\*\* (?:Update File|Add File|Move to): (.+)$/gm)].map(m => m[1].trim());
  return [...new Set(paths.filter(source).map(path => resolve(cwd, path)))];
}

export function registerNavigation(pi: ExtensionAPI, deps = defaults) {
  let disabled = { graphify: false, crg: false };
  let synced: string | undefined;
  const before = new Map<string, { stamp: string; paths: Map<string, string>; head?: string }>();
  const recovering = new Map<string, Provider>();
  let readOnly = false;
  const changed = new Set<string>();
  const notices = new Set<string>();
  const gate = recoveryGate(log, deps);
  // One explicit user response can be relayed to matching sibling requests.
  // Generated extension messages are never authority to waive verification.
  let relay = "";
  const worker = () => {
    const tools = pi.getActiveTools();
    return process.env.KIT_HC_ROLE === "worker" || tools.includes("kit_worker_status") ||
      (tools.includes("lsp_diagnostics") && tools.some(tool => edits.has(tool)));
  };
  let timer: NodeJS.Timeout | undefined;
  let pending: (() => Promise<void>) | undefined;
  let running = Promise.resolve();

  function log(ctx: ExtensionContext, data: Record<string, unknown>) {
    if (typeof ctx?.sessionManager?.getSessionId !== "function") return;
    const parent = process.env.PI_SUBAGENT_PARENT_SESSION ?? ctx.sessionManager.getHeader()?.parentSession;
    deps.audit(ctx.cwd, {
      session: ctx.sessionManager.getSessionId(), scope: isChildSession() ? "child" : "main",
      parent: parent?.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i)?.[0], ...data,
    });
  }

  async function verify(ctx: ExtensionContext, file: string, phase: "ready" | "diagnostics") {
    if (!pi.getActiveTools().includes("lsp_diagnostics")) throw Error("Worker LSP tools unavailable.");
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await deps.verifyLsp(ctx.cwd, file, phase);
        log(ctx, { event: "verification", provider: "lsp", phase, ok: true });
        return result;
      } catch (error) {
        log(ctx, { event: "verification", provider: "lsp", phase, ok: false });
        if (attempt || deps.findRecovery(ctx.cwd, "lsp", file).length) throw error;
      }
    }
  }

  async function diagnostics(ctx: ExtensionContext) {
    if (!changed.size || !worker() || gate.waived.has("lsp") || gate.issues.get("lsp")?.cancelled) return;
    for (const file of [...changed]) {
      try {
        if (existsSync(file)) notices.add(await verify(ctx, file, "diagnostics"));
        changed.delete(file);
      } catch (error) {
        notices.add(gate.failure(ctx, "lsp", String(error), file));
        return;
      }
    }
    gate.recovered(ctx, "lsp");
  }

  async function checkRecovery(ctx: ExtensionContext, key: Provider) {
    if (key !== "lsp") return gate.confirmGraphs(ctx, key);
    const issue = gate.issues.get(key);
    if (!issue || issue.cancelled) return [];
    try {
      await synchronize(ctx, "");
      if (changed.size) {
        await diagnostics(ctx);
        return [];
      }
      if (!issue.file || !worker()) return ["Retry the failed LSP query to verify recovery before proceeding."];
      await verify(ctx, issue.file, "ready");
      gate.recovered(ctx, key);
      return ["LSP readiness verified."];
    } catch {
      log(ctx, { event: "recovery_failed", provider: key });
      return ["LSP remains unavailable. Stop and ask for a user decision."];
    }
  }

  async function decide(ctx: ExtensionContext, text: string) {
    if (!gate.decision(ctx, text)) return false;
    const [, key, action] = text.trim().toLowerCase().split(" ");
    if (action === "retry") for (const msg of await checkRecovery(ctx, key as Provider)) notices.add(msg);
    return true;
  }

  async function synchronize(ctx: ExtensionContext, tool: string) {
    const fingerprint = deps.workspaceFingerprint(ctx.cwd);
    await deps.syncLsp(ctx.cwd, fingerprint, tool);
    if (synced !== fingerprint) log(ctx, { event: "sync", provider: "lsp" });
    synced = fingerprint;
  }

  function flush() {
    clearTimeout(timer);
    const job = pending;
    pending = undefined;
    if (job) running = running.then(job);
    return running;
  }

  function schedule(ctx: ExtensionContext) {
    const skip = disabled;
    pending = async () => {
      try {
        if (!gate.waived.has("lsp") && pi.getActiveTools().some(t => t.startsWith("lsp_"))) await synchronize(ctx, "");
        await diagnostics(ctx);
      } catch (error) {
        log(ctx, { event: "sync_failed", provider: "lsp" });
        notices.add(gate.failure(ctx, "lsp", String(error)));
      }
      for (const key of ["graphify", "crg"] as const) {
        try {
          if (skip[key] || gate.waived.has(key) || gate.issues.has(key) || deps.providers[key](ctx.cwd) === "missing") continue;
          await deps.ensureFresh(ctx.cwd, key, false);
        } catch (error) {
          log(ctx, { event: "background_failed", provider: key });
          notices.add(gate.failure(ctx, key, String(error)));
        }
      }
    };
    clearTimeout(timer);
    timer = setTimeout(flush, 750);
    timer.unref();
  }

  pi.on("session_start", () => {
    synced = undefined;
    before.clear();
    recovering.clear();
    changed.clear();
    notices.clear();
    gate.reset();
    relay = "";
    disabled = { graphify: false, crg: false };
  });
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension" || (isChildSession() && !(process.env.KIT_HC_CHILD === "1" && event.source === "interactive" && ctx.hasUI))) return;
    relay = event.text.trim().toLowerCase();
    if (!/^navigation (graphify|crg|lsp) (continue|retry|cancel)$/.test(relay)) relay = "";
    if (!(await decide(ctx, event.text)) && (!gate.issues.size || [...gate.issues.values()].every(issue => issue.cancelled))) {
      gate.reset();
      changed.clear();
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!("prompt" in event) || /^navigation (graphify|crg|lsp) (continue|retry|cancel)$/i.test(event.prompt.trim())) return;
    readOnly = isGraphifyWriteDisabled(event.prompt) && isCrgWriteDisabled(event.prompt);
    disabled = {
      graphify: skipGraphify.test(event.prompt) || isGraphifyWriteDisabled(event.prompt),
      crg: skipCrg.test(event.prompt) || isCrgWriteDisabled(event.prompt),
    };
    if (typeof ctx?.sessionManager?.getSessionId === "function") {
      const role = isChildSession()
        ? readSubagentStatusHint(process.env.PI_SUBAGENTS_HERDR_RUN_ID, ctx.sessionManager.getSessionFile?.())?.agent
        : "main";
      log(ctx, { event: "turn", role, available: pi.getActiveTools().filter(t => navigation.test(t)) });
    }
  });
  pi.on("tool_call", async (event, ctx) => {
    const { toolName: tool, toolCallId: id } = event;
    if (tool === "subagent_reply") {
      const text = String(event.input.message ?? "").trim().toLowerCase();
      if (/^navigation (graphify|crg|lsp) (continue|retry|cancel)$/.test(text)) {
        if (text !== relay) return {
          block: true,
          reason: `Ask the user to explicitly enter their navigation decision first. Do not choose "${text}" on their behalf.`,
        };
        const [, provider, action] = text.split(" ");
        log(ctx, { event: "decision_relay", provider, action });
      }
    }
    const issue = [...gate.issues.values()].find(i => i.cancelled || !i.documented) ?? gate.issues.values().next().value;
    if (issue && edits.has(tool)) return { block: true, reason: issue.instructions };
    if (issue && shell.has(tool)) {
      let key: Provider | undefined;
      try { key = gate.authorize(ctx, event.input ?? {}, { ...disabled, lsp: readOnly }); } catch { /* refuse */ }
      if (!key) return { block: true, reason: `Only a single documented maintenance command after reading its instructions is permitted. ${issue.instructions}` };
      recovering.set(id, key);
    }
    if (edits.has(tool) && worker() && !gate.waived.has("lsp")) {
      for (const file of targets(ctx.cwd, event.input)) {
        if (!existsSync(file)) continue;
        try {
          await synchronize(ctx, "");
          await verify(ctx, file, "ready");
        } catch (error) {
          return { block: true, reason: gate.failure(ctx, "lsp", String(error), file) };
        }
      }
    }
    if (shell.has(tool)) {
      const paths = new Map<string, string>();
      try { before.set(id, { stamp: deps.workspaceFingerprint(ctx.cwd, paths), paths, head: worker() ? deps.workspaceHead(ctx.cwd) : undefined }); } catch { before.delete(id); }
    }
    if (!navigation.test(tool)) return;
    log(ctx, { event: "attempt", tool, id });
    if (tool.startsWith("lsp_")) {
      try {
        await synchronize(ctx, tool);
      } catch (error) {
        log(ctx, { event: "blocked", tool, id });
        return { block: true, reason: gate.failure(ctx, "lsp", String(error)) };
      }
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    const { toolName: tool, toolCallId: id } = event;
    const text = event.content?.filter(c => c.type === "text").map(c => c.text).join("\n") ?? "";
    const append = (message: string) => ({ content: [...(event.content ?? []), { type: "text" as const, text: message }] });
    if (tool === "read" && !event.isError && typeof event.input?.path === "string") gate.readDocs(ctx, event.input.path, text);
    if (tool === "contact_supervisor" && !event.isError && isChildSession()) {
      const reply = /^\*\*Reply from supervisor:\*\*\s*(.+)$/i.exec(text.trim());
      if (gate.issues.size) log(ctx, { event: "escalation", providers: [...gate.issues.keys()] });
      if (reply) await decide(ctx, reply[1]);
    }
    if (navigation.test(tool)) {
      const details = event.details as { failed?: boolean; ok?: boolean } | undefined;
      const failed = event.isError || details?.failed || details?.ok === false;
      log(ctx, { event: "result", tool, id, ok: !failed });
      const provider = tool.split("_")[0] as Provider;
      const file = String(event.input?.filePath ?? event.input?.file ?? event.input?.path ?? "");
      if (failed) return append(gate.failure(ctx, provider, text, file ? resolve(ctx.cwd, file) : undefined));
      const target = gate.issues.get("lsp")?.file;
      if (provider !== "lsp" || (!changed.size && (!target || resolve(ctx.cwd, file) === target))) gate.recovered(ctx, provider);
    }
    if (shell.has(tool)) {
      const previous = before.get(id);
      before.delete(id);
      const key = recovering.get(id);
      recovering.delete(id);
      const messages = !key ? [] : event.isError ? ["Recovery failed. Stop and ask for a user decision."] : await checkRecovery(ctx, key);
      const paths = new Map<string, string>();
      try {
        if (previous?.stamp === deps.workspaceFingerprint(ctx.cwd, paths)) {
          if (changed.size && gate.issues.has("lsp")) schedule(ctx);
          return messages.length ? append(messages.join("\n")) : undefined;
        }
        if (previous && worker()) {
          for (const file of new Set([...paths.keys(), ...previous.paths.keys()])) {
            if (source(file) && previous.paths.get(file) !== paths.get(file)) changed.add(file);
          }
          if (previous.head) for (const file of deps.changedSince(ctx.cwd, previous.head)) if (source(file)) changed.add(file);
        }
      } catch { /* verify at flush */ }
      for (const message of messages) notices.add(message);
    } else if (!edits.has(tool)) return;
    else if (!event.isError && worker()) {
      for (const file of targets(ctx.cwd, event.input ?? {})) changed.add(file);
    }
    log(ctx, { event: "invalidate", tool, id });
    schedule(ctx);
  });
  pi.on("turn_end", async (_, ctx) => {
    await flush();
    if (notices.size) {
      pi.sendMessage({ customType: "navigation-verification", content: [...notices].join("\n"), display: true },
        { deliverAs: "steer" });
      notices.clear();
    }
  });
  pi.on("agent_end", flush);
  pi.on("session_shutdown", flush);
  return { failure: gate.failure };
}
