import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { auditPath } from "../resources/extensions/lib/navigation-state.ts";

const path = auditPath(process.argv[2] ?? process.cwd());
const sessions = new Map();
const refreshes = {};
try {
  for await (const line of createInterface({ input: createReadStream(path) })) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.event === "refresh") {
      const key = `${row.provider} ${row.outcome}`;
      refreshes[key] = (refreshes[key] ?? 0) + 1;
    }
    if (!row?.session) continue;
    if (!sessions.has(row.session)) {
      sessions.set(row.session, {
        scope: row.scope, role: row.role ?? "", session: row.session.slice(-12), available: new Set(),
        edits: 0, attempts: 0, graphify: 0, crg: 0, lsp: 0, skipped: 0, failed: 0, blocked: 0, postEdit: 0,
      });
    }
    const stats = sessions.get(row.session);
    if (row.role) stats.role = row.role;
    if (row.event === "turn") for (const name of row.available) stats.available.add(name.split("_")[0]);
    if (row.event === "invalidate") stats.edits++;
    if (row.event === "attempt") stats.attempts++;
    if (row.event === "blocked") stats.blocked++;
    if (row.event === "result") {
      if (row.skipped === true) stats.skipped++;
      else if (!row.ok) stats.failed++;
      else {
        stats[row.tool.split("_")[0]]++;
        if (stats.edits) stats.postEdit++;
      }
    }
  }
  console.table([...sessions.values()].map(s => ({ ...s, available: [...s.available].join(",") })));
  console.log("Automatic refreshes:", refreshes);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  console.log("No navigation audit recorded for this workspace.");
}
