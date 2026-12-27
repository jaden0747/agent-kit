# Coding Workflow (Pi 1.10)

Language servers, workflow commands, native/external subagents, and lazy tool activation included
in Agent Kit.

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
document/workspace symbols (`lsp_more`). Positions are 1-based. Setup merges file mappings and
server defaults into `~/.pi/agent/lsp.json`. Back up and move legacy array-based configs before
installing.

### Lazy LSP for subagents

Install and update check every user `subagents.agentOverrides` profile, regardless of name.
Profiles explicitly listing the kit adapter path in `extensions` or `subagentOnlyExtensions` and
all seven LSP tools get `lsp_enable`. Partial permissions and explicit LSP exclusions are
respected. After adding a profile, run `node kit.mjs install --offline` and restart Pi. Inherited,
project-only, and Markdown-only configurations are not rewritten.

## Workflow commands and tools

- **Project memory (`/project-memory`):** `/project-memory add <note>` or `remember: <note>` saves
  a note. `/project-memory` lists notes; `/project-memory clear` clears them. Up to 30 notes per
  working directory live in `~/.pi/agent/memory`, outside kit capture. Up to 1,200 characters
  ranked by prompt word overlap are sent to the model. Don't store secrets.
- **Checklist (`/checklist`):** `/checklist` shows the branch's tasks; `/checklist clear` removes
  them. The agent can maintain up to ten steps with `kit_tasks`. Open steps are supplied after
  compaction.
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

- All three get LSP.
- `worker` and `scout` use PowerShell on Windows or `bash` elsewhere.
- `reviewer` gets no shell or editing tools.
- `worker` also gets `kit_tasks`, Codex `apply_patch` when installed, and `kit_worker_status` to
  inspect navigation, thinking, and tools without nested Pi commands.
- `researcher` and `evidence-auditor` explicitly load the web provider for foreground runs.
- Existing model and thinking overrides are preserved. Restart Pi after installing.

Install also repairs missing provider paths for older profiles matching the full kit tool list
including `lsp_enable`, without explicit extension lists, exclusions, shared child extensions, or a
local Markdown profile. Doctor checks configured and installed pins separately and warns about
missing foreground providers. Review warnings manually for custom profiles.

### External CLI agent profiles

`resources/agents/` installs user-level `pi-subagents` profiles into `~/.pi/agent/agents/`:

- `antigravity-agent` — read-only `agy --mode plan --model gemini-4-neon-high` analysis.
- `antigravity-agent-writer` — `agy --mode accept-edits --model gemini-4-hydrogen-high` file edits.

Both require an installed, authenticated `agy` CLI and run asynchronously via `external-cli`.

## Lazy tool activation

- **OpenUI (`pi-openui`):** Starts with just `openui_enable`. Asking for an interactive chart,
  diagram, dashboard, or choice lets Pi activate `render_widget` and its prompt rules for the
  session. Try `/openui-gallery` without a model request. This defers model context, not extension
  startup.
- **Web search (`pi-web-access`):** Install and update default `toolActivation` to `"dynamic"` in
  `~/.pi/agent/web-search.json`, preserving explicit choices, so only `web_enable` loads initially
  even on models that normally load the full web tool set (set `"toolActivation": "auto"` to
  restore model-dependent behavior).
- **Subagents (`pi-subagents` 0.91+):** Infrequent tools use Pi's built-in tool search natively and
  `toolActivation` was removed; install and update automatically strip any legacy `toolActivation`
  key from `~/.pi/agent/extensions/subagent/config.json`.
- **Lazy subagent stub (`resources/extensions/subagents-lazy.ts`):** Replaces the nine core
  `pi-subagents` 0.91 tools with `subagents_enable` until first use. The tools become available on
  the next model request. Partial tool sets (including wait-only children), `contact_supervisor`,
  and native tool search are left alone.
