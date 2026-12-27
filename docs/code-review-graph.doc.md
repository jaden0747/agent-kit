---
title: CRG & Graphify — Local Graph Navigation Guide
archetype: feature-map
register: blueprint
eyebrow: Agent Kit · Optional Local Graph Navigation
lead: How Agent Kit integrates code-review-graph 2.4.0.1 alongside Graphify (graphify-out/graph.json) routing—with lazy tool activation, strict output budgets, preserved /skill:call-graph behavior, zero auto-indexing, and an exploratory single-snapshot benchmark.
meta: CRG 2.4.0.1 · Graphify Routing · 6 Read-Only Tools · Zero Auto-Indexing · Offline & Print-Ready
tldr: Install CRG optionally with node kit.mjs install-crg (requires uv), build indexes manually, and rely on /navigation routing to suggest an existing usable Graphify graph for context or crg_enable for change analysis—never auto-indexing and always verifying against LSP, source, and tests.
toc: auto
---

## 01 · Overview | Architecture & Safety Contract {#sec-overview}

Agent Kit ships an optional integration for **code-review-graph (CRG)**—a local code-knowledge graph CLI pinned at `2.4.0.1`. Rather than running a background indexer or inflating every prompt with extra tool schemas, the kit keeps CRG strictly **opt-in, read-only, lazy-loaded, and bounded**.

:::kpis
:::kpi Pinned CLI Version | 2.4.0.1 | via uv tool
:::kpi Read-Only Tools | 6 | behind crg_enable
:::kpi Default Char Budget | 4,000 | max 20,000
:::kpi Default Item Limit | 10 | max 50
:::

As shown in [Fig. 1](#fig-crg-arch), indexing and querying are strictly separated. You build or refresh `.code-review-graph/graph.db` manually at the repository root. Inside Pi, `crg-lazy.ts` checks that the index exists, invokes the CLI via `execFile` without a shell, strips `CRG_DATA_DIR`, pins `--repo <cwd>`, queries `status --json` for commit freshness, and clips the output to your character budget.

```hd-flow id="fig-crg-arch" dir="LR" label="Code Review Graph architecture from manual CLI indexing to bounded read-only Pi responses" caption="Agent Kit never indexes automatically: Pi only queries a pre-built .code-review-graph/graph.db in the active working directory and returns bounded text."
cli: Manual CLI | build / update
db [store]: .code-review-graph/ | graph.db (SQLite)
pi [hot]: crg-lazy.ts | execFile · no shell
out [key]: Bounded Text | freshness + ≤ maxChars
cli -> db: Write index
db --> pi: Read-only query
pi -> out: Dedupe & clip
```

### What Agent Kit Guarantees

- **Opt-in install only:** Normal `node kit.mjs install` and `update` never install CRG, even when online.
- **Zero auto-indexing:** Loading `crg-lazy.ts` never runs the CLI, never creates `.code-review-graph/`, and never starts a file watcher. No tool call can pass `build`, `index`, `update`, `watch`, or `init` (`test/crg.test.mjs`). Graphify routing in `workflow.ts` likewise never runs Graphify or creates `graphify-out/`—it only checks that `graphify-out/graph.json` is a non-empty file via `statSync()`.
- **Hard execution bounds:** Each CLI call uses `execFile("code-review-graph", args, ...)` with no shell, a `15 s` timeout, a `2 MB` stdout buffer limit, and `windowsHide: true` to avoid console pop-ups on Windows.
- **Repo-pinned reads:** `crg-lazy.ts` deletes `CRG_DATA_DIR` from the subprocess environment and passes `--repo <cwd>` on every call so the CLI cannot silently query a different repository's index.
- **Advisory guidance only:** Workflow hints and subagent routing never auto-enable `crg_enable`, block searches, or fail a session when CRG is missing.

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
6. **Restart or reload Pi from the repository root.**
   Restart Pi after installing CRG so it sees the updated `PATH`. Open Pi with its working directory at the repo root containing `.code-review-graph/graph.db`. If you also updated `agent-kit` itself locally, sync kit files first with `node kit.mjs update --no-pull --offline`.
:::

:::warn Working-Directory Rule & Offline Setup
`install-crg` needs network access to fetch `code-review-graph==2.4.0.1` via `uv`. Once built, **querying an existing index works 100% offline**. Because `crg-lazy.ts` checks `<cwd>/.code-review-graph/graph.db` directly, starting Pi in a subdirectory without its own index returns `No existing CRG index at <cwd>/.code-review-graph/graph.db` without invoking the CLI.
:::

### Quick CLI Check

You can inspect index freshness directly in a terminal using the exact read-only probe Agent Kit uses:

```sh
code-review-graph status --repo . --json
```

## 03 · Lazy Activation & Navigation | Deferred Loading, Modes & Stats {#sec-lazy-nav}

To avoid spending context tokens on tool schemas when you only need `grep` or LSP, `resources/extensions/crg-lazy.ts` registers all six CRG tools through the shared `lazyTools()` helper (`resources/extensions/lib/lazy-tools.ts`).

[Fig. 2](#fig-lazy-lifecycle) traces the activation lifecycle across turns and sessions.

```hd-flow id="fig-lazy-lifecycle" dir="LR" label="Lazy activation lifecycle of crg_enable across session start, activation, and reset" caption="Only crg_enable is exposed at session start; calling it activates the allowed CRG subset starting on the next model request and resets cleanly on a new session."
start: session_start | Reconcile allowlist
stub [key]: crg_enable | 6 tools deferred
active [hot]: Next Request | Allowed crg_* active
reset [muted]: New Session | Hide tools again
start -> stub: Hide active subset
stub -> active: Model calls crg_enable
active --> reset: session_start
reset --> stub: Restore stub
```

### Allowlist & Reset Behavior

- **Next-request visibility:** Calling `crg_enable` unlocks the allowed `crg_*` tools for the **next model request**, not retroactively inside the same turn. Calling it again returns `CRG already enabled.`
- **Zero privilege escalation:** `lazyTools()` defers only whichever `crg_*` subset is already present in the session's active tool list. If a restricted subagent allows only `crg_search`, calling `crg_enable` enables only `crg_search`.
- **Zero-tool drop:** If no `crg_*` tools are allowed, `crg_enable` removes itself on `session_start`/`before_agent_start`. Calling it throws `CRG tools are unavailable or restricted.`
- **Session reset:** Every `session_start` collapses previously enabled CRG tools back behind `crg_enable`.

### `/navigation` Modes & CRG Guidance

`resources/extensions/workflow.ts` tracks both LSP and CRG tool availability and prints them on every `/navigation` command:

```text
Navigation: auto | LSP tools: deferred | CRG tools: deferred
```

CRG availability uses three exact states:

| State | Condition in `pi.getActiveTools()` |
| --- | --- |
| `deferred` | `crg_enable` is active and none of the six `crg_*` query tools are active |
| `available` | At least one `crg_*` tool other than `crg_enable` is active |
| `unavailable` | Neither `crg_enable` nor any `crg_*` query tool is active |

| Command | Mode / Effect | Graph Routing Emitted? |
| --- | --- | --- |
| `/navigation auto` | Default. Adapts guidance to prompt intent and available tools | `graphRoute()` when cues match (`CRG` and/or usable `Graphify`) |
| `/navigation text` | Prefers `grep`/`find`/`ls` and targeted reads | {neutral:No} Suppressed |
| `/navigation semantic` | Prefers available LSP tools with text fallback | `graphRoute()` when cues match (`CRG` and/or usable `Graphify`) |
| `/navigation off` | Disables system-prompt navigation guidance while keeping counters | {neutral:No} Suppressed |
| `/navigation stats` | Prints session call/token counts plus branch provider usage | Status line only |
| `/navigation reset` | Clears navigation counters without changing mode | Status line only |

### Graphify vs CRG Routing (`graphRoute()`)

In `auto` and `semantic` modes, `resources/extensions/lib/graph-intent.ts` separates **context** prompts from **change-analysis** prompts and appends an LSP precision hint plus a source/test verification reminder:

| Prompt Cue | Regex / Trigger | Gate Required | Emitted Guidance |
| --- | --- | --- | --- |
| **Change analysis** (`graphIntentCue` or `changeCue`) | `impact`, `blast radius`, `dependencies`, `dependents`, `depends on`, `dependency graph/discovery/chain/map`, `cross-module`, `across modules`, `refactor(s/ing)`, `review(s/ing)` | CRG is `available` or `deferred` | `For change analysis, consider active CRG tools.` (or `crg_enable`) |
| **Context / overview** (`overviewCue`) | `architecture`, `onboarding`, `overview`, `docs`, `documentation`, or `explain/understand/walk me through [how] [the\|this\|our] repo(sitory)/codebase/system/project/module(s)/application/app/service` | No `--no-graphify`, `read` active, and `statSync(cwd/graphify-out/graph.json)` is a non-empty file | `For context, consult Graphify (graphify-out/graph.json) only if usable.` |
| **Both cues match** | e.g. *"Explain the architecture and assess impact"* | Both gates above pass | Appends `Use both only for distinct gaps.` |
| **No cue match** | e.g. *"Explain foo"* or *"Find `CRG_DATA_DIR`"* | — | No CRG or Graphify routing emitted |

:::note No Auto-Indexing & `/skill:call-graph` Bypass
Routing **never** indexes automatically: `workflow.ts` only runs `statSync()` on `graphify-out/graph.json` (it does not invoke Graphify or parse JSON, hence *"only if usable"*) and never runs `code-review-graph build`/`update`. Prompts starting with `/skill:call-graph` or `<skill name="call-graph"` skip navigation injection completely so the skill preserves its own Turn 1 probe and `LSP > Graphify > Search` contract.
:::

:::pitfall What `/navigation stats` Counts (and Omits)
`/navigation stats` tracks four buckets: `search` (`grep`/`find`/`ls`), `targeted` (`read` with `limit`), `unbounded` (`read` without `limit`), and `lsp` (`lsp_*`), estimating tokens as `Math.ceil(chars / 4)`. **It does not have a dedicated `crg` counter bucket.** CRG tool results are still reflected in the separate `Provider usage (whole branch, N assistant messages)` totals.
:::

**Worker override:** In delegated worker tasks, put `[kit-navigation:auto]`, `[kit-navigation:text]`, `[kit-navigation:semantic]`, or `[kit-navigation:off]` on its own line in the initial prompt. `workflow.ts` applies it before the worker's first turn without changing parent or sibling sessions (inspect with `kit_worker_status`).

## 04 · Tool Reference & Budgets | The Six Read-Only CRG Tools {#sec-tools}

Once enabled by `crg_enable`, six tools become available. Every tool calls `withCrgRepo()` to pin `--repo <cwd>` and checks `<cwd>/.code-review-graph/graph.db` before running.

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
createCrgExtension [function] resources/extensions/crg-lazy.ts:34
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

In `auto` or `semantic` mode, phrasing naturally routes context questions to an existing, usable Graphify graph and change-analysis questions to CRG. Always verify leads against live code, LSP, or tests.

:::bento .dense
:::card Context, Onboarding & Docs (Graphify)
**Prompts:** *"Explain this codebase"*, *"Onboarding"*, *"Update docs"*.
**Flow:** `overviewCue` matches + `read` active + non-empty `graphify-out/graph.json` → consult Graphify if usable (CRG is **not** suggested). Use `crg_architecture` only when Graphify is unavailable or you need a distinct structural gap.
:::
:::card Review, Refactor & Blast Radius (CRG)
**Prompts:** *"Review the diff"*, *"Plan a refactor"*, *"Assess the blast radius of changing `lib/crg.mjs`"*.
**Flow:** `changeCue` or `graphIntentCue` matches → `crg_enable` → next turn `crg_impact`, `crg_callers`, `crg_tests` → inspect real files & run `node --test` (Graphify is **not** suggested).
:::
:::card Mixed Question (Both for Distinct Gaps)
**Prompt:** *"Explain the architecture and assess impact."*
**Flow:** Matches both `overviewCue` and `graphIntentCue` → suggests CRG for change analysis, Graphify for context, and *"Use both only for distinct gaps."* Confirm exact symbols with LSP.
:::
:::card Opt-Out & Literal Lookup (Skip Graphs)
**Prompts:** *"Architecture --no-graphify"*, *"Explain foo"*, *"Find every occurrence of `CRG_DATA_DIR`"*.
**Flow:** `--no-graphify` suppresses Graphify routing. Narrow literal/symbol prompts match neither cue and go straight to `grep` / targeted `read` without loading CRG tools.
:::
:::

:::tip Good Working Pattern
Treat both **Graphify** and **CRG** as **fast maps**, not ground truth. Start with the graph suited to your question (`Graphify` for context, `CRG` for changes), open only the narrow line ranges you need, and prove behavior by running real tests.
:::

## 06 · Tool Comparison | CRG vs Graphify vs LSP vs RTK vs Text Search {#sec-compare}

New users sometimes confuse CRG, Graphify, LSP, and RTK because all relate to agent efficiency. Each covers a distinct layer.

| Tool | What It Is | Sees Uncommitted Edits? | Best For | Primary Limitation |
| --- | --- | --- | --- | --- |
| **CRG** (`crg-lazy.ts`) | Pre-built local SQLite code graph | {warn:No} Commit snapshot only (`impact` can pass changed files) | Change analysis: impact, blast radius, callers/callees, refactors, reviews, test discovery | Stale after new commits; blind to dynamic dispatch & wire contracts |
| **Graphify** (`graphify-out/graph.json`) | Pre-built local JSON knowledge graph | {warn:No} Static snapshot only | Architecture, onboarding, broad repo explanations, and docs (read only if usable) | Routing checks file existence/size only (`statSync`), not schema or freshness |
| **LSP** (`pi-lsp-adapter`) | Live language server (`pyright`, `clangd`, `vtsls`, `bashls`) | {ok:Yes} Live workspace buffers | Exact definitions, references, hover types, diagnostics | Cold start; requires server setup (`compile_commands.json` for C++) |
| **RTK** (`rtk.ts`) | **Rust Token Killer** — shell output compressor | N/A (wraps shell stdout) | Shrinking noisy `bash` / `exec_command` / `shell_command` output (`/rtk status\|on\|off\|gain`) | **Not a code graph**; does not index symbols or rewrite native Windows `powershell` tool calls |
| **Text Search** (`grep`/`find`/`ls`) | Live filesystem search | {ok:Yes} Always live | Exact literals, regexes, filenames, error strings, macros | No AST/type semantics; noisy on common symbol names |

:::split
:::card Quick Rule of Thumb
- **Architecture, onboarding, broad explanation, or docs?** Consult existing `graphify-out/graph.json` when usable (add `--no-graphify` to suppress routing).
- **Impact, dependencies, refactor, or review?** Enable CRG (`crg_enable`), then verify.
- **Types, definitions, or diagnostics?** Enable LSP (`lsp_enable`).
- **Exact text or file path?** Use `grep` / `find`.
- **Noisy shell output?** RTK runs automatically in the background—no navigation tool call needed.
:::
:::card Why RTK Is Separate
RTK intercepts shell commands (`tool_call` hook in `resources/extensions/rtk.ts`) to strip verbose CLI formatting and report savings via `/rtk gain`. It has zero connection to `.code-review-graph/graph.db`, `graphify-out/graph.json`, `crg_enable`, or `/navigation`.
:::
:::

## 07 · Skills & Subagents | Optional Skill Hooks & Advisory Handoffs {#sec-skills-subagents}

Two manual skills and the subagent router integrate CRG **purely as an optional, gap-filling aid** without changing their existing verification contracts.

### Bundled Skills Using CRG

- **`call-graph` (`resources/skills/call-graph/SKILL.md`):** Preserves its full contract unchanged: Turn 1 is probe-only (`lsp_enable` if needed + `graphify_sync.py` unless `--no-graphify`), strict priority stays `LSP > Graphify > Search`, and output stays a 1-line report pointing to `tmp/callgraph/<slug>.md`. `workflow.ts` skips injecting navigation guidance when the prompt begins with `/skill:call-graph` or `<skill name="call-graph"`. On **Turn 2+ only**, after mandatory Graphify/LSP lookups, it may use `crg_callers` (upstream) or `crg_callees` (downstream) for a **missing cross-module hop**. It never repeats resolved lookups, never builds/refreshes the index, and never feeds CRG directly to `render_mermaid.py`—every included edge must be independently verified via LSP or source reads.
- **`blast-radius` (`resources/skills/blast-radius/SKILL.md`):** In Step 2, it may use `crg_impact({ files: [...] })`, `crg_callers`, or `crg_tests` for unresolved cross-module risk leads. If CRG is restricted, unavailable, stale, incomplete, or of uncertain freshness, it falls back to source search and tests. Graph results **never** replace Step 5 (proving the safety fact by running real code).

### Advisory Subagent Handoffs

`resources/extensions/subagent-routing.ts` injects cross-module handoff guidance into `sections.subagent_routing` **only when all three conditions hold**: the prompt contains a delegation cue (e.g., *"launch a reviewer"*), the prompt matches `graphIntentCue`, and a visible delegation route exists (`hc` inside Herdr Core with a shell tool, or `pi-subagents` via `subagent` / `subagents_enable`).

```hd-flow id="fig-handoff" dir="LR" label="Advisory cross-module subagent handoff from parent verified leads to child verification" caption="subagent-routing.ts passes already-verified leads so child agents avoid repeating discovery and only use CRG for gaps if their own tool allowlist permits it."
parent: Parent Agent | Verified file/symbol/test leads
router [key]: subagent-routing.ts | Advisory text only
child [hot]: Child Agent | Verify leads; optional CRG gap-fill
proof [store]: Source / LSP / Tests | Final verified evidence
parent -> router: Delegate + graph intent
router -> child: Inject handoff guidance
child -> proof: Verify before reporting
```

- **No launch delay or escalation:** The router never activates `crg_enable` and never tells the parent to run CRG before launching children.
- **Permission-respecting children:** Children are told to verify leads in current source/tests without repeating discovery, and to use CRG **only for gaps if their own tool set permits it** (otherwise fall back to search).
- **Default profiles stay clean:** Built-in agent overrides (`worker`, `scout`, `reviewer`) do not force CRG into custom restricted profiles.

## 08 · Limits, Freshness & Privacy | What CRG Guarantees — and Misses {#sec-limits}

After a successful query, `runCrgOperation()` calls `code-review-graph status --repo <cwd> --json` and maps the result to one of four commit-freshness labels shown in the output header.

| Header Label | Condition | Recommended Action |
| --- | --- | --- |
| {ok:current} | `built_at_commit === current_sha` | Commit matches—still check uncommitted edits in working tree |
| {warn:stale} | `built_at_commit !== current_sha` | Run `code-review-graph update` from the repo root; treat leads skeptically |
| {risk:incomplete} | `build_incomplete === true` | Run `code-review-graph build` to finish indexing |
| {neutral:unknown} | Missing fields or `status --json` failed | Query result is still returned; verify carefully against live source |

:::warn Commit-Only Freshness Blind Spot
`crgFreshness()` compares `built_at_commit` against `current_sha` only. **Uncommitted working-tree edits are never detected by the freshness header.** If you edit files without committing and rebuilding, `[crg … · commit-freshness: current]` can still omit newly added callers or show deleted ones.
:::

Note also that when a query returns an error payload (such as `status: "not_found"` or an `error` field—other than `ambiguous` with candidates), `crg-lazy.ts` returns `CRG <op> failed: ...` clipped to `maxChars` **without** making a second `status --json` call.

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
The `crg-lazy.ts` subprocess could not locate `code-review-graph`. Verify `code-review-graph --version` works, check that `uv`'s tool bin directory is on `PATH`, then restart Pi so it picks up the updated environment.
:::

:::fold `No existing CRG index at <cwd>/.code-review-graph/graph.db.`
Either you have not built an index yet, Pi was launched from a subdirectory rather than the repository root, or you built the index into an external `CRG_DATA_DIR` (which `crg-lazy.ts` intentionally strips). Run `code-review-graph build` at the repo root and restart Pi there.
:::

:::fold `doctor` prints `[WARN] Optional code-review-graph X.Y.Z (kit tested with 2.4.0.1)`
This is a non-failing warning. Re-run `node kit.mjs install-crg` to install the tested version, or keep the newer version if you understand any CLI output changes.
:::

:::fold `crg_enable` succeeded, but the 6 tools are not available yet
Lazy-loaded tools become active on the **next model request**, not within the same turn that called `crg_enable`. If a repeat call returns `CRG already enabled.`, the tools are ready to invoke on the next request.
:::

:::fold `CRG tools are unavailable or restricted.`
The current agent profile or tool allowlist excludes all six `crg_*` tools, so `lazyTools()` removed `crg_enable` to avoid privilege escalation. Switch to a profile with CRG tools enabled or fall back to LSP and `grep`.
:::

:::fold `CRG <op> failed: ...` (timeout, non-JSON output, or buffer limit)
Verify the command manually from the repo root (e.g., `code-review-graph status --repo . --json`). Each tool call is capped at `15 s` timeout and `2 MB` stdout. On huge repos or broken indexes, rebuild with `code-review-graph build` (or `--skip-flows` for faster signatures + FTS) and lower `limit` / `maxChars`.
:::

:::fold Validation errors (`must not start with "-"`, `single line`, `1-300 characters`, `50 or fewer`)
`validateCrgText()` rejects empty, oversized (`>300` chars), multi-line, NUL-containing, or option-like (`-...`) values so inputs cannot be parsed as CLI flags. `crg_impact` caps `files` at `50` entries. Pass plain symbol names or repo-relative paths.
:::

:::fold `commit-freshness: stale`, `incomplete`, or `unknown`
Run `code-review-graph update` for `stale`, or `code-review-graph build` for `incomplete`. For `unknown`, check `code-review-graph status --repo . --json`—either the CLI omitted `built_at_commit`/`current_sha` or the status probe threw (the query result itself still succeeds).
:::

## Sources

- `lib/crg.mjs` — Pinned version (`2.4.0.1`), `installCrg()` (`uv tool install`), and `checkCrg()`.
- `kit.mjs` & `doctor.mjs` — `install-crg` CLI dispatch (no flags) and optional `doctor` probe.
- `resources/extensions/crg-lazy.ts` — Lazy registration, `execFile` runner, `CRG_DATA_DIR` stripping, `15 s` / `2 MB` caps, `windowsHide: true`, and six tool definitions.
- `resources/extensions/lib/crg.ts` — Argument builders, `--repo` pinning, `validateCrgText()`, `crgFreshness()`, `formatCrgResult()`, and `runCrgOperation()`.
- `resources/extensions/lib/lazy-tools.ts` — Shared allowlist-safe lazy activation helper (`deferred` / `enabled` / `session_start` reset).
- `resources/extensions/lib/graph-intent.ts` — `graphIntentCue`, `overviewCue`, `changeCue`, and `graphRoute()` routing between CRG and Graphify.
- `resources/extensions/workflow.ts` — `/navigation` modes, CRG availability states, non-empty `graphify-out/graph.json` `statSync` gate (requires `read`), `/skill:call-graph` bypass, stats accounting, `8,000`-char large-read threshold, and `[kit-navigation:*]` worker overrides.
- `resources/extensions/subagent-routing.ts` — Advisory cross-module handoff guidance for Herdr Core (`hc`) and `pi-subagents`.
- `resources/extensions/rtk.ts` — RTK (`Rust Token Killer`) shell-command rewriting scope and `/rtk` subcommands.
- `resources/skills/call-graph/SKILL.md` & `resources/skills/blast-radius/SKILL.md` — Optional Turn 2+ / Step 2 CRG integration rules and preserved `/skill:call-graph` contract.
- `README.md` & `docs/workflow.md` — Official Agent Kit documentation for CRG, Graphify routing, LSP, navigation, and lazy tools.
- `test/crg.test.mjs`, `test/crg-install.test.mjs`, `test/workflow.test.mjs`, `test/subagent-routing.test.mjs` — Automated contract tests verifying guardrails, budgets, freshness, lazy loading, Graphify vs CRG routing, `/skill:call-graph` bypass, and advisory routing.
