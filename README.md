# Agent Kit

My private Pi setup for macOS, Linux (including WSL), and native Windows PowerShell (experimental). Includes the animated prompt and two-row footer, Orca integrations, VS Code Dark Modern theme, shared skills, portable preferences and pinned npm plugins. See `kit.json` for exact versions.

## New machine

Requires Git, GitHub CLI signed in to the private repo (`gh auth login`), Node.js 22.19+ and npm with a writable global prefix on PATH. No sudo. Close Pi before installing.

```sh
gh repo clone jaden0747/agent-kit "$HOME/agent-kit" && node "$HOME/agent-kit/kit.mjs" install
```

Start `pi`, then `/login` for your provider. Use `pi list` to inspect packages. Some skills are explicitly manual: use `/skill:tdd`, for example. Orca features require the Orca app/CLI and its own permissions; install those separately. Terminal fonts are not installed.

### Native Windows PowerShell

Use Windows Terminal and Git for Windows. Native Windows and WSL normally have different Pi homes and credentials. Run these commands in the Windows shell, not in WSL:

```powershell
gh repo clone jaden0747/agent-kit "$HOME/agent-kit"
node "$HOME/agent-kit/kit.mjs" install
```

If the footer says `No model`, run `/login` in Pi and select a provider, then `/model` if needed. Before a model is selected the kit leaves Pi's native editor in place. A normal prompt needs a configured model. If Enter is not working in Pi, exit and sign in from PowerShell instead (example for OpenAI Codex):

```powershell
pi.cmd auth login openai-codex
pi.cmd
```

For a native `pi.exe` install use `pi.exe` instead. To test input independently of extensions and startup downloads, run `pi.cmd --offline --no-extensions --no-session` and try `/login` once startup finishes. If it still fails, retry with `--tui-mode regular`. If only the regular mode works, check your terminal host. A temporary `0.0%/0 (auto) unknown` before the kit loads is Pi's own startup footer.

To update from PowerShell, run `node "$HOME/agent-kit/update.mjs"`.

## Update a machine that already has this clone

```sh
node ~/agent-kit/update.mjs
```

(Or directly `~/agent-kit/update.mjs`, or `node ~/agent-kit/kit.mjs update`.)

This pulls the latest snapshot (`git pull --ff-only`), installs or updates any newly added or changed local extensions, themes, skills and pinned Pi npm plugins, and automatically removes any kit-managed files or plugins that were removed from the kit. Use `--no-pull` to apply local repository changes without pulling.

The installer installs Pi if absent, keeps an existing Pi version, restores resources, merges settings, installs missing or mismatched plugins, removes retired kit-managed files and plugins, and records managed items in `~/.agent-kit-state.json`. Matching preferences, package specs and files in the kit take precedence. Other machine-local plugins, settings and files are left in place. Changed or removed files are backed up under `~/.agent-kit-backups/<timestamp>/` before replacement or deletion; copy them back to the corresponding home-relative paths to undo file changes. Package installations/removals are not rolled back. After a network error, rerun `node ~/agent-kit/update.mjs`.

## Save changes from the main machine

```sh
cd ~/agent-kit && git pull --ff-only && node update.mjs --capture && git add -A kit.json resources && git diff --cached
```

Review new files for secrets and machine-specific paths **before** publishing. Then:

```sh
git commit -m 'Refresh Pi setup' && git push
```

Capture is manual, not a background sync. It copies supported source files from `~/.pi/agent/{extensions,themes,skills}` and `~/.agents/skills`, prunes files that were deleted locally from `resources/`, records retired files and plugins in `kit.json` so other machines remove them cleanly on update, and pins installed npm plugin versions. It skips hidden files and `node_modules`, and rejects symlinks inside resource trees and unsupported files. Filtered packages and local/git package sources require manual review. Update pinned plugins explicitly with `pi install npm:<name>@<version>` (or `pi update --extensions`), then capture again.

No auth files, API keys from the environment, device IDs, sessions, model caches, project trust or runtime state are needed in this repository. Keep it private. Only install revisions you trust: Pi extensions and npm packages execute code.
