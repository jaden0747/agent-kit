# Agent Kit

Personal Pi config kit (`kit.mjs`, `lib/*.mjs`, `kit.json`, `resources/`, `test/`). Runs on Node native TS + `node:test` with no install; root `package.json` is dev-only (typecheck), no runtime `dependencies`.

## References (read before editing that area)

- `references/subagents-and-herdr.md` — `resources/agents/*.md`, Herdr TUI tabs (`configureHerdrTabs`), `resources/herdrTemplates/`, subagent routing/lazy-loading.
- `references/extensions-and-ui.md` — `resources/extensions/*.ts`, `lib/` helpers, TS constraints, TUI/cursor safety, lazy tools, extension tests.
- `references/installer-and-resources.md` — `kit.mjs`, `lib/*.mjs`, `doctor.mjs`, `kit.json`, resource roots/whitelist, pinned plugins, skills rules.

## Always

- Check: `npm run check` (typecheck + tests; needs `npm ci` once). Tests alone: `node --test test/*.test.mjs` (or targeted `test/<name>.test.mjs`).
- Apply locally: `node kit.mjs update --no-pull --offline` (or `node kit.mjs repair-herdr`), then restart Pi.
- Do not edit `resources/extensions/orca-*.ts`, Orca skills (`orca-*`, `orchestration`), or capture `herdr-agent-state.ts` unless asked.
- Never commit secrets, auth/runtime state, or machine-specific paths.
