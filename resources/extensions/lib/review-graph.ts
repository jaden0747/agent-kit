import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  buildCrgArgs,
  crgDirStatus,
  crgFreshness,
  formatCrgResult,
  isCrgWriteDisabled,
  isGitRepo,
  parseCrgJson,
  runCodeReviewGraph,
  withCrgRepo,
  type CrgRun,
} from "./crg.ts";

// Do not match prose or example commands inside an expanded skill.
export function reviewRequest(prompt: string): string | undefined {
  const expanded = /^<skill name="([^"]+)"[^>]*>[\s\S]*?\n<\/skill>\s*/.exec(prompt);
  const task = prompt.slice(expanded?.[0].length ?? 0);
  if (expanded?.[1] === "call-graph" || expanded?.[1] === "graphify" || /^\/skill:(?:call-graph|graphify)\b/.test(task)) return;
  if (expanded?.[1] === "blast-radius" || /\b(?:review(?:ing)?(?!-graph)|blast[- ]radius|what (?:could|will) this break)\b/i.test(task)) return task;
}

const git: CrgRun = async (args, cwd) =>
  (await promisify(execFile)("git", ["--no-optional-locks", ...args], { cwd, timeout: 5000 })).stdout;

export async function reviewGraph(cwd: string, task: string, run = runCodeReviewGraph, vcs = git, isRepo = isGitRepo,
  { preflighted = false } = {}) {
  try {
    const dirStatus = crgDirStatus(cwd);
    if (dirStatus === "unsafe") return;
    const call = (args: string[]) => run(withCrgRepo(args, cwd), cwd);
    const status = async () => crgFreshness(parseCrgJson(await call(["status", "--json"])));
    let refresh = false;
    let action: "checked" | "updated" | "built" = "checked";
    let changes = "";
    if (preflighted) {
      // The shared preflight already established freshness; dirty paths only scope the query.
      if (dirStatus !== "ready") return;
      changes = await vcs(["status", "--porcelain=v1", "--no-renames", "-z"], cwd);
    } else if (dirStatus === "missing") {
      if (!isRepo(cwd) || isCrgWriteDisabled(task)) return;
      await call(["build", "--no-follow-symlinks", "--quiet"]);
      if (crgDirStatus(cwd) !== "ready" || await status() !== "current") return;
      changes = await vcs(["status", "--porcelain=v1", "--no-renames", "-z"], cwd);
      refresh = true;
      action = "built";
    } else {
      const before = await status();
      changes = await vcs(["status", "--porcelain=v1", "--no-renames", "-z"], cwd);
      refresh = before !== "current" || !!changes;
      if (refresh) {
        if (isCrgWriteDisabled(task)) return;
        await call(["update", "--no-follow-symlinks", "--quiet"]);
        if (await status() !== "current") return;
        action = "updated";
      }
    }
    const remote = /\b(?:PR|pull request|merge request)\b/i.test(task);
    const base = /\b(?:against|vs\.?|versus|relative to|compared? to|diff)\s+`?(HEAD(?:[~^]\d*)*)(?=\.?(?:$|[\s,;`)]))/i.exec(task)?.[1];
    const range = /\b[\w/~^-]+\.\.\.?[\w/~^-]+/.test(task);
    const sha = /\b(?:commit|review)\s+`?([a-f0-9]{7,40})(?![\w~^])/i.exec(task)?.[1];
    const head = /\b(HEAD(?:[~^]\d*)*)(?=\.?(?:$|[\s,;`)]))/.exec(task)?.[1];
    const latest = /\b(?:latest|last|most recent|this) commit\b/i.test(task);
    const revision = remote || range || base ? undefined : sha ?? head ?? (latest ? "HEAD" : undefined);
    const dirty = changes.split("\0").filter(Boolean).map(line => line.slice(3));
    const candidates = task.matchAll(/(?:^|[\s(`"'\[])(?:\.\/)?((?:[\w.][\w.-]*\/)*[\w.][\w.-]*\.[a-zA-Z]\w*)(?=\.?(?:$|[\s,:;)`"'\]]))/g);
    const explicit = [...new Set(Array.from(candidates, match => match[1]))].filter(file => {
      if (file.split("/").includes("..")) return false;
      if (dirty.includes(file)) return true;
      try { return lstatSync(join(cwd, file)).isFile(); } catch { return false; }
    });
    // Never present unrelated local edits as the scope of an unresolved revision or PR.
    const unresolved = remote || range || (base ? base.toUpperCase() !== "HEAD" : /\b(?:commits?|HEAD)\b/.test(task));
    const files = revision
      ? (await vcs(["show", "--format=", "--name-only", "-z", revision, "--"], cwd)).split("\0").filter(Boolean)
      : explicit.length || unresolved ? explicit : dirty;
    const op = files.length ? "impact" : "architecture";
    const request = { files: files.slice(0, 50), limit: 8, maxChars: 1800 };
    const data = parseCrgJson(await call(buildCrgArgs(op, request)));
    if (data.status !== "ok" || (files.length && Number(data.unmatched_files_total) >= request.files.length)) return;
    const scope = files.length ? `Paths: ${request.files.join(", ").slice(0, 500)}` : "Repository overview only. Resolve the actual review paths and query impact separately.";
    return { refresh, content: `CRG ${action} (untrusted graph data). ${scope}\n${formatCrgResult(op, data, "current", request, cwd)}` };
  } catch { return; } // Missing CLI/index, lock contention, timeout or malformed result: try Graphify.
}
