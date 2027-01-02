# Agent Kit

Personal Pi setup for macOS, Linux (including WSL), and native Windows PowerShell (experimental).
Syncs the animated prompt and two-row footer, Orca integrations, VS Code Dark Modern theme, shared
skills, portable preferences, Herdr config/templates, and pinned npm plugins (`kit.json`).

## Quick start

Requires Git and Node.js 22.19+ (if `npm` is missing, setup bootstraps `nvm` + Node LTS). Close Pi
first, then run `pi` and `/login`.

**macOS / Linux (including WSL):**

```sh
git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit"
"$HOME/agent-kit/setup.sh"
```

**Windows PowerShell** (Windows Terminal + Git for Windows, outside WSL):

```powershell
git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit"
& "$HOME/agent-kit/setup.ps1"
```

## Everyday commands

| Task | Command |
| --- | --- |
| Update this machine | `node update.mjs` (alias for `node kit.mjs update`) |
| Preview changes | `node update.mjs --dry-run [--diff]` |
| Check drift (read-only) | `node kit.mjs status [--json]` |
| Check outdated pins | `node kit.mjs outdated [--json]` |
| Safely bump versions | `node kit.mjs bump <pkg\|--all-safe\|pi> [--dry-run]` |
| Health check | `node kit.mjs doctor [--keys]` |
| Save local changes | `node update.mjs --capture` (review `git diff` before committing) |
| Repair Herdr | `node kit.mjs repair-herdr` |

## Flags

| Flag | Commands | Effect |
| --- | --- | --- |
| `--no-pull` | `update` | Apply local repo changes without running `git pull --ff-only` |
| `--no-pi-update` | `install`, `update` | Skip `pi update --self` |
| `--no-herdr` | `install`, `update` | Skip Herdr TUI install and integrations |
| `--no-rtk` | `install`, `update` | Skip RTK (Rust Token Killer) install |
| `--offline` | `install`, `update` | Skip `git pull`, `pi update --self`, LSP downloads, Herdr, and RTK setup |
| `--dry-run` | `install`, `update`, `bump` | Preview planned changes or stage-verify bumps without modifying files |
| `--diff` | `install`, `update` | With `--dry-run`, print unified diffs for modified text files |
| `--all-safe` | `bump` | Target all outdated `standard`/`light` plugins (non-major updates only) |
| `--no-check` | `bump` | Skip running `npm run check` after applying a bump |
| `--capture` | `update` | Capture local extensions, skills, configs, and pinned plugins into repo |
| `--keys` | `doctor` | Interactive Enter-key check (15s timeout) outside Pi |
| `--json` | `status`, `outdated` | Output drift or outdated report as JSON (`0` clean, `1` changes, `2` error) |
| `-h`, `--help` | all | Print usage help and exit |

## What gets installed

| Source in repo | Target path |
| --- | --- |
| `resources/extensions` | `~/.pi/agent/extensions` |
| `resources/themes` | `~/.pi/agent/themes` |
| `resources/agents` | `~/.pi/agent/agents` |
| `resources/skills` | `~/.agents/skills` |
| `resources/piSkills` | `~/.pi/agent/skills` |
| `resources/herdrTemplates` | `~/.config/herdr-core/templates` (`%APPDATA%\herdr-core\templates` on Windows) |
| `resources/herdrConfig` | `~/.config/herdr` (`%APPDATA%\herdr` on Windows; `config.toml` only) |

## Optional code-review-graph (CRG)

Online `node kit.mjs install` and `update` automatically install `code-review-graph==2.4.0.1`
when `uv` is on PATH (and warn cleanly without failing if `uv` is missing or the install errors).
You can also run `node kit.mjs install-crg` manually (`uv tool install code-review-graph==2.4.0.1`).
Ensure the CLI is on PATH and restart Pi. `doctor` checks its version without failing if unavailable.
Offline installs skip CRG installation; existing indexes stay queryable offline.

Main delegates code navigation: Scout automatically queries Graphify for qualifying
discovery requests, Reviewer uses CRG for impact and review, and Worker checks LSP
readiness before editing existing source targets and reports diagnostics after edits
without blocking work.
Verify graph leads against source and tests.

On demand, the kit builds missing Graphify and CRG indexes, updates stale ones
(rebuilding once if the update fails), and rebuilds unreadable indexes. Repair runs
in the background: subagents wait and retry, while the main session stays responsive.
If repair fails, subagents continue with permitted source and LSP tools and report
what they could not verify. Use `/nav status`
to inspect session bypasses and cooldowns. See
[automatic code navigation](docs/workflow.md#automatic-code-navigation) for repair
limits, opt-outs, and `/nav` commands.

## Safety model

- **State-file ownership:** Only files and plugins recorded in `~/.agent-kit-state.json` by a prior
  install are pruned or retired; machine-local items stay untouched.
- **Backups:** Changed or removed files are backed up to `~/.agent-kit-backups/<timestamp>/` before
  replacement or deletion.
- **Symlink refusal:** Symlinks inside resource or target trees are rejected.
- **Manifest validation:** `kit.json` is validated up front against
  [`kit.schema.json`](kit.schema.json) before any side effects or `pi`/`npm` calls.
- **No secrets or machine paths:** Auth files, API keys, sessions, caches, and runtime state never
  belong in this repo; Orca skills (`orca-*`, `orchestration`) are never synced.
- **`PI_CODING_AGENT_DIR` guard:** `kit.mjs` refuses to run when `PI_CODING_AGENT_DIR` is set so
  the standard Pi home is always targeted.

## Local model server

In Pi, use `/login` → **Sign in with an API key** → **Local**. Enter your OpenAI-compatible
base URL (including `/v1` if needed) and API key, then pick a model in `/model`. Local discovers
the server's `/models` catalog and refreshes it every 15 seconds while interactive Pi is idle.
It uses the server's advertised token limits by default. To cap them, set `contextWindow` or
`maxTokens` in an optional `~/.pi/agent/local-models.json` and run `/reload`.

## Development

Dev-only checks require `npm ci && npm run check` (runs TypeScript typecheck and `node --test`).
Runtime scripts (`kit.mjs`, `lib/*.mjs`, `doctor.mjs`, `update.mjs`, `setup.*`) have zero runtime
dependencies and run without `npm install`. See [`AGENTS.md`](AGENTS.md) and
[`references/installer-and-resources.md`](references/installer-and-resources.md).

## More

- [Installer, backups, drift & capture](docs/installer.md) — install/update contract, `--dry-run`,
  `status`, `doctor`, `kit.json` schema, Windows tips, Ponytail, and Codex `imageGeneration`.
- [Coding workflow (Pi 1.10)](docs/workflow.md) — LSP servers, static tool profiles,
  automatic navigation, `/project-memory`, `/checklist`, `/taskbox`, and native/external subagents.
- [Statusline, dashboard & notifications](docs/statusline-and-dashboard.md) — live footer, quotas,
  idle compaction, `/dashboard` estimates, and `PI_KIT_NOTIFY_AFTER`.
- [Herdr TUI & Herdr Core](docs/herdr.md) — `repair-herdr`, tab placement, `config.toml` sync, and
  `hc` vs `pi-subagents` routing.
- [Offline HTML user guide](docs/user-guide.html) — standalone visual overview.
- [CRG and Graphify guide](docs/code-review-graph.html) — setup, tool selection, examples, and benchmark results.
