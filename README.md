# Agent Kit

My personal Pi setup for macOS, Linux (including WSL), and native Windows PowerShell (experimental). Includes the animated prompt and two-row footer, Orca integrations, VS Code Dark Modern theme, shared skills, portable preferences and pinned npm plugins. See `kit.json` for exact versions.

## New machine

Requires Git. If `npm` is already installed on PATH, setup uses the existing Node.js 22.19+ and npm (writable global prefix, no sudo). If `npm` is not installed, `setup.sh` (or `node kit.mjs install`) downloads `nvm` (verified by pinned SHA-256 checksum) and installs Node.js LTS (with `npm`), then installs Pi if absent or updates it via `pi update --self` if an update is available, and finishes with `kit.mjs doctor` (pass `--no-doctor` to skip). Close Pi before installing.

```sh
git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit" && "$HOME/agent-kit/setup.sh"
```

Start `pi`, then `/login` for your provider. Use `pi list` to inspect packages. Some skills are explicitly manual: use `/skill:tdd`, for example. Orca features require the Orca app/CLI and its own permissions; install those separately. Terminal fonts are not installed.

### Native Windows PowerShell

Use Windows Terminal and Git for Windows. Native Windows and WSL normally have different Pi homes and credentials. If `npm` is not installed, `setup.ps1` installs NVM for Windows (`winget`) and Node.js LTS (with `npm`) before running `kit.mjs install` and `kit.mjs doctor` (pass `-NoDoctor` to skip). Run these commands in the Windows shell, not in WSL:

```powershell
git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit"
& "$HOME/agent-kit/setup.ps1"
```

If the footer says `No model`, run `/login` in Pi and select a provider, then `/model` if needed. Before a model is selected the kit leaves Pi's native editor in place. A normal prompt needs a configured model. If Enter is not working in Pi, exit and sign in from PowerShell instead (example for OpenAI Codex):

```powershell
pi.cmd auth login openai-codex
pi.cmd
```

For a native `pi.exe` install use `pi.exe` instead. To test input independently of extensions and startup downloads, run `pi.cmd --offline --no-extensions --no-session` and try `/login` once startup finishes. If it still fails, retry with `--tui-mode regular`. If only the regular mode works, check your terminal host. A temporary `0.0%/0 (auto) unknown` before the kit loads is Pi's own startup footer.

To update from PowerShell, run `node "$HOME/agent-kit/update.mjs"`.

## Check an installation

```sh
node "$HOME/agent-kit/kit.mjs" doctor
node "$HOME/agent-kit/kit.mjs" doctor --keys
```

Works in PowerShell too. Doctor checks Node, npm, Git, Pi, the terminal, settings, installed extension/theme/agent files and pinned plugin versions. It runs `pi auth check --no-refresh` for the default provider only; it does not print credentials, log in, or send model prompts. Readiness is not proof of model access. File checks do not execute the installed extensions to test startup. Failures return exit code 1; warnings alone do not. Doctor does not install or repair files.

`--keys` additionally asks you to press Enter once within 15 seconds. It tests what Node receives outside Pi, not Pi's own shortcuts. If the key is correct but Pi doesn't submit, compare `pi --offline --no-extensions --no-session` and check `/hotkeys` in Pi.

## Coding workflow (Pi 1.10)

Online install and update provision language servers under `~/.pi/agent/lsp/` using the pinned adapter. Run `node kit.mjs install --no-pi-update` to add missing servers without updating Pi. `--offline` skips server downloads. Restart Pi and use `/lsp` to check registrations.

Lazy LSP: install/update checks every user `subagents.agentOverrides` profile, regardless of name. Profiles explicitly listing the kit adapter path in `extensions` or `subagentOnlyExtensions` and all seven LSP tools get `lsp_enable`. Partial permissions and explicit LSP exclusions are respected. After adding a profile, run `node kit.mjs install --offline` and restart Pi. Inherited, project-only and Markdown-only configurations are not rewritten.

| Language | Server | Manual install or retry |
| --- | --- | --- |
| Python | Pyright | `/lsp install pyright` |
| C/C++ | clangd from PATH, otherwise managed release (requires `unzip`) | `/lsp install clangd` |
| TypeScript/JavaScript | VTSLS + TypeScript on new installs | `/lsp install vtsls` |
| Bash and `.sh` scripts | Bash Language Server | `/lsp install bashls` |

Existing registered servers and custom commands are retained, including earlier `typescript-language-server` setups. Custom server definitions may need manual registration. Automatic installation uses npm-installed Pi's dependencies; for standalone Pi use the commands above. For accurate C++ navigation, generate `compile_commands.json` in your project. Bash support does not include PowerShell.

- `/project-memory add <note>` or `remember: <note>` saves a note. `/project-memory` lists notes; `/project-memory clear` clears them. Up to 30 notes per working directory live in `~/.pi/agent/memory`, outside kit capture. Up to 1,200 characters ranked by prompt word overlap are sent to the model. Don't store secrets.
- `/checklist` shows the branch's tasks; `/checklist clear` removes them. The agent can maintain up to ten steps with `kit_tasks`. Open steps are supplied after compaction.
- `/taskbox` toggles the task panel. `/taskbox on` and `/taskbox off` persist across reloads without clearing tasks. Open tasks appear beside the Thinkbox at 80 columns or wider, and above it in narrower terminals.
- `/navigation` shows mode and LSP availability. Type `/navigation ` for inline suggestions: `auto` (default) guides by task, `text` prefers search, `semantic` prefers available LSP, `off` disables guidance but keeps statistics. Modes are session-local and advisory. Hints flag repeated lookups within a request, large unbounded reads and LSP failures; they never block or truncate results.
- `/navigation stats` counts grep/find/ls, reads with and without a line limit, and LSP. Reads over 8,000 characters count as large even with a limit. Estimated result tokens use text characters divided by four, excluding shell searches, images and provider overhead. Provider usage separately covers all completed assistant messages on the current branch, including cache tokens. `/navigation reset` clears navigation counters only.
- For worker benchmarks, put `[kit-navigation:off]`, `[kit-navigation:auto]`, `[kit-navigation:text]` or `[kit-navigation:semantic]` on its own line in the initial worker task. Verify the mode with `kit_worker_status`. This selects guidance before the first model turn without changing the parent or siblings. Use final run metadata for totals including the worker's final answer.
- `pi-lsp-adapter` provides on-demand diagnostics, hover, definitions, references and paginated document/workspace symbols (`lsp_more`). Positions are 1-based. Setup merges file mappings and server defaults into `~/.pi/agent/lsp.json`. Back up and move legacy array-based configs before installing.

### Native subagents

Install seeds user-level tool overrides for `worker`, `scout` and `reviewer` when no custom tool or extension selection exists. All three get LSP. Worker and scout use PowerShell on Windows or bash elsewhere. Reviewer gets no shell or editing tools. Worker also gets `kit_tasks`, Codex `apply_patch` when installed, and `kit_worker_status` to inspect navigation, thinking and tools without nested Pi commands. Researcher and evidence-auditor explicitly load the web provider for foreground runs. Existing model and thinking overrides are preserved. Restart Pi after installing.

Install also repairs missing provider paths for older profiles matching the full kit tool list including `lsp_enable`, without explicit extension lists, exclusions, shared child extensions or a local Markdown profile. Doctor checks configured and installed pins separately and warns about missing foreground providers. Review warnings manually for custom profiles.

## Live statusline

- `/glow-fps` shows the current prompt glow rate. Use `/glow-fps low` (12.5 FPS) or `/glow-fps high` (20 FPS, default) until reload or restart.
- `/toggle-quota` (or `/toggle-quota on` / `/toggle-quota off`) hides or shows all provider quota windows in the footer and persists across reloads and restarts (`~/.pi/agent/powerline-quota.json`). Quotas remain available in `/dashboard`.
- The compress icon marks Cachepoint status. Its countdown is for compaction, not cache expiry.
- For providers outside Cachepoint’s list (including GitHub Copilot), the TUI requests normal Pi compaction after five idle minutes following a successful reply. This may cost a model request. At or below `compaction.keepRecentTokens` (20,000 by default), the footer shows `Too small to compact` instead: Pi keeps those recent messages intact. Even larger chats can lack a valid split point; Pi skips those too. New input, changing models or branches, and manual compaction cancel the countdown. Set `compaction.enabled` to `false` to disable this fallback.
- `/auto-compact` toggles that five-minute fallback until reload or session change. `/auto-compact off` cancels a pending countdown; `/auto-compact on` enables scheduling after the next successful reply if `compaction.enabled` is enabled. Cachepoint and Pi’s context threshold are unaffected.
- **Quota left:** Row 2 can show `Left 5h ▰▰▰▰▱ 82%  7d ▰▰▰▱▱ 61%` (or `Left 30d ▰▰▰▱▱ 52% (982/1900)` on GitHub Copilot). This is remaining allowance, not context usage or cache reuse. Colors change at 25% and 10% left. At 20% or below, `↻` shows time to reset if reported and space permits. Compact layouts drop bars and secondary details first, then hide quotas rather than clipping the existing stats.
- For Anthropic, the kit observes normal HTTP headers with no extra API requests. For OpenAI Codex (`5h` + `7d`), it observes HTTP headers and `codex.rate_limits` stream events and also refreshes from `/backend-api/wham/usage` (so quotas appear over WebSocket transport and before the first turn). For GitHub Copilot (`30d` monthly quota with remaining credit count) and Antigravity (`5h` + `7d` per model group, via the `antigravity-acp` event bus with `agy usage --json` fallback), it prewarms configured providers in parallel and caches snapshots per provider and Antigravity model group in memory and on disk (`~/.pi/agent/powerline-quota-cache.json`) for instant display on startup and model switches, while revalidating in near real time after turns, during multi-turn runs, and on a lightweight background poll (45s for Codex/Copilot, 65s for Antigravity). If a provider supplies no usable data, no quota is invented. Cached snapshots expire after 30 minutes or at the reported reset.
- **Tool activity:** The editor border shows `Reading settings.json...`, `Editing app.ts...`, `Running tests...` or a parallel count. Only shortened filenames and fixed action labels are shown, never raw commands, full paths or file contents. Unknown tools get a generic label.

## Session dashboard and estimates

Use `/dashboard` for a snapshot. Scroll with ↑/↓ or Page Up/Page Down; close with Esc, Enter or `q`. It also works before login. Session totals cover stored entries across branches. Turns are assistant responses (including tool turns), tools are recorded results, and average speed uses only responses with measured durations and token counts. Git changes are tracked differences against HEAD, not changes attributed to Pi. Session age includes inactive time.

The footer shows first-token latency when space permits. The two estimates below are dashboard-only:

- `↯ 1.2s` measures the latest request to its first nonempty streaming delta, including reasoning or tool-call output. It falls back to turn start if the provider hook is unavailable. Not reconstructed from history.
- `~18 turns` estimates how many assistant turns remain before Pi's **context threshold**, not Cachepoint's idle deadline. Uses the median of up to six recent token increases on the active branch, requiring at least three. Model changes, compaction and context decreases break the sample. Hidden if automatic compaction is disabled or data is insufficient. Large prompts and tool results can change the forecast quickly.
- Cache savings estimates the difference between normal input pricing and the recorded cost of cache reads **and writes** on assistant responses. It's a price comparison, not a subscription refund or confirmed bill. Missing pricing suppresses the estimate. Dashboard cache reuse is weighted across session prompt tokens; the footer percentage is for the last response.

### Optional background completion notifications

Off by default. Set a minimum run duration in seconds **before starting Pi**. For example, to notify only after a minute:

```sh
PI_KIT_NOTIFY_AFTER=60 pi
```

```powershell
$env:PI_KIT_NOTIFY_AFTER = '60'
pi.cmd
```

Unset the variable or set it to `0` to disable. Only successful, settled tasks without active subagents qualify, and only when Pi observes a terminal focus-out report. Use fullscreen mode with a terminal that reports focus; unsupported or unknown focus stays quiet. Notifications contain elapsed time and optional tracked Git totals only. Delivery is best effort via macOS `osascript`, Linux `notify-send`, or Windows PowerShell toasts (also WSL). OS notification permissions and availability of the helper apply.

## Update a machine that already has this clone

```sh
node ~/agent-kit/update.mjs
```

(Or directly `~/agent-kit/update.mjs`, or `node ~/agent-kit/kit.mjs update`.)

This pulls the latest snapshot (`git pull --ff-only`), installs or updates any newly added or changed local extensions, themes, agents, skills and pinned Pi npm plugins, and automatically removes any kit-managed files or plugins that were removed from the kit. Use `--no-pull` to apply local repository changes without pulling, `--no-pi-update` to skip `pi update --self`, `--no-herdr` to skip Herdr TUI setup, or `--offline` to skip all of them.

The installer ensures npm is installed (bootstrapping nvm + Node.js LTS if absent), installs Pi if absent or updates an existing Pi install via `pi update --self --no-approve` (skipped with `--no-pi-update`, `--offline`, or `PI_OFFLINE=1`; if an update check fails, it warns and continues with the existing Pi), restores resources, merges settings, installs missing or mismatched plugins, removes retired kit-managed files and plugins, sets up Herdr TUI (when `herdr.tui` is enabled in `kit.json`), and records managed items in `~/.agent-kit-state.json`. Matching preferences, package specs and files in the kit take precedence. Other machine-local plugins, settings and files are left in place. Changed or removed files are backed up under `~/.agent-kit-backups/<timestamp>/` before replacement or deletion; copy them back to the corresponding home-relative paths to undo file changes. Package installations/removals are not rolled back. After a network error, rerun `node ~/agent-kit/update.mjs`.

## Save changes from the main machine

```sh
cd ~/agent-kit && git pull --ff-only && node update.mjs --capture && git add -A kit.json resources && git diff --cached
```

Review new files for secrets and machine-specific paths **before** publishing. Then:

```sh
git commit -m 'Refresh Pi setup' && git push
```

Run `/skill:ponytail` to activate the [standalone Ponytail skill](https://github.com/DietrichGebert/ponytail/blob/main/skills/ponytail/SKILL.md). It defaults to `full`; use `/skill:ponytail lite` or `/skill:ponytail ultra` to change levels. The plugin and automatic startup instructions stay disabled.

The kit disables Codex image generation. Install and update merge only `imageGeneration` into `~/.pi/agent/openai-codex-compat.json`. Capture reads just that boolean and keeps the previous kit value if absent. Project or environment overrides can still take precedence.

OpenUI (`pi-openui`) starts with just `openui_enable`. Asking for an interactive chart, diagram, dashboard or choice lets Pi activate `render_widget` and its prompt rules for the session. Try `/openui-gallery` without a model request. This defers model context, not extension startup.

Install and update default `toolActivation` to `"dynamic"` in `~/.pi/agent/web-search.json`, preserving explicit choices, so only `web_enable` loads initially even on models that normally load the full web tool set (set `"toolActivation": "auto"` to restore model-dependent behavior). For `pi-subagents` 0.91+, infrequent tools use Pi's built-in tool search natively and `toolActivation` was removed; install and update automatically strip any legacy `toolActivation` key from `~/.pi/agent/extensions/subagent/config.json`.

`resources/extensions/subagents-lazy.ts` replaces the nine core pi-subagents 0.91 tools with `subagents_enable` until first use. The tools become available on the next model request. Partial tool sets (including wait-only children), `contact_supervisor`, and native tool search are left alone.

### Herdr TUI and Herdr Core

**Repair an existing setup (including over SSH):** run `node ~/agent-kit/kit.mjs repair-herdr`
with Herdr and Pi already installed, then restart Pi. For Unix tab placement use
`pi-subagents` 0.91.0 or newer (`pi install npm:pi-subagents@0.91.0 --no-approve`);
0.90.0 can reject the scout's extensions even after path migration. Repair installs the Pi integration
without updating packages or syncing other kit resources. On Linux, WSL and macOS
it explicitly enables local placement for compatible profiles even outside Herdr,
removes the obsolete `toolActivation` key from the subagent config,
backs up changed settings under `~/.agent-kit-backups/`, and sets the agent and
`pi-subagents` directories to mode `0700`. Native Windows gets the integration only.
In WSL run from a Linux login shell; check `command -v node pi herdr` for Windows
paths. For Pi-managed Node, use `export PATH="$HOME/.local/share/pi-node/current/bin:$HOME/.local/bin:$PATH"`
in the Linux shell profile rather than pasting an expanded Windows PATH into Bash.

| Platform | From the repository root | Automatic Pi tabs |
| --- | --- | --- |
| macOS / Linux | `AGENT_KIT_HERDR_TABS=1 ./setup.sh` | Supported |
| Windows PowerShell | `.\setup.ps1` | TUI and Pi integration only |
| Windows with WSL | Run the Linux command inside WSL | Use Linux Pi and Herdr together in WSL |

Launch `herdr`, then `pi` inside it. For existing installs run `node update.mjs` inside Herdr
or set `AGENT_KIT_HERDR_TABS=1` for the update. Native Windows is excluded from
tab placement because pi-subagents 0.91.0 rejects `machine: local` on Windows.

On macOS/Linux, installing or updating inside Herdr also enables tabs by default.
This writes **persistent user-wide** `machine: "local"` overrides in `~/.pi/agent/settings.json`
for delegate, scout, worker, reviewer, researcher and evidence-auditor. Oracle uses
forked context and external CLI runners do not support this placement. The installer
changes `~/.pi/agent` and its `pi-subagents` directory to mode 0700 for allocation locks,
replaces kit extension paths with npm sources, and removes explicit local lazy-LSP
and workflow script paths. Child workflow tools may be unavailable. Model choices stay intact.

Outside a supported host, pinned agents can fail to launch. Set `AGENT_KIT_HERDR_TABS=0`
to skip this migration; that does not undo existing pins. To revert, restore the previous
`subagents` settings from the kit backup or set each role's `machine` to `false` and restart Pi.

Verify with a fresh scout and `herdr tab list`. Use `subagent_steer` while it runs,
or `subagent_resume` with the completed run ID for a follow-up in the saved session.
Finished tabs stay open. Close an idle tab with `herdr tab close <tab_id>`.

`kit.json` enables `"herdr": { "tui": true, "integrations": ["pi"] }` so `setup.sh`, `setup.ps1`, `node kit.mjs install`, and `node update.mjs` set up **Herdr TUI** (`herdr`) automatically across Linux, macOS, and Windows (skip with `--no-herdr`, `--offline`, or `PI_OFFLINE=1`):

- **Binary install (when missing):** Runs the official `https://herdr.dev/install.sh` on Linux/macOS (`~/.local/bin/herdr`) or `https://herdr.dev/install.ps1` on Windows (`%LOCALAPPDATA%\Programs\Herdr\bin\herdr.exe` and `%USERPROFILE%\.herdr\packages\standalone\current\herdr.exe`). Failures warn without aborting the rest of the install.
- **Pi integration:** Runs `herdr integration install pi`, which writes `~/.pi/agent/extensions/herdr-agent-state.ts`. That file is excluded from kit capture so Herdr manages updates per machine.
- **Config sync:** Captures and restores **only** `config.toml` between `resources/herdrConfig/config.toml` and `~/.config/herdr/config.toml` (Linux/macOS) or `%APPDATA%\herdr\config.toml` (Windows). Runtime sockets, logs, locks, and session snapshots inside that directory are ignored. No `config.toml` is bundled by default; run `herdr --default-config > ~/.config/herdr/config.toml`, customize it, and run `node update.mjs --capture` to replicate it across machines.
- **Doctor check:** `node kit.mjs doctor` warns if `herdr` or the Pi integration is missing.
- **Herdr TUI vs. Herdr Core (`hc`):** Herdr TUI (`herdr`) and Herdr Desktop App / Herdr Core (`hc`) are separate runtimes. `resources/extensions/subagent-routing.ts` adds a per-turn reminder for prompts mentioning subagents, delegation, or common agent launch requests. Inside Herdr Desktop App / Herdr Core (`HC_TERMINAL_ID` set with a shell tool available), it routes delegation through `hc` (`hc run --bg`, `hc templates`, `hc wait --children`) so child Pi sessions appear in the Herdr side panel on Windows, macOS, and Linux (see `/skill:herdr-subagents` and `resources/herdrTemplates/`, installed to `~/.config/herdr-core/templates` on Unix and `%APPDATA%\herdr-core\templates` on Windows). Outside Herdr Core (such as Rex terminal or headless runs), it directs the model to `pi-subagents` (`subagents_enable` if needed, then `subagent`). It does not activate tools, authorize delegation, or launch agents itself.

`resources/agents/` installs user-level `pi-subagents` profiles (`antigravity-agent` for read-only `agy --mode plan --model gemini-4-neon-high` analysis and `antigravity-agent-writer` for `agy --mode accept-edits --model gemini-4-hydrogen-high` file edits) into `~/.pi/agent/agents/`. Both require an installed, authenticated `agy` CLI and run asynchronously via `external-cli`.

Manage Orca skills separately. Capture, install and update leave `orca-*` and `orchestration` untouched in both skill directories, even if a previous install tracked them.

Capture is manual, not a background sync. It copies supported files from `~/.pi/agent/{extensions,themes,agents,skills}`, `~/.agents/skills`, the Herdr templates directory, and `config.toml` from the Herdr TUI config directory, and pins installed npm plugins. It skips hidden files and `node_modules`, and rejects symlinks inside resource trees and unsupported files. Filtered packages and local/git package sources require manual review. Update pinned plugins explicitly with `pi install npm:<name>@<version>` (or `pi update --extensions`), then capture again.

Only files and packages recorded by a prior install in `~/.agent-kit-state.json` qualify for automatic pruning or retirement. Capture preserves newly pulled entries absent locally. Install preserves unowned items listed in `kit.json` as removed. Capture alone does not establish ownership; install after capturing new resources to track them. If the state file is lost, review leftovers manually.

No auth files, API keys from the environment, device IDs, sessions, model caches, project trust or runtime state are needed in this repository. Only install revisions you trust: Pi extensions and npm packages execute code.

## Development

Dev only: `npm ci && npm run check` (TypeScript typecheck of `resources/extensions` + tests). The root `package.json` holds pinned dev dependencies only; `kit.mjs`, `doctor.mjs`, `update.mjs` and `setup.*` never need `npm install`.
