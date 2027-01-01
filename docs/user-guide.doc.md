---
title: Agent Kit — Complete User Guide
archetype: feature-map
register: blueprint
eyebrow: Pi Harness · Cross-Platform Setup & Feature Walkthrough
lead: Everything Agent Kit installs for Pi across macOS, Linux/WSL, and Windows—from one-command setup and live quota telemetry to static LSP/OpenUI/subagent/web profiles, custom skills, and Herdr orchestration.
meta: Pi 1.10+ · 10 Pinned Plugins · 18 Extensions · 17 Skills · 3 Custom Agents · Offline & Print-Ready
tldr: Run setup.sh (or setup.ps1) for a pre-tuned Pi environment with static tool profiles, 17 bundled skills, and Herdr orchestration. Scout and oracle can use Graphify; reviewer can use CRG. Verify installation with node kit.mjs doctor.
toc: auto
---

## 01 · Overview | Architecture & Installed Footprint {#sec-overview}

Agent Kit packages a reproducible, cross-platform Pi configuration into one repository. Running the installer syncs extensions, themes, skills, subagents, language-server configs, and Herdr templates into standard user directories while tracking ownership so later updates only touch kit-managed files.

:::kpis
:::kpi Pinned npm Plugins | 10 | in kit.json
:::kpi Local Extensions | 18 | bundled entry points
:::kpi Shared Skills | 17 | bundled
:::kpi Custom Subagents | 3 | + 3 Herdr templates
:::

As shown in [Fig. 1](#fig-arch), `setup.sh` (macOS, Linux, WSL) and `setup.ps1` (native Windows PowerShell) bootstrap Node.js and Pi when needed, then delegate syncing to `kit.mjs`. Every overwritten or removed file is backed up before replacement, and ownership is recorded in `~/.agent-kit-state.json`.

```hd-flow id="fig-arch" dir="LR" label="Agent Kit installation architecture from setup scripts through kit.mjs into user directories" caption="One entry point (kit.mjs) syncs Pi assets, shared skills, Herdr configs, and ownership backups cleanly into your home directory."
entry: setup.sh / setup.ps1 | Bootstrap Node & Pi
kit [hot]: kit.mjs | Sync, verify & backup
pi [store]: ~/.pi/agent/ | Extensions, themes, configs
skills [store]: ~/.agents/skills/ | 17 shared skills
herdr [store]: ~/.config/herdr* | Herdr TUI & Core templates
state [key]: ~/.agent-kit-state.json | Ownership & ~/.agent-kit-backups/
entry -> kit: Run install
kit -> pi: Sync Pi runtime
kit -> skills: Sync 17 skills
kit -> herdr: Sync TUI & templates
kit --> state: Track & backup
```

[Fig. 2](#fig-footprint) breaks down the full installed footprint by component category so new users can see what lives in the kit at a glance.

```hd-bars id="fig-footprint" unit=" items" label="Installed component counts across Agent Kit" caption="Local extensions and bundled skills make up the largest share of Agent Kit, paired with 10 pinned npm plugins."
Local Extensions: 18 [hot]
Bundled Skills: 17 [hot]
Pinned npm Plugins: 10
Managed LSP Servers: 4
Custom Subagents: 3
Herdr Core Templates: 3
Themes: 1
```

## 02 · Setup | Installation & First-Run Walkthrough {#sec-setup}

On a fresh machine, installation requires only Git. If `npm` is missing, the setup script auto-bootstraps Node.js LTS via SHA-256 verified `nvm` (macOS/Linux/WSL) or NVM for Windows, installs or updates Pi via `pi update --self`, syncs all kit assets, and runs `kit.mjs doctor` at the end. Pass `--no-doctor` (or `-NoDoctor` on PowerShell) to skip the final check.

:::steps
1. **Clone and run the installer.** Choose the command matching your platform.
   - **macOS / Linux / WSL:**
     ```bash
     git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit" && "$HOME/agent-kit/setup.sh"
     ```
   - **Native Windows PowerShell:**
     ```powershell
     git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit"
     & "$HOME/agent-kit/setup.ps1"
     ```
2. **Sign in and choose a model.** Launch `pi`, run `/login` for your provider, then run `/model` if you want to switch models. Default settings applied from `kit.json` configure `theme: vscode-dark-modern`, `tuiMode: fullscreen`, `quietStartup: true`, `compaction.enabled: true`, `hideThinkingBlock: true`, and `showHardwareCursor: true`.
3. **Verify environment health.** Run the built-in diagnostics anytime to confirm Node, npm, Git, Pi, terminal capabilities, settings, extension/theme/agent files, pinned plugin versions, and `pi auth check --no-refresh` (without leaking secrets). Use `--keys` to confirm Enter key reception within 15 seconds.
   ```bash
   node "$HOME/agent-kit/kit.mjs" doctor
   node "$HOME/agent-kit/kit.mjs" doctor --keys
   ```
:::

:::pitfall Close Pi Before Installing & Windows Login Fallback
Close any running Pi session before running `setup.sh` or `setup.ps1` so settings and extensions update cleanly. On native Windows, if [[Enter]] does not submit before login, exit and run `pi.cmd auth login openai-codex` followed by `pi.cmd`. To isolate terminal input issues, test a clean launch with `pi.cmd --offline --no-extensions --no-session` (add `--tui-mode regular` if needed).
:::

## 03 · Live UI | Statusline, Quotas & Session Dashboard {#sec-ui}

Agent Kit pairs `vscode-dark-modern` with two UI extensions—`vscode-powerline.ts` and `ui-polish.ts`—to turn the Pi TUI into a live telemetry surface without cluttering prompts or leaking secrets.

:::bento .dense
:::card Prompt Glow & Live Tool Border
`vscode-powerline.ts` and `ui-polish.ts` animate the prompt border glow and display concise live tool activity directly on the editor border (`Reading settings.json...`, `Editing app.ts...`, and parallel tool counts). Raw shell commands and secrets are never echoed into the border. Tune refresh rate with `/glow-fps low` (12.5 FPS) or `/glow-fps high` (20 FPS default), or preview the animation with `/glow-demo`.
:::
:::card Two-Row Powerline Footer & Quotas
Row 2 displays remaining allowance bars (`Left 5h ▰▰▰▰▱ 82%  7d ▰▰▰▱▱ 61%`, or `30d` credit count on GitHub Copilot) across four providers: Anthropic (HTTP headers, zero extra requests), OpenAI Codex (headers + `codex.rate_limits` + `/backend-api/wham/usage`), GitHub Copilot (`30d`), and Antigravity (`5h`/`7d` per model group). Bars warn at 25% and 10%; reset countdown `↻` appears at ≤20%. Snapshots cache in `~/.pi/agent/powerline-quota-cache.json` (30m expiry) with background refresh (45s Codex/Copilot, 65s Antigravity). Toggle via `/toggle-quota [on|off]`, persisted in `~/.pi/agent/powerline-quota.json`.
:::
:::card Compaction & Cachepoint Status
The footer compress icon reports Cachepoint status in real time. For non-Cachepoint providers such as GitHub Copilot, the TUI schedules a 5-minute idle fallback compaction and skips compaction when token count is ≤20,000 (`keepRecentTokens`). Toggle this behavior anytime with `/auto-compact [on|off]`.
:::
:::card Session Dashboard (`/dashboard`)
Available even before login, `/dashboard` surfaces first-token latency (`↯ 1.2s`), a turns-remaining forecast (`~18 turns` before Pi's context threshold, based on the median of recent increases), estimated cache savings (input vs cache read/write price), average speed, session totals across branches, and Git diff vs `HEAD`. Scroll with [[↑]]/[[↓]] or [[PgUp]]/[[PgDn]]; close with [[Esc]], [[Enter]], or [[q]].
:::
:::

### Optional Background Completion Alerts

Desktop notifications are off by default. Set `PI_KIT_NOTIFY_AFTER` (in seconds) when launching Pi to fire native OS alerts (`osascript` on macOS, `notify-send` on Linux, PowerShell toast on Windows/WSL) when a settled task finishes while your terminal is unfocused.

```bash caption="Enable 60-second unfocused completion alerts."
# macOS / Linux / WSL
PI_KIT_NOTIFY_AFTER=60 pi

# Windows PowerShell
$env:PI_KIT_NOTIFY_AFTER = '60'; pi.cmd
```

### UI & Utility Slash Commands

| Command | Effect | Notes |
| :--- | :--- | :--- |
| `/dashboard` | Opens live session telemetry, forecast, cache savings & Git diff vs `HEAD` | Works before login; [[Esc]]/[[Enter]]/[[q]] closes |
| `/toggle-quota [on\|off]` | Shows or hides Row 2 quota bars | Persists in `~/.pi/agent/powerline-quota.json` |
| `/auto-compact [on\|off]` | Toggles idle fallback compaction for non-Cachepoint providers | 5-minute idle timer; skips ≤20,000 `keepRecentTokens` |
| `/glow-fps low\|high` | Switches prompt border glow between 12.5 FPS and 20 FPS | `high` (20 FPS) is the default |
| `/glow-demo` | Previews the animated prompt border glow | Visual test command |
| `/thinkbox` | Toggles live thinking box or inspects full trace | Pairs with `/taskbox` on wide terminals |
| `/taskbox [on\|off]` | Persistent task panel showing open `kit_tasks` steps | Displays beside Thinkbox at ≥80 cols |
| `/zen` | Switches to compact Zen layout | Reduces chrome while reading or writing |
| `/header` | Displays or customizes the framed TUI header | Part of `ui-polish.ts` |
| `/bloat` | Lists active context items sorted largest-first | Quick check for prompt weight |
| `/pstash` | Browse, save, edit, or insert frequently used prompts | Reusable prompt library |
| `/fix-tmux-color` | Enables 24-bit truecolor + DEC 2026 sync in `~/.tmux.conf` | Recommended for WSL and tmux users |

## 04 · Coding Workflow | LSP, Navigation, Memory & Checklists {#sec-coding}

Agent Kit combines semantic language servers (`pi-lsp-adapter@0.2.1`) with lightweight workflow rails in `workflow.ts` and modal prompt editing via `pi-vimify@0.10.0`.

### Managed Language Servers (`pi-lsp-adapter@0.2.1`)

Online installs and updates auto-provision four language servers under `~/.pi/agent/lsp/`. Run `node kit.mjs install --no-pi-update` to install missing servers without updating Pi, or inspect status inside Pi with `/lsp`. Server availability is separate from the LSP tools exposed to each role; positions are 1-based and results may be paginated with `lsp_more`.

| Language | Server | Manual Install Command | Notes |
| :--- | :--- | :--- | :--- |
| Python | Pyright | `/lsp install pyright` | Managed under `~/.pi/agent/lsp/` |
| C / C++ | `clangd` | `/lsp install clangd` | Uses `PATH` or managed release; generate `compile_commands.json` |
| TypeScript / JavaScript | VTSLS + TypeScript | `/lsp install vtsls` | Semantic navigation and diagnostics |
| Bash & `.sh` | Bash Language Server | `/lsp install bashls` | Excludes PowerShell scripts |

### Navigation Modes, Project Memory & Branch Checklists

For optional graph navigation, online install/update attempts CRG and Graphify setup when `uv` is available; offline runs skip installation. Retry with `node kit.mjs install-crg` or `node kit.mjs install-graphify`. Existing installations and indexes can be used offline. See the [graph guide](code-review-graph.html) for index setup, options, and troubleshooting.

Scout automatically queries Graphify for qualifying discovery requests. Worker LSP sync, pre-edit readiness checks, and post-edit diagnostics remain active; failures are reported as warnings without blocking edits. Use Graphify for broad discovery, CRG for review or impact, and LSP for precise symbols. Verify graph leads against source and tests.

When a subagent needs a repair, it waits and retries automatically while the main TUI shows a graph-node pulse. If repair fails, waiting subagents close cleanly and the main session shows one non-blocking report and waits for your decision. Say “proceed without the graph” to bypass the affected provider for this repository and session, or “retry graphify” to clear its overrides. Use `/nav status` to inspect bypasses and cooldowns. See [recovery and user decisions](workflow.md#recovery-and-user-decisions) for all `/nav` commands and cooldowns.

:::split
:::card Automatic Navigation (`workflow.ts`)

Graph tools and preflights trigger [automatic graph repair](workflow.md#automatic-graph-repair) on demand, never on edits. Missing indexes are built, stale indexes are updated with one rebuild fallback, and unreadable indexes are rebuilt. Environment and install errors skip repair, and read-only requests and opt-outs are honored. When the main session triggers repair directly, it starts the job in the background and uses `rg` or LSP for that turn; failures only show a warning. The local JSONL audit records query attempts and results separately from repairs.
:::
:::card Project Memory & Checklists (`workflow.ts`)
- **Project Memory:** `/project-memory add <note>` or `remember: <note>` stores durable per-directory notes in `~/.pi/agent/memory` (max 30 notes per directory; up to 1,200 chars ranked by word overlap are injected into prompts). Inspect with `/project-memory` or wipe with `/project-memory clear`. Never store secrets.
- **Branch Checklists:** `/checklist` views and `/checklist clear` resets the active checklist. Agents maintain up to 10 steps via `kit_tasks`; open steps survive compaction and appear in `/taskbox`.
- **Vim Editing:** `pi-vimify@0.10.0` provides Vim modal editing inside the Pi input prompt.
:::
:::

## 05 · Token Economy | Static Tool Profiles & Caching {#sec-lazy}

Static role profiles keep tool schemas stable across a session. Paired with `pi-cachepoint@0.1.1` and `pi-prefix-cache-compaction@0.6.1`, warm prompt prefixes stay intact across long coding sessions.

- **Main session:** Uses `pi-subagents` and OpenUI (`render_widget`) directly. It delegates LSP checks, graph queries, and web searches. Preview built-in widgets at zero LLM cost with `/openui-gallery`.
- **Code children (`worker`, `scout`, `reviewer`, `delegate`, `oracle`):** All get some LSP navigation and `lsp_more`; scout omits diagnostics. Scout and oracle get Graphify tools, while only reviewer gets CRG. Default profiles do not expose document or workspace symbol tools.
- **Research children (`researcher`, `evidence-auditor`):** Load `pi-web-access` eagerly from session start for web search and page fetching.
- **`manual-skills.ts`:** Keeps manual `/skill:name` commands callable without injecting their descriptions into every turn.
- **Additional savings:** `pi-cachepoint@0.1.1` manages prompt cachepoints, `pi-prefix-cache-compaction@0.6.1` keeps compaction prefix-cache friendly, and `~/.pi/agent/openai-codex-compat.json` defaults `imageGeneration: false`.

## 06 · Delegation | Subagents, Custom Agents & Herdr {#sec-subagents}

Agent Kit supports three complementary delegation layers: built-in `pi-subagents` roles with tuned tool permissions, two custom user-level agent definitions, and live multi-session orchestration via Herdr TUI or Herdr Core (`hc`).

### Built-In Subagent Tool Permissions (`pi-subagents@0.91.0`)

When no custom override already exists, the installer seeds least-privilege tool sets for built-in roles while preserving your existing model and thinking selections.

| Built-In Role | Tool Scope |
| :--- | :--- |
| `worker` | Shell (bash / PowerShell), edit/write, LSP (direct, incl. `lsp_more`), Codex `apply_patch`, `kit_worker_status` (no CRG) |
| `scout` | Read-only recon + shell + LSP (hover/definition/references, incl. `lsp_more`) + Graphify |
| `reviewer` | Read-only + LSP (incl. `lsp_more`) + CRG (no shell, no edits) |
| `delegate` | Shell, edit/write, LSP diagnostics and navigation (incl. `lsp_more`); no graph tools |
| `oracle` | Read + shell + LSP diagnostics and navigation (incl. `lsp_more`) + Graphify tools, without the Graphify skill |
| `researcher` & `evidence-auditor` | Load `pi-web-access` eagerly for foreground runs |

These are seeded defaults, not guarantees for customized profiles. Built-in external CLI agents (`claude-code*`, `codex-exec*`, `cursor-agent*`) are disabled by default (`disabled: true`; set `disabled: false` to re-enable). Oracle may declare inherited parent schemas for cache reuse that are not necessarily callable; see [workflow](workflow.md).

### Custom Installed Agents (`resources/agents/` → `~/.pi/agent/agents/`)

| Agent | Mode & Isolation | Purpose & Requirements |
| :--- | :--- | :--- |
| `maintainer` | `defaultContext: fresh`, `inheritSkills: false` | Sets up, diagnoses, refreshes, and verifies Graphify, CRG, and LSP navigation tooling |
| `reporter` | `defaultContext: fresh`, `inheritSkills: false` | Low-cost offline HTML doc writer/updater (`.doc.md`/`.src.html` → standalone `.html`) |

### Herdr TUI vs Herdr Core (`hc`)

:::split
:::card Herdr TUI (`herdr`)
Auto-installed when `herdr.tui: true` (skip with `--no-herdr`). Installs `~/.pi/agent/extensions/herdr-agent-state.ts` and syncs `~/.config/herdr/config.toml` only.

On macOS, Linux, and WSL, run `AGENT_KIT_HERDR_TABS=1 ./setup.sh` (or run `node update.mjs` from inside `herdr`) to write `machine: "local"` overrides so subagents open in live Herdr tabs. Manage them with:
- `herdr tab list` — verify active tabs
- `subagent_steer` / `subagent_resume` — guide or resume a worker
- `herdr tab close <tab_id>` — close a finished tab
- `node ~/agent-kit/kit.mjs repair-herdr` — repair existing Herdr tab wiring

Native Windows installs Herdr TUI + Pi state integration only (no `machine: local` tabs).
:::
:::card Herdr Core (`hc`) vs `pi-subagents`
Static delegation routing replaces conditional per-prompt routing. When running inside Herdr Desktop App (`HC_TERMINAL_ID` is set with a shell tool), delegate through `hc` (`hc run --bg`, `hc templates`, `hc wait --children`) using the 3 templates installed from `resources/herdrTemplates/` (`worker.md`, `scout.md`, `reviewer.md`). Child sessions appear directly in the Herdr side panel. Outside Herdr Core, use `pi-subagents`.
:::
:::

:::note Optional Orca & Devmate Integrations
`orca-agent-status.ts` (`/orca-model`), `orca-prefill.ts`, and `orca-titlebar-spinner.ts` integrate with the separately installed Orca app. Agent Kit never overwrites or prunes `orca-*` or `orchestration` skills. `devmate-setup.ts` wires Devmate custom provider configs when used.
:::

## 07 · Skills | Bundled Skills Catalog (17 Skills) {#sec-skills}

All 17 skills are installed into `~/.agents/skills/`. The table identifies skills marked for manual invocation; `manual-skills.ts` hides the normal skill catalog from prompts, except for Graphify in eligible child sessions. Explicit `/skill:<name>` remains available.

| Skill | Invocation | Group | When to Use |
| :--- | :--- | :--- | :--- |
| `clean-code` | {info:Available} | Core | SOLID, design patterns, module boundaries, refactoring, and compressing instruction files |
| `html-doc` | {info:Available} | Core | 100% offline single-file HTML docs across 6 archetypes (`lecture-notes`, `cheatsheet`, `definition`, `explanation`, `cookbook`, `feature-map`) via `.doc.md` + `render.mjs` or `reporter` |
| `gemini-delegate` | {info:Available} | Core | Delegate coding, review, or planning to Antigravity CLI (`agy`) with model/effort selection and quota checks |
| `herdr-subagents` | {info:Available} | Core | Orchestrate live child Pi sessions inside Herdr Desktop App / Herdr Core (`hc`) |
| `graphify` | {info:Child profile} | Explore & Verify | Read-only discovery using a usable existing Graphify index; verify results against source |
| `/skill:how` | {info:Manual} | Explore & Verify | Architecture, runtime flow, ownership, and layering walkthroughs |
| `/skill:why` | {info:Manual} | Explore & Verify | Cited design rationale, tradeoffs, regressions, and postmortems |
| `/skill:teach` | {info:Manual} | Explore & Verify | Runs `how` + `why` and weaves a plain-English mental model |
| `/skill:call-graph` | {info:Manual} | Explore & Verify | Traces upstream callers & downstream callees (LSP > Graphify > Search) into a deterministic Mermaid diagram (`tmp/callgraph/<slug>.md`) |
| `/skill:blast-radius` | {info:Manual} | Explore & Verify | Finds what a change could break beyond the diff and proves safety by running real code |
| `/skill:interrogate` | {info:Manual} | Explore & Verify | Multi-model adversarial review where only run-proven findings survive |
| `/skill:tdd` | {info:Manual} | Explore & Verify | Targeted red/green regression or failing-test workflow when requested |
| `/skill:in-your-own-words` | {info:Manual} | Writing & Meta | Restate user goals and problem framing to verify alignment |
| `/skill:sharpen` | {info:Manual} | Writing & Meta | Deepen a task without expanding scope, then rewrite the prompt |
| `/skill:unslop` | {info:Manual} | Writing & Meta | Strip AI writing tells from prose |
| `/skill:reflect` | {info:Manual} | Writing & Meta | Mine the active transcript for durable learnings and turn them into skill edits |
| `/skill:ponytail` | {info:Manual} | Writing & Meta | Standalone Ponytail workflow (`full` default, or `/skill:ponytail lite\|ultra`) |

## 08 · Maintenance | Pinned Plugins, Updates & Troubleshooting {#sec-maintenance}

Every npm plugin in `kit.json` is pinned to an exact version so machines stay consistent until you intentionally update the kit.

| # | Plugin | Pinned Version | Role |
| ---: | :--- | :--- | :--- |
| 1 | `pi-context-usage` | `2.1.1` | Context window usage tracking |
| 2 | `pi-subagents` | `0.91.0` | Multi-agent orchestration & tool search integration |
| 3 | `pi-cachepoint` | `0.1.1` | Prompt cachepoint management |
| 4 | `pi-prefix-cache-compaction` | `0.6.1` | Prefix-cache-friendly compaction |
| 5 | `pi-openai-codex-compat` | `0.0.44` | OpenAI Codex compatibility & `imageGeneration` toggle |
| 6 | `pi-antigravity-acp-provider` | `0.1.26` | Antigravity ACP provider & quota bus |
| 7 | `pi-web-access` | `0.48.0` | Eager web search & page fetching for research children |
| 8 | `pi-lsp-adapter` | `0.2.1` | Multi-language LSP bridge (`lsp_more`) for code children |
| 9 | `pi-vimify` | `0.10.0` | Vim modal editing in the Pi TUI |
| 10 | `pi-openui` | `0.5.0` | Interactive terminal widgets, charts, diagrams & choices (`render_widget`, `/openui-gallery`) |

agent-kit patches `pi-openui` on install so failed widget draws show a quiet count-only error line to the user; the model still receives the full error text.

### Day-2 Update & Capture Workflow

Updates only prune or retire items recorded in `~/.agent-kit-state.json`. Every overwritten or removed file is automatically copied to `~/.agent-kit-backups/<timestamp>/`. Capture is manual and skips hidden files, symlinks, `node_modules`, auth/session files, and Orca skills.

```bash caption="Pull updates or capture local edits back into agent-kit."
# Pull & sync latest kit (available flags: --no-pull, --no-pi-update, --no-herdr, --offline)
node ~/agent-kit/update.mjs

# Save local changes back to the repository (review diff for secrets before committing)
cd ~/agent-kit && git pull --ff-only && node update.mjs --capture && git add -A kit.json resources && git diff --cached
```

### Troubleshooting FAQ

For repository changes, run `npm run check` after `npm ci` (typecheck and tests), or `node --test test/*.test.mjs` for tests alone. See [README](../README.md) and [AGENTS.md](../AGENTS.md).

:::fold How do I undo an update or restore a customized file?
Copy the previous version back from `~/.agent-kit-backups/<timestamp>/` to its matching home-relative path. Note that npm package installs are not rolled back automatically—only synced files are restored from backups.
:::

:::fold How do I fix missing or broken LSP servers?
Run `node kit.mjs install --no-pi-update` to install missing managed servers without updating Pi, or install one manually inside Pi with `/lsp install pyright`, `/lsp install clangd`, `/lsp install vtsls`, or `/lsp install bashls`. For C/C++ projects, generate `compile_commands.json` so `clangd` resolves project headers accurately.
:::

:::fold How do I repair or revert Herdr TUI tab placement?
Run `node ~/agent-kit/kit.mjs repair-herdr` to repair existing Herdr tab wiring. To revert, restore your `subagents` configuration from `~/.agent-kit-backups/` or set each role's `machine` field to `false`, then restart Pi.
:::

:::fold Why doesn't Enter submit on Windows, or why do I see "No model"?
Run `/login` and `/model` inside Pi, or authenticate directly with `pi.cmd auth login openai-codex`. Verify Enter key reception with `node kit.mjs doctor --keys`, and isolate terminal/extension issues with `pi.cmd --offline --no-extensions --no-session --tui-mode regular`.
:::

## Sources

- Repository guide & workflows: `README.md`
- Pinned plugin versions & default Pi settings: `kit.json`
- Installer, sync, ownership tracking, backup & Herdr repair logic: `kit.mjs`, `setup.sh`, `setup.ps1`
- Environment, plugin & key-input diagnostics: `doctor.mjs`
- Update & manual capture CLI: `update.mjs`
- Local Pi extensions (`vscode-powerline.ts`, `ui-polish.ts`, `workflow.ts`, `crg.ts`, `manual-skills.ts`, `context-bloat.ts`, `pstash.ts`, `tmux-truecolor.ts`, `orca-*.ts`, `devmate-setup.ts`): `resources/extensions/`
- Bundled shared skills (17 skills): `resources/skills/`
- Resource filtering and role defaults: `lib/resources.mjs`, `lib/agents.mjs`, `resources/extensions/manual-skills.ts`
- Graph setup and routing: [CRG and Graphify guide](code-review-graph.html), [workflow](workflow.md), `lib/graphify.mjs`
- Custom subagent definitions (`maintainer`, `reporter`): `resources/agents/`
- Herdr Core templates (`worker.md`, `scout.md`, `reviewer.md`): `resources/herdrTemplates/`
