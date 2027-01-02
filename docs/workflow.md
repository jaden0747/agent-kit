# Coding Workflow (Pi 1.10)

Language servers, workflow commands, native/external subagents, and static tool profiles
included in Agent Kit.

## Language servers (LSP)

Online install and update provision language servers under `~/.pi/agent/lsp/` using the pinned
adapter (`pi-lsp-adapter`). Run `node kit.mjs install --no-pi-update` to add missing servers
without updating Pi. `--offline` skips server downloads. Restart Pi and use `/lsp` to check
registrations.

| Language | Server | Manual install or retry |
| --- | --- | --- |
| Python | Pyright | `/lsp install pyright` |
| C/C++ | clangd from PATH, otherwise managed release (requires `unzip`) | `/lsp install clangd` |
| TypeScript/JavaScript | VTSLS + TypeScript on new installs | `/lsp install vtsls` |
| Bash and `.sh` scripts | Bash Language Server | `/lsp install bashls` |

Existing registered servers and custom commands are retained, including earlier
`typescript-language-server` setups. Custom server definitions may need manual registration.
Automatic installation uses npm-installed Pi's dependencies; for standalone Pi use the commands
above. For accurate C++ navigation, generate `compile_commands.json` in your project. Bash support
does not include PowerShell.

`pi-lsp-adapter` provides on-demand diagnostics, hover, definitions, references, and paginated
document/workspace symbols. The adapter truncates long definition and reference results; `lsp_more`
fetches the next page. Positions are 1-based. Setup merges file mappings and
server defaults into `~/.pi/agent/lsp.json`. Back up and move legacy array-based configs before
installing.

### Static LSP and CRG for subagents

Install and update configure user `subagents.agentOverrides` profiles with static tool sets.
`scout`, `oracle` and `maintainer` receive Graphify tools. `reviewer` and `maintainer` receive
CRG callers, callees, impact and tests. LSP is restricted to `lsp_diagnostics`, `lsp_hover`, `lsp_definition`,
`lsp_references`, and `lsp_more` pagination (`scout` omits `lsp_diagnostics`; document/workspace
symbol tools are excluded). Partial
permissions and explicit exclusions are respected. After adding a profile, run
`node kit.mjs install --offline` and restart Pi. Inherited, project-only, and Markdown-only
configurations are not rewritten.

### Project maintainer

Ask “Use maintainer to set up and verify Graphify, LSP and CRG for this project”
or scope the task to one provider. This is an on-demand Pi subagent, not a background
service. It checks tooling and project-level LSP prerequisites (reading project docs and
manifests for build metadata, compilation databases, generated files or language
environments), uses built-in index repair and reports verification evidence per provider.
Software installs, project configure/codegen/build or dependency-install commands, shared
configuration changes and destructive repairs need explicit approval. Request a read-only
audit to skip writes.

## Workflow commands and tools

- **Project memory (`/project-memory`):** `/project-memory add <note>` or `remember: <note>` saves
  a note. `/project-memory` lists notes; `/project-memory clear` clears them. Up to 30 notes per
  working directory live in `~/.pi/agent/memory`, outside kit capture. Up to 1,200 characters
  ranked by prompt word overlap are sent to the model. Don't store secrets.
- **Checklist (`/checklist`):** `/checklist` shows the branch's tasks; `/checklist clear` removes
  them. When `kit_tasks` is active, the agent can maintain up to ten steps. Open steps are
  supplied after compaction.
- **Taskbox (`/taskbox`):** `/taskbox` toggles the task panel. `/taskbox on` and `/taskbox off`
  persist across reloads without clearing tasks. Open tasks appear beside the Thinkbox at 80
  columns or wider, and above it in narrower terminals.
- **Diff viewer (`/diff`):** `/diff [session|head|branch|status|clear]` opens an interactive
  repository diff overlay (with session vs pre-session splitting, folded test/generated noise,
  per-turn edit history via `t`, and hunk detail scrolling). Press `a` on any file to arm its
  hunks so they attach once to your next prompt (`/diff clear` disarms).

## Automatic code navigation

- **Scout discovery:** Scout checks Graphify freshness and supplies a compact overview
  by default, without requiring discovery keywords. It also runs a
  targeted search when it identifies a concept and `graphify_search` is available. Exact
  literals and paths, explicit skills, and `--no-graphify` skip this automatic discovery.
  Oracle also gets an overview for structural questions such as architecture and dependencies.
  Reuse the results as leads and verify them against docs and source.
- **Tool priority:** Use LSP first for types, definitions and references, and CRG first for
  impact, callers, callees and test coverage when available. Targeted reads can locate a
  symbol first. Use text search for literals, paths, verification and gaps in results.
- **Worker verification:** The kit syncs LSP before queries. Before a Worker edit tool
  changes an existing source target, it checks LSP readiness for that file. After edits,
  it batches LSP diagnostics for changed files, including source changes detected after
  shell commands. LSP sync and diagnostics failures are warnings, not blockers for edits
  or shell commands; an edit is not evidence that diagnostics passed.

### Automatic graph repair

Graphify and code-review-graph (CRG) repair indexes on demand when a graph tool or
preflight needs one, never on edits or unrelated turns.

| Index or environment | Automatic action |
| --- | --- |
| Missing | Create it with a full build. |
| Stale | Update incrementally; if that fails, try one full rebuild. |
| Corrupt or unreadable | Run a full rebuild. |
| Environment or install error (e.g. CLI missing from `PATH` or unsafe symlink) | Skip repair and fall back immediately. |

A centralized single-flight lock coalesces parallel callers into one repair cycle per
repository and provider, with a **60-second** cap for the cycle. Read-only subagents do
not write the index themselves. Read-only requests and `--no-graphify-update` /
`--no-crg-update` disable repair; `--no-graphify` / `--no-crg` skip the provider entirely.

When a subagent triggers repair, it waits for the background job and retries its graph
request automatically on success. The main TUI stays available and shows a subtle
graph-node pulse (e.g. `◇──◈──◆  Updating graphify… (4s)`), which clears quietly on success.
If the main session triggers repair directly, it starts the background job and uses
standard tools such as `rg` or LSP for that turn. Later calls use the fresh graph once ready.

### Recovery and user decisions

If repair fails, times out, or is disabled by a read-only request, subagents receive a
warning and continue with permitted source or LSP tools. They should report any gaps in
verification. Missing symbols and invalid query arguments can be retried immediately;
neither puts the provider on cooldown. A failed background repair in the main session
shows a non-blocking warning.

Reply naturally in the main session: “continue without graphify” or “proceed without the
graph” bypasses the affected graph provider for this repository and session; “retry
graphify” clears its overrides so repair can be tried again on demand. Without a bypass,
build, update, and timeout failures fail fast for **5 minutes**; environment and install
errors fail fast for the **rest of the session**. An explicit retry clears the cooldown
immediately.

Use `graphify` or `crg` as the provider in `/nav`:

| Command | Effect |
| --- | --- |
| `/nav status` | Show bypasses and cooldowns for this repository and session. |
| `/nav bypass <provider>` | Skip that provider for this repository and session. |
| `/nav retry [provider]` | Clear the session bypass and cooldown, then immediately launch a non-blocking background repair for the given provider (or every currently overridden or cooled-down graph provider when omitted). Notifies only on failure. |
| `/nav clear [provider]` | Clear bypasses and cooldowns. |

The local JSONL audit records query attempts and results separately from index refreshes,
and records recovery, decisions, and LSP verification events.
Run `node scripts/navigation-audit.mjs [workspace]` from the kit to see tool availability,
successful calls by provider, failures and queries following an edit in each main or child
session. `edits` counts invalidations (including shell changes), not files. `postEdit` counts
successful results after the first invalidation, not proof that a particular edit was verified.

## Native and external subagents

Install seeds user-level tool overrides for `worker`, `scout`, and `reviewer` when no custom tool
or extension selection exists:

- Code children use static profiles. `worker` and
  `delegate` get `lsp_diagnostics`/`lsp_hover`/`lsp_definition`/`lsp_references`/`lsp_more` and
  **no CRG**. `scout` gets `lsp_hover`/`lsp_definition`/`lsp_references`/`lsp_more` and Graphify.
  `oracle` gets the four LSP navigation tools, `lsp_more`, and Graphify; as a `defaultContext: fork` agent, `pi-subagents` also declares its
  parent's tool schemas to reuse prompt cache, so those inherited schemas are not necessarily
  callable.
- `scout`, `worker`, and `delegate` drop `grep`, `find`, and `ls` and use PowerShell on Windows or
  `bash` elsewhere for shell search fallbacks.
- `reviewer` is read-only (no shell or editing tools) and keeps `read`, `grep`, `find`, `ls`,
  `watchdog_diff`, the four LSP navigation tools, `lsp_more`, and CRG.
- `worker` also gets Codex `apply_patch` when installed and `kit_worker_status` to inspect
  thinking and tools without nested Pi commands.
- `researcher` and `evidence-auditor` load `pi-web-access` eagerly for foreground runs. All active
  built-in subagent profiles default to `skills: []` so skills load explicitly via `/skill:<name>`.
- Built-in external CLI subagents (`claude-code`, `claude-code-writer`, `codex-exec`,
  `codex-exec-writer`, `cursor-agent`, `cursor-agent-writer`) are disabled by default via
  `subagents.agentOverrides.<name>.disabled: true` (set `disabled: false` to opt back in).
- Existing model and thinking overrides are preserved. Restart Pi after installing.

Install also repairs missing provider paths for older kit-managed profiles without explicit
extension lists, exclusions, shared child extensions, or a local Markdown profile. Doctor checks
configured and installed pins separately and warns about missing foreground providers. Review
warnings manually for custom profiles.

### Bundled custom agents

`resources/agents/` installs user-level native Pi `pi-subagents` profiles into `~/.pi/agent/agents/`:

- `maintainer` — sets up, diagnoses, refreshes, and verifies Graphify, CRG, and LSP tooling.
- `reporter` — low-cost offline HTML knowledge-doc writer and updater (`.doc.md` / `.src.html` → `.html`).

## Subagent model and effort dashboard

Run `/profile` to edit the current settings or `/profile status` to view them.
Use ↑/↓ to select a role and ←/→ to adjust its effort. Press **m** to pick
a model. Type a provider or model name to filter, then press Enter to stage
the selection or Esc to go back.

Choose **Inherit** independently for model and effort. Model follows the live
parent. Effort clears the role override and uses Pi's default, which can differ
from a temporary parent setting. The standalone Herdr Core daemon has no live parent session;
use an explicit model there or launch with `--model`.

On the dashboard, Enter saves changes **globally** for future launches.
Esc discards the draft. The dashboard uses current role overrides in
`~/.pi/agent/settings.json`, not numbered presets. Tools, permissions,
placement and the parent session are unchanged.

## Static tool profiles

Static role profiles keep tool schemas stable across a session:

- **Main session:** Registers `pi-lsp-adapter`, `pi-subagents`, and OpenUI plugins from session
  start. `render_widget` is active immediately; its first `reference: true` call fetches
  documentation, not a tool schema. Children exclude both `render_widget` and `openui_draw`.
  At startup and again before the first user request, `workflow.ts` removes LSP and graph
  tools from the active parent set, along with the parent
  supervisor stub and administrative tools (schedules, missions, lanes, watchdog, agent
  editing/refinement, worktrees, inspector, projects, spawn budgets and pane dismissal).
  Remaining tools keep Pi order; there is no prompt-based activation or lazy loading.
  Child supervisor contact and parent lifecycle controls remain available.
  Web search and CRG are not loaded. Try `/openui-gallery` without a model
  request.
- **Code children:** Delegate discovery to `scout`, implementation to `worker` and impact
  analysis to `reviewer`. LSP is limited to `lsp_diagnostics`/`lsp_hover`/`lsp_definition`/`lsp_references`
  plus `lsp_more` for result pages (`scout` omits `lsp_diagnostics`). `reviewer` stays read-only
  with `grep`/`find`/`ls`; `scout`, `worker`, and `delegate` rely on shell search fallbacks. By
  default `oracle` forks the parent conversation; inherited tool schemas support cache reuse
  but are not necessarily callable. Use fresh context for a self-contained consultation.
- **Research children (`researcher`, `evidence-auditor`):** Load `pi-web-access` eagerly from
  session start with no Graphify skill (`skills: []`). These run outside
  placed Herdr tabs because placed tabs require globally loaded plugins. Explicit `auto` or
  deferred web settings can still defer web tools; use direct exposure and `toolActivation:
  "eager"` for a static profile.
- **Static routing:** Replaces conditional prompt-based routing. Delegation still distinguishes
  Herdr Core (`hc`) when inside an `hc` terminal with a shell tool from `pi-subagents` elsewhere.
- **Subagents (`pi-subagents` 0.91+):** Pi's built-in tool search finds natively deferred tools,
  not inactive direct declarations. Install and update strip legacy `toolActivation` from
  `~/.pi/agent/extensions/subagent/config.json`.

### Measure first-request context

From the checkout run `node scripts/initial-usage.mjs /path/to/main-session.jsonl` (omit the
path inside a Pi shell that exports `PI_SESSION_FILE`). The report scans the first response of
the main session and each retained child `run-*/session.jsonl`. It prints counts, not prompts.
`inputTokens` includes input, cache reads and writes, including the initial user task. A missing
usage report is not a zero. `systemChars` and `schemaChars` measure recorded text and tool JSON,
not the final provider request: prompt overrides are not written back to the transcript.
Pi may still receive the LSP adapter's stock guidance when the adapter's hook runs after
the kit's prompt trim. Compare similar tasks on the same model.
