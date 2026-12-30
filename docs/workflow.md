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

- **Checklist (`/checklist`):** `/checklist` shows the branch's tasks; `/checklist clear` removes
  them. When `kit_tasks` is active, the agent can maintain up to ten steps. Open steps are
  supplied after compaction.
- **Taskbox (`/taskbox`):** `/taskbox` toggles the task panel. `/taskbox on` and `/taskbox off`
  persist across reloads without clearing tasks. Open tasks appear beside the Thinkbox at 80
  columns or wider, and above it in narrower terminals.
- **Navigation guidance (`/navigation`):** `/navigation` shows mode and LSP availability. Type
  `/navigation ` for inline suggestions: `auto` (default) guides by task, `text` prefers search,
  `semantic` prefers available LSP, `off` disables guidance but keeps statistics. Modes are
  session-local and advisory. Hints flag repeated lookups within a request, large unbounded reads,
  and LSP failures; they never block or truncate results.
- **Navigation stats (`/navigation stats`):** Counts `grep`/`find`/`ls`, reads with and without a
  line limit, and LSP. Reads over 8,000 characters count as large even with a limit. Estimated
  result tokens use text characters divided by four, excluding shell searches, images, and provider
  overhead. Provider usage separately covers all completed assistant messages on the current
  branch, including cache tokens. `/navigation reset` clears navigation counters only.
- **Worker benchmarks:** Put `[kit-navigation:off]`, `[kit-navigation:auto]`,
  `[kit-navigation:text]`, or `[kit-navigation:semantic]` on its own line in the initial worker
  task. Verify the mode with `kit_worker_status`. This selects guidance before the first model turn
  without changing the parent or siblings. Use final run metadata for totals including the worker's
  final answer.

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
  navigation, thinking, and tools without nested Pi commands.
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

## AgentMemory (parent-only opt-in)

AgentMemory is pinned as `npm:@agentmemory/pi@0.9.40` with `{ "autoload": false }` in
`settings.json` so neither its extension nor its 18 bundled skills load by default.
`resources/extensions/parent-agentmemory.ts` loads the plugin only in opted-in parent
sessions and returns immediately in child (`KIT_HC_CHILD=1`, `PI_SUBAGENT_CHILD=1`,
`PI_SUBAGENTS_HERDR_BRIDGE=1`) or ephemeral (`--no-session`) processes.

- **Default off:** No `git rev-parse`, spool timer, or statusline entry runs until enabled.
- **Enable/disable:** Run `/memory on` or `/memory off` (writes `~/.pi/agent/kit-memory.json`,
  then run `/reload` or restart Pi), or set `KIT_AGENTMEMORY=1` / `KIT_AGENTMEMORY=0` in the
  environment to override the saved preference.
- **Conservative capture:** `parent-agentmemory.ts` normalizes `AGENTMEMORY_TOOL_OBSERVE`
  to `0` unless explicitly set to `1`, so raw `tool_result` outputs are not captured
  automatically. Opting in still automatically sends/spools user prompts and assistant
  replies to the configured AgentMemory endpoint even with `AGENTMEMORY_TOOL_OBSERVE=0`.
  Set `AGENTMEMORY_TOOL_OBSERVE=1` explicitly if you want automatic tool-output capture.
- **System prompt composition:** The wrapper runs after `manual-skills.ts`, skips non-user
  `before_agent_start` triggers, gates `agent_end`/`tool_result`/`tool_call`/`context` to
  user turns (preventing stale-prompt capture and synthetic `/enrich` file-path recall on
  custom turns), and writes AgentMemory's guidance into
  `systemPromptOptions.sections.agentmemory` so it composes cleanly with
  `manual-skills.ts`, `subagent-routing.ts`, and `workflow.ts` without setting
  `forceSystemPrompt`.
- **Herdr child handoff policy:** Children exclude `memory_*` tools and never capture or
  spool memory. When `memory_search` is active in the parent, `subagent-routing.ts` reminds
  the parent to pass curated recalled facts/constraints in child task prompts and save
  verified durable findings deliberately with `memory_save`.

### Local keyless setup and verification

`@agentmemory/pi` is a client only. Do **not** run `agentmemory connect pi` alongside
agent-kit (it adds an unfiltered `~/.pi/agent/agentmemory` entry to `settings.json`, which
`node kit.mjs doctor` warns about).

1. Start the local keyless server (`@agentmemory/agentmemory`), listening on
   `http://localhost:3111` by default (or point `AGENTMEMORY_URL` to your HTTPS endpoint).
2. Verify the server responds: `curl -fsS http://localhost:3111/health`
3. Start Pi as a parent with `KIT_AGENTMEMORY=1 pi` (or run `/memory on` and `/reload`).
4. Verify in Pi with `/memory status` (expect `enabled`, `loaded: yes`,
   `Tool capture (AGENTMEMORY_TOOL_OBSERVE): 0`) and run the `memory_health` tool.
5. Run `node kit.mjs doctor` to confirm there is no duplicate `~/.pi/agent/agentmemory`
   package entry and check the `INFO` line for AgentMemory opt-in state.
