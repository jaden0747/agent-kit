---
name: call-graph
description: "Trace upstream callers and downstream callees (LSP > Graphify > Search) and render a deterministic Mermaid call graph to tmp/callgraph/<slug>.md."
disable-model-invocation: true
argument-hint: "<symbol | Class::method | file | module | overview> [--up N] [--down N] [--direction TB|LR] [--layout elk|dagre] [--error-path \"A -> B\"] [--fixed-path \"A -> C\"] [--no-graphify]"
---

# Call Graph

Trace a function, method, class, file, script, module, or full codebase overview upstream & downstream and render a validated Mermaid Markdown report to `<repo>/tmp/callgraph/<slug>.md`. Resolve `<skill_dir>/scripts/...` from this skill's directory. (On Windows PowerShell, substitute `python` for `python3` if needed and `$env:TEMP\callgraph-work` for `/tmp/callgraph-work`.)

## Hard Contract (MUST follow even when the user asks to "explain" or "show diagrams")

1. **Never hand-write Mermaid or dump explanations in chat.** All diagrams and explanations go ONLY into `<repo>/tmp/callgraph/<slug>.md` via `scripts/render_mermaid.py`.
2. **Turn 1 = Probe ONLY.** On your first turn, call ONLY `lsp_enable` (ONLY if `lsp_document_symbols` is not already in your active tools) and `python3 <skill_dir>/scripts/graphify_sync.py --repo <repo>` (unless `--no-graphify`). Do **not** run `rg`, `ls`, `find`, `sed`, or `read` on Turn 1.
3. **Mandatory backends (no skipping):**
   - If `graphify_sync.py` reports `exists: true`, you MUST run `query_graphify.py` before writing JSON.
   - Whenever `lsp_document_symbols` is available (either already active or after `lsp_enable`), you MUST call LSP tools (`lsp_document_symbols`, `lsp_references`, `lsp_definition`, `lsp_hover`) to verify symbols, callers, callees, and types. Do **not** skip LSP or abandon it because `lsp_enable` was unnecessary.
4. **Completion gate:** You are NOT done until `render_mermaid.py` exits `0`, its JSON summary confirms **all 4 diagram types rendered** (`sequences_rendered >= 1`, `states_rendered >= 1`, `classes_rendered >= 1` alongside the main flowchart), `<repo>/tmp/callgraph/<slug>.md` exists on disk, and `/tmp/callgraph-work/<slug>*.json` scratch files are removed.
5. **1-line chat output only:** After passing the completion gate, reply with **exactly one line**: `Generated tmp/callgraph/<slug>.md` (or a 1-line error if target is missing or rendering fails).

## Rules

- **Priority & Provenance:** `LSP > Graphify > Search (rg)` (LSP wins on overlap). Only tag `"source": "lsp"` / `"confidence": "verified"` for LSP-resolved items; tag `rg`/manual reads `"source": "search"` / `"confidence": "inferred"`.
- **Defaults:** `--up 2 --down 2 --direction TB --layout elk` (`elk` frontmatter is emitted on `flowchart` & `classDiagram` only; `--keep-noise` disables stdlib/AST pruning).
- **Layout & Required Diagrams (all 4 sections mandatory):**
  - **Functions / bugfixes:** omit `groups` (uses default `Upstream / Target / Downstream`).
  - **Overviews / classes / files / modules / systems:** define ordered `groups` (lifecycle phases or subsystem layers) and tag nodes with `group` + 3–6 word `subtitle`.
  - **All 4 diagrams required:** `flowchart` (`## Diagram`), `sequences` (`## Key Flows` — 1–2 traces, 3–5 actors, 5–12 steps; use `else_label`/`else_steps` in one `alt`), `states` (`## Lifecycles & States` — phases, loops, or transitions), `classes` (`## Type & Ownership Model` — types, inheritance, ownership).
- **Bugfix highlighting:** tag wrong/removed calls `"path": "error"` (red) and fixed calls `"path": "fixed"` (green) in JSON or via `--error-path` / `--fixed-path` with a brief `note` (`"before: ..."` / `"after: ..."`).

## Workflow

1. **Parse** target, kind (`function|method|class|file|script|module|overview`), and depth. Ask if target is missing.
2. **Probe (Turn 1 ONLY — parallel):** call `lsp_enable` only if `lsp_document_symbols` is not already active, and run `python3 <skill_dir>/scripts/graphify_sync.py --repo <repo>` (unless `--no-graphify`).
3. **Trace:**
   - **Graphify (Priority 2 — whenever `exists: true`, including revisions):**
     - Overviews: run `python3 <skill_dir>/scripts/query_graphify.py --graph <graph_path> --overview`, then query 1–3 core runtime anchors with `--target` (`file:Class::method`) → `/tmp/callgraph-work/<slug>-*.graphify.json`.
     - Targeted: `python3 <skill_dir>/scripts/query_graphify.py --graph <graph_path> --target "<target>" --kind auto --strict --up-depth N --down-depth N --out /tmp/callgraph-work/<slug>.graphify.json` (on exit `3` ambiguity, run `--list-candidates` and retry with `file:symbol`; exit `4` means graph or target not found).
   - **LSP (Priority 1 — lean 4-tool core only):** get candidate file paths from Graphify (or `rg`), then call `lsp_document_symbols` on the source file (also warms up cold-start servers) to get 1-based `line:col`, followed by `lsp_references` (cap ~8–12/hop), `lsp_definition` (callees), and selective `lsp_hover` (target + key types/ownership only). **Do not call** `lsp_workspace_symbols` (bloat/duplicates), `lsp_more` (over-pagination), or `lsp_diagnostics` (irrelevant). Read `<skill_dir>/references/schema.md`, then write `/tmp/callgraph-work/<slug>.lsp.json` with verified `nodes`, `edges`, `sequences`, `states`, and `classes` (plus `internal` nodes for classes/modules/overviews).
   - **Optional CRG hints (Turn 2+ only, after mandatory lookups):** For a missing cross-module hop only, use an active, permitted tool or, if offered and allowed, call `crg_enable` once (tools available next request). Use `crg_callers({query: "symbol"})` upstream or `crg_callees({query: "symbol"})` downstream. Don't repeat resolved lookups. If restricted, unavailable, stale, incomplete, or of uncertain freshness, proceed to Search. Never build or refresh the CRG index. Verify hints via LSP or source reads; only include independently supported edges with the existing provenance, never CRG as a renderer input.
   - **Search (Priority 3 — fallback only):** `rg` + minimal reads only for symbols/macros missed by LSP & Graphify → `/tmp/callgraph-work/<slug>.search.json` (`source: "search"`, `confidence: "inferred"`).
4. **Render, Verify & Clean Up:**
   ```bash
   python3 <skill_dir>/scripts/render_mermaid.py --repo <repo> \
     [--lsp ...] [--graphify ...] [--search ...] \
     [--error-path "A -> B"] [--fixed-path "A -> C"] \
     --direction TB --layout elk --out tmp/callgraph/<slug>.md
   ```
   (`--lsp`/`--graphify`/`--search` are repeatable.) Pass Hard Contract #4–5, delete `/tmp/callgraph-work/<slug>*.json`, and reply only `Generated tmp/callgraph/<slug>.md`.

## Canonical JSON Schema

Read `<skill_dir>/references/schema.md` before writing `/tmp/callgraph-work/<slug>.lsp.json` (on Turn 2+, after Probe).
- **Required top-level keys:** `target`, `meta`, `mental_model`, `nodes`, `edges`, `sequences` (`>= 1`), `states` (`>= 1`), `classes` (`>= 1`).
- **Optional top-level keys:** `groups`, `paths` (`error` / `fixed`).

**Final reminder:** No Mermaid or explanations in chat — render via `render_mermaid.py`, delete `/tmp/callgraph-work/<slug>*.json`, and reply only `Generated tmp/callgraph/<slug>.md`.
