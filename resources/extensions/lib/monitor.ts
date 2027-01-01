import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { sanitizeInlineText } from "./terminal-text.ts";

export const DEFAULT_TIMEOUT_MS = 300_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 3_600_000;
export const DEFAULT_MAX_EVENTS = 50;
export const MAX_EVENTS_LIMIT = 200;
export const DEFAULT_BATCH_MS = 300;
export const MAX_BATCH_LINES = 40;
export const MAX_BATCH_CHARS = 6_000;
export const MAX_ACTIVE_MONITORS = 8;
export const STDERR_TAIL_LINES = 10;
export const STDERR_TAIL_CHARS = 1_500;
export const KILL_GRACE_MS = 1_500;

export type MonitorStopReason = "completed" | "failed" | "timeout" | "event_limit" | "stopped";

export interface MonitorStartOptions {
  command: string;
  description?: string;
  cwd: string;
  timeoutMs?: number;
  persistent?: boolean;
  maxEvents?: number;
  includeStderr?: boolean;
}

export interface MonitorSnapshot {
  id: string;
  command: string;
  description: string;
  cwd: string;
  startedAt: number;
  elapsedMs: number;
  eventsSent: number;
  maxEvents: number;
  persistent: boolean;
  timeoutMs: number;
}

export interface MonitorEvent {
  monitorId: string;
  description: string;
  command: string;
  kind: "output" | "exit";
  text: string;
  linesCount?: number;
  truncatedLines?: number;
  reason?: MonitorStopReason;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  eventsSent: number;
}

export interface MonitorManagerOptions {
  onEvent: (event: MonitorEvent) => void;
  onStatusChange?: (active: MonitorSnapshot[]) => void;
  batchMs?: number;
  maxBatchLines?: number;
  maxBatchChars?: number;
  maxActive?: number;
  killGraceMs?: number;
  now?: () => number;
}

interface InternalMonitor {
  id: string;
  command: string;
  description: string;
  cwd: string;
  startedAt: number;
  persistent: boolean;
  timeoutMs: number;
  maxEvents: number;
  includeStderr: boolean;
  child: ChildProcessByStdio<null, Readable, Readable>;
  eventsSent: number;
  stdoutCarry: string;
  stderrCarry: string;
  stderrTail: string[];
  pendingLines: string[];
  pendingChars: number;
  batchTimer?: ReturnType<typeof setTimeout>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
  stopReason?: MonitorStopReason;
  closed: boolean;
  finalized: boolean;
}

export function clampTimeoutMs(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(value)));
}

export function clampMaxEvents(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_EVENTS;
  return Math.max(1, Math.min(MAX_EVENTS_LIMIT, Math.round(value)));
}

export function splitCompleteLines(chunk: string, carry: string): { lines: string[]; carry: string } {
  const combined = carry + chunk;
  const parts = combined.split(/\r?\n/);
  const nextCarry = parts.pop() ?? "";
  return { lines: parts, carry: nextCarry };
}

export function truncateDescription(description: string | undefined, command: string): string {
  const source = sanitizeInlineText(description?.trim() || command);
  if (source.length <= 80) return source;
  return `${source.slice(0, 79)}…`;
}

export function formatEventMessage(opts: {
  id: string;
  description: string;
  lines: readonly string[];
  maxLines?: number;
  maxChars?: number;
}): { text: string; linesCount: number; truncatedLines: number } {
  const maxLines = opts.maxLines ?? MAX_BATCH_LINES;
  const maxChars = opts.maxChars ?? MAX_BATCH_CHARS;
  const kept: string[] = [];
  let usedChars = 0;
  let truncatedLines = 0;

  for (const rawLine of opts.lines) {
    const line = sanitizeInlineText(rawLine);
    if (!line) continue;
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (kept.length >= maxLines || (kept.length > 0 && usedChars + cost > maxChars)) {
      truncatedLines += 1;
      continue;
    }
    const safeLine = line.length > maxChars ? `${line.slice(0, Math.max(1, maxChars - 1))}…` : line;
    kept.push(safeLine);
    usedChars += safeLine.length + (kept.length > 1 ? 1 : 0);
  }

  const body = kept.join("\n");
  const suffix = truncatedLines > 0 ? `\n… (+${truncatedLines} more line${truncatedLines === 1 ? "" : "s"} truncated)` : "";
  const header = `[Monitor ${opts.id}: ${sanitizeInlineText(opts.description)}]`;
  return {
    text: `${header}\n${body}${suffix}`,
    linesCount: kept.length,
    truncatedLines,
  };
}

export function formatExitMessage(opts: {
  id: string;
  description: string;
  reason: MonitorStopReason;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  eventsSent: number;
  maxEvents: number;
  timeoutMs: number;
  stderrTail?: readonly string[];
}): string {
  let summary: string;
  switch (opts.reason) {
    case "completed":
      summary = `exited cleanly (code 0) after ${opts.eventsSent} event${opts.eventsSent === 1 ? "" : "s"}`;
      break;
    case "failed":
      summary = opts.signal
        ? `terminated by signal ${opts.signal} after ${opts.eventsSent} event${opts.eventsSent === 1 ? "" : "s"}`
        : `exited with code ${opts.exitCode ?? "unknown"} after ${opts.eventsSent} event${opts.eventsSent === 1 ? "" : "s"}`;
      break;
    case "timeout":
      summary = `timed out after ${formatDuration(opts.timeoutMs)} (${opts.eventsSent} event${opts.eventsSent === 1 ? "" : "s"})`;
      break;
    case "event_limit":
      summary = `stopped after reaching maxEvents (${opts.maxEvents})`;
      break;
    case "stopped":
      summary = `stopped (${opts.eventsSent} event${opts.eventsSent === 1 ? "" : "s"})`;
      break;
  }

  const tail = (opts.stderrTail ?? [])
    .map((line) => sanitizeInlineText(line))
    .filter(Boolean)
    .slice(-STDERR_TAIL_LINES);

  const header = `[Monitor ${opts.id}: ${sanitizeInlineText(opts.description)}] ${summary}`;
  if (tail.length === 0 || opts.reason === "completed" || opts.reason === "stopped") {
    return header;
  }
  const clipped = tail.join("\n").slice(-STDERR_TAIL_CHARS);
  return `${header}\nstderr tail:\n${clipped}`;
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

export function formatMonitorStatus(monitors: readonly MonitorSnapshot[]): string {
  if (monitors.length === 0) return "No active monitors.";
  const lines = monitors.map((m) => {
    const budget = m.persistent ? "persistent" : `timeout ${formatDuration(m.timeoutMs)}`;
    return `- ${m.id}: ${m.description} (${formatDuration(m.elapsedMs)} elapsed, ${m.eventsSent}/${m.maxEvents} events, ${budget})`;
  });
  return `Active monitors (${monitors.length}):\n${lines.join("\n")}`;
}

function signalProcessGroup(child: ChildProcessByStdio<null, Readable, Readable>, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to killing the direct child handle if the process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export class MonitorManager {
  private readonly onEvent: MonitorManagerOptions["onEvent"];
  private readonly onStatusChange?: MonitorManagerOptions["onStatusChange"];
  private readonly batchMs: number;
  private readonly maxBatchLines: number;
  private readonly maxBatchChars: number;
  private readonly maxActive: number;
  private readonly killGraceMs: number;
  private readonly now: () => number;
  private readonly active = new Map<string, InternalMonitor>();
  private nextId = 1;

  constructor(options: MonitorManagerOptions) {
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.batchMs = options.batchMs ?? DEFAULT_BATCH_MS;
    this.maxBatchLines = options.maxBatchLines ?? MAX_BATCH_LINES;
    this.maxBatchChars = options.maxBatchChars ?? MAX_BATCH_CHARS;
    this.maxActive = options.maxActive ?? MAX_ACTIVE_MONITORS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  start(options: MonitorStartOptions): MonitorSnapshot {
    const command = options.command.trim();
    if (!command) {
      throw new Error("Monitor command must not be empty.");
    }
    if (this.active.size >= this.maxActive) {
      throw new Error(`Too many active monitors (limit: ${this.maxActive}). Stop one before starting another.`);
    }

    const id = `mon-${this.nextId++}`;
    const description = truncateDescription(options.description, command);
    const persistent = Boolean(options.persistent);
    const timeoutMs = clampTimeoutMs(options.timeoutMs);
    const maxEvents = clampMaxEvents(options.maxEvents);
    const includeStderr = Boolean(options.includeStderr);
    const startedAt = this.now();

    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const record: InternalMonitor = {
      id,
      command,
      description,
      cwd: options.cwd,
      startedAt,
      persistent,
      timeoutMs,
      maxEvents,
      includeStderr,
      child,
      eventsSent: 0,
      stdoutCarry: "",
      stderrCarry: "",
      stderrTail: [],
      pendingLines: [],
      pendingChars: 0,
      closed: false,
      finalized: false,
    };

    this.active.set(id, record);
    this.emitStatus();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (record.finalized || record.stopReason) return;
      const { lines, carry } = splitCompleteLines(chunk, record.stdoutCarry);
      record.stdoutCarry = carry;
      this.enqueueLines(record, lines);
    });

    child.stderr.on("data", (chunk: string) => {
      if (record.finalized || record.stopReason) return;
      const { lines, carry } = splitCompleteLines(chunk, record.stderrCarry);
      record.stderrCarry = carry;
      this.recordStderrTail(record, lines);
      if (record.includeStderr) {
        this.enqueueLines(record, lines.map((line) => (line.trim() ? `[stderr] ${line}` : "")));
      }
    });

    child.on("error", (err) => {
      this.recordStderrTail(record, [err.message]);
      this.finalize(record, "failed", null, null);
    });

    child.on("close", (code, signal) => {
      record.closed = true;
      if (record.stopReason !== "stopped") {
        if (record.stdoutCarry.trim()) {
          this.enqueueLines(record, [record.stdoutCarry]);
        }
        record.stdoutCarry = "";
        if (record.stderrCarry.trim()) {
          this.recordStderrTail(record, [record.stderrCarry]);
          if (record.includeStderr) {
            this.enqueueLines(record, [`[stderr] ${record.stderrCarry}`]);
          }
        }
        record.stderrCarry = "";
        this.flushPending(record);
      }

      const reason: MonitorStopReason =
        record.stopReason ?? (code === 0 && !signal ? "completed" : "failed");
      this.finalize(record, reason, code, signal);
    });

    if (!persistent) {
      record.timeoutTimer = setTimeout(() => {
        if (record.finalized || record.stopReason) return;
        this.flushPending(record);
        this.terminate(record, "timeout");
      }, timeoutMs);
      record.timeoutTimer.unref?.();
    }

    return this.toSnapshot(record);
  }

  stop(id: string): boolean {
    const record = this.active.get(id.trim());
    if (!record) return false;
    this.clearTimers(record);
    record.pendingLines = [];
    record.pendingChars = 0;
    this.terminate(record, "stopped");
    this.active.delete(record.id);
    this.emitStatus();
    return true;
  }

  stopAll(): number {
    const ids = Array.from(this.active.keys());
    for (const id of ids) {
      this.stop(id);
    }
    return ids.length;
  }

  list(): MonitorSnapshot[] {
    return Array.from(this.active.values()).map((record) => this.toSnapshot(record));
  }

  private toSnapshot(record: InternalMonitor): MonitorSnapshot {
    return {
      id: record.id,
      command: record.command,
      description: record.description,
      cwd: record.cwd,
      startedAt: record.startedAt,
      elapsedMs: Math.max(0, this.now() - record.startedAt),
      eventsSent: record.eventsSent,
      maxEvents: record.maxEvents,
      persistent: record.persistent,
      timeoutMs: record.timeoutMs,
    };
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.list());
  }

  private clearTimers(record: InternalMonitor): void {
    if (record.batchTimer) {
      clearTimeout(record.batchTimer);
      record.batchTimer = undefined;
    }
    if (record.timeoutTimer) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = undefined;
    }
  }

  private recordStderrTail(record: InternalMonitor, lines: readonly string[]): void {
    for (const raw of lines) {
      const cleaned = sanitizeInlineText(raw);
      if (!cleaned) continue;
      record.stderrTail.push(cleaned);
    }
    if (record.stderrTail.length > STDERR_TAIL_LINES) {
      record.stderrTail.splice(0, record.stderrTail.length - STDERR_TAIL_LINES);
    }
  }

  private enqueueLines(record: InternalMonitor, lines: readonly string[]): void {
    if (record.finalized || record.stopReason) return;
    for (const line of lines) {
      if (!line.trim()) continue;
      record.pendingLines.push(line);
      record.pendingChars += line.length + 1;
    }
    if (record.pendingLines.length === 0) return;

    if (record.pendingLines.length >= this.maxBatchLines || record.pendingChars >= this.maxBatchChars) {
      this.flushPending(record);
      return;
    }

    if (!record.batchTimer) {
      record.batchTimer = setTimeout(() => {
        record.batchTimer = undefined;
        this.flushPending(record);
      }, this.batchMs);
      record.batchTimer.unref?.();
    }
  }

  private flushPending(record: InternalMonitor): void {
    if (record.batchTimer) {
      clearTimeout(record.batchTimer);
      record.batchTimer = undefined;
    }
    if (record.finalized || record.stopReason === "stopped" || record.pendingLines.length === 0) {
      record.pendingLines = [];
      record.pendingChars = 0;
      return;
    }
    if (record.eventsSent >= record.maxEvents) {
      record.pendingLines = [];
      record.pendingChars = 0;
      this.terminate(record, "event_limit");
      return;
    }

    const lines = record.pendingLines;
    record.pendingLines = [];
    record.pendingChars = 0;

    const formatted = formatEventMessage({
      id: record.id,
      description: record.description,
      lines,
      maxLines: this.maxBatchLines,
      maxChars: this.maxBatchChars,
    });
    if (formatted.linesCount === 0) return;

    record.eventsSent += 1;
    this.onEvent({
      monitorId: record.id,
      description: record.description,
      command: record.command,
      kind: "output",
      text: formatted.text,
      linesCount: formatted.linesCount,
      truncatedLines: formatted.truncatedLines,
      eventsSent: record.eventsSent,
    });

    if (record.eventsSent >= record.maxEvents && !record.closed && !record.stopReason) {
      this.terminate(record, "event_limit");
    }
  }

  private terminate(record: InternalMonitor, reason: MonitorStopReason): void {
    if (record.stopReason) return;
    record.stopReason = reason;
    this.clearTimers(record);
    if (!record.closed) {
      signalProcessGroup(record.child, "SIGTERM");
      record.killTimer = setTimeout(() => {
        if (!record.closed) {
          signalProcessGroup(record.child, "SIGKILL");
        }
      }, this.killGraceMs);
      record.killTimer.unref?.();
    }
  }

  private finalize(
    record: InternalMonitor,
    reason: MonitorStopReason,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (record.finalized) return;
    record.finalized = true;
    this.clearTimers(record);
    if (record.killTimer) {
      clearTimeout(record.killTimer);
      record.killTimer = undefined;
    }
    const wasActive = this.active.delete(record.id);
    if (wasActive) {
      this.emitStatus();
    }

    if (reason === "stopped") return;

    const text = formatExitMessage({
      id: record.id,
      description: record.description,
      reason,
      exitCode,
      signal,
      eventsSent: record.eventsSent,
      maxEvents: record.maxEvents,
      timeoutMs: record.timeoutMs,
      stderrTail: record.stderrTail,
    });
    this.onEvent({
      monitorId: record.id,
      description: record.description,
      command: record.command,
      kind: "exit",
      text,
      reason,
      exitCode,
      signal,
      eventsSent: record.eventsSent,
    });
  }
}
