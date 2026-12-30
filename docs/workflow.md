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
Only `scout` receives Graphify tools and its automatic skill. Only `reviewer` receives
CRG callers, callees, impact and tests. LSP is restricted to `lsp_diagnostics`, `lsp_hover`, `lsp_definition`,
`lsp_references`, and `lsp_more` pagination (`scout` omits `lsp_diagnostics`; document/workspace
symbol tools are excluded). Partial
permissions and explicit exclusions are respected. After adding a profile, run
`node kit.mjs install --offline` and restart Pi. Inherited, project-only, and Markdown-only
configurations are not rewritten.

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

## Automatic code navigation

- **Scout discovery:** For qualifying repository-wide or conceptual discovery requests,
  Scout automatically checks Graphify freshness and supplies a compact overview, plus a
  targeted search when it identifies a concept and `graphify_search` is available. Exact
  literals and paths, explicit skills, and `--no-graphify` skip this automatic discovery.
  Reuse the results as leads and verify them against docs and source.
- **Worker verification:** The kit syncs LSP before queries. Before a Worker edit tool
  changes an existing source target, it checks LSP readiness for that file. After edits,
  it batches LSP diagnostics for changed files, including source changes detected after
  shell commands, and reports results. If readiness or diagnostics cannot be verified,
  the same recovery rules apply; an edit is not evidence that diagnostics passed.
- **Graph freshness:** Graphify and CRG are checked before queries. After edits, the kit
  batches refreshes of existing indexes. Applicable repository recovery docs take
  precedence over built-in updates; without them, the kit can incrementally update an
  existing index. It never auto-builds a missing index. Read-only requests and no-update
  options prevent refresh; `--no-graphify` and `--no-crg` opt out of their providers.

### Recovery and user decisions

When a required provider fails or its result cannot be verified, pause affected work.
Edits are blocked while a recovery issue is open. First read the applicable repository
instructions (such as `AGENTS.md`, `README.md`, or setup docs). Shell commands are blocked
except for a single, literal documented maintenance command after reading those instructions
(at the trusted workspace root, once per provider, when not read-only or opted out), then
retry verification. Repository text is not authorization: honor read-only requests and
opt-outs, and get approval before installs, privileged operations, destructive rebuilds, or
out-of-project changes.

If recovery fails, is unavailable, or needs approval, report the error and what was tried.
Inside Herdr Core with an interactive UI (`KIT_HC_CHILD=1`), the child asks the user directly;
otherwise, a child escalates with `contact_supervisor` (`need_decision`, prefix
`[navigation:<provider>]`), and the parent asks the user and relays the exact decision via
`subagent_reply` rather than deciding for them. Without a decision channel, the child reports
the blocker and stops.

Enter one of these as a standalone message, replacing `<provider>` with `lsp`, `crg`, or
`graphify`:

| User message | Effect |
| --- | --- |
| `navigation <provider> retry` | Retry verification after setup or repair (allows another recovery attempt if needed). |
| `navigation <provider> continue` | Allow fallback for this task with this provider explicitly unverified. |
| `navigation <provider> cancel` | Stop the task and report what remains unverified. |

Neither child nor parent may silently switch providers or use search in place of failed
verification. This does not prevent ordinary exact-text search or source checks that
verify successful graph leads.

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
  `oracle` gets the four LSP navigation tools, `lsp_more`, and Graphify (without the `graphify` skill); as a `defaultContext: fork` agent, `pi-subagents` also declares its
  parent's tool schemas to reuse prompt cache, so those inherited schemas are not necessarily
  callable.
- `scout`, `worker`, and `delegate` drop `grep`, `find`, and `ls` and use PowerShell on Windows or
  `bash` elsewhere for shell search fallbacks.
- `reviewer` is read-only (no shell or editing tools) and keeps `read`, `grep`, `find`, `ls`,
  `watchdog_diff`, the four LSP navigation tools, `lsp_more`, and CRG.
- `worker` also gets Codex `apply_patch` when installed and `kit_worker_status` to inspect
  thinking and tools without nested Pi commands.
- `researcher` and `evidence-auditor` load `pi-web-access` eagerly for foreground runs and get no
  Graphify skill (`skills: []`).
- Existing model and thinking overrides are preserved. Restart Pi after installing.

Install also repairs missing provider paths for older kit-managed profiles without explicit
extension lists, exclusions, shared child extensions, or a local Markdown profile. Doctor checks
configured and installed pins separately and warns about missing foreground providers. Review
warnings manually for custom profiles.

### External CLI agent profiles

`resources/agents/` installs user-level `pi-subagents` profiles into `~/.pi/agent/agents/`:

- `antigravity-agent` — read-only `agy --mode plan --model gemini-4-neon-high` analysis.
- `antigravity-agent-writer` — `agy --mode accept-edits --model gemini-4-hydrogen-high` file edits.

Both require an installed, authenticated `agy` CLI and run asynchronously via `external-cli`.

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
