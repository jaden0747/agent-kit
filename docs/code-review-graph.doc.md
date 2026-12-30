---
title: CRG & Graphify — Local Graph Navigation Guide
archetype: feature-map
register: blueprint
eyebrow: Agent Kit · Optional Local Graph Navigation
lead: How Agent Kit integrates code-review-graph 2.4.0.1 alongside Graphify (graphify-out/graph.json) routing—with static code-child tool profiles, strict output budgets, preserved /skill:call-graph behavior, scoped refresh of existing indexes, and an exploratory single-snapshot benchmark.
meta: CRG 2.4.0.1 · Graphify Routing · 6 Bounded Tools · Docs-First Recovery · Offline & Print-Ready
tldr: Online install/update installs CRG when uv is on PATH. Scout automatically queries Graphify for qualifying discovery; Reviewer uses CRG for impact. Missing indexes are not built automatically. Recover using repository docs first; only the user can approve proceeding unverified.
toc: auto
---

## 01 · Overview | Architecture & Safety Contract {#sec-overview}

Agent Kit ships an optional integration for **code-review-graph (CRG)**—a local code-knowledge graph CLI pinned at `2.4.0.1`. CRG queries are bounded and scoped to permitted code-child profiles, not the main session.

:::kpis
:::kpi Pinned CLI Version | 2.4.0.1 | via uv tool
:::kpi Read-Only Tools | 6 | on code children
:::kpi Default Char Budget | 4,000 | max 20,000
:::kpi Default Item Limit | 10 | max 50
:::

As shown in [Fig. 1](#fig-crg-arch), `crg.ts` queries the local `.code-review-graph/graph.db` index. It invokes the CLI via `execFile` without a shell, strips `CRG_DATA_DIR`, pins `--repo <cwd>`, queries `status --json` for commit freshness, and clips the output to your character budget.

```hd-flow id="fig-crg-arch" dir="LR" label="Code Review Graph architecture from CLI indexing to bounded Pi responses" caption="Queries require a verified local index and return bounded text. Missing indexes are not built automatically."
cli: Manual CLI | build / update
db [store]: .code-review-graph/ | graph.db (SQLite)
pi [hot]: crg.ts | execFile · no shell
out [key]: Bounded Text | freshness + ≤ maxChars
cli -> db: Write index
db --> pi: Read-only query
pi -> out: Dedupe & clip
```

### What Agent Kit Guarantees

- **Automatic optional install:** Online `node kit.mjs install` and `update` install `code-review-graph==2.4.0.1` when `uv` is on PATH (warning cleanly without failing if `uv` is missing or installation errors); `node kit.mjs install-crg` remains available manually. Offline installs skip CRG installation.
- **Scoped refresh:** Graphify and CRG check freshness before queries and batch refreshes of existing indexes after edits. Applicable repository recovery docs take precedence over automatic incremental updates. Read-only requests and no-update options prevent refresh.
- **Hard execution bounds:** Each CLI call uses `execFile("code-review-graph", args, ...)` with no shell, timeouts of `120 s` for `build`, `60 s` for `update`, and `15 s` for queries, a `2 MB` stdout buffer limit, and `windowsHide: true` to avoid console pop-ups on Windows.
- **Repo-pinned reads:** `crg.ts` deletes `CRG_DATA_DIR` from the subprocess environment and passes `--repo <cwd>` on every call so the CLI cannot silently query a different repository's index.
- **No silent fallback:** A failed or unverified provider pauses affected work. Try permitted documented recovery, then ask the user if verification cannot be restored.

## 02 · Setup | Install with uv, Build, Update & Reload {#sec-setup}

CRG runs as an isolated Python tool managed by `uv`. Follow these steps once per machine and once per repository you want to query.

:::steps
1. **Confirm `uv` is on `PATH`.**
   Verify Astral's `uv` tool manager is installed before running the kit installer.
   - **macOS / Linux / WSL:** `uv --version` (install from Astral if missing).
   - **Windows PowerShell:** `uv --version` (reopen Windows Terminal after installation so `PATH` updates).
2. **Install the pinned CRG CLI.**
   Run this from the `agent-kit` repository root:
   ```sh
   node kit.mjs install-crg
   ```
   Under the hood (`lib/crg.mjs`), this runs `uv tool install code-review-graph==2.4.0.1`. It accepts **no flags**—passing `--offline` exits immediately with an error before calling `uv`.
3. **Verify `PATH` and version with `doctor`.**
   ```sh
   code-review-graph --version
   node kit.mjs doctor
   ```
   `doctor` runs `checkCrg()` as an optional check: it prints `[OK] code-review-graph 2.4.0.1` on an exact match, or `[WARN]` if missing, unreadable, or a different version. Missing CRG never fails `doctor`.
4. **Build the local index at your target repository root.**
   From the root of the project you plan to inspect:
   ```sh
   code-review-graph build
   ```
   This creates `.code-review-graph/graph.db`. Add `.code-review-graph/` to `.gitignore` so the local SQLite database is never committed.
5. **Update the index after commits or pulls.**
   Run an incremental refresh from the same repository root (or re-run `build` for a full rebuild):
   ```sh
   code-review-graph update
   code-review-graph update --base main --brief
   ```
   `--base` overrides the git diff base (default is the commit the graph was last built at), and `--brief` prints a concise risk summary after re-parsing changed files.
   For the Graphify index, run the incremental update from the repository root after code changes:
   ```sh
   graphify update .
   ```
6. **Restart or reload Pi from the repository root.**
   Restart Pi after installing CRG so it sees the updated `PATH`. Open Pi with its working directory at the repo root containing `.code-review-graph/graph.db`. If you also updated `agent-kit` itself locally, sync kit files first with `node kit.mjs update --no-pull --offline`.
:::

:::warn Working-Directory Rule & Offline Setup
`install-crg` (and automatic CRG install during online `install`/`update`) needs network access to fetch `code-review-graph==2.4.0.1` via `uv`. Querying a verified local index works offline. Start Pi from the repository root containing `.code-review-graph/graph.db`; the kit will not build a missing index in your current directory.
:::

### Quick CLI Check

You can inspect index freshness directly in a terminal using the exact read-only probe Agent Kit uses:

```sh
code-review-graph status --repo . --json
```

## 03 · Static Profiles & Automatic Navigation {#sec-lazy-nav}

Only `reviewer` gets CRG by default: callers, callees, impact, and tests. `scout` gets Graphify instead. The main session uses `pi-subagents` and OpenUI directly and delegates LSP, graph, and web queries. Research children (`researcher`, `evidence-auditor`) load `pi-web-access` eagerly.

### Allowlist Behavior

- **Direct static exposure:** Code children with CRG allowed can call `crg_*` tools on the first model request.
- **Zero privilege escalation:** Profiles that exclude CRG tools (including the main session and restricted custom profiles) do not receive them.

### Graphify vs CRG Routing

The main orchestrator delegates rather than preparing graphs itself. A code session uses the tools its profile permits:

- **Review:** Start with permitted CRG. If CRG is not exposed or is opted out, review can start with permitted Graphify when its index exists, or with targeted source search. If the chosen provider fails, pause for recovery rather than switching. Restricted reviewers do not run shell build or update commands.
- **Scout discovery:** For qualifying broad or conceptual discovery, Scout automatically checks Graphify freshness and receives a compact overview plus a targeted search when a concept and search tool are available. Verify leads in docs and source. Exact lookups and `--no-graphify` skip automatic discovery.
- **Routine lookups:** Use LSP or targeted text search directly. The kit syncs LSP before queries. Use `--no-crg` or `--no-graphify` to opt out for a request.

:::note Manual Skill Bypass
Explicit `/skill:call-graph` and `/skill:graphify` prompts skip automatic graph routing and preflight; follow the skill's own instructions within tool permissions. Runtime checks still apply to navigation tool calls.
:::

If a required index is missing, stale, or unverified, follow [docs-first recovery](workflow.md#recovery-and-user-decisions). While recovery is pending, edits are blocked and shell commands are limited to a single literal documented maintenance command after reading the applicable instructions (trusted workspace root, once per provider, when not read-only or opted out). If permitted documented steps cannot restore verification, only the user can choose `navigation <provider> retry`, `navigation <provider> continue` (explicitly unverified for this task), or `navigation <provider> cancel`. Use `crg`, `graphify`, or `lsp` for `<provider>`. The local JSONL audit distinguishes queries, refreshes, recovery, and decisions.

## 04 · Tool Reference & Budgets | The Six Read-Only CRG Tools {#sec-tools}

On profiles with CRG allowed, six read-only tools are available directly. Every tool calls `withCrgRepo()` to pin `--repo <cwd>` and checks `<cwd>/.code-review-graph/graph.db` before running.

| Tool | CLI Subcommand | Required | Optional Parameters | Limit Enforcement |
| --- | --- | --- | --- | --- |
| `crg_search` | `search --limit <N> -- <query>` | `query` | `limit`, `maxChars`, `expand` | CLI `--limit` + formatter |
| `crg_callers` | `query callers_of -- <query>` | `query` | `limit`, `maxChars`, `expand` | Formatter only |
| `crg_callees` | `query callees_of -- <query>` | `query` | `limit`, `maxChars`, `expand` | Formatter only |
| `crg_tests` | `query tests_for -- <query>` | `query` | `limit`, `maxChars`, `expand` | Formatter only |
| `crg_impact` | `impact --detail-level <d> --max-results <N> [--files ...]` | — | `files` (max 50), `limit`, `maxChars`, `expand` | CLI `--max-results` + formatter |
| `crg_architecture` | `architecture --detail-level <d>` | — | `maxChars`, `expand` | No `limit` param |

### Parameter Bounds & Input Validation

| Constraint | Default | Valid Range / Rule |
| --- | --- | --- |
| `limit` | `10` | Clamped integer `1`–`50` (`CRG_MAX_LIMIT`) |
| `maxChars` | `4000` | Clamped integer `500`–`20000` (`CRG_MAX_CHARS`) |
| `files` (`crg_impact`) | omitted | Array of `0`–`50` entries (`CRG_MAX_FILES`). Omitting lets the CLI auto-detect changed files. |
| `expand` | `false` | `false`: deduplicated compact lines (`--detail-level minimal`). `true`: pretty JSON (`--detail-level standard`), still clipped to `maxChars`. |
| `query` / `file` text | — | Trimmed, `1`–`300` chars, single line (no `\r`, `\n`, `\0`), must not start with `-`. Passed after `--` where supported. |

As [Fig. 3](#fig-budgets) illustrates, CRG's default `4,000`-character budget sits comfortably at half of `workflow.ts`'s `8,000`-character large-read warning threshold, keeping graph lookups compact even on large repositories.

```hd-bars id="fig-budgets" unit=" chars" label="CRG character budget bounds compared with workflow.ts large-read threshold" caption="Default CRG output (4,000 chars) stays half the size of workflow.ts's 8,000-char large-read warning while still allowing expansion up to 20,000 chars."
Minimum maxChars: 500
Default maxChars: 4000 [hot]
workflow.ts large-read threshold: 8000
Maximum maxChars: 20000
```

### Compact Output Anatomy & Ambiguous Names

Every successful response starts with a bracketed header carrying the operation name and commit freshness, followed by an optional summary, operation-specific facts, deduplicated compact lines (repo-relative paths), and a reserved omission tail. **Header, summary, facts, body, and tail all count strictly against `maxChars`.**

```text
[crg impact · commit-freshness: current]
risk: medium
unresolved call sites: 2
impacted files: 6
runCrgOperation [function] resources/extensions/lib/crg.ts:207
createCrgExtension [function] resources/extensions/crg.ts:34
… 4 more omitted; raise limit/maxChars or set expand=true
```

*(Illustrative output shape matching `formatCrgResult()` in `resources/extensions/lib/crg.ts`.)*

- **`crg_impact` facts:** Prints `risk`, `unresolved call sites`, and `impacted files` when present in the CLI JSON.
- **`crg_architecture` facts:** Prints `communities` count and unique `languages`.
- **Ambiguous queries:** When the CLI returns `status: "ambiguous"` with a `candidates` array, CRG prints retryable repo-relative `qualified_name` lines instead of failing—and drops whole lines that would exceed `maxChars` rather than truncating a qualified name mid-token.
- **No matches / tiny budget:** Prints `(no matches)` when the list is empty, or `(output budget too small for any item; raise maxChars)` if header plus omission tail leave under `8` characters.

### Example Tool Calls

```json
// 1. Find a symbol by name (CLI applies --limit 10)
{ "tool": "crg_search", "query": "runCrgOperation", "limit": 10 }

// 2. Trace upstream callers; retry with a qualified_name if ambiguous
{ "tool": "crg_callers", "query": "resources/extensions/lib/crg.ts::runCrgOperation" }

// 3. Trace downstream callees
{ "tool": "crg_callees", "query": "formatCrgResult", "limit": 15 }

// 4. Find candidate tests covering a function
{ "tool": "crg_tests", "query": "buildCrgArgs" }

// 5. Blast radius for explicit changed paths (omit files to auto-detect)
{ "tool": "crg_impact", "files": ["resources/extensions/lib/crg.ts"], "limit": 20, "maxChars": 6000 }

// 6. High-level module communities with full JSON clipped to 12,000 chars
{ "tool": "crg_architecture", "maxChars": 12000, "expand": true }
```

## 05 · Natural-Language Workflows | Practical Graphify vs CRG Examples {#sec-workflows}

Use an existing, usable Graphify graph for context questions and CRG for change analysis. Always verify leads against live code, LSP, or tests.

:::bento .dense
:::card Context, Onboarding & Discovery (Graphify)
**Prompts:** *"Explain this codebase"*, *"Onboarding"*, *"Search the repo for settings"*.
**Flow:** `graphDiscovery()` matches on an eligible `scout` session → checks Graphify freshness and supplies a compact overview (plus a targeted search when a concept and `graphify_search` are available). Verify leads in docs and source; missing or failed indexes trigger recovery rather than silent fallback.
:::
:::card Review, Refactor & Blast Radius (CRG)
**Prompts:** *"Review the diff"*, *"Plan a refactor"*, *"Assess the blast radius of changing `lib/crg.mjs`"*.
**Flow:** `reviewRequest()` matches → on code-child profiles with CRG, checks freshness and runs `crg_impact` first, then inspects real files and tests. Failures pause for recovery and user decisions rather than switching providers.
:::
:::card Mixed Question (Both for Distinct Gaps)
**Prompt:** *"Explain the architecture and assess impact."*
**Flow:** Use the provider permitted by the child profile (`scout` for Graphify discovery, `reviewer` for CRG impact), and confirm exact symbols with LSP.
:::
:::card Opt-Out & Literal Lookup (Skip Graphs)
**Prompts:** *"Architecture --no-graphify"*, *"Search the repo for `runCli`"*, *"Find every occurrence of `CRG_DATA_DIR`"*.
**Flow:** `--no-graphify` / `--no-crg` suppress their providers. Literal/path prompts bypass automatic Graphify discovery and go straight to targeted search and reads.
:::
:::

:::tip Good Working Pattern
Treat both **Graphify** and **CRG** as **fast maps**, not ground truth. Start with the graph suited to your question (`Graphify` for context, `CRG` for changes), open only the narrow line ranges you need, and prove behavior by running real tests.
:::

## 06 · Tool Comparison | CRG vs Graphify vs LSP vs RTK vs Text Search {#sec-compare}

New users sometimes confuse CRG, Graphify, LSP, and RTK because all relate to agent efficiency. Each covers a distinct layer.

| Tool | What It Is | Sees Uncommitted Edits? | Best For | Primary Limitation |
| --- | --- | --- | --- | --- |
| **CRG** (`crg.ts`) | Pre-built local SQLite code graph | After an applicable refresh; the commit label alone is not proof | Change analysis: impact, blast radius, callers/callees, refactors, reviews, test discovery | Blind to dynamic dispatch & wire contracts |
| **Graphify** (`graphify-out/graph.json`) | Pre-built local JSON knowledge graph | After an applicable refresh | Architecture, onboarding, broad repo explanations, and docs | Indexed snapshot, not live source |
| **LSP** (`pi-lsp-adapter`) | Live language server (`pyright`, `clangd`, `vtsls`, `bashls`) | {ok:Yes} Live workspace buffers | Exact definitions, references, hover types, diagnostics | Cold start; requires server setup (`compile_commands.json` for C++) |
| **RTK** (`rtk.ts`) | **Rust Token Killer** — shell output compressor | N/A (wraps shell stdout) | Shrinking noisy `bash` / `exec_command` / `shell_command` output (`/rtk status\|on\|off\|gain`) | **Not a code graph**; does not index symbols or rewrite native Windows `powershell` tool calls |
| **Text Search** (`grep`/`find`/`ls`) | Live filesystem search | {ok:Yes} Always live | Exact literals, regexes, filenames, error strings, macros | No AST/type semantics; noisy on common symbol names |

:::split
:::card Quick Rule of Thumb
- **Architecture, onboarding, broad explanation, or docs?** Consult existing `graphify-out/graph.json` when usable (add `--no-graphify` to suppress routing).
- **Impact, dependencies, refactor, or review?** Use active CRG tools on code-child profiles, then verify.
- **Types, definitions, or diagnostics?** Ask `worker` to run LSP checks.
- **Exact text or file path?** Use `grep` / `find`.
- **Noisy shell output?** RTK runs automatically in the background—no navigation tool call needed.
:::
:::card Why RTK Is Separate
RTK intercepts shell commands to strip verbose CLI formatting and report savings via `/rtk gain`. It does not query or refresh graph indexes.
:::
:::

## 07 · Skills & Subagents | Optional Skill Hooks & Advisory Handoffs {#sec-skills-subagents}

Two manual skills and the subagent router integrate CRG **purely as an optional, gap-filling aid** without changing their existing verification contracts.

### Bundled Skills Using CRG

- **`call-graph` (`resources/skills/call-graph/SKILL.md`):** Keeps its own first-turn probe. On **Turn 2+ only**, it may use permitted `crg_callers` or `crg_callees` for unresolved cross-module hops. Verify each included edge independently via LSP or source.
- **`blast-radius` (`resources/skills/blast-radius/SKILL.md`):** May use permitted `crg_impact`, `crg_callers`, or `crg_tests` for unresolved cross-module risk leads. Graph results **never** replace proving the safety fact by running real code. A navigation failure still requires recovery or a user decision.

### Static Subagent Handoffs

Static delegation routing replaces conditional per-prompt routing. When delegating cross-module work (via `hc` inside Herdr Core with a shell tool, or via `pi-subagents` elsewhere), pass already-verified file, symbol, and test leads so child agents avoid repeating discovery:

- **No launch delay or escalation:** Do not run CRG solely before launching children or widen child permissions.
- **Permission-respecting children:** Children verify leads in current source/tests without repeating discovery and use CRG only when their own tool set permits it. If it fails, they escalate unresolved recovery to the parent for a user decision.
- **Static role scoping:** `worker`, `scout`, `reviewer`, `delegate`, and `oracle` have LSP access, including `lsp_more`. Only `reviewer` gets CRG by default; `scout` and `oracle` get Graphify tools.

## 08 · Limits, Freshness & Privacy | What CRG Guarantees — and Misses {#sec-limits}

After a successful query, `runCrgOperation()` calls `code-review-graph status --repo <cwd> --json` and maps the result to one of four commit-freshness labels shown in the output header.

| Header Label | Condition | Recommended Action |
| --- | --- | --- |
| {ok:current} | `built_at_commit === current_sha` | Commit matches—still check uncommitted edits in working tree |
| {warn:stale} | `built_at_commit !== current_sha` | Follow repository recovery docs and verify freshness before relying on the index |
| {risk:incomplete} | `build_incomplete === true` | Follow repository recovery docs; get approval before any destructive rebuild |
| {neutral:unknown} | Missing fields or `status --json` failed | Query result is still returned; verify carefully against live source |

:::warn Commit-Only Freshness Blind Spot
The `commit-freshness` label compares commits; it does not certify that the index includes uncommitted edits. The automatic freshness guard and post-edit refresh are separate from the label. If a required refresh is skipped or fails, follow the recovery process instead of silently substituting live source.
:::

Note also that `status --json` runs before the query (and again after an applicable refresh). When a query returns an error payload (such as `status: "not_found"` or an `error` field—other than `ambiguous` with candidates), `crg.ts` returns `CRG <op> failed: ...` clipped to `maxChars` without making an extra post-query `status --json` call.

### Privacy & Security Posture

- **100% local queries:** Reading `.code-review-graph/graph.db` requires no network access and sends no code off-machine.
- **No accidental remote embeddings:** Upstream `code-review-graph build` / `update` expose optional `--embedding-provider` flags (`local`, `openai`, `google`, `minimax`, `voyage`). Agent Kit never invokes them—avoid passing remote embedding flags on private repositories.
- **No secret commits:** Keep `.code-review-graph/` in `.gitignore` so index databases stay machine-local.
- **Isolated invocation:** No shell interpolation (`execFile` argv array), validated single-line inputs (`1`–`300` chars, no leading `-`), `--` option separator, `CRG_DATA_DIR` stripped, and `--repo <cwd>` pinned.

### Known Static-Graph Blind Spots

Static AST/call graphs do not reliably see dynamic dispatch, reflection, dependency-injection containers, serialized JSON/HTTP API payloads, database column contracts, persisted file formats, feature flags, or cross-process/cross-language IPC. Always check runtime boundaries manually.

## 09 · Exploratory Benchmark | Single-Snapshot Scout Run (`agent-kit` `4b4e297`) {#sec-benchmark}

The measurements below come from one isolated, offline snapshot of `agent-kit` at commit `4b4e297` (`n = 1` per configuration). They illustrate practical tradeoffs on that specific repo and task—they are **not** a controlled benchmark across repositories, languages, or repeated trials.

:::warn Scope Limits — No Sweeping Conclusions or Token Claims
Do not generalize these numbers into overall winner claims, speed rankings, or cost savings. CRG and Graphify use **different extraction models and graph schemas**, so node counts, edge counts, and file sizes are not directly comparable. Scout measurements record **tool result characters**, not total prompt or completion tokens.
:::

### Index Build & Artifact Footprint (`agent-kit` `4b4e297`)

| Tool & Version | Build Time | Artifact Size | Nodes | Edges | Note |
| --- | --- | --- | --- | --- | --- |
| **CRG `2.4.0.1`** | 2.00 s | 30 MiB (`graph.db`) | 2,480 | 27,855 | SQLite index; different schema/model |
| **Graphify `0.9.133`** | 2.84 s | 3.2 MiB (`graph.json`) | 3,448 | 6,706 | JSON graph; different schema/model |

### Four Independent Haiku 5.5 Scouts (`lazyTools` + Architecture)

Each scout ran independently using CLI tools plus targeted source verification. Call counts include tool overhead.

| Condition | Wall Time | Calls (incl. overhead) | Tool Result Chars | Observed Verification Outcome |
| --- | --- | --- | --- | --- |
| **CRG** | 26.2 s | 8 | 9,135 | Found all 4 callers; {warn:missed 1 test file} |
| **Graphify** | 18.3 s | 5 | 8,171 | Found all 4 callers |
| **CRG + Graphify** | 20.1 s | 5 | 7,661 | Found all 4 callers |
| **LSP + Graphify** | 22.6 s | 9 | 6,749 | Found all 4 callers; {info:LSP returned no refs, fell back to `grep`} |

```hd-bars id="fig-scout-chars" unit=" chars" label="Exploratory tool result characters (not tokens) across four single-run Haiku 5.5 scouts on agent-kit 4b4e297" caption="Single-run (n = 1) tool result characters for the lazyTools + architecture task on agent-kit 4b4e297; character counts are not token counts."
CRG (8 calls · 26.2 s): 9135
Graphify (5 calls · 18.3 s): 8171
CRG + Graphify (5 calls · 20.1 s): 7661
LSP + Graphify (9 calls · 22.6 s): 6749
```

- **Shared caller recall:** All four scouts found all four callers on this task.
- **Observed gaps:** The CRG-only scout missed one test file; the LSP + Graphify scout received no LSP references and fell back to `grep` (adding overhead calls).
- **Practical takeaway:** Use routing to match the question (`Graphify` for context when usable, `CRG` for change/impact analysis, `LSP` for symbols when wired up), and always verify against source and tests.

## 10 · Troubleshooting | macOS, Linux/WSL & Windows PowerShell {#sec-troubleshooting}

### Cross-Platform Environment Notes

| Platform | Typical `uv` Tool Bin Path | Restart / Shell Note | Common Gotcha |
| --- | --- | --- | --- |
| **macOS** | `~/.local/bin/code-review-graph` | Ensure `~/.local/bin` is exported in `~/.zshrc`, then restart Pi | GUI launchers may inherit a minimal `PATH` without `~/.local/bin` |
| **Linux / WSL** | `~/.local/bin/code-review-graph` | Ensure `~/.local/bin` is on `PATH` in your shell profile, then restart Pi | WSL and native Windows use separate `uv` installs and separate Pi homes |
| **Windows PowerShell** | `%USERPROFILE%\.local\bin\code-review-graph.exe` | Reopen Windows Terminal after installing `uv` or CRG; `windowsHide: true` suppresses popup windows | Check `Get-Command code-review-graph`; WSL indexes with Linux paths can confuse native Windows runs |

### Common Errors & Fixes

:::fold `Install uv and make sure it is on PATH before running install-crg.`
`lib/crg.mjs` catches `ENOENT` when spawning `uv`. Install `uv`, confirm `uv --version` works in the same terminal where you run `node kit.mjs install-crg`, and retry.
:::

:::fold `Unknown argument(s) for install-crg: --offline`
`install-crg` intentionally accepts no flags (including `--offline`). Skip it when offline; existing indexes remain queryable without internet access.
:::

:::fold `code-review-graph CLI not found on PATH.`
The `crg.ts` subprocess could not locate `code-review-graph`. Verify `code-review-graph --version` works, check that `uv`'s tool bin directory is on `PATH`, then restart Pi so it picks up the updated environment.
:::

:::fold `No existing CRG index at <cwd>/.code-review-graph/graph.db.`
Agent Kit never auto-builds missing indexes. Either no index has been built yet, Pi was launched from a subdirectory rather than the repository root, or you built the index into an external `CRG_DATA_DIR` (which `crg.ts` intentionally strips). Follow applicable repository docs to build the index at the repo root (for example, `code-review-graph build` when permitted), verify recovery, or enter a user decision (`navigation crg retry|continue|cancel`).
:::

:::fold `doctor` prints `[WARN] Optional code-review-graph X.Y.Z (kit tested with 2.4.0.1)`
This is a non-failing warning. Re-run `node kit.mjs install-crg` to install the tested version, or keep the newer version if you understand any CLI output changes.
:::

:::fold `CRG tools are unavailable or restricted.`
Check the current tool allowlist. Main has no `crg_*` tools, and `reviewer` has four of the six (`crg_callers`, `crg_callees`, `crg_impact`, `crg_tests`). Delegate impact analysis to `reviewer`. If a permitted CRG check fails, follow docs-first recovery rather than silently substituting search.
:::

:::fold `CRG <op> failed: ...` (timeout, non-JSON output, or buffer limit)
Verify the command manually from the repo root (e.g., `code-review-graph status --repo . --json`). Each tool call is capped at `15 s` timeout and `2 MB` stdout. Follow applicable repository recovery docs first; get user approval before any destructive rebuild (`code-review-graph build`, or `--skip-flows` for faster signatures + FTS) and lower `limit` / `maxChars`.
:::

:::fold Validation errors (`must not start with "-"`, `single line`, `1-300 characters`, `50 or fewer`)
`validateCrgText()` rejects empty, oversized (`>300` chars), multi-line, NUL-containing, or option-like (`-...`) values so inputs cannot be parsed as CLI flags. `crg_impact` caps `files` at `50` entries. Pass plain symbol names or repo-relative paths.
:::

:::fold `commit-freshness: stale`, `incomplete`, or `unknown`
Follow applicable repository recovery docs first and verify freshness before retrying (or enter `navigation crg retry|continue|cancel`). Get user approval before any destructive rebuild for `incomplete`. For `unknown`, check `code-review-graph status --repo . --json`—either the CLI omitted `built_at_commit`/`current_sha` or the status probe threw (the query result itself still succeeds).
:::

## Sources

- `lib/crg.mjs` — Pinned version (`2.4.0.1`), `installCrg()` (`uv tool install`), `probeCrg()`, `ensureCrg()`, and `checkCrg()`.
- `kit.mjs`, `lib/apply.mjs` & `doctor.mjs` — `install-crg` CLI dispatch (no flags), automatic online `ensureCrg()` during `install`/`update`, and optional `doctor` probe.
- `resources/extensions/crg.ts` — CRG tool registration, `execFile` runner, `CRG_DATA_DIR` stripping, `120 s` build / `60 s` update / `15 s` query timeouts, `2 MB` stdout cap, `windowsHide: true`, and six tool definitions.
- `resources/extensions/lib/crg.ts` — Argument builders, `--repo` pinning, `validateCrgText()`, `crgFreshness()`, `formatCrgResult()`, and `runCrgOperation()`.
- `resources/extensions/lib/graph-intent.ts` — `graphDiscovery()`, `isGraphifyScout()`, `graphifyDiscoveryQuery()`, `hasShell()`, `skipCrg`, and `skipGraphify`.
- `resources/extensions/lib/navigation-runtime.ts`, `navigation-recovery.ts`, `navigation-state.ts`, `navigation-docs.ts` — freshness verification, docs-first recovery gating, Worker LSP preflight/diagnostics, and user decisions.
- `resources/extensions/workflow.ts` — Scout automatic discovery, review preflight, profile-aware routing, and `/skill:call-graph` / `/skill:graphify` bypass.
- `resources/extensions/rtk.ts` — RTK (`Rust Token Killer`) shell-command rewriting scope and `/rtk` subcommands.
- `resources/skills/call-graph/SKILL.md` & `resources/skills/blast-radius/SKILL.md` — Optional Turn 2+ / Step 2 CRG integration rules and preserved `/skill:call-graph` contract.
- `README.md` & `docs/workflow.md` — Official Agent Kit documentation for CRG, Graphify routing, LSP, navigation, and static tool profiles.
- `test/crg.test.mjs`, `test/crg-install.test.mjs`, `test/workflow.test.mjs`, `test/subagent-routing.test.mjs` — Automated contract tests verifying guardrails, budgets, freshness, static profiles, Graphify vs CRG routing, and `/skill:call-graph` bypass.
