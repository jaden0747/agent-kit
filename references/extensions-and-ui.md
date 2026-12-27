# Extensions, UI & TypeScript

- **Structure**: Keep `resources/extensions/*.ts` as thin Pi wiring; put pure logic/formatting in `resources/extensions/lib/**/*.ts`. `lib/` must not import `../<ext>.ts` or mutate Pi TUI directly.
- **Node native TS (`tsconfig.json`)**: No build step. Must obey `strict`, `erasableSyntaxOnly` (no `enum`, `namespace`, or parameter properties), `verbatimModuleSyntax` (`import type` for types), and explicit `.ts` extensions on relative TS imports.
- **Typecheck**: `npm ci && npm run typecheck` (`tsc -p .`, dev-only; Pi packages pinned to `kit.json` `pi` in `package.json` `devDependencies`). `tsconfig.json` uses `module: preserve` + `moduleResolution: bundler` because without a `"type"` field `nodenext` treats `.ts` as CommonJS; bundler resolution does not enforce `.ts` extensions, so keep writing them. Fix real type holes; use a narrow `// @ts-expect-error <reason>` only for Pi typing gaps.
- **TUI safety**: Never call `tui.setShowHardwareCursor()` inside `render()` and never monkey-patch `tui.terminal.write` (rely on Pi's native DEC 2026 sync/cursor). Memoize layout/wrapping in animated 20 FPS widgets and clean up listeners across `session_start`/reloads.
- **Persistence**: Use `resources/extensions/lib/atomic-json.ts` for local JSON prefs/state and fall back safely on missing/corrupt files.
- **Lazy tools**: Use `resources/extensions/lib/lazy-tools.ts`. Defer only the currently active subset, never escalate restricted child tool sets on enable, drop the loader when none remain, and handle already-enabled tools cleanly.
- **Tests**: Use `test/pi-extension-harness.mjs` for hook/command/tool tests. Non-obvious test locations: statusline rendering → `test/extensions-safety-rails.test.mjs`; lazy loaders & navigation → `test/workflow.test.mjs`.
