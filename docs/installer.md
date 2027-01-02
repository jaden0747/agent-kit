# Installer, Backups, Drift & Capture

Detailed behavior of `setup.sh`, `setup.ps1`, `kit.mjs`, `update.mjs`, and `doctor.mjs`.

## New machine setup

Requires Git. If `npm` is already installed on `PATH`, setup uses the existing Node.js 22.19+ and
`npm` (writable global prefix, no `sudo`). If `npm` is not installed, `setup.sh` (or
`node kit.mjs install`) downloads `nvm` (verified by pinned SHA-256 checksum) and installs Node.js
LTS (with `npm`), then installs Pi if absent or updates it via `pi update --self` if an update is
available, and finishes with `kit.mjs doctor` (pass `--no-doctor` to skip). Close Pi before
installing.

```sh
git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit" && "$HOME/agent-kit/setup.sh"
```

Start `pi`, then `/login` for your provider. Use `pi list` to inspect packages. Some skills are
explicitly manual: use `/skill:tdd`, for example. Orca features require the Orca app/CLI and its
own permissions; install those separately. Terminal fonts are not installed.

### Native Windows PowerShell

Use Windows Terminal and Git for Windows. Native Windows and WSL normally have different Pi homes
and credentials. If `npm` is not installed, `setup.ps1` installs NVM for Windows (`winget`) and
Node.js LTS (with `npm`) before running `kit.mjs install` and `kit.mjs doctor` (pass `-NoDoctor`
to skip). Run these commands in the Windows shell, not in WSL:

```powershell
git clone https://github.com/jaden0747/agent-kit.git "$HOME/agent-kit"
& "$HOME/agent-kit/setup.ps1"
```

If the footer says `No model`, run `/login` in Pi and select a provider, then `/model` if needed.
Before a model is selected the kit leaves Pi's native editor in place. A normal prompt needs a
configured model. If Enter is not working in Pi, exit and sign in from PowerShell instead (example
for OpenAI Codex):

```powershell
pi.cmd auth login openai-codex
pi.cmd
```

For a native `pi.exe` install use `pi.exe` instead. To test input independently of extensions and
startup downloads, run `pi.cmd --offline --no-extensions --no-session` and try `/login` once
startup finishes. If it still fails, retry with `--tui-mode regular`. If only the regular mode
works, check your terminal host. A temporary `0.0%/0 (auto) unknown` before the kit loads is Pi's
own startup footer.

To update from PowerShell, run `node "$HOME/agent-kit/update.mjs"`.

## Install and update contract

```sh
node ~/agent-kit/update.mjs
```

(Or directly `~/agent-kit/update.mjs`, or `node ~/agent-kit/kit.mjs update`.)

`update` pulls the latest snapshot (`git pull --ff-only`), installs or updates any newly added or
changed local extensions, themes, agents, skills and pinned Pi npm plugins, and automatically
removes any kit-managed files or plugins that were removed from the kit. Use `--no-pull` to apply
local repository changes without pulling, `--no-pi-update` to skip `pi update --self`,
`--no-herdr` to skip Herdr TUI setup, or `--offline` to skip all of them.

During `install`/`update`, the installer:

1. Validates `kit.json` up front against [`kit.schema.json`](../kit.schema.json).
2. Ensures `npm` is installed (bootstrapping `nvm` + Node.js LTS if absent).
3. Installs Pi if absent or updates an existing Pi install via `pi update --self --no-approve`
   (skipped with `--no-pi-update`, `--offline`, or `PI_OFFLINE=1`; if an update check fails, it
   warns and continues with the existing Pi).
4. Restores resources, merges settings, installs missing or mismatched plugins, and removes retired
   kit-managed files and plugins.
5. Provisions language servers (unless `--offline`) and sets up Herdr TUI when `herdr.tui` is
   enabled in `kit.json` (unless `--no-herdr`, `--offline`, or `PI_OFFLINE=1`).
6. Records managed items in `~/.agent-kit-state.json`.

Matching preferences, package specs, and files in the kit take precedence. Other machine-local
plugins, settings, and files are left in place.

### Backups, undo, and network recovery

Changed or removed files are backed up under `~/.agent-kit-backups/<timestamp>/` before replacement
or deletion; copy them back to the corresponding home-relative paths to undo file changes. Package
installations and removals are not rolled back. After a network error, rerun
`node ~/agent-kit/update.mjs`.

## Previewing changes (`--dry-run` and `--diff`)

Pass `--dry-run` to `install` or `update` (including `node update.mjs --dry-run`) to inspect the
full plan without modifying anything on disk, creating backups, or calling `git pull`, `npm`, or
`pi` mutating commands.

- `update --dry-run` prints `Would run: git -C <repo> pull --ff-only` (unless `--no-pull` or
  `--offline`) and skips pulling.
- Output lists files to write (`A` add, `M` modify), files to remove (`D`), plugins to
  install/update or remove, bootstrap status, and how many files would be backed up.
- Add `--diff` alongside `--dry-run` to print unified diffs for modified text files (binary files
  are skipped; `--diff` without `--dry-run` is rejected).

## Drift report (`status`)

```sh
node "$HOME/agent-kit/kit.mjs" status
node "$HOME/agent-kit/kit.mjs" status --json
```

`status` is read-only and works offline (and even without Pi installed). It reports:

- **Repo:** current branch, dirty file count, and ahead/behind `origin` as of the last fetch (no
  network `git fetch` is performed).
- **Pi:** installed version compared against `kit.json .pi`.
- **Plugins:** `ok`, `missing`, `version drift`, or `not configured` (installed at pin on disk
  but missing/mismatched/duplicated in `settings.json`) for each pinned spec, plus unmanaged local
  packages and retired packages still installed.
- **Files:** `outdated` (noting whether a target is newer than `~/.agent-kit-state.json`, which
  likely indicates a local edit to `capture`, vs. older where the kit moved ahead), `missing`,
  `orphaned` (in state file but removed from kit), and `untracked` files under managed roots.
- **Settings:** managed preference keys whose local values differ from `kit.json`.

Exit codes: `0` in sync, `1` drift found, `2` error.

## Safe version bumps (`outdated` and `bump`)

```sh
node "$HOME/agent-kit/kit.mjs" outdated [--json]
node "$HOME/agent-kit/kit.mjs" bump --all-safe --dry-run
node "$HOME/agent-kit/kit.mjs" bump pi-openui --dry-run
node "$HOME/agent-kit/kit.mjs" bump pi@1.11.0
```

- **`outdated` (read-only):** Queries npm in parallel for newer versions of Pi core and all pinned
  `kit.json` plugins, tagging each plugin by risk (`standard`, `light`, `coupled`, `patched`) and
  checking whether `package.json` `@earendil-works/pi-*` devDependencies match `kit.json .pi`.
  Exit codes: `0` up to date, `1` updates available, `2` error.
- **`bump` (staged pre-flight + auto-rollback):**
  1. Stages each candidate plugin in an isolated temp directory (`npm install --ignore-scripts`)
     without touching `kit.json` or `~/.pi/agent/`.
  2. Verifies plugin contracts from `lib/plugin-contracts.mjs` (minimum versions, required internal
     entrypoints, and dry-run patch substring matching for `pi-lsp-adapter` / `pi-openui`). For
     `pi`, confirms all three `@earendil-works/pi-{ai,coding-agent,tui}` packages exist at the
     target version.
  3. `--dry-run` stops after pre-flight with zero mutations.
  4. On apply, snapshots affected files, updates `kit.json` (plus `lib/patch-*.mjs`
     `SUPPORTED_VERSION` when a patched plugin's substrings match cleanly, and `package.json` +
     `package-lock.json` + global Pi CLI for `pi`), applies via a fresh `kit.mjs install`,
     verifies live contracts and applied patches, and runs `npm run check` (skip with `--no-check`).
  5. If any post-mutation step fails, automatically rolls back snapshotted files, global Pi,
     repo `node_modules`, and prior pinned plugins.
- **`--all-safe`:** Targets only outdated `standard` and `light` plugins with non-major updates,
  leaving `coupled`, `patched`, major bumps, and `pi` core for explicit invocation.

## Health check (`doctor`)

```sh
node "$HOME/agent-kit/kit.mjs" doctor
node "$HOME/agent-kit/kit.mjs" doctor --keys
```

Works in PowerShell too. Doctor validates `kit.json` (reporting `[FAIL] kit.json: ...` on schema
errors) and checks Node, npm, Git, Pi, the terminal, settings, installed extension/theme/agent
files, Herdr TUI/integration, and pinned plugin versions. It runs `pi auth check --no-refresh` for
the default provider only; it does not print credentials, log in, or send model prompts. Readiness
is not proof of model access. File checks do not execute the installed extensions to test startup.
Failures return exit code 1; warnings alone do not. Doctor does not install or repair files.

`--keys` additionally asks you to press Enter once within 15 seconds. It tests what Node receives
outside Pi, not Pi's own shortcuts. If the key is correct but Pi doesn't submit, compare
`pi --offline --no-extensions --no-session` and check `/hotkeys` in Pi.

## Manifest schema (`kit.json`)

[`kit.json`](../kit.json) references [`kit.schema.json`](../kit.schema.json) for editor
autocompletion and is validated up front by `lib/manifest.mjs` in `install`, `capture`, `status`,
and `doctor`:

- Allowed top-level keys: `$schema`, `pi`, `imageGeneration`, `herdr`, `settings`, `removed`.
- `pi`: exact semver (`x.y.z`).
- `imageGeneration`: optional boolean.
- `herdr`: optional `{ tui: boolean, integrations: string[] }` (supported integrations: `["pi"]`).
- `settings.packages`: array of unique exact pins (`npm:<name>@<x.y.z>`).
- `settings.*`: unknown preference keys produce a warning rather than an error.
- `removed.packages`: array of `npm:<name>` (optional version), must not overlap `settings.packages`.
- `removed.files`: array of paths under managed roots.

All validation errors are collected and reported together before any side effects run.

## Codex `imageGeneration` and Ponytail

- **Codex image generation:** The kit disables Codex image generation. Install and update merge
  only `imageGeneration` into `~/.pi/agent/openai-codex-compat.json`. Capture reads just that
  boolean and keeps the previous kit value if absent. Project or environment overrides can still
  take precedence.
- **Ponytail skill:** Run `/skill:ponytail` to activate the
  [standalone Ponytail skill](https://github.com/DietrichGebert/ponytail/blob/main/skills/ponytail/SKILL.md).
  It defaults to `full`; use `/skill:ponytail lite` or `/skill:ponytail ultra` to change levels.
  The plugin and automatic startup instructions stay disabled.

## Capture workflow & ownership

```sh
cd ~/agent-kit && git pull --ff-only && node update.mjs --capture && git add -A kit.json resources && git diff --cached
```

Review new files for secrets and machine-specific paths **before** publishing. Then:

```sh
git commit -m 'Refresh Pi setup' && git push
```

Capture is manual, not a background sync. It copies supported files from
`~/.pi/agent/{extensions,themes,agents,skills}`, `~/.agents/skills`, the Herdr templates directory,
and `config.toml` from the Herdr TUI config directory, and pins installed npm plugins. It skips
hidden files, `node_modules`, and `__pycache__`, and rejects symlinks inside resource trees and
unsupported files. Filtered packages and local/git package sources require manual review. Update
pinned plugins explicitly with `pi install npm:<name>@<version>` (or `pi update --extensions`),
then capture again.

- **Ownership:** Only files and packages recorded by a prior install in `~/.agent-kit-state.json`
  qualify for automatic pruning or retirement. Capture preserves newly pulled entries absent
  locally. Install preserves unowned items listed in `kit.json` as removed. Capture alone does not
  establish ownership; install after capturing new resources to track them. If the state file is
  lost, review leftovers manually.
- **Orca skills:** Manage Orca skills separately. Capture, install, and update leave `orca-*` and
  `orchestration` untouched in both skill directories, even if a previous install tracked them.
- **Security & environment:** No auth files, API keys from the environment, device IDs, sessions,
  model caches, project trust, or runtime state are needed in this repository. Only install
  revisions you trust: Pi extensions and npm packages execute code. `kit.mjs` refuses to run if
  `PI_CODING_AGENT_DIR` is set.
