import { execFile, execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { clampInt, isGitRepo } from "./crg.ts";
import { graphWritesRestricted } from "./navigation.ts";

export const GRAPHIFY_INDEX_RELATIVE = join("graphify-out", "graph.json");
export const GRAPHIFY_REPORT_RELATIVE = join("graphify-out", "GRAPH_REPORT.md");
export const GRAPHIFY_MANIFEST_RELATIVE = join("graphify-out", "manifest.json");
export const GRAPHIFY_DEFAULT_LIMIT = 10;
export const GRAPHIFY_MAX_LIMIT = 50;
export const GRAPHIFY_DEFAULT_MAX_CHARS = 4000;
export const GRAPHIFY_MAX_CHARS = 20000;
export const GRAPHIFY_DEFAULT_DEPTH = 1;
export const GRAPHIFY_MAX_DEPTH = 3;
export const GRAPHIFY_DEFAULT_PATH_DEPTH = 4;
export const GRAPHIFY_MAX_PATH_DEPTH = 6;

const GRAPHIFY_CACHE_MAX_ENTRIES = 8;
const GRAPHIFY_MANIFEST_MAX_ENTRIES = 500;
const GRAPHIFY_REPORT_EXCERPT_CHARS = 900;

export type GraphifyOperation = "overview" | "search" | "neighbors" | "path";
export type GraphifyDirStatus = "missing" | "ready" | "unsafe";
export type GraphifyFreshness = "current" | "stale" | "unknown";

export interface GraphifyRequest {
  query?: string;
  fileType?: string;
  target?: string;
  depth?: number;
  from?: string;
  to?: string;
  maxDepth?: number;
  limit?: number;
  maxChars?: number;
  expand?: boolean;
}

export type GraphifyRun = (args: string[], cwd: string, options?: { timeoutMs?: number }) => Promise<string>;

export interface GraphifyOptions {
  autoBuild?: boolean;
  autoUpdate?: boolean;
  readOnly?: boolean;
  isGitRepo?: (cwd: string) => boolean;
  gitHead?: (cwd: string) => string | undefined;
}

export interface GraphifyStaleness {
  freshness: GraphifyFreshness;
  reasons: string[];
}

interface GraphifyNode {
  id: string;
  label: string;
  normLabel: string;
  fileType: string;
  origin: string;
  community: string;
  communityName: string;
  sourceFile: string;
  sourceLocation: string;
}

interface GraphifyAdjEdge {
  neighborId: string;
  direction: "out" | "in";
  relation: string;
  confidence: string;
}

interface GraphifyHyperedge {
  id: string;
  label: string;
  nodes: string[];
  relation: string;
  confidence: string;
}

interface CachedGraph {
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
  nodes: GraphifyNode[];
  nodesById: Map<string, GraphifyNode>;
  linkCount: number;
  adjacency: Map<string, GraphifyAdjEdge[]>;
  hyperedges: GraphifyHyperedge[];
  builtAtCommit: string | undefined;
  hasSemanticNodes: boolean;
}

const graphCache = new Map<string, CachedGraph>();
const refreshLocks = new Map<string, Promise<void>>();

export function clearGraphifyCache(): void {
  graphCache.clear();
}

export function isGraphifyWriteDisabled(task: string): boolean {
  return /--no-graphify(?:-update|-build)?\b/i.test(task) || graphWritesRestricted(task);
}

export function graphifyDirStatus(cwd: string): GraphifyDirStatus {
  let dirStat;
  try {
    dirStat = lstatSync(join(cwd, "graphify-out"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return "unsafe";
  let fileStat;
  try {
    fileStat = lstatSync(join(cwd, GRAPHIFY_INDEX_RELATIVE));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return "unsafe";
  return "ready";
}

export const runGraphifyCli: GraphifyRun = (args, cwd, options) =>
  new Promise((resolvePromise, reject) => {
    const timeout = options?.timeoutMs ?? 120_000;
    execFile("graphify", args, { cwd, timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) return resolvePromise(stdout);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return reject(new Error("graphify CLI not found on PATH. Run node kit.mjs install-graphify, then restart Pi."));
      }
      if (error.killed && error.signal === "SIGKILL") {
        return reject(new Error(`graphify timed out after ${timeout / 1000}s`));
      }
      reject(new Error(String(stderr || error.message).trim().slice(0, 300) || "graphify failed.", { cause: error }));
    });
  });

function clipTo(text: string, maxChars: number): string {
  const marker = "\n… truncated";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

function relativizeText(text: string, cwd: string): string {
  return text.split(`${cwd}/`).join("").split(`${cwd}\\`).join("");
}

function validateText(value: string | undefined, label: string): string {
  if (value === undefined) throw new Error(`${label} is required.`);
  if (value.includes("\0")) throw new Error(`${label} must not contain NUL bytes.`);
  const text = value.trim();
  if (text.length === 0 || text.length > 300) throw new Error(`${label} must be 1-300 characters.`);
  return text;
}

export function validateGraphifyRequest(op: GraphifyOperation, params: GraphifyRequest): void {
  switch (op) {
    case "search":
      validateText(params.query, "query");
      return;
    case "neighbors":
      validateText(params.target, "target");
      return;
    case "path":
      validateText(params.from, "from");
      validateText(params.to, "to");
      return;
    case "overview":
      return;
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function normalizeNode(raw: unknown): GraphifyNode | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  if (!id) return undefined;
  const label = str(r.label) || id;
  return {
    id,
    label,
    normLabel: (str(r.norm_label) || label).toLowerCase(),
    fileType: str(r.file_type),
    origin: str(r._origin),
    community: str(r.community),
    communityName: str(r.community_name),
    sourceFile: str(r.source_file),
    sourceLocation: str(r.source_location),
  };
}

function normalizeHyperedge(raw: unknown): GraphifyHyperedge | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const memberRaw = Array.isArray(r.nodes) ? r.nodes : Array.isArray(r.members) ? r.members : [];
  const nodes = memberRaw.map(m => str(m)).filter(Boolean);
  if (nodes.length === 0) return undefined;
  return {
    id: str(r.id),
    label: str(r.label) || str(r.id) || "hyperedge",
    nodes,
    relation: str(r.relation),
    confidence: str(r.confidence),
  };
}

function loadGraph(cwd: string): CachedGraph {
  const indexPath = resolve(join(cwd, GRAPHIFY_INDEX_RELATIVE));
  const stat = lstatSync(indexPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("graph.json must be a regular file.");
  }

  const cached = graphCache.get(indexPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
      && cached.ctimeMs === stat.ctimeMs && cached.ino === stat.ino) {
    graphCache.delete(indexPath);
    graphCache.set(indexPath, cached);
    return cached;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(indexPath, "utf8"));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid graph.json: ${msg}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid graph.json: expected top-level object.");
  }

  const data = parsed as Record<string, unknown>;
  const rawNodes = Array.isArray(data.nodes) ? data.nodes : [];
  const rawLinks = Array.isArray(data.links) ? data.links : Array.isArray(data.edges) ? data.edges : [];
  const rawHyperedges = Array.isArray(data.hyperedges) ? data.hyperedges : [];

  const nodes: GraphifyNode[] = [];
  const nodesById = new Map<string, GraphifyNode>();
  let hasSemanticNodes = false;

  for (const raw of rawNodes) {
    const node = normalizeNode(raw);
    if (!node) continue;
    nodes.push(node);
    nodesById.set(node.id, node);
    if ((node.fileType && node.fileType !== "code") || (node.origin && node.origin !== "ast")) {
      hasSemanticNodes = true;
    }
  }

  const adjacency = new Map<string, GraphifyAdjEdge[]>();
  const pushEdge = (from: string, edge: GraphifyAdjEdge) => {
    let list = adjacency.get(from);
    if (!list) {
      list = [];
      adjacency.set(from, list);
    }
    list.push(edge);
  };

  let linkCount = 0;
  for (const raw of rawLinks) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const source = str(r.source);
    const target = str(r.target);
    if (!source || !target) continue;
    linkCount++;
    const relation = str(r.relation);
    const confidence = str(r.confidence);
    pushEdge(source, { neighborId: target, direction: "out", relation, confidence });
    if (source !== target) {
      pushEdge(target, { neighborId: source, direction: "in", relation, confidence });
    }
  }

  const hyperedges: GraphifyHyperedge[] = [];
  for (const raw of rawHyperedges) {
    const he = normalizeHyperedge(raw);
    if (he) hyperedges.push(he);
  }

  const builtAtCommit = typeof data.built_at_commit === "string" && data.built_at_commit.trim().length > 0
    ? data.built_at_commit.trim()
    : undefined;

  const entry: CachedGraph = {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    size: stat.size,
    nodes,
    nodesById,
    linkCount,
    adjacency,
    hyperedges,
    builtAtCommit,
    hasSemanticNodes,
  };

  if (graphCache.size >= GRAPHIFY_CACHE_MAX_ENTRIES) {
    const oldest = graphCache.keys().next().value;
    if (oldest !== undefined) graphCache.delete(oldest);
  }
  graphCache.set(indexPath, entry);
  return entry;
}

function readGitHead(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      timeout: 3000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

export function checkGraphifyStaleness(
  cwd: string,
  builtAtCommit?: string,
  options?: Pick<GraphifyOptions, "isGitRepo" | "gitHead">,
): GraphifyStaleness {
  const reasons: string[] = [];
  let commitChecked = false;
  let manifestChecked = false;

  const inGit = (options?.isGitRepo ?? isGitRepo)(cwd);
  if (inGit && typeof builtAtCommit === "string" && builtAtCommit.trim().length > 0) {
    const recorded = builtAtCommit.trim();
    const head = (options?.gitHead ?? readGitHead)(cwd)?.trim();
    if (head) {
      commitChecked = true;
      const matches = head === recorded || head.startsWith(recorded) || recorded.startsWith(head);
      if (!matches) {
        reasons.push(`commit mismatch (${recorded.slice(0, 8)} vs HEAD ${head.slice(0, 8)})`);
      }
    }
  }

  const manifestPath = join(cwd, GRAPHIFY_MANIFEST_RELATIVE);
  try {
    const mStat = lstatSync(manifestPath);
    if (!mStat.isSymbolicLink() && mStat.isFile()) {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed as Record<string, unknown>);
        let checked = 0;
        let changed = 0;
        let missing = 0;
        for (const [relPath, meta] of entries) {
          if (checked >= GRAPHIFY_MANIFEST_MAX_ENTRIES) break;
          if (!meta || typeof meta !== "object") continue;
          const recordedMtime = (meta as Record<string, unknown>).mtime;
          if (typeof recordedMtime !== "number" || !Number.isFinite(recordedMtime)) continue;
          if (isAbsolute(relPath)) continue;
          const full = resolve(cwd, relPath);
          const rel = relative(resolve(cwd), full);
          if (rel.startsWith("..") || isAbsolute(rel)) continue;
          checked++;
          try {
            const fStat = lstatSync(full);
            if (fStat.mtimeMs / 1000 > recordedMtime + 0.5) changed++;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") missing++;
          }
        }
        if (checked > 0) {
          manifestChecked = true;
          if (changed > 0 || missing > 0) {
            const parts: string[] = [];
            if (changed > 0) parts.push(`${changed} modified`);
            if (missing > 0) parts.push(`${missing} missing`);
            reasons.push(`manifest stale (${parts.join(", ")})`);
          }
        }
      }
    }
  } catch {
    // Ignore missing or unreadable manifest.json
  }

  if (reasons.length > 0) return { freshness: "stale", reasons };
  if (commitChecked || manifestChecked) return { freshness: "current", reasons };
  return { freshness: "unknown", reasons };
}

function withRefreshLock(cwd: string, run: GraphifyRun): Promise<void> {
  const key = resolve(cwd);
  const existing = refreshLocks.get(key);
  if (existing) return existing;
  const promise = run(["update", cwd], cwd)
    .then(() => undefined)
    .finally(() => {
      refreshLocks.delete(key);
    });
  refreshLocks.set(key, promise);
  return promise;
}

function readReportExcerpt(cwd: string): string | undefined {
  const reportPath = join(cwd, GRAPHIFY_REPORT_RELATIVE);
  try {
    const stat = lstatSync(reportPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    const text = readFileSync(reportPath, "utf8").trim();
    if (!text) return undefined;
    if (text.length <= GRAPHIFY_REPORT_EXCERPT_CHARS) return text;
    return `${text.slice(0, GRAPHIFY_REPORT_EXCERPT_CHARS - 2)} …`;
  } catch {
    return undefined;
  }
}

function formatNodeLine(node: GraphifyNode): string {
  const type = node.fileType ? ` [${node.fileType}]` : "";
  const loc = node.sourceFile
    ? ` ${node.sourceFile}${node.sourceLocation ? `:${node.sourceLocation}` : ""}`
    : "";
  const community = node.communityName ? ` (${node.communityName})` : "";
  return `${node.label}${type}${loc}${community}`;
}

function fitLines(lead: string, lines: string[], total: number, limit: number, maxChars: number, emptyMessage: string): string {
  const tailFor = (omitted: number) => omitted > 0 ? `\n… ${omitted} more omitted; raise limit/maxChars or set expand=true` : "";
  const reserve = tailFor(total).length + 1;
  const kept: string[] = [];
  let used = lead.length;
  for (const line of lines) {
    if (kept.length >= limit) break;
    const room = maxChars - used - 1 - reserve;
    if (room < 8) break;
    const fitted = line.length <= room ? line : `${line.slice(0, room - 1)}…`;
    kept.push(fitted);
    used += fitted.length + 1;
  }
  const omitted = total - kept.length;
  let body: string;
  if (total === 0) body = emptyMessage;
  else if (kept.length === 0) body = "(output budget too small for any item; raise maxChars)";
  else body = kept.join("\n");
  return clipTo(`${lead}\n${body}${tailFor(omitted)}`, maxChars);
}

type ResolveOutcome =
  | { kind: "found"; node: GraphifyNode }
  | { kind: "ambiguous"; candidates: GraphifyNode[] }
  | { kind: "missing" };

function resolveNode(graph: CachedGraph, query: string): ResolveOutcome {
  const byId = graph.nodesById.get(query);
  if (byId) return { kind: "found", node: byId };

  const q = query.toLowerCase();
  const exactIdCi = graph.nodes.filter(n => n.id.toLowerCase() === q);
  if (exactIdCi.length === 1) return { kind: "found", node: exactIdCi[0] };
  if (exactIdCi.length > 1) return { kind: "ambiguous", candidates: exactIdCi };

  const exactLabel = graph.nodes.filter(n => n.normLabel === q || n.label.toLowerCase() === q);
  if (exactLabel.length === 1) return { kind: "found", node: exactLabel[0] };
  if (exactLabel.length > 1) return { kind: "ambiguous", candidates: exactLabel };

  const prefix = graph.nodes.filter(n => n.normLabel.startsWith(q) || n.label.toLowerCase().startsWith(q));
  if (prefix.length === 1) return { kind: "found", node: prefix[0] };
  if (prefix.length > 1) return { kind: "ambiguous", candidates: prefix };

  const sub = graph.nodes.filter(n =>
    n.normLabel.includes(q) || n.label.toLowerCase().includes(q) || n.id.toLowerCase().includes(q)
  );
  if (sub.length === 1) return { kind: "found", node: sub[0] };
  if (sub.length > 1) return { kind: "ambiguous", candidates: sub };

  return { kind: "missing" };
}

function formatAmbiguous(lead: string, target: string, candidates: GraphifyNode[], limit: number, maxChars: number, expand?: boolean): string {
  const top = candidates.slice(0, limit);
  if (expand) {
    return clipTo(`${lead}\n${JSON.stringify({ status: "ambiguous", target, total: candidates.length, candidates: top }, null, 1)}`, maxChars);
  }
  const lines = top.map(n => `${n.id} — ${formatNodeLine(n)}`);
  return fitLines(`${lead}\nAmbiguous target "${target}" (${candidates.length} candidates):`, lines, candidates.length, limit, maxChars, "(no candidates)");
}

function runOverview(graph: CachedGraph, lead: string, cwd: string, limit: number, maxChars: number, expand?: boolean): string {
  const counts = new Map<string, number>();
  for (const node of graph.nodes) {
    const name = node.communityName || (node.community ? `community-${node.community}` : "(unassigned)");
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const communities = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const reportExcerpt = readReportExcerpt(cwd);

  if (expand) {
    const payload = {
      nodes: graph.nodes.length,
      links: graph.linkCount,
      hyperedges: graph.hyperedges.length,
      communities: communities.length,
      hasSemanticNodes: graph.hasSemanticNodes,
      builtAtCommit: graph.builtAtCommit ?? null,
      topCommunities: communities.slice(0, limit),
      reportExcerpt: reportExcerpt ?? null,
    };
    return clipTo(`${lead}\n${JSON.stringify(payload, null, 1)}`, maxChars);
  }

  const summaryLines = [
    lead,
    `nodes: ${graph.nodes.length} · links: ${graph.linkCount} · hyperedges: ${graph.hyperedges.length} · communities: ${communities.length}`,
  ];
  if (graph.hasSemanticNodes) {
    summaryLines.push("semantic nodes: present (AST-only updates preserve them)");
  }
  const fullLead = summaryLines.join("\n");
  const communityLines = communities.slice(0, limit).map(c => `- ${c.name} (${c.count})`);
  const omitted = Math.max(0, communities.length - communityLines.length);
  const parts = [fullLead];
  if (communityLines.length > 0) {
    parts.push("Top communities:\n" + communityLines.join("\n"));
    if (omitted > 0) parts.push(`… ${omitted} more communities omitted`);
  }
  if (reportExcerpt) {
    parts.push(`Report excerpt:\n${reportExcerpt}`);
  }
  return clipTo(parts.join("\n"), maxChars);
}

function runSearch(graph: CachedGraph, lead: string, request: GraphifyRequest, limit: number, maxChars: number): string {
  const query = validateText(request.query, "query");
  const q = query.toLowerCase();
  const fileTypeFilter = request.fileType ? request.fileType.trim().toLowerCase() : "";

  const matches: Array<{ rank: number; node: GraphifyNode }> = [];
  for (const node of graph.nodes) {
    if (fileTypeFilter && node.fileType.toLowerCase() !== fileTypeFilter) continue;
    const fields = [node.label.toLowerCase(), node.normLabel, node.id.toLowerCase(), node.sourceFile.toLowerCase(), node.communityName.toLowerCase()];
    let rank = 0;
    if (fields[0] === q || fields[1] === q || fields[2] === q) rank = 3;
    else if (fields[0].startsWith(q) || fields[1].startsWith(q) || fields[2].startsWith(q)) rank = 2;
    else if (fields.some(f => f.includes(q))) rank = 1;
    if (rank > 0) matches.push({ rank, node });
  }

  matches.sort((a, b) => b.rank - a.rank || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id));
  const nodes = matches.map(m => m.node);

  if (request.expand) {
    return clipTo(`${lead}\n${JSON.stringify({ query, total: nodes.length, results: nodes.slice(0, limit) }, null, 1)}`, maxChars);
  }
  const lines = nodes.map(formatNodeLine);
  return fitLines(lead, lines, nodes.length, limit, maxChars, "(no matches)");
}

function runNeighbors(graph: CachedGraph, lead: string, request: GraphifyRequest, limit: number, maxChars: number): string {
  const target = validateText(request.target, "target");
  const depth = clampInt(request.depth, GRAPHIFY_DEFAULT_DEPTH, 1, GRAPHIFY_MAX_DEPTH);
  const resolved = resolveNode(graph, target);
  if (resolved.kind === "missing") return clipTo(`${lead}\nNo node found matching "${target}".`, maxChars);
  if (resolved.kind === "ambiguous") return formatAmbiguous(lead, target, resolved.candidates, limit, maxChars, request.expand);

  const root = resolved.node;
  const visited = new Set<string>([root.id]);
  const queue: Array<{ id: string; dist: number }> = [{ id: root.id, dist: 0 }];
  const found: Array<{ dist: number; direction: "out" | "in"; relation: string; confidence: string; node: GraphifyNode }> = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.dist >= depth) continue;
    const edges = graph.adjacency.get(cur.id) ?? [];
    for (const edge of edges) {
      if (visited.has(edge.neighborId)) continue;
      visited.add(edge.neighborId);
      const neighbor = graph.nodesById.get(edge.neighborId);
      if (!neighbor) continue;
      found.push({ dist: cur.dist + 1, direction: edge.direction, relation: edge.relation, confidence: edge.confidence, node: neighbor });
      queue.push({ id: neighbor.id, dist: cur.dist + 1 });
    }
  }

  const touchingHyperedges = graph.hyperedges.filter(he => he.nodes.includes(root.id));

  if (request.expand) {
    const payload = {
      target: root,
      depth,
      totalNeighbors: found.length,
      neighbors: found.slice(0, limit),
      hyperedges: touchingHyperedges,
    };
    return clipTo(`${lead}\n${JSON.stringify(payload, null, 1)}`, maxChars);
  }

  const lines = found.map(item => {
    const arrow = item.direction === "out" ? "->" : "<-";
    const rel = item.relation ? ` ${item.relation}` : "";
    const conf = item.confidence ? ` [${item.confidence}]` : "";
    const hop = depth > 1 ? `d${item.dist} ` : "";
    return `${hop}${arrow}${rel}${conf} ${formatNodeLine(item.node)}`;
  });
  for (const he of touchingHyperedges) {
    const rel = he.relation ? ` ${he.relation}` : "";
    const conf = he.confidence ? ` [${he.confidence}]` : "";
    lines.push(`[hyperedge]${rel}${conf} ${he.label} (${he.nodes.length} nodes)`);
  }
  const fullLead = `${lead}\nTarget: ${formatNodeLine(root)} (depth=${depth})`;
  return fitLines(fullLead, lines, lines.length, limit, maxChars, "(no neighbors)");
}

function runPath(graph: CachedGraph, lead: string, request: GraphifyRequest, maxChars: number): string {
  const fromQuery = validateText(request.from, "from");
  const toQuery = validateText(request.to, "to");
  const maxDepth = clampInt(request.maxDepth, GRAPHIFY_DEFAULT_PATH_DEPTH, 1, GRAPHIFY_MAX_PATH_DEPTH);

  const fromRes = resolveNode(graph, fromQuery);
  if (fromRes.kind === "missing") return clipTo(`${lead}\nNo source node found matching "${fromQuery}".`, maxChars);
  if (fromRes.kind === "ambiguous") return formatAmbiguous(lead, fromQuery, fromRes.candidates, GRAPHIFY_DEFAULT_LIMIT, maxChars, request.expand);

  const toRes = resolveNode(graph, toQuery);
  if (toRes.kind === "missing") return clipTo(`${lead}\nNo target node found matching "${toQuery}".`, maxChars);
  if (toRes.kind === "ambiguous") return formatAmbiguous(lead, toQuery, toRes.candidates, GRAPHIFY_DEFAULT_LIMIT, maxChars, request.expand);

  const start = fromRes.node;
  const end = toRes.node;

  if (start.id === end.id) {
    if (request.expand) {
      return clipTo(`${lead}\n${JSON.stringify({ from: start, to: end, hops: 0, path: [start] }, null, 1)}`, maxChars);
    }
    return clipTo(`${lead}\nSame node (0 hops): ${formatNodeLine(start)}`, maxChars);
  }

  interface ParentEntry {
    prevId: string;
    edge: GraphifyAdjEdge;
  }

  const visited = new Map<string, ParentEntry | null>([[start.id, null]]);
  const queue: Array<{ id: string; dist: number }> = [{ id: start.id, dist: 0 }];
  let found = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.dist >= maxDepth) continue;
    const edges = graph.adjacency.get(cur.id) ?? [];
    for (const edge of edges) {
      if (visited.has(edge.neighborId)) continue;
      if (!graph.nodesById.has(edge.neighborId)) continue;
      visited.set(edge.neighborId, { prevId: cur.id, edge });
      if (edge.neighborId === end.id) {
        found = true;
        break;
      }
      queue.push({ id: edge.neighborId, dist: cur.dist + 1 });
    }
    if (found) break;
  }

  if (!found) {
    return clipTo(`${lead}\nNo path from ${start.label} to ${end.label} within maxDepth=${maxDepth}.`, maxChars);
  }

  const steps: Array<{ node: GraphifyNode; edge: GraphifyAdjEdge }> = [];
  let cursor = end.id;
  while (cursor !== start.id) {
    const parent = visited.get(cursor);
    if (!parent) break;
    const node = graph.nodesById.get(cursor)!;
    steps.unshift({ node, edge: parent.edge });
    cursor = parent.prevId;
  }

  if (request.expand) {
    const payload = {
      from: start,
      to: end,
      hops: steps.length,
      steps: steps.map(s => ({
        direction: s.edge.direction,
        relation: s.edge.relation,
        confidence: s.edge.confidence,
        node: s.node,
      })),
    };
    return clipTo(`${lead}\n${JSON.stringify(payload, null, 1)}`, maxChars);
  }

  const lines = [
    `${lead}\nPath (${steps.length} hop${steps.length === 1 ? "" : "s"}):`,
    formatNodeLine(start),
  ];
  for (const step of steps) {
    const arrow = step.edge.direction === "out" ? "->" : "<-";
    const rel = step.edge.relation ? ` ${step.edge.relation}` : "";
    const conf = step.edge.confidence ? ` [${step.edge.confidence}]` : "";
    lines.push(`  ${arrow}${rel}${conf} ${formatNodeLine(step.node)}`);
  }
  return clipTo(lines.join("\n"), maxChars);
}

export async function runGraphifyOperation(
  op: GraphifyOperation,
  request: GraphifyRequest,
  cwd: string,
  run: GraphifyRun = runGraphifyCli,
  options?: GraphifyOptions,
): Promise<string> {
  const limit = clampInt(request.limit, GRAPHIFY_DEFAULT_LIMIT, 1, GRAPHIFY_MAX_LIMIT);
  const maxChars = clampInt(request.maxChars, GRAPHIFY_DEFAULT_MAX_CHARS, 500, GRAPHIFY_MAX_CHARS);
  const initialStatus = graphifyDirStatus(cwd);

  if (initialStatus === "unsafe") {
    return clipTo(
      `Refusing to use unsafe Graphify path at ${join(cwd, "graphify-out")} (must be a real directory containing a regular graph.json file).`,
      maxChars,
    );
  }

  if (initialStatus === "missing") {
    if (!options?.readOnly && options?.autoBuild !== false && (options?.isGitRepo ?? isGitRepo)(cwd)) {
      try {
        await withRefreshLock(cwd, run);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return clipTo(`Graphify build failed: ${relativizeText(msg, cwd)}`, maxChars);
      }
      const afterBuild = graphifyDirStatus(cwd);
      if (afterBuild !== "ready") {
        return clipTo(
          afterBuild === "unsafe"
            ? `Graphify build produced an unsafe path at ${join(cwd, "graphify-out")}.`
            : `Graphify build did not create index at ${join(cwd, GRAPHIFY_INDEX_RELATIVE)}.`,
          maxChars,
        );
      }
    } else {
      return `No existing Graphify index at ${join(cwd, GRAPHIFY_INDEX_RELATIVE)}. Run graphify update ${cwd} to build it.`;
    }
  }

  let graph: CachedGraph;
  try {
    graph = loadGraph(cwd);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return clipTo(`Graphify ${op} failed: ${relativizeText(msg, cwd)}`, maxChars);
  }

  let staleness = checkGraphifyStaleness(cwd, graph.builtAtCommit, options);
  const notes: string[] = [];

  if (initialStatus !== "missing" && staleness.freshness === "stale" && !options?.readOnly && options?.autoUpdate !== false) {
    if (graph.hasSemanticNodes) {
      notes.push("semantic nodes preserved (AST-only update)");
    }
    try {
      await withRefreshLock(cwd, run);
      if (graphifyDirStatus(cwd) === "ready") {
        graph = loadGraph(cwd);
        staleness = checkGraphifyStaleness(cwd, graph.builtAtCommit, options);
      } else {
        notes.push("update skipped: index not ready after update");
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      notes.push(`update skipped: ${relativizeText(msg, cwd)}`);
    }
  }

  const header = `[graphify ${op} · freshness: ${staleness.freshness}]`;
  const lead = notes.length > 0 ? `${header}\n${notes.join("\n")}` : header;

  switch (op) {
    case "overview":
      return runOverview(graph, lead, cwd, limit, maxChars, request.expand);
    case "search":
      return runSearch(graph, lead, request, limit, maxChars);
    case "neighbors":
      return runNeighbors(graph, lead, request, limit, maxChars);
    case "path":
      return runPath(graph, lead, request, maxChars);
  }
}
