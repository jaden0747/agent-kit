import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createMockContext,
  createMockPi,
  createMockTheme,
  installPiModuleStubs,
  setStubMatchesKey,
} from "./pi-extension-harness.mjs";

installPiModuleStubs();

const { TokenCounter, compact, parseVimMode, renderStackedStatusline, renderStatusline, renderVimModeBadge } = await import(
  "../resources/extensions/lib/statusline.ts"
);
const { quotaLabel } = await import("../resources/extensions/lib/quota.ts");
const { collectTotals } = await import("../resources/extensions/lib/powerline/session-context.ts");
const {
  CachepointIdleTracker,
  cachepointWindow,
  effectiveRetention,
  formatIdleElapsed,
  parseCachepointMinTokens,
} = await import("../resources/extensions/lib/cachepoint-idle.ts");
const { dashboard } = await import("../resources/extensions/lib/dashboard.ts");
const {
  createGlowBorderPainter,
  getPromptGlowState,
  installGlow,
  isWorkingGlowMode,
  starSpinnerFrame,
  toolActivity,
} = await import("../resources/extensions/lib/prompt-glow.ts");
const { default: vscodePowerlineExtension } = await import("../resources/extensions/vscode-powerline.ts");

function collectTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.startsWith("orca-")) {
      results.push(full);
    }
  }
  return results.sort();
}

test("all first-party extension TypeScript files pass Node erasable-syntax check", () => {
  const root = join(import.meta.dirname, "..", "resources", "extensions");
  const tsFiles = collectTsFiles(root);
  assert.ok(tsFiles.length >= 15, `expected at least 15 first-party TS files, found ${tsFiles.length}`);
  for (const file of tsFiles) {
    assert.doesNotThrow(
      () => execFileSync(process.execPath, ["--input-type=module", "--check"], {
        input: stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" }),
        stdio: "pipe",
      }),
      `node --check failed for ${file}`,
    );
  }
});

test("statusline TokenCounter eases values, tracks pulse lifecycle, and compact formats counts", () => {
  assert.equal(compact(0), "0");
  assert.equal(compact(999), "999");
  assert.equal(compact(1_500), "1.5k");
  assert.equal(compact(12_400), "12k");
  assert.equal(compact(2_500_000), "2.5M");

  const counter = new TokenCounter();
  assert.equal(counter.sync(0, 1000), false);
  assert.equal(counter.value(1000), 0);
  assert.equal(counter.active(1000), false);

  assert.equal(counter.sync(1000, 1000), true);
  assert.equal(counter.active(1200), true);
  assert.ok(counter.value(1400) > 150 && counter.value(1400) < 1000);
  assert.ok(counter.pulse(1500) > 0 && counter.pulse(1500) < 1);

  assert.equal(counter.value(3000), 1000);
  assert.equal(counter.pulse(3500), undefined);
  assert.equal(counter.active(3500), false);
});

test("stacked footer keeps activity and context visible on narrow terminals", () => {
  const theme = createMockTheme();
  const state = {
    path: "agent-kit", branch: "main", dirty: true, diff: { added: 3, removed: 1 },
    model: "a-very-long-model-name-that-will-not-fit", thinking: "high", percent: 42,
    tokens: 84_123, maximum: 200_000,
    vimMode: "insert", running: true, outcome: "Done",
  };
  const text = (width, overrides) =>
    renderStackedStatusline(width, theme, { ...state, ...overrides }).map(stripVTControlCharacters);
  const rows = text(40);
  assert.match(rows[0], /INSERT.*Running/);
  assert.equal(rows[1], " ctx 84,123 / 200,000 (42%)");
  assert.equal(rows[2], " agent-kit · main* · +3 −1");
  assert.match(text(40, { compacting: true })[0], /Compacting/);
  assert.equal(text(20).length, 2);
  assert.equal(text(20)[1], " 84,123 / 200,000");
  for (const width of [0, 1, 8, 20, 24, 40, 59]) {
    assert.ok(text(width).every((line) => line.length <= width));
  }
});

test("renderStatusline formats full, narrow, and no-model states without overflowing width", () => {
  const theme = createMockTheme();
  const baseState = {
    path: "/Users/dev/workspace/agent-kit",
    branch: "feature/clean-code",
    dirty: true,
    statuses: ["syncing"],
    elapsed: "12.4s",
    performance: "48 tok/s · 200 out",
    diff: { added: 42, removed: 7 },
    tools: 3,
    agents: 1,
    sparkline: "▁▃▅▇",
    outcome: "Done",
    idle: { text: " Compact in 45s", shortText: " 45s", tone: "amber" },
    model: "claude-sonnet-4",
    provider: "anthropic",
    thinking: "medium",
    tokens: 45_000,
    maximum: 200_000,
    percent: 22.5,
    autoOff: false,
    totals: { input: 30_000, output: 15_000, cost: 0.14, latestCacheHit: 82 },
    quotas: [{ minutes: 300, left: 72, reset: Date.now() + 3_600_000 }],
    firstTokenMs: 420,
  };

  for (const width of [20, 48, 60, 80, 100, 120, 140, 200]) {
    const lines = renderStatusline(width, theme, baseState);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(
        stripVTControlCharacters(line).length,
        width,
        `statusline width mismatch at ${width}: got ${stripVTControlCharacters(line).length}`,
      );
    }
  }

  const [wideRow1, wideRow2] = renderStatusline(140, theme, baseState).map((l) => stripVTControlCharacters(l));
  assert.match(wideRow2, /anthropic\/claude-sonnet-4/);
  assert.match(wideRow2, /█+░+\s+45k\/200k \(23%\) │ ↑30k ↓15k/);
  assert.match(wideRow1, /✓ Done/);
  assert.match(wideRow1, /^ agent-kit · feature\/clean-code\* │ ⚡ 82% · \$0\.14/);
  assert.match(wideRow1, /\uf2db 1/);
  assert.match(wideRow1, /\uf0ad 3/);
  assert.match(wideRow2, /\uf252 5h .*72%/);
  const [insertTop, insertBottom] = renderStatusline(140, theme, { ...baseState, vimMode: "insert" })
    .map(stripVTControlCharacters);
  assert.match(insertTop, /INSERT.*agent-kit · feature\/clean-code\* │ ⚡ 82%/);
  assert.doesNotMatch(insertBottom, /INSERT/);
  const [machineTop, machineBottom] = renderStatusline(140, theme, {
    ...baseState, vimMode: "insert", machineName: "pi-box",
  }).map(stripVTControlCharacters);
  assert.match(machineTop, /INSERT.*│ pi-box │ agent-kit/);
  assert.doesNotMatch(machineBottom, /pi-box/);

  // Verify autoOff stays visible without flickering across standard widths and 18-char token strings.
  const autoOffState = {
    ...baseState,
    thinking: "medium",
    tokens: 180_000,
    maximum: 200_000,
    percent: 90,
    autoOff: true,
    totals: { input: 30_000, output: 15_000, cost: 0.14, latestCacheHit: 0 },
  };
  for (const width of [60, 65, 70, 72, 76, 78, 80, 82, 120]) {
    const [row1, row2] = renderStatusline(width, theme, autoOffState).map((l) => stripVTControlCharacters(l));
    assert.equal(row1.length, width);
    assert.equal(row2.length, width);
    assert.match(row2, /\uf05e/, `expected autoOff icon at width ${width}, got: ${row2}`);
  }
  const [, maxTokensRow1] = renderStatusline(200, theme, {
    ...autoOffState,
    tokens: 999_999,
    maximum: 999_999,
    percent: 100,
  }).map((l) => stripVTControlCharacters(l));
  assert.match(maxTokensRow1, /1000k\/1000k \(100%\) \uf05e/);
  const [warnRow1, warnRow2] = renderStatusline(120, theme, autoOffState).map((l) => stripVTControlCharacters(l));
  assert.match(warnRow2, /\uf05e/);
  assert.match(warnRow1, /⚡ 0%/);

  // Verify compacting with null percent never raw-slices "Compacting" mid-word.
  for (const width of [40, 42, 44, 46, 80]) {
    const [, row1] = renderStatusline(width, theme, {
      ...baseState,
      percent: null,
      tokens: null,
      compacting: true,
      outcome: undefined,
      elapsed: undefined,
      performance: undefined,
      idle: undefined,
    }).map((l) => stripVTControlCharacters(l));
    assert.equal(row1.length, width);
    assert.doesNotMatch(row1, /\bCompa(?!ct(ing|…))\w*/);
    assert.doesNotMatch(row1, /\bCompact(?!ing|…)\b/);
  }

  // Verify context meter expands before decorative thinking effort pips at tight widths.
  const [, meterPriorityRow1] = renderStatusline(80, theme, {
    ...baseState,
    vimMode: "normal",
    provider: "github-copilot",
    model: "claude-sonnet-4",
    thinking: "medium",
    tokens: 32_000,
    maximum: 200_000,
    percent: 16,
    outcome: "Done",
    elapsed: "4s",
    performance: undefined,
    firstTokenMs: undefined,
    idle: { text: "◇ Idle 12s", tone: "muted" },
  }).map((l) => stripVTControlCharacters(l));
  assert.equal(meterPriorityRow1.length, 80);
  assert.match(meterPriorityRow1, /16%\)? │ ↑30k ↓15k/);

  // Verify Stopped/Error outcomes, live sparkline, and estimated token counters.
  const [stoppedRow1] = renderStatusline(100, theme, { ...baseState, outcome: "Stopped" }).map((l) =>
    stripVTControlCharacters(l),
  );
  assert.match(stoppedRow1, /■ Stopped/);
  const [errorRow1] = renderStatusline(100, theme, { ...baseState, outcome: "Error" }).map((l) =>
    stripVTControlCharacters(l),
  );
  assert.match(errorRow1, /✕ Error/);
  const [runningRow1, runningRow2] = renderStatusline(120, theme, {
    ...baseState,
    outcome: undefined,
    elapsed: undefined,
    performance: "48 tok/s · 2.1s",
    sparkline: "▁▃▅▇",
    tokenEstimated: { input: true, output: true },
  }).map((l) => stripVTControlCharacters(l));
  assert.match(runningRow1, /48 tok\/s.*▁▃▅▇/);
  assert.match(runningRow2, /↑~30k ↓~15k/);

  // Verify empty path + git branch has no stray leading gap on Row 1.
  const [emptyPathRow2] = renderStatusline(80, theme, { ...baseState, path: "", branch: "main" }).map((l) =>
    stripVTControlCharacters(l),
  );
  assert.equal(emptyPathRow2.length, 80);
  assert.match(emptyPathRow2, /^ main\*/);

  // Verify out-of-range or malformed quotas do not throw and quotaLabel clamps safely.
  assert.doesNotThrow(() => {
    const [, badQuotaRow2] = renderStatusline(120, theme, {
      ...baseState,
      quotas: [
        { minutes: 300, left: -10 },
        { minutes: 300, left: 150 },
        { minutes: 300, left: Number.NaN },
        { minutes: 0, left: 50 },
        { minutes: 300, left: 64, reset: Date.now() + 3_600_000 },
      ],
    }).map((l) => stripVTControlCharacters(l));
    assert.match(badQuotaRow2, /\uf252 5h .*64%/);
  });
  assert.equal(quotaLabel({ minutes: 300, left: -10 }, Date.now()).bar, "▱▱▱▱▱");
  assert.equal(quotaLabel({ minutes: 300, left: 150 }, Date.now()).bar, "▰▰▰▰▰");

  // Verify quota drops its bar and credit detail when space is tight.
  const [, compactQuotaRow2] = renderStatusline(66, theme, {
    ...baseState,
    path: "~/agent-kit",
    branch: "main",
    totals: { input: 30_000, output: 15_000, cost: 0.14, latestCacheHit: 82 },
    quotas: [{ minutes: 43200, left: 15, detail: "285/1900", reset: Date.now() + 86_400_000 }],
  }).map((l) => stripVTControlCharacters(l));
  assert.equal(compactQuotaRow2.length, 66);
  assert.match(compactQuotaRow2, /\uf252 30d 15%/);
  assert.doesNotMatch(compactQuotaRow2, /285\/1900/);

  // Verify healthy usage quota windows sync with the active effort color while keeping the hourglass icon muted and amber/coral low-quota overrides.
  const effortTagged = [];
  const styledQuota = [];
  const effortTheme = {
    ...theme,
    style: (text, opts) => {
      styledQuota.push({ text, opts });
      return text;
    },
    getThinkingBorderColor: (level) => (text) => {
      effortTagged.push({ level, text });
      return text;
    },
  };
  for (const level of ["high", "low"]) {
    effortTagged.length = 0;
    styledQuota.length = 0;
    renderStatusline(200, effortTheme, {
      ...baseState,
      thinking: level,
      quotas: [
        { minutes: 60, left: 8, reset: Date.now() + 3_600_000 },
        { minutes: 300, left: 20, reset: Date.now() + 3_600_000 },
        { minutes: 10080, left: 72, reset: Date.now() + 86_400_000 },
      ],
    });
    const iconEntry = styledQuota.find((entry) => entry.text === "\uf252 ");
    assert.deepEqual(iconEntry?.opts?.fg, { r: 163, g: 169, b: 181 }, `expected quota icon to stay muted for thinking=${level}`);
    assert.ok(
      effortTagged.some((entry) => entry.level === level && /7d .*72%/.test(entry.text)),
      `expected healthy 7d quota label to use effort color for thinking=${level}`,
    );
    const amberEntry = styledQuota.find((entry) => /5h .*20%/.test(entry.text));
    assert.deepEqual(amberEntry?.opts?.fg, { r: 255, g: 200, b: 117 }, `expected <=25% quota to stay amber for thinking=${level}`);
    const coralEntry = styledQuota.find((entry) => /1h .*8%/.test(entry.text));
    assert.deepEqual(coralEntry?.opts?.fg, { r: 255, g: 119, b: 106 }, `expected <=10% quota to stay coral for thinking=${level}`);
  }

  const gptSolText = renderStatusline(120, theme, { ...baseState, model: "gpt-6.2-sol", provider: "devmate" })
    .map((l) => stripVTControlCharacters(l))
    .join("\n");
  assert.match(gptSolText, /devmate\/GPT-6\.2 Sol/);

  // Verify no-model hint boundary widths never chop "/model" into "/mode".
  const noModelState = {
    ...baseState,
    model: undefined,
    outcome: undefined,
    elapsed: undefined,
    performance: undefined,
    firstTokenMs: undefined,
    idle: undefined,
  };
  const [, noModel28] = renderStatusline(28, theme, noModelState).map((l) => stripVTControlCharacters(l));
  assert.equal(noModel28.length, 28);
  assert.doesNotMatch(noModel28, /\/mode\b/);
  assert.match(noModel28, /No model · \/login/);
  const [, noModel29] = renderStatusline(29, theme, noModelState).map((l) => stripVTControlCharacters(l));
  assert.equal(noModel29.length, 29);
  assert.match(noModel29, /No model · \/login or \/model/);

  const noModelLines = renderStatusline(40, theme, { ...baseState, model: undefined });
  assert.match(stripVTControlCharacters(noModelLines[1]), /No model/);
  assert.match(stripVTControlCharacters(noModelLines[0]), /✓ Done/);
  assert.match(stripVTControlCharacters(noModelLines[0]), /agent-kit/);

  // Verify unsupported cache telemetry (null) shows dimmed n/a while unset (undefined) omits the badge.
  const [unsupportedCacheRow2] = renderStatusline(140, theme, {
    ...baseState,
    totals: { input: 30_000, output: 15_000, cost: 0.14, latestCacheHit: null },
  }).map((l) => stripVTControlCharacters(l));
  assert.equal(unsupportedCacheRow2.length, 140);
  assert.match(unsupportedCacheRow2, /⚡ n\/a/);

  const [unsetCacheRow2] = renderStatusline(140, theme, {
    ...baseState,
    totals: { input: 30_000, output: 15_000, cost: 0.14 },
  }).map((l) => stripVTControlCharacters(l));
  assert.equal(unsetCacheRow2.length, 140);
  assert.doesNotMatch(unsetCacheRow2, /⚡/);

  assert.deepEqual(renderStatusline(0, theme, baseState), ["", ""]);
});

test("collectTotals distinguishes cache hit, 0% miss, unsupported cache metrics, and no-reply states", () => {
  const makeCtx = (entries, model = { provider: "antigravity-acp", id: "gemini-4-neon", api: "acp" }) => ({
    model,
    sessionManager: {
      getEntries: () => entries,
      getBranch: () => entries,
    },
  });

  // Unsupported / unexposed cache metrics (cacheRead=0, cacheWrite=0 with token usage) -> null.
  assert.equal(
    collectTotals(
      makeCtx([
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "antigravity-acp",
            model: "gemini-4-neon",
            usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 },
          },
        },
      ]),
    ).latestCacheHit,
    null,
  );

  // TotalTokens-only turn without cacheRead/cacheWrite also marks unsupported -> null.
  assert.equal(
    collectTotals(
      makeCtx([
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "antigravity-acp",
            model: "gemini-4-neon",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5000 },
          },
        },
      ]),
    ).latestCacheHit,
    null,
  );

  // Corroborated 0% cache miss (cacheRead=0, cacheWrite>0) -> 0.
  assert.equal(
    collectTotals(
      makeCtx([
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4",
            usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 800 },
          },
        },
      ], { provider: "anthropic", id: "claude-sonnet-4", api: "anthropic" }),
    ).latestCacheHit,
    0,
  );

  // Cache hit (cacheRead>0) -> percentage.
  assert.equal(
    collectTotals(
      makeCtx([
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "openai-codex",
            model: "gpt-6-luna",
            usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0 },
          },
        },
      ], { provider: "openai-codex", id: "gpt-6-luna", api: "responses" }),
    ).latestCacheHit,
    80,
  );

  // No reply yet, post-compaction, or switched model -> undefined.
  assert.equal(collectTotals(makeCtx([])).latestCacheHit, undefined);
  assert.equal(
    collectTotals(
      makeCtx([
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "antigravity-acp",
            model: "gemini-4-neon",
            usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
          },
        },
        { type: "compaction", usage: { input: 100, output: 50 } },
      ]),
    ).latestCacheHit,
    undefined,
  );
  assert.equal(
    collectTotals(
      makeCtx([
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4",
            usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ]),
    ).latestCacheHit,
    undefined,
  );
});

test("vim mode badge parses valid payloads, styles flat solid pills, and fits all widths", () => {
  const styles = [];
  const baseTheme = createMockTheme();
  const theme = {
    ...baseTheme,
    style: (text, opts) => {
      styles.push({ text, opts });
      return text;
    },
  };

  const expected = [
    ["normal", " NORMAL ", " N "],
    ["insert", " INSERT ", " I "],
    ["visual", " VISUAL ", " V "],
    ["visual-line", " V-LINE ", " VL "],
    ["visual-block", " V-BLOCK ", " VB "],
    ["replace", " REPLACE ", " R "],
    ["search", " SEARCH ", " / "],
  ];

  for (const [mode, fullLabel, shortLabel] of expected) {
    assert.equal(parseVimMode({ mode, previousMode: "insert" }), mode);
    styles.length = 0;
    assert.equal(renderVimModeBadge(theme, mode), fullLabel);
    assert.equal(styles[0].opts.bold, true);
    assert.deepEqual(styles[0].opts.fg, { r: 24, g: 24, b: 24 });
    assert.ok(styles[0].opts.bg);
    assert.equal(renderVimModeBadge(theme, mode, true), shortLabel);
  }

  // All mode badges track the active effort/thinking level theme color.
  const effortColors = {
    off: { r: 108, g: 118, b: 123 },
    minimal: { r: 104, g: 128, b: 141 },
    low: { r: 84, g: 137, b: 164 },
    medium: { r: 97, g: 133, b: 204 },
    high: { r: 151, g: 118, b: 229 },
    xhigh: { r: 222, g: 84, b: 193 },
    max: { r: 254, g: 84, b: 98 },
  };
  const effortTheme = {
    ...theme,
    colors: {
      ...theme.colors,
      thinkingOff: effortColors.off,
      thinkingMinimal: effortColors.minimal,
      thinkingLow: effortColors.low,
      thinkingMedium: effortColors.medium,
      thinkingHigh: effortColors.high,
      thinkingXhigh: effortColors.xhigh,
      thinkingMax: effortColors.max,
    },
  };
  for (const [level, expectedColor] of Object.entries(effortColors)) {
    for (const [mode] of expected) {
      styles.length = 0;
      renderVimModeBadge(effortTheme, mode, false, level);
      assert.deepEqual(styles[0].opts.bg, expectedColor, `${mode} badge should match thinking=${level}`);
    }
  }

  for (const bad of [null, undefined, "normal", {}, { mode: "command" }, { mode: 123 }, { mode: "toString" }]) {
    assert.equal(parseVimMode(bad), undefined);
  }

  const baseState = {
    path: "/Users/dev/workspace/agent-kit",
    branch: "main",
    dirty: true,
    statuses: [],
    elapsed: "4.2s",
    performance: "48 tok/s · 200 out",
    diff: { added: 12, removed: 3 },
    outcome: "Done",
    model: "claude-sonnet-4",
    provider: "anthropic",
    thinking: "medium",
    tokens: 45_000,
    maximum: 200_000,
    percent: 22.5,
    autoOff: false,
    totals: { input: 30_000, output: 15_000, cost: 0.14 },
  };

  for (const [mode, fullLabel, shortLabel] of expected) {
    const wide = stripVTControlCharacters(renderStatusline(120, theme, { ...baseState, vimMode: mode })[0]);
    assert.ok(wide.startsWith(` ${fullLabel}`), `expected top row to start with '${fullLabel}', got '${wide}'`);

    for (const width of [12, 20, 48, 80, 120]) {
      const lines = renderStatusline(width, theme, { ...baseState, vimMode: mode });
      assert.equal(lines.length, 2);
      for (const line of lines) {
        assert.ok(
          stripVTControlCharacters(line).length <= width,
          `statusline with vimMode=${mode} overflowed width ${width}: ${stripVTControlCharacters(line).length}`,
        );
      }
    }

    const narrow = stripVTControlCharacters(renderStatusline(20, theme, { ...baseState, vimMode: mode })[0]);
    assert.ok(narrow.startsWith(` ${shortLabel}`), `expected narrow top row to start with '${shortLabel}', got '${narrow}'`);
  }

  // Omitted when vimMode is undefined.
  const withoutVim = stripVTControlCharacters(renderStatusline(120, theme, baseState)[0]);
  assert.doesNotMatch(withoutVim, /NORMAL|INSERT|VISUAL|REPLACE|SEARCH/);

  // Shown even before a model is selected.
  const noModelTop = stripVTControlCharacters(
    renderStatusline(80, theme, { ...baseState, model: undefined, vimMode: "normal" })[0],
  );
  assert.ok(noModelTop.startsWith("  NORMAL "));

  // renderStatusline forwards state.thinking so the INSERT badge matches the effort color.
  styles.length = 0;
  renderStatusline(80, effortTheme, { ...baseState, thinking: "high", vimMode: "insert" });
  const insertStyle = styles.find((entry) => entry.text === " INSERT ");
  assert.ok(insertStyle, "expected INSERT badge style call");
  assert.deepEqual(insertStyle.opts.bg, effortColors.high);
});

test("cachepoint-idle helpers and tracker model retention, windows, Codex WS, and indicators", () => {
  assert.equal(parseCachepointMinTokens(["node", "pi", "--cachepoint-min-tokens=75000"]), 75_000);
  assert.equal(parseCachepointMinTokens(["node", "pi", "--cachepoint-min-tokens", "60000"]), 60_000);
  assert.equal(parseCachepointMinTokens(["node", "pi", "--cachepoint-min-tokens", "-5"]), 50_000);

  assert.equal(effectiveRetention({ provider: "anthropic" }, { PI_CACHE_RETENTION: "long" }), "long");
  assert.equal(effectiveRetention({ provider: "openai-codex" }, { PI_CACHE_RETENTION: "long" }), "short");
  assert.equal(
    effectiveRetention({ provider: "anthropic", compat: { supportsLongCacheRetention: false } }, { PI_CACHE_RETENTION: "long" }),
    "short",
  );

  assert.deepEqual(cachepointWindow("anthropic", "short"), { ttlMs: 300_000, deadlineMs: 240_000 });
  assert.deepEqual(cachepointWindow("anthropic", "long"), { ttlMs: 3_600_000, deadlineMs: 3_300_000 });
  assert.equal(formatIdleElapsed(45_000), "45s");
  assert.equal(formatIdleElapsed(125_000), "2m 05s");
  assert.equal(formatIdleElapsed(3_720_000), "1h 02m");

  const tracker = new CachepointIdleTracker(50_000, 8192);
  const { ctx } = createMockContext({ model: { provider: "openai-codex", id: "codex-1" } });

  // Codex WS path triggers response tracking on assistant message end
  tracker.onProviderRequest("openai-codex", false, 10_000);
  tracker.onAssistantMessageEnd(ctx, { provider: "openai-codex", stopReason: "stop" }, false);
  assert.equal(tracker.shouldTick(false, false, "openai-codex", 15_000), true);

  // Summarizing status takes precedence
  const summarizing = tracker.indicator({
    installed: true,
    running: false,
    compacting: false,
    provider: "openai-codex",
    cachepointStatus: "Summarizing history",
    now: 20_000,
  });
  assert.equal(summarizing?.tone, "aurora");

  // Below minTokens shows progress
  const belowMin = tracker.indicator({
    installed: true,
    running: false,
    compacting: false,
    provider: "openai-codex",
    tokens: 20_000,
    maximum: 200_000,
    now: 20_000,
  });
  assert.match(belowMin?.text ?? "", /20k\/50k/);

  // Within final minute before deadline shows urgent/amber countdown
  const countdown = tracker.indicator({
    installed: true,
    running: false,
    compacting: false,
    provider: "openai-codex",
    tokens: 80_000,
    maximum: 200_000,
    now: 242_000,
  });
  assert.equal(countdown?.tone, "orange");

  // Compacted result badge persists until next agent start
  tracker.onCompacted(100_000, 30_000);
  const compacted = tracker.indicator({ installed: true, running: false, compacting: false, provider: "openai-codex" });
  assert.match(compacted?.text ?? "", /✓ Compacted 100k → ~30k \(-70%\)/);

  tracker.onAgentStart();
  assert.equal(tracker.indicator({ installed: false, running: false, compacting: false }), undefined);
});

test("dashboard renders sanitized overview rows, scrolls, and closes on Escape", async () => {
  let overlay;
  let closed = false;
  const session = createMockContext({
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    thinkingLevel: "high",
    uiOverrides: {
      async custom(factory) {
        overlay = factory(
          { terminal: { rows: 10 }, requestRender() {} },
          session.theme,
          { matches: () => false },
          () => {
            closed = true;
          },
        );
      },
    },
  });

  await dashboard(session.ctx, {
    model: "claude\x1b[31m-sonnet-4",
    stats: {
      input: 12_000,
      output: 3_400,
      cost: 0.25,
      turns: 4,
      tools: 9,
      compactions: 1,
      reads: 8_000,
      reuse: 66.7,
      savings: 0.12,
      speed: 55.2,
    },
    turnsLeft: 3,
    auto: true,
    firstTokenMs: 310,
    diff: { added: 15, removed: 4 },
    quotas: [{ window: "5h", remaining: 0.8, reset: Date.now() + 1_800_000 }],
  });

  assert.ok(overlay);
  const rendered = overlay.render(50).map((l) => stripVTControlCharacters(l));
  assert.ok(rendered.length <= 10);
  assert.match(rendered[0], /Session overview/);
  assert.ok(rendered.some((l) => l.includes("claude-sonnet-4")));
  for (const line of rendered) {
    assert.ok(line.length <= 50, `dashboard line overflowed width 50: ${line.length}`);
  }

  setStubMatchesKey((data, key) => data === "DOWN" && key === "down");
  overlay.handleInput("DOWN");
  setStubMatchesKey((data, key) => data === "ESC" && key === "escape");
  overlay.handleInput("ESC");
  assert.equal(closed, true);
  setStubMatchesKey(null);
});

test("prompt-glow keeps fine gradients over SSH and in Windows Terminal but limits runs under tmux", () => {
  const snapshot = { mode: "THINKING", started: 0, elapsed: 800, active: true };
  function countRuns(env) {
    let runs = 0;
    const painter = createGlowBorderPainter({
      ...createMockTheme(),
      style(text) { runs++; return text; },
    }, env);
    assert.equal(painter.paintRule(160, 0, 160, snapshot, false, { edgeFade: true }), "─".repeat(160));
    return runs;
  }
  assert.ok(countRuns({ WT_SESSION: "test" }) > 30);
  assert.ok(countRuns({ TERM: "xterm-256color", SSH_TTY: "/dev/pts/1" }) > 30);
  assert.ok(countRuns({ WT_SESSION: "test", TMUX: "test" }) <= 30);
});

test("prompt-glow classifies toolActivity safely, renders gradients, and transitions installGlow modes", () => {
  assert.equal(toolActivity("read", { path: "/tmp/secret/\x1b[31mapp.ts" }), "Reading app.ts");
  assert.equal(toolActivity("bash", { command: "node --test test/kit.test.mjs" }), "Running tests");
  assert.equal(toolActivity("bash", { command: "git status" }), "Checking Git");
  assert.equal(toolActivity("bash", { command: "rg foo" }), "Searching files");
  assert.equal(toolActivity("bash", { command: "cargo build" }), "Building project");
  assert.equal(toolActivity("subagent"), "Delegating");
  assert.equal(toolActivity("custom_tool"), "Running tool");

  assert.equal(isWorkingGlowMode("THINKING"), true);
  assert.equal(isWorkingGlowMode("READY"), false);

  const theme = createMockTheme();
  const painter = createGlowBorderPainter(theme);
  const snapshot = { mode: "THINKING", started: 0, elapsed: 100, active: true };
  assert.equal(stripVTControlCharacters(painter.paintRule(10, 0, 20, snapshot, false)).length, 10);
  assert.equal(stripVTControlCharacters(painter.paintRule(10, 0, 20, snapshot, false, { edgeFade: true })).length, 10);
  assert.equal(stripVTControlCharacters(painter.paintText("hello", snapshot, 0.5, false)), "hello");

  // Distinct working modes produce distinct visual palettes and smooth 2D vertical gradients.
  const thinkingMid = painter.colorAt({ mode: "THINKING", started: 0, elapsed: 2000, active: true }, 0.5, false);
  const generatingMid = painter.colorAt({ mode: "GENERATING", started: 0, elapsed: 1100, active: true }, 0.5, false);
  const toolsMid = painter.colorAt({ mode: "TOOLS", started: 0, elapsed: 1300, active: true }, 0.5, false);
  assert.notDeepEqual(thinkingMid, generatingMid);
  assert.notDeepEqual(generatingMid, toolsMid);
  assert.notDeepEqual(
    painter.colorAt({ mode: "THINKING", started: 0, elapsed: 2000, active: true }, 0.45, false, { y: 0.1 }),
    painter.colorAt({ mode: "THINKING", started: 0, elapsed: 2000, active: true }, 0.45, false, { y: 0.9 }),
  );
  const blended = painter.colorAt(
    {
      mode: "TOOLS",
      started: 0,
      elapsed: 1300,
      active: true,
      transition: { from: "GENERATING", fromElapsed: 1100, progress: 0.5 },
    },
    0.5,
    false,
  );
  assert.notDeepEqual(blended, toolsMid);
  assert.notDeepEqual(blended, generatingMid);

  // Star spinner blooms at submit and continues cycling well past 1s.
  assert.equal(starSpinnerFrame(0, 0), "·");
  const lateFrames = new Set([0, 150, 300, 450, 600].map(dt => starSpinnerFrame(5000 + dt, 5000 + dt)));
  assert.ok(lateFrames.size >= 4, "expected star spinner to continue pulsing after 1s");

  const session = createMockContext({ thinkingLevel: "medium" });
  const setMode = installGlow(session.ctx, 100);
  assert.ok(setMode);
  for (const mode of ["THINKING", "GENERATING", "TOOLS", "COMPACTING", "WAITING", "ERROR", "READY"]) {
    setMode(mode, mode === "TOOLS" ? "Reading kit.mjs" : undefined);
    const lines = session.editorComponent.render(60);
    assert.equal(lines.length, 3);
  }
  assert.equal(getPromptGlowState()?.mode, "READY");
});

test("insert wave batches borders and manages timers across mode and FPS changes", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const timers = new Set();
  globalThis.setInterval = (fn, delay) => {
    const timer = { fn, delay, unref() {} };
    timers.add(timer);
    return timer;
  };
  globalThis.clearInterval = timer => timers.delete(timer);
  t.after(() => { globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear; });
  const session = createMockContext({ thinkingLevel: "high" });
  let calls = 0;
  session.ctx.ui.theme.style = text => { calls++; return text; };
  const glow = installGlow(session.ctx, 20);
  assert.ok(glow);
  const editor = session.editorComponent;
  const before = session.tui.renderRequests;
  glow.setInsertMode(true);
  glow.setInsertMode(true);
  assert.equal(session.tui.renderRequests, before + 1);
  assert.equal(timers.size, 1);
  assert.equal([...timers][0].delay, 50);
  const idleClock = getPromptGlowState();
  [...timers][0].fn();
  assert.equal(session.tui.renderRequests, before + 2);
  assert.equal(getPromptGlowState(), idleClock);
  assert.equal(editor.render(160)[0].length, 160);
  if (!process.env.TMUX)
    assert.ok(calls > 64 && calls < 320, `expected fine, batched borders, got ${calls} styles`);
  else
    assert.ok(calls <= 64, `expected batched borders, got ${calls} styles`);
  assert.equal(getPromptGlowState()?.active, false);
  glow.setFps(10);
  assert.equal(timers.size, 1);
  assert.equal([...timers][0].delay, 100);
  glow("THINKING");
  assert.equal(timers.size, 1);
  assert.equal(getPromptGlowState()?.active, true);
  const workingTimer = [...timers][0];
  glow.setInsertMode(false);
  assert.ok(timers.has(workingTimer));
  glow("WAITING");
  assert.equal(timers.size, 0);
  glow.setInsertMode(true);
  assert.equal(timers.size, 1);
  assert.equal(getPromptGlowState()?.mode, "WAITING");
  assert.equal(getPromptGlowState()?.active, false);
  for (const pulse of ["COMPLETE", "ERROR"]) {
    glow(pulse);
    glow.setInsertMode(pulse === "COMPLETE");
    assert.equal(timers.size, 1);
    now += 450;
    [...timers][0].fn();
    assert.equal(getPromptGlowState()?.mode, pulse);
    assert.equal(getPromptGlowState()?.active, true);
    now += 450;
    [...timers][0].fn();
    assert.equal(getPromptGlowState()?.mode, "READY");
    assert.equal(getPromptGlowState()?.active, false);
    assert.equal(timers.size, pulse === "COMPLETE" ? 1 : 0);
  }
  glow.setInsertMode(true);
  glow.setInsertMode(false);
  assert.equal(timers.size, 0);
  calls = 0;
  editor.render(160);
  assert.equal(calls, 0, "normal mode has no idle wave");
  glow.setInsertMode(true);
  glow.dispose();
  assert.equal(timers.size, 0);
});

test("vscode-powerline runs full lifecycle and registers commands without errors", async () => {
  const harness = createMockPi();
  vscodePowerlineExtension(harness.pi);
  for (const cmd of ["glow-fps", "glow-demo", "toggle-quota", "auto-compact", "dashboard"]) {
    assert.ok(harness.commands.has(cmd), `expected command /${cmd}`);
  }

  const session = createMockContext({ model: { provider: "anthropic", id: "claude-sonnet-4" } });
  await harness.emit("session_start", {}, session.ctx);
  await harness.emit("resources_discover", {}, session.ctx);
  assert.ok(session.footerComponent);
  assert.ok(session.editorComponent);

  await harness.emit("agent_start", {}, session.ctx);
  await harness.emit(
    "message_update",
    { assistantMessageEvent: { type: "text_delta", delta: "hello world" } },
    session.ctx,
  );
  await harness.emit("agent_end", { messages: [] }, session.ctx);

  const footerLines = session.footerComponent.render(90);
  assert.equal(footerLines.length, 2);

  await harness.emit("session_shutdown", {}, session.ctx);
  assert.equal(harness.busListenerCount(), 0);
  assert.equal(session.branchListenerCount, 0);
});

test("prompt-glow uses Apple Intelligence for THINKING and COMPACTING, and Refined Minimal for other phases", () => {
  const theme = createMockTheme();
  const painter = createGlowBorderPainter(theme);
  const effort = { r: 151, g: 118, b: 229 };

  // THINKING uses Apple Intelligence multi-hue liquid mesh across width (blue/violet/pink/peach).
  const thinking = { mode: "THINKING", started: 0, elapsed: 900, active: true, effortColor: effort };
  const samples = [0.1, 0.35, 0.6, 0.85].map((x) => painter.colorAt(thinking, x, false));
  const distinct = new Set(samples.map((c) => `${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)}`));
  assert.ok(distinct.size >= 3, `expected multi-hue Apple Intelligence gradient across width, got ${distinct.size}`);

  // COMPACTING keeps Apple Intelligence mirrored inward iridescent compression bloom.
  const compacting = { mode: "COMPACTING", started: 0, elapsed: 900, active: true, effortColor: effort };
  const compactSamples = [0.05, 0.25, 0.4, 0.5].map((x) => painter.colorAt(compacting, x, false));
  const compactDistinct = new Set(compactSamples.map((c) => `${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)}`));
  assert.ok(compactDistinct.size >= 3, `expected multi-hue iridescent compacting wave, got ${compactDistinct.size}`);
  assert.notDeepEqual(painter.colorAt(compacting, 0.05, false), painter.colorAt(compacting, 0.5, false));

  // 2D vertical wall varies smoothly along y without snapping.
  const wallTop = painter.colorAt(thinking, 0.1, false, { y: 0.1 });
  const wallBot = painter.colorAt(thinking, 0.1, false, { y: 0.9 });
  assert.notDeepEqual(wallTop, wallBot);

  // Other phases stay in Refined Minimal: distinct palettes and smooth crossfade out of THINKING.
  const gen = painter.colorAt({ ...thinking, mode: "GENERATING" }, 0.4, false);
  const tools = painter.colorAt({ ...thinking, mode: "TOOLS" }, 0.4, false);
  assert.notDeepEqual(gen, tools);

  const midCrossfade = painter.colorAt(
    { ...thinking, mode: "GENERATING", transition: { from: "THINKING", fromElapsed: 900, progress: 0.5 } },
    0.4,
    false,
  );
  assert.notDeepEqual(midCrossfade, painter.colorAt(thinking, 0.4, false));
  assert.notDeepEqual(midCrossfade, gen);

  // COMPLETE / ERROR settle cleanly into resting color with zero end-snap.
  const restColor = painter.colorAt({ mode: "READY", started: 0, elapsed: 0, active: false, effortColor: effort }, 0.5, false);
  for (const pulse of ["COMPLETE", "ERROR"]) {
    const startColor = painter.colorAt({ mode: pulse, started: 0, elapsed: 0, active: true, effortColor: effort }, 0.5, false);
    const endColor = painter.colorAt({ mode: pulse, started: 0, elapsed: 900, active: true, effortColor: effort }, 0.5, false);
    assert.deepEqual(startColor, restColor, `${pulse} should start from resting color`);
    assert.deepEqual(endColor, restColor, `${pulse} should settle back to resting color`);
  }
});
