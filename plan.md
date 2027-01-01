# Plan: auto-memory extension for agent-kit

Port of Claude Code's auto-memory feature to the Pi/agent-kit stack.
Confirmed by user via grilling session (all decisions below are user-confirmed unless marked as defaults).
Status: **approved — ready to build.** Do not re-litigate settled decisions; flag new ones if they arise.

## Why

Claude Code lets the agent record learnings (corrections, preferences, project facts) that
auto-load in future sessions. agent-kit has no equivalent: session learnings die with the
session, and /compact summarizes them away. This adds a durable, user-controlled memory layer
built as a Pi TS extension + shared lib module, synced by the existing resource whitelist.

## Confirmed decisions

| # | Decision | Choice |
|---|----------|--------|
| 1 | Task | Auto-memory port (feature #5 of the Claude Code port list) |
| 2 | Write model | `remember` tool; model invokes it autonomously; guidance lives in the tool description |
| 3 | Storage | Home-based `~/.pi/agent/memory/` — nothing git-tracked, no repo pollution |
| 4 | Scope | Hybrid: global layer (prefs/feedback) + per-project layer (project facts/refs) |
| 5 | Format | One tagged `MEMORY.md` per layer; entries are tagged lines |
| 6 | Injection | **None.** User asks the agent to look at memory. Discoverability = tool description + `/memory status` |
| 7 | Retention | Soft nudge at ~16 KB per file suggesting compaction; nothing auto-deleted |
| 8 | Compaction | `/memory compact` → in-turn agent rewrite (current session, visible + interruptible) |
| 9 | Archive | Always archive original to `memory/_archive/<timestamp>/MEMORY.md` before rewriting |
| 10 | Secrets | Deterministic regex reject + notify (API keys, tokens, PEM blocks, password-style assignments) |
| 11 | Toggle | `memory` boolean in kit.json next to `herdr`/`rtk`; validated in manifest.mjs + kit.schema.json |
| 12 | Subagents | Parent-only — child sessions cannot call `remember` (block via child-session detection). Re-confirmed after a second grilling session explored a staging/promotion design for child writes; user rejected children getting the tool, so decision 12 stands. |
| 13 | Naming | Tool `remember`; command `/memory` with `status` and `compact` subcommands |

## Design details

### Storage layout

```
~/.pi/agent/memory/
  global/MEMORY.md                    # preferences + feedback, all projects
  <project-key>/MEMORY.md             # project facts + refs, per project
  _archive/<timestamp>/MEMORY.md      # pre-compaction originals
```

- Project key: hash of the project path (fact-check whether a readable slug is used elsewhere
  in the kit before finalizing; hash is the fallback).
- Tagged line format: `- [YYYY-MM-DD][type] entry text`
- Types (default, mirrors Claude Code memory types):
  - `pref`, `feedback` → routed to **global** layer
  - `project`, `ref` → routed to **per-project** layer
- Entry limit for the nudge: warn when a layer file exceeds ~16 KB (threshold is a parameter,
  not a hard cap; no automatic deletion ever).

### `remember` tool

- Registered via `pi.registerTool` (proven pattern: `resources/extensions/monitor.ts`,
  `crg.ts`, `workflow.ts`).
- Tool description must state: when to record (user correction, stated preference, project
  fact), the type tags, and the memory file paths (this is the discoverability mechanism —
  there is no auto-injection).
- Rejects entries matching secret patterns with an explanatory error (decision 10).
- Blocked in child/subagent sessions (decision 12). Use the child-session detection pattern
  from `resources/extensions/lib/navigation-runtime.ts` (`isChildSession()`).
- Writes via atomic append or read-modify-write; keep the file small enough to rewrite wholly.

### `/memory` command

- `/memory status` — prints layer paths, sizes, entry counts, last-entry dates, and whether
  the nudge threshold is crossed. (Output shape: counts vs recent entries — settle at build time.)
- `/memory compact` — triggers in-turn compaction (see below). No `--apply` two-step needed:
  the rewrite happens live in the session where the user can see and interrupt the edit calls.

### Compaction (in-turn agent rewrite)

Flow when the user runs `/memory compact`:
1. Inject compaction instructions into the current session (same mechanism as the
   `pi.on("context")` splice in `resources/extensions/workflow.ts:344`, or a tool-style prompt).
2. Archive the original(s) first: copy to `memory/_archive/<timestamp>/MEMORY.md` (decision 9).
3. Agent reads the layer file(s), merges duplicates, condenses stale entries, preserves every
   user-stated preference, keeps the tagged format, and rewrites the file with normal tools.
4. User sees the rewrite happen in-session; interruption = veto.

### kit.json toggle

- Add `memory` (boolean) to the manifest next to `herdr`/`rtk`.
- Update `kit.schema.json` and `lib/manifest.mjs` validation; extend `test/manifest.test.mjs`.
- Default when the key is absent: **fact-check how `herdr`/`rtk` defaults behave and match them**
  (open uncertainty, not yet decided).

### Build plan (files)

| File | Purpose | Est. |
|------|---------|------|
| `resources/extensions/auto-memory.ts` | remember tool + /memory command + compaction instructions | ~200 LoC |
| `resources/extensions/lib/auto-memory.ts` | storage, routing, caps, secret scrubbing | ~100 LoC |
| `test/auto-memory.test.mjs` | via `test/pi-extension-harness.mjs` (tool tests) | — |
| `test/manifest.test.mjs` | extend for the `memory` toggle | small |
| safety-rails test additions | listener cleanup on session_shutdown, no TUI ops | small |
| `kit.json` + `kit.schema.json` + `lib/manifest.mjs` + `lib/capture.mjs` | toggle plumbing (capture.mjs preserves the key, like herdr/rtk) | small |

- No installer changes needed: `.ts` files are already whitelisted by
  `lib/resources.mjs` `isSupportedFile`; extension syncs to `~/.pi/agent/extensions`.
- **Toggle consumption (resolved in review R4, deviation from original "no apply changes")**:
  kit.json is repo-root-only and never synced, so the extension cannot read it directly.
  Follow the imageGeneration precedent (`lib/plan.mjs:41-44`): `planInstallChanges` writes the
  `memory` toggle into a small runtime config under `~/.pi/agent`; `auto-memory.ts` reads it at
  extension load (factory invocation, before any session activity) and skips registration when
  false/absent — **fail-closed** (matches herdr/rtk opt-in semantics: absent → disabled).
  Accepted edge (same as imageGeneration, `lib/plan.mjs:41-44`): the runtime copy is written
  only when the manifest defines `memory`, so deleting the key after enabling leaves a stale
  `{memory: true}` and does not disable the extension; set `memory: false` to disable.
- **Co-tenancy note**: `resources/extensions/workflow.ts:172` already writes project memory to
  `~/.pi/agent/memory/<sha256(cwd)>.txt` (flat files, same parent dir). No filename collision
  (flat `.txt` vs `global/` + `<project-key>/` subdirs), but the extension must not disturb
  those files, and `/memory status` covers only the new layers.
- `resources/extensions/lib/` must not import `../auto-memory.ts` (existing rule).

### Grounding facts (verified against source)

- `pi.on("context")` message-splice pattern: `resources/extensions/workflow.ts:344`
  (splices a `custom` message "Prior project notes" — same injection mechanism, unused here per
  decision 6; the mechanism is what /memory compact will use).
- `tool_call` hook can block: `resources/extensions/lib/navigation-runtime.ts:290-291`
  (`return { block: true, reason }`); bash interception precedent: `resources/extensions/rtk.ts:60`.
- `pi.registerTool` precedents: `monitor.ts:62,117,132`, `crg.ts:30`, `workflow.ts:132,199`.
- Atomic writes + 0700 dirs + symlink guard: `lib/fsutil.mjs` (`write`, `assertNoSymlink`).
- Backup-before-write culture: `lib/fsutil.mjs` `backupPlannedChanges` → `~/.agent-kit-backups/<ts>/`.
- Manifest validation: `lib/manifest.mjs` (`TOP_LEVEL_KEYS`), schema: `kit.schema.json`.
- Test harness with tool tests: `test/pi-extension-harness.mjs` (supports `registerTool` etc.).
- Checks: `node --test test/auto-memory.test.mjs` targeted; `npm run check` full.

## Open uncertainties (settle during build)

1. Exact secret regex set — iterate; start with: `sk-`, `ghp_`, `AKIA`, PEM headers,
   `password=`/`token=`/`api_key=` style assignments, long base64/hex blobs.
2. kit.json default when `memory` key is absent — match `herdr`/`rtk` behavior (check first).
3. `/memory status` output shape — counts vs recent entries.
4. Project key format — hash vs readable slug (check kit precedents first).

## Verification before done

- [ ] `node --test test/auto-memory.test.mjs` passes
- [ ] `node --test test/manifest.test.mjs` passes (toggle validation)
- [ ] `npm run check` passes (typecheck + full suite)
- [ ] Manual: `remember` records to correct layer by type; child session blocked; secret reject fires
- [ ] Manual: `/memory status` shows paths/sizes; `/memory compact` archives then rewrites in-session
- [ ] No TUI cursor ops; listeners cleaned up on session_shutdown (safety-rails tests)

## Out of scope (explicitly)

- Auto-injection of memory into context (rejected — decision 6).
- Subagent memory writes (rejected — decision 12; re-confirmed after the second grilling
  session's staging/promotion design was explored and then dropped).
- Conversation rewind / session-state restore (that's the separate checkpoints port, feature #2).
- Memory export to repo / git sharing (home-only per decision 3).
- Auto-pruning or auto-compaction (rejected — decisions 7, 8).