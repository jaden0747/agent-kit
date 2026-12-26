# Agent Kit Instructions

## Adding or Updating Bundled Subagents (`resources/agents/*.md`)

When creating or modifying a subagent definition in `resources/agents/<name>.md`:

1. **Never set `machine: local` in `.md` frontmatter.**
   `pi-subagents` errors when `machine: "local"` is used outside Herdr/Herdr Core/Rex or on native Windows. Configure Herdr tab placement only via `~/.pi/agent/settings.json` (`subagents.agentOverrides.<name>.machine = "local"`) on macOS/Linux.

2. **Register native-Pi bundled agents in `configureHerdrTabs()` (`kit.mjs`).**
   - Add the agent name to `const bundled = [...]` in `configureHerdrTabs()` (`kit.mjs`) so macOS/Linux Herdr installs automatically set `"machine": "local"` under `subagents.agentOverrides`.
   - **Do NOT add `external-cli` agents** (`runner.type: external-cli`, e.g. `antigravity-agent*`) — Herdr placed-Pi tabs only work for native Pi subagents.

3. **Keep native-Pi agents compatible with Herdr placed-Pi tabs:**
   - Set `defaultContext: fresh` (placed Pi does not support forked/inherited live session context).
   - Use standard tool names only (no local filesystem paths).
   - Do not reference local extension file paths in `extensions` or `subagentOnlyExtensions` (placed Pi resolves `npm:` packages itself and rejects local paths).

4. **Add tests and apply locally:**
   - Add coverage in `test/kit.test.mjs` verifying `configureHerdrTabs()` / `repair-herdr` enables `machine: "local"` for the new bundled agent while preserving explicit user overrides.
   - Run `node --test test/kit.test.mjs`.
   - Apply locally with `node kit.mjs update --no-pull --offline` (or `node kit.mjs repair-herdr` for Herdr placement only), then restart Pi so `~/.pi/agent/settings.json` takes effect.
