# Subagents & Herdr Placement

## Bundled Subagents (`resources/agents/*.md`)

1. **Never set `machine: local` in `.md` frontmatter.** `pi-subagents` errors outside Herdr/Rex and on native Windows. Placement belongs only in `~/.pi/agent/settings.json` (`subagents.agentOverrides.<name>.machine`) on macOS/Linux.
2. **Register native-Pi bundled agents in `configureHerdrTabs()` (`lib/herdr.mjs`, re-exported by `kit.mjs`):**
   - Add `<name>` to `const bundled = [...]` so macOS/Linux Herdr installs/repairs set `machine: "local"` even though `~/.pi/agent/agents/<name>.md` exists.
   - **Never add `external-cli` agents** (`runner.type: external-cli`, e.g. `antigravity-agent*`).
   - Preserve explicit user overrides (`machine: false` / `"remote"`, custom local `extensions`).
3. **Placed-Pi tab requirements for native-Pi agents:** `defaultContext: fresh`, standard tool names only, and no local filesystem paths in `extensions`/`subagentOnlyExtensions` (use `npm:` sources only).
4. **Verify:** Add `configureHerdrTabs()` + `repair-herdr` assertions in `test/kit.test.mjs`, run `node --test test/kit.test.mjs`, apply locally (`node kit.mjs update --no-pull --offline` or `repair-herdr`), and restart Pi.

## Herdr TUI vs. Herdr Core (`hc`) & Extensions

- **Herdr TUI (`herdr`)**: Needs `pi-subagents >= 0.91.0` and mode `0700` on `~/.pi/agent` and `~/.pi/agent/pi-subagents` (allocation locks). Strip legacy `toolActivation` from `~/.pi/agent/extensions/subagent/config.json`.
- **Herdr Core (`hc`)**: Templates live in `resources/herdrTemplates/*.md`; pass `--no-session` and `--exclude-tools ...` to prevent nested subagents or unintended edits.
- **`subagent-routing.ts`**: Keep strictly advisory (never activate tools or launch subagents); routes to `hc` only when `HC_TERMINAL_ID` + a shell tool exist, otherwise `pi-subagents`.
- **`subagents-lazy.ts`**: Defers whichever subset of core tools is active via `lib/lazy-tools.ts` (re-enabling only that exact subset, or dropping the loader when none remain); leaves `contact_supervisor` and native tool search untouched.
- **`herdr-subagent-title.ts`**: Runs only inside placed `pi-subagents` Herdr tabs (`PI_SUBAGENTS_HERDR_BRIDGE=1` + `HERDR_ENV=1`) to rename unreadable `subagent-<hex>` tabs to `<kind>: <summary>`, set `pi:<kind>` pane metadata, and update the terminal title while preserving manual user renames.

