// Optional: PLAYWRIGHT_CORE=/path/to/playwright-core node --test test/html-doc-interactive.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { renderDocument } from "../resources/skills/html-doc/kit/render.mjs";

const require = createRequire(import.meta.url);
const source = `---
title: Queue incidents
archetype: explanation
---
## Journey

\`\`\`hd-flow replay="edges" label="Job path" caption="A job crosses three boundaries."
p: Producer
q [ref=queue]: Queue
c: Consumer
s: Storage
p -> q: Publish
q -> c: Deliver
c -> s: Store
\`\`\`

Inspect the [queue]{ref=queue}.

## Incidents

<div class="filter-bar" data-filter-group="incidents"><input type="search" aria-label="Incident"><button data-filter-tag="all">All</button><button data-filter-tag="high">High</button><span class="filter-count"></span></div>

<p data-filter-item="incidents" data-tags="high">Timeout</p>

<p data-filter-item="incidents" data-tags="low">Malformed</p>

<p data-filter-item="incidents" data-tags="high">Full</p>

## Backpressure

:::depth eli5
Slow down.
:::

:::depth deep
Limit inflight work.
:::

:::fold What if the queue fills?
Throttle.
:::
`;

test("offline interactions: replay, filtering, linked focus, depth and fold", async (t) => {
  let chromium;
  try {
    ({ chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core"));
  } catch (error) {
    if (process.env.PLAYWRIGHT_CORE || error.code !== "MODULE_NOT_FOUND") throw error;
    return t.skip("optional playwright-core not installed");
  }
  const browser = await chromium.launch({ channel: process.env.HTML_DOC_BROWSER || "chrome" });
  t.after(() => browser.close());
  const result = renderDocument(source, { sourcePath: "widgets.doc.md" });
  assert.deepEqual(result.errors, []);
  for (const [width, reducedMotion] of [[390, "reduce"], [1280, "no-preference"]]) {
    await t.test(`${width}px / ${reducedMotion}`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 840 }, reducedMotion });
      page.setDefaultTimeout(3000);
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      await page.clock.install();
      await page.setContent(result.html);
      const $ = selector => page.locator(selector);
      const step = () => $(".hd-cap li:visible").innerText();
      assert.match(await step(), /Publish/);
      await $("[data-play]").click();
      await page.clock.fastForward(1700);
      assert.match(await step(), /Deliver/);
      await $("[data-play]").click();
      await page.clock.fastForward(2000);
      assert.match(await step(), /Deliver/);
      await $(".hd-player input").press("End");
      assert.match(await step(), /Store/);
      await $('[data-go="-1"]').click();
      assert.match(await step(), /Deliver/);
      const duration = await $(".hd-e").first().evaluate(el => getComputedStyle(el).transitionDuration);
      assert.equal(duration === "0s", reducedMotion === "reduce");
      await $(".hd-ref").focus();
      assert.equal(await $("svg .is-lit").count(), 1);
      await $('[data-filter-tag="high"]').click();
      assert.equal(await $(".filter-count").innerText(), "2 / 3");
      await $('input[type="search"]').fill("malformed");
      assert.equal(await $("[data-filter-item]:visible").count(), 0);
      await $('[data-filter-tag="all"]').click();
      assert.equal(await $("[data-filter-item]:visible").innerText(), "Malformed");
      assert.equal(await $('[data-depth="deep"]').isVisible(), false);
      await $('[data-set-depth="deep"]').press("Enter");
      assert.equal(await $('[data-depth="deep"]').isVisible(), true);
      assert.equal(await $('[data-depth="eli5"]').isVisible(), false);
      await $("summary").press("Enter");
      assert.equal(await $("details[open]").count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      assert.deepEqual(errors, []);
      await page.close();
    });
  }
});
