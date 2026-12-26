# Agent Kit

Personal Pi config kit (`kit.mjs`, `kit.json`, `resources/`, `test/`). No root `package.json`; runs on Node native TS + `node:test`.

## References (read before editing that area)

- `references/subagents-and-herdr.md` — `resources/agents/*.md`, Herdr TUI tabs (`configureHerdrTabs`), `resources/herdrTemplates/`, subagent routing/lazy-loading.
- `references/extensions-and-ui.md` — `resources/extensions/*.ts`, `lib/` helpers, TS constraints, TUI/cursor safety, lazy tools, extension tests.
- `references/installer-and-resources.md` — `kit.mjs`, `doctor.mjs`, `kit.json`, resource roots/whitelist, pinned plugins, skills rules.

## Always

- Test: `node --test test/*.test.mjs` (or targeted `test/<name>.test.mjs`).
- Apply locally: `node kit.mjs update --no-pull --offline` (or `node kit.mjs repair-herdr`), then restart Pi.
- Do not edit `resources/extensions/orca-*.ts`, Orca skills (`orca-*`, `orchestration`), or capture `herdr-agent-state.ts` unless asked.
- Never commit secrets, auth/runtime state, or machine-specific paths.
