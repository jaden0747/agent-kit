import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  defaultStatePath,
  findRtkBinary,
  formatRtkStatus,
  isDisabledByEnv,
  loadRtkState,
  parseRtkVersion,
  rewriteBashCommand,
  runRtkCommand,
  saveRtkState,
  type RtkCommandRunner,
} from "./lib/rtk.ts";

export interface RtkExtensionDeps {
  findBin?: () => string | undefined;
  runner?: RtkCommandRunner;
  env?: NodeJS.ProcessEnv;
  statePath?: () => string;
  rewriteTimeoutMs?: number;
  commandTimeoutMs?: number;
}

const SUBCOMMANDS = [
  { value: "status", label: "status", description: "Show RTK status, binary path, and session rewrite count" },
  { value: "on", label: "on", description: "Enable RTK shell command rewriting" },
  { value: "off", label: "off", description: "Pause RTK shell command rewriting (raw output)" },
  { value: "gain", label: "gain", description: "Show cumulative RTK token savings summary" },
] as const;

export function createRtkExtension(deps: RtkExtensionDeps = {}) {
  return function rtkExtension(pi: ExtensionAPI) {
    const resolveEnv = () => deps.env ?? process.env;
    const resolveStatePath = () => (deps.statePath ? deps.statePath() : defaultStatePath(getAgentDir()));
    const resolveBin = () => (deps.findBin ? deps.findBin() : findRtkBinary(resolveEnv()));
    const runner = deps.runner ?? runRtkCommand;
    const rewriteTimeoutMs = deps.rewriteTimeoutMs ?? 500;
    const commandTimeoutMs = deps.commandTimeoutMs ?? 5000;

    let enabled = true;
    let cachedBin: string | undefined;
    let probed = false;
    let rewriteCount = 0;
    let lastCommand: string | undefined;

    function refresh(resetCounter = false): void {
      enabled = loadRtkState(resolveStatePath()).enabled;
      cachedBin = resolveBin();
      probed = true;
      if (resetCounter) {
        rewriteCount = 0;
        lastCommand = undefined;
      }
    }

    pi.on("session_start", () => {
      refresh(true);
    });

    pi.on("tool_call", async (event, ctx) => {
      const { toolName, input } = event;
      if (toolName !== "bash" && toolName !== "exec_command" && toolName !== "shell_command") return;
      const field = toolName === "exec_command" ? "cmd" : "command";
      const args: Record<string, unknown> = input;
      const command = args[field];
      if (typeof command !== "string") return;
      if (!probed) refresh(false);

      const outcome = await rewriteBashCommand(command, {
        enabled,
        bin: cachedBin,
        env: resolveEnv(),
        timeoutMs: rewriteTimeoutMs,
        runner,
      });

      if (outcome.kind === "rewritten") {
        args[field] = outcome.command;
        rewriteCount += 1;
        lastCommand = outcome.command;
        // Pi starts rendering the original command before this hook rewrites it.
        if (ctx.hasUI) ctx.ui.notify(`Using RTK · ${toolName}`, "info");
        return;
      }

      if (outcome.kind === "blocked") {
        return { block: true, reason: outcome.reason };
      }
    });

    pi.registerCommand("rtk", {
      description: "Inspect or toggle RTK shell output compression (/rtk [status|on|off|gain])",
      getArgumentCompletions(argumentPrefix: string) {
        const prefix = argumentPrefix.trim().toLowerCase();
        if (prefix.includes(" ")) return null;
        const matches = SUBCOMMANDS.filter((item) => item.value.startsWith(prefix));
        return matches.length > 0 ? [...matches] : null;
      },
      async handler(args, ctx) {
        const sub = args.trim().toLowerCase().split(/\s+/)[0] || "status";

        if (sub === "on" || sub === "off") {
          enabled = sub === "on";
          if (!probed) cachedBin = resolveBin();
          probed = true;
          try {
            saveRtkState(resolveStatePath(), { enabled });
          } catch {
            // Keep in-memory toggle active even if disk persistence fails.
          }
          if (ctx.hasUI) {
            ctx.ui.notify(
              enabled
                ? cachedBin
                  ? "RTK rewriting enabled."
                  : "RTK rewriting enabled (install rtk to activate)."
                : "RTK rewriting paused (shell commands will run unfiltered).",
              "info",
            );
          }
          return;
        }

        if (sub === "gain") {
          cachedBin = resolveBin();
          probed = true;
          if (!cachedBin) {
            if (ctx.hasUI) ctx.ui.notify("RTK binary not found. Install rtk to view token savings.", "warning");
            return;
          }
          const result = await runner(cachedBin, ["gain", "--text"], commandTimeoutMs);
          const output = (result.stdout || result.stderr).trim();
          if (ctx.hasUI) {
            ctx.ui.notify(
              output || (result.exitCode === 0 ? "No RTK savings recorded yet." : "rtk gain failed."),
              result.exitCode === 0 ? "info" : "warning",
            );
          }
          return;
        }

        if (sub !== "status") {
          if (ctx.hasUI) ctx.ui.notify("Usage: /rtk [status|on|off|gain]", "warning");
          return;
        }

        cachedBin = resolveBin();
        probed = true;
        let version: string | undefined;
        if (cachedBin) {
          const res = await runner(cachedBin, ["--version"], commandTimeoutMs);
          if (res.exitCode === 0) version = parseRtkVersion(res.stdout);
        }

        const summary = formatRtkStatus({
          enabled,
          disabledByEnv: isDisabledByEnv(resolveEnv()),
          bin: cachedBin,
          version,
          rewriteCount,
          lastCommand,
        });
        if (ctx.hasUI) ctx.ui.notify(summary, "info");
      },
    });
  };
}

export default createRtkExtension();
