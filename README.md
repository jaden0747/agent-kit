# Agent Kit

My private Pi setup for macOS and Linux. Includes the animated prompt and two-row footer, Orca integrations, VS Code Dark Modern theme, shared skills, portable preferences and pinned npm plugins. See `kit.json` for exact versions.

## New machine

Requires Git, GitHub CLI signed in to the private repo (`gh auth login`), Node.js 22.19+ and npm with a writable global prefix on PATH. No sudo. Close Pi before installing.

```sh
gh repo clone jaden0747/agent-kit "$HOME/agent-kit" && node "$HOME/agent-kit/kit.mjs" install
```

Start `pi`, then `/login` for your provider. Use `pi list` to inspect packages. Some skills are explicitly manual: use `/skill:tdd`, for example. Orca features require the Orca app/CLI and its own permissions; install those separately. Terminal fonts are not installed.

## Refresh a machine that already has this clone

```sh
cd ~/agent-kit && git pull --ff-only && node kit.mjs install
```

The installer installs Pi if absent, keeps an existing Pi version, restores resources, merges settings and installs missing or mismatched plugins. Matching preferences, package specs and files in the kit take precedence. Other plugins, settings and files are left in place. Changed files are backed up under `~/.agent-kit-backups/<timestamp>/` before replacement; copy them back to the corresponding home-relative paths to undo file changes. Package installations are not rolled back. After a network error, rerun `node kit.mjs install`.

## Save changes from the main machine

```sh
cd ~/agent-kit && git pull --ff-only && node kit.mjs capture && git add kit.json resources && git diff --cached
```

Review new files for secrets and machine-specific paths **before** publishing. Then:

```sh
git commit -m 'Refresh Pi setup' && git push
```

Capture is manual, not a background sync. It copies supported source files from `~/.pi/agent/{extensions,themes,skills}` and `~/.agents/skills`, plus selected settings and installed npm versions. It skips hidden files and node_modules, rejects symlinks inside resource trees and unsupported files, and does not prune deleted resources. Use `git rm` for retired files and remove those manually on other machines. Filtered packages and local/git package sources require manual review. Update pinned plugins explicitly with `pi install npm:<name>@<version>`, then capture again.

No auth files, API keys from the environment, device IDs, sessions, model caches, project trust or runtime state are needed in this repository. Keep it private. Only install revisions you trust: Pi extensions and npm packages execute code.
