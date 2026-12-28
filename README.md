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
| `--dry-run` | `install`, `update` | Print planned file/plugin/bootstrap actions without making changes |
| `--diff` | `install`, `update` | With `--dry-run`, print unified diffs for modified text files |
| `--capture` | `update` | Capture local extensions, skills, configs, and pinned plugins into repo |
| `--keys` | `doctor` | Interactive Enter-key check (15s timeout) outside Pi |
| `--json` | `status` | Output drift report as JSON (exit `0` sync, `1` drift, `2` error) |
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

Inside a git repository root, `crg_*` tools and review/blast-radius preflight auto-build a
missing local index and auto-update stale/incomplete indexes unless the request is read-only
or opted out (`--no-crg-update`, `--no-crg-build`, or `--no-crg`). You can still run
`code-review-graph build` manually. From that root, `crg.ts` exposes search, callers, callees,
impact, tests and architecture tools directly to code-child profiles that allow them (not loaded
on the main session). Review and blast-radius prompts in auto/semantic navigation supply compact
review context before the model starts, with no background watcher. Fallback order: Graphify,
then targeted source search.

In `/navigation auto` or `semantic`, use an existing, usable Graphify `graphify-out/graph.json`
for architecture, onboarding, broad explanations and docs. Prefer CRG for impact, dependencies,
refactors and reviews. Use both only for distinct questions. Use LSP for precise symbols,
verify against source/tests and fall back to search for missing or stale data.
`/skill:call-graph` keeps its own first-turn probe and lookup order.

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

## Development

Dev-only checks require `npm ci && npm run check` (runs TypeScript typecheck and `node --test`).
Runtime scripts (`kit.mjs`, `lib/*.mjs`, `doctor.mjs`, `update.mjs`, `setup.*`) have zero runtime
dependencies and run without `npm install`. See [`AGENTS.md`](AGENTS.md) and
[`references/installer-and-resources.md`](references/installer-and-resources.md).

## More

- [Installer, backups, drift & capture](docs/installer.md) — install/update contract, `--dry-run`,
  `status`, `doctor`, `kit.json` schema, Windows tips, Ponytail, and Codex `imageGeneration`.
- [Coding workflow (Pi 1.10)](docs/workflow.md) — LSP servers, static tool profiles,
  `/project-memory`, `/checklist`, `/taskbox`, `/navigation`, and native/external subagents.
- [Statusline, dashboard & notifications](docs/statusline-and-dashboard.md) — live footer, quotas,
  idle compaction, `/dashboard` estimates, and `PI_KIT_NOTIFY_AFTER`.
- [Herdr TUI & Herdr Core](docs/herdr.md) — `repair-herdr`, tab placement, `config.toml` sync, and
  `hc` vs `pi-subagents` routing.
- [Offline HTML user guide](docs/user-guide.html) — standalone visual overview.
- [CRG and Graphify guide](docs/code-review-graph.html) — setup, tool selection, examples, and benchmark results.
