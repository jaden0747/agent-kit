import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  createRepairWidgetComponent,
  formatProviderName,
  formatRepairStatusLine,
  formatRepairVerb,
  NAV_REPAIR_FRAME_MS,
  NAV_REPAIR_FRAMES,
  NAV_REPAIR_WIDGET_KEY,
  navRepairFrame,
} from "../resources/extensions/lib/navigation-animation.ts";

const graphify = { provider: "graphify", mode: "update", cwd: "/workspace", startedAt: 1_000 };
const crg = { provider: "crg", mode: "build", cwd: "/workspace", startedAt: 800 };

test("navRepairFrame progresses every 120ms, wraps, and clamps negative elapsed time", () => {
  assert.equal(NAV_REPAIR_WIDGET_KEY, "kit-navigation-repair");
  assert.equal(NAV_REPAIR_FRAME_MS, 120);
  assert.deepEqual(NAV_REPAIR_FRAMES, ["◇──◇──◇", "◈──◇──◇", "◆──◈──◇", "◈──◆──◈", "◇──◈──◆", "◇──◇──◈"]);
  assert.equal(navRepairFrame(-120), NAV_REPAIR_FRAMES[0]);

  for (const [index, frame] of NAV_REPAIR_FRAMES.entries()) {
    const start = index * NAV_REPAIR_FRAME_MS;
    assert.equal(navRepairFrame(start), frame);
    assert.equal(navRepairFrame(start + NAV_REPAIR_FRAME_MS - 1), frame);
  }
  const cycleMs = NAV_REPAIR_FRAMES.length * NAV_REPAIR_FRAME_MS;
  assert.equal(navRepairFrame(cycleMs), NAV_REPAIR_FRAMES[0]);
  assert.equal(navRepairFrame(cycleMs + NAV_REPAIR_FRAME_MS), NAV_REPAIR_FRAMES[1]);
});

test("formatRepairVerb and formatProviderName give the status labels", () => {
  assert.deepEqual(["build", "update", "rebuild"].map(formatRepairVerb), ["Building", "Updating", "Rebuilding"]);
  assert.deepEqual(["graphify", "crg"].map(formatProviderName), ["graphify", "code-review-graph"]);
});

test("formatRepairStatusLine summarizes repairs in input order and times the oldest", () => {
  assert.equal(formatRepairStatusLine([graphify], 5_000, 80), "◈──◆──◈  Updating graphify… (4s)");
  assert.equal(
    formatRepairStatusLine([graphify, crg], 5_000, 80),
    "◇──◇──◈  Updating graphify, building code-review-graph… (4s)",
  );
  assert.equal(
    formatRepairStatusLine([graphify, crg], 4_900, 80),
    "◇──◈──◆  Updating graphify, building code-review-graph… (4s)",
  );
  assert.equal(
    formatRepairStatusLine([{ ...crg, mode: "rebuild" }], 700, 80),
    "◇──◇──◇  Rebuilding code-review-graph… (0s)",
  );
});

test("formatRepairStatusLine styles the pulse and elapsed time and clips to visible width", () => {
  const repairs = [graphify, crg];
  const style = {
    fg(color, text) {
      assert.ok(color === "accent" || color === "muted" || color === "dim");
      return `\x1b[${color === "accent" ? 36 : 90}m${text}\x1b[39m`;
    },
  };
  const plain = formatRepairStatusLine(repairs, 5_000, 80);
  const styled = formatRepairStatusLine(repairs, 5_000, 80, style);
  assert.equal(styled, "\x1b[36m◇──◇──◈\x1b[39m  Updating graphify, building code-review-graph… \x1b[90m(4s)\x1b[39m");
  assert.equal(stripVTControlCharacters(styled), plain);

  for (let width = 1; width < visibleWidth(plain); width++) {
    const clipped = formatRepairStatusLine(repairs, 5_000, width, style);
    assert.ok(visibleWidth(clipped) <= width, `exceeded width ${width}`);
    assert.equal(stripVTControlCharacters(clipped), stripVTControlCharacters(formatRepairStatusLine(repairs, 5_000, width)));
  }
  assert.equal(formatRepairStatusLine([], 5_000, 80, style), "");
  assert.equal(formatRepairStatusLine(repairs, 5_000, 0, style), "");
  assert.equal(formatRepairStatusLine(repairs, 5_000, -1, style), "");
});

test("createRepairWidgetComponent memoizes by frame, seconds, summary, and width and can invalidate", () => {
  let now = graphify.startedAt;
  let repairs = [graphify];
  const widget = createRepairWidgetComponent(() => repairs, { now: () => now });

  const initial = widget.render(80);
  assert.deepEqual(initial, ["◇──◇──◇  Updating graphify… (0s)"]);
  now += NAV_REPAIR_FRAME_MS - 1;
  repairs = [{ ...graphify, cwd: "/another-workspace" }];
  assert.strictEqual(widget.render(80), initial);

  now++;
  const nextFrame = widget.render(80);
  assert.notStrictEqual(nextFrame, initial);
  assert.deepEqual(nextFrame, ["◈──◇──◇  Updating graphify… (0s)"]);

  now += NAV_REPAIR_FRAME_MS * NAV_REPAIR_FRAMES.length * 2;
  const nextSecond = widget.render(80);
  assert.notStrictEqual(nextSecond, nextFrame);
  assert.deepEqual(nextSecond, ["◈──◇──◇  Updating graphify… (1s)"]);

  repairs = [{ ...graphify, mode: "rebuild" }];
  const nextSummary = widget.render(80);
  assert.notStrictEqual(nextSummary, nextSecond);
  assert.deepEqual(nextSummary, ["◈──◇──◇  Rebuilding graphify… (1s)"]);

  const narrow = widget.render(12);
  assert.notStrictEqual(narrow, nextSummary);
  assert.ok(visibleWidth(narrow[0]) <= 12);
  assert.strictEqual(widget.render(12), narrow);

  widget.invalidate();
  const rebuilt = widget.render(12);
  assert.notStrictEqual(rebuilt, narrow);
  assert.deepEqual(rebuilt, narrow);
  assert.deepEqual(widget.render(0), []);

  repairs = [];
  assert.deepEqual(widget.render(80), []);
});
