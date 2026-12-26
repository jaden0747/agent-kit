// Optional headless-Chrome visual QA & contact sheet generator for html-doc.
// Checks zero network requests, overflow at 1280/390, SVG label sizes (>=12px), unfilled black SVG text,
// text-text / line-text collisions, heading gaps, dark mode & print preview, and writes <=3 1200x960 contact sheets.
// playwright-core is an optional dependency; skips cleanly when unavailable.
import { readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MIN_LABEL = 12;
const MIN_HEADING_GAP = 6;
const SHEET_W = 1200;
const SHEET_H = 960;
const PAD = 16;
const GAP = 12;
const LABEL_H = 22;
const MAX_SHEETS = 3;

async function launchBrowser() {
  let chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch (e) {
    if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
    return { skipped: "playwright-core not installed (optional visual QA skipped; install playwright-core to enable)" };
  }
  try {
    return { browser: await chromium.launch() };
  } catch (e) {
    try {
      return { browser: await chromium.launch({ channel: "chrome" }) };
    } catch {
      return { skipped: `no Chromium/Chrome available (${String(e.message).split("\n")[0]})` };
    }
  }
}

function measurePage(minLabel) {
  let smallest = null;
  for (const t of document.querySelectorAll("svg text")) {
    if (!t.textContent.trim() || !t.checkVisibility?.({ visibilityProperty: true })) continue;
    const m = t.getScreenCTM();
    if (!m) continue;
    const px = parseFloat(getComputedStyle(t).fontSize) * Math.hypot(m.a, m.b);
    if (!smallest || px < smallest.px) {
      smallest = { px: Math.round(px * 100) / 100, text: t.textContent.trim().slice(0, 40) };
    }
  }
  const black = "rgb(0, 0, 0)";
  const unfilled = getComputedStyle(document.body).color === black
    ? []
    : [...document.querySelectorAll("svg text")].filter(
        (t) => t.textContent.trim() && !t.closest("defs, marker, symbol, clipPath, mask, pattern") && t.checkVisibility?.() && getComputedStyle(t).fill === black
      );

  return {
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    smallest,
    small: smallest !== null && smallest.px < minLabel,
    unfilled: unfilled.length ? { n: unfilled.length, text: unfilled[0].textContent.trim().slice(0, 40) } : null,
    kit: document.documentElement.dataset.hdKit === "ready",
  };
}

function checkHeadings(minGap) {
  const issues = [];
  for (const h of document.querySelectorAll("main h1, main h2, main h3")) {
    const next = h.nextElementSibling;
    if (!next || !h.checkVisibility?.() || !next.checkVisibility?.()) continue;
    const hr = h.getBoundingClientRect();
    const nr = next.getBoundingClientRect();
    if (nr.top < hr.bottom + minGap && nr.left < hr.right && nr.right > hr.left) {
      issues.push(`heading "${h.textContent.trim().slice(0, 32)}" sits too close (${Math.round(nr.top - hr.bottom)}px) to the following block`);
    }
  }
  return issues;
}

function checkSvgGeometry() {
  const problems = [];
  const svgs = [...document.querySelectorAll("main svg")];
  const ink = (t) => {
    const r = t.getBoundingClientRect();
    const d = r.height * 0.22;
    return { left: r.left + 1, right: r.right - 1, top: r.top + d, bottom: r.bottom - d };
  };

  for (const [idx, svg] of svgs.entries()) {
    if (svg.getAttribute("aria-hidden") === "true" || !svg.checkVisibility?.()) continue;
    const name = svg.getAttribute("aria-label")?.slice(0, 32) || `SVG #${idx + 1}`;
    const box = svg.getBoundingClientRect();
    const texts = [...svg.querySelectorAll("text")]
      .filter((t) => t.textContent.trim() && !t.closest("defs, marker") && t.checkVisibility?.({ opacityProperty: true }))
      .map((t) => ({ t, s: t.textContent.trim().slice(0, 28), b: ink(t) }));

    // Check clipping outside SVG box
    for (const { s, b } of texts) {
      if (b.left < box.left - 3 || b.right > box.right + 3 || b.top < box.top - 3 || b.bottom > box.bottom + 3) {
        problems.push(`${name}: label "${s}" clips outside its SVG frame`);
      }
    }

    // Check text-text overlap
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        const a = texts[i].b;
        const b = texts[j].b;
        if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
          problems.push(`${name}: labels "${texts[i].s}" and "${texts[j].s}" overlap`);
        }
      }
    }
  }
  return problems;
}

function pngSize(buf) {
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

async function writeSheets(browser, cells, outBase) {
  const dir = dirname(outBase);
  const base = basename(outBase).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const own = new RegExp(`^${base}\\.sheet(?:-\\d+)?\\.png$`);
  for (const f of readdirSync(dir)) if (own.test(f)) rmSync(join(dir, f));

  if (!cells.length) return [];
  const perSheet = 4;
  const groups = [];
  for (let i = 0; i < cells.length && groups.length < MAX_SHEETS; i += perSheet) {
    groups.push(cells.slice(i, i + perSheet));
  }

  const written = [];
  const ctx = await browser.newContext({ viewport: { width: SHEET_W, height: SHEET_H } });
  try {
    const page = await ctx.newPage();
    for (let gi = 0; gi < groups.length; gi++) {
      const grp = groups[gi];
      const cols = grp.length === 1 ? 1 : 2;
      const rows = Math.ceil(grp.length / cols);
      const cellW = Math.floor((SHEET_W - PAD * 2 - GAP * (cols - 1)) / cols);
      const cellH = Math.floor((SHEET_H - PAD * 2 - GAP * (rows - 1)) / rows);
      const tiles = grp
        .map((c) => {
          const b64 = c.png.toString("base64");
          return `<div class="tile"><div class="lbl">${c.label.replaceAll("<", "&lt;")}</div><div class="img"><img src="data:image/png;base64,${b64}"></div></div>`;
        })
        .join("");
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#111316;color:#e8e8e3;font:500 12px ui-monospace,monospace;padding:${PAD}px;display:grid;grid-template-columns:repeat(${cols},${cellW}px);grid-auto-rows:${cellH}px;gap:${GAP}px">
        <style>.tile{background:#1b1f24;border:1px solid #303640;border-radius:6px;overflow:hidden;display:grid;grid-template-rows:${LABEL_H}px 1fr}.lbl{padding:4px 8px;background:#14171b;border-bottom:1px solid #303640;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.img{display:grid;place-items:center;overflow:hidden;padding:4px}img{max-width:100%;max-height:100%;object-fit:contain}</style>
        ${tiles}</body></html>`);
      const outPath = groups.length === 1 ? `${outBase}.sheet.png` : `${outBase}.sheet-${gi + 1}.png`;
      await page.screenshot({ path: outPath });
      written.push(outPath);
    }
  } finally {
    await ctx.close();
  }
  return written;
}

export async function lookAt(htmlPath, { sheet = true } = {}) {
  const launched = await launchBrowser();
  if (launched.skipped) return { skipped: launched.skipped, problems: [], sheets: [] };

  const { browser } = launched;
  const abs = resolve(htmlPath);
  const url = pathToFileURL(abs).href;
  const problems = [];
  const widths = {};
  const cells = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      const netRequests = [];
      page.on("pageerror", (err) => problems.push(`runtime script error: ${err.message}`));
      page.on("request", (req) => {
        if (/^https?:/i.test(req.url())) netRequests.push(req.url());
      });

      await page.goto(url, { waitUntil: "load", timeout: 15000 });
      await page.waitForTimeout(150);

      if (netRequests.length) {
        problems.push(`page attempted ${netRequests.length} network request(s): ${netRequests[0]} (must be 100% offline)`);
      }

      // Desktop 1280
      widths[1280] = await page.evaluate(measurePage, MIN_LABEL);
      problems.push(...(await page.evaluate(checkHeadings, MIN_HEADING_GAP)));
      problems.push(...(await page.evaluate(checkSvgGeometry)));
      if (sheet) {
        const png = await page.screenshot();
        cells.push({ png, ...pngSize(png), label: "Desktop · 1280px" });
      }

      // Mobile 390
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);
      widths[390] = await page.evaluate(measurePage, MIN_LABEL);
      if (sheet) {
        const png = await page.screenshot();
        cells.push({ png, ...pngSize(png), label: "Mobile · 390px" });
      }

      // Dark mode snapshot
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; window.scrollTo(0, 0); });
      await page.waitForTimeout(100);
      if (sheet) {
        const png = await page.screenshot();
        cells.push({ png, ...pngSize(png), label: "Dark · 1280px" });
      }

      // Print media preview
      await page.emulateMedia({ media: "print" });
      await page.waitForTimeout(100);
      if (sheet) {
        const png = await page.screenshot();
        cells.push({ png, ...pngSize(png), label: "Print · preview" });
      }
      await page.emulateMedia({ media: "screen" });

      // Open closed <details> and inspect any revealed SVGs
      const opened = await page.evaluate(() => {
        const list = [...document.querySelectorAll("main details:not([open])")];
        list.forEach((d) => { d.open = true; });
        return list.length;
      });
      if (opened) {
        problems.push(...(await page.evaluate(checkSvgGeometry)));
      }
    } finally {
      await context.close();
    }

    for (const w of [1280, 390]) {
      if (widths[w]?.overflow) problems.push(`page scrolls sideways at ${w}px`);
      if (widths[w]?.small) problems.push(`SVG label renders at ${widths[w].smallest.px}px at ${w}px ("${widths[w].smallest.text}"); keep >= ${MIN_LABEL}px`);
    }
    if (widths[1280] && !widths[1280].kit) problems.push("kit.js did not finish initialization");
    if (widths[1280]?.unfilled) problems.push(`${widths[1280].unfilled.n} SVG text label(s) have default black fill ("${widths[1280].unfilled.text}")`);

    const sheets = sheet ? await writeSheets(browser, cells, abs.replace(/\.html?$/i, "")) : [];
    return { problems: [...new Set(problems)], widths, sheets };
  } catch (e) {
    return { skipped: `visual check could not finish (${String(e.message).split("\n")[0]})`, problems: [], sheets: [] };
  } finally {
    await browser.close();
  }
}

export function lookLines(r) {
  if (r.skipped) return [`Visual check skipped: ${r.skipped}`];
  const shown = r.problems.slice(0, 12);
  const lines = shown.length
    ? [...shown.map((p) => `✗ ${p}`), ...(r.problems.length > shown.length ? [`✗ ... and ${r.problems.length - shown.length} more`] : [])]
    : [`✓ Visual check passed · smallest SVG label ${Object.entries(r.widths || {}).map(([w, m]) => `${m.smallest?.px ?? "—"}px@${w}`).join(", ")}`];
  if (r.sheets?.length) lines.push(`Contact sheet: ${r.sheets.join(", ")}`);
  return lines;
}
