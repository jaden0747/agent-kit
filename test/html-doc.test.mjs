import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractSource, outlineDocument, renderDocument } from "../resources/skills/html-doc/kit/render.mjs";
import { files } from "../kit.mjs";

const RENDER_CLI = resolve("resources/skills/html-doc/kit/render.mjs");

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "html-doc-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SAMPLE_SRC = `<!DOCTYPE html>
<html lang="en" data-archetype="lecture-notes">
<head>
  <title>Cache Coherency Notes</title>
  <link rel="stylesheet" href="kit.css" data-hd-kit>
</head>
<body>
  <main>
    <header class="doc-head">
      <p class="eyebrow">Systems · Lecture 4</p>
      <h1>Read-through caches cut p99 latency by 8x</h1>
      <p class="lead">See <a href="#fig-flow">Fig. 99</a> for the request path.</p>
    </header>

    <section class="has-margin" id="core">
      <h2>Core mechanism</h2>
      <p>Requests check memory first.<hd-sidenote label="TTL">Default TTL is 60 seconds.</hd-sidenote></p>

      <hd-callout kind="def" title="Hit ratio" id="def-hit">
        <p>Fraction of reads served without touching disk.</p>
      </hd-callout>

      <hd-callout kind="theorem" title="Little's Law">
        <p>Average concurrency equals arrival rate times average latency.</p>
      </hd-callout>

      <hd-code lang="ts" file="src/cache.ts" highlight="1,3">
        function check<T>(a: T[], b: number): boolean {
          return a.length < b && b > 0;
        }
      </hd-code>

      <figure id="fig-flow">
        <hd-flow dir="LR" label="Client reads API which queries Redis before Postgres">
          <hd-node id="c">Client</hd-node>
          <hd-node id="a" kind="key" sub="api">API</hd-node>
          <hd-node id="r" kind="hot">Redis</hd-node>
          <hd-node id="p" kind="store">Postgres</hd-node>
          <hd-edge from="c" to="a" label="GET"/>
          <hd-edge from="a" to="r" label="hit" style="hot"/>
          <hd-edge from="a" to="p" label="miss" style="dashed"/>
        </hd-flow>
        <figcaption><span class="fig-n">Fig. 7</span>Hits avoid Postgres completely.</figcaption>
      </figure>

      <figure>
        <div class="kpis">
          <div class="kpi">
            <span class="hd-label">Hit rate</span>
            <span class="val">94<span class="unit">%</span></span>
            <hd-waffle value="94" note="6 misses" label="94 of 100 reads hit"></hd-waffle>
          </div>
          <div class="kpi">
            <span class="hd-label">Latency</span>
            <hd-bars unit="ms" max="10" label="Hit 1ms vs miss 9ms">
              <hd-bar value="1" hot>hit</hd-bar>
              <hd-bar value="9">miss</hd-bar>
            </hd-bars>
          </div>
        </div>
        <figcaption><span class="fig-n">Fig. 8</span>Measured over 7 days.</figcaption>
      </figure>

      <figure>
        <hd-stack unit="%" label="Latency breakdown">
          <hd-bar value="70" hot>Network</hd-bar>
          <hd-bar value="30">Decode</hd-bar>
        </hd-stack>
        <figcaption><span class="fig-n">Fig. 9</span>Network dominates.</figcaption>
      </figure>

      <article class="recipe">
        <div class="recipe-head"><h3><span class="recipe-n">Recipe 9</span>Add jitter</h3></div>
      </article>
    </section>

    <section class="sources">
      <p>Reference: <a href="https://example.com/spec">Caching Spec</a></p>
    </section>
  </main>
</body>
</html>`;

test("compiles full semantic document offline with auto-numbering, raw code escaping, and inlined kit", () => {
  const res = renderDocument(SAMPLE_SRC);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.report.archetype, "lecture-notes");
  assert.equal(res.report.register, "paper");
  assert.equal(res.report.figures, 3);
  assert.equal(res.report.codeBlocks, 1);

  // Default register injected on <html>
  assert.match(res.html, /<html[^>]*data-register="paper"/);
  // Kit CSS, JS, and SVG defs inlined
  assert.match(res.html, /<style data-hd-kit>/);
  assert.match(res.html, /<script data-hd-kit>/);
  assert.match(res.html, /id="hd-ah"/);
  // Auto-numbering and #fig-flow cross-ref rewritten
  assert.match(res.html, /<a href="#fig-flow">Fig\. 1<\/a>/);
  assert.match(res.html, /<span class="fig-n">Fig\. 1<\/span>/);
  assert.match(res.html, /<span class="fig-n">Fig\. 2<\/span>/);
  assert.match(res.html, /<span class="fig-n">Fig\. 3<\/span>/);
  assert.match(res.html, /<span class="chip info def-n">Def\. 1<\/span>/);
  assert.match(res.html, /<span class="chip info thm-n">Theorem 1<\/span>/);
  assert.match(res.html, /<span class="recipe-n">Recipe 1<\/span>/);
  // Raw code inside <hd-code> safely escaped and highlighted
  assert.match(res.html, /<span class="hl">function check&lt;T&gt;/);
  assert.match(res.html, /a\.length &lt; b &amp;&amp; b &gt; 0;/);
  // Reference <a href="https://..."> preserved
  assert.match(res.html, /href="https:\/\/example\.com\/spec"/);
});

test("rejects external network asset URLs to guarantee 100% offline documents", () => {
  const withFont = SAMPLE_SRC.replace(
    '<link rel="stylesheet" href="kit.css" data-hd-kit>',
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">\n<link rel="stylesheet" href="kit.css" data-hd-kit>'
  );
  const r1 = renderDocument(withFont);
  assert.ok(r1.errors.some((e) => /external network URL/.test(e)));

  const withCssImport = SAMPLE_SRC.replace(
    "</head>",
    '<style>@import url("https://cdn.example.com/a.css");</style></head>'
  );
  const r2 = renderDocument(withCssImport);
  assert.ok(r2.errors.some((e) => /external @import/.test(e)));

  const withScript = SAMPLE_SRC.replace("</body>", '<script src="https://cdn.example.com/x.js"></script></body>');
  const r3 = renderDocument(withScript);
  assert.ok(r3.errors.some((e) => /external network URL/.test(e)));
});

test("catches structural, metadata, accessibility, and custom-tag errors", () => {
  const bad = `<!DOCTYPE html>
<html data-archetype="unknown" data-register="neon">
<head><title></title><link rel="stylesheet" href="kit.css" data-hd-kit></head>
<body>
  <main>
    <div id="dup"><span>unclosed</div>
    <div id="dup"></div>
    <a href="#missing-fig">Fig. 1</a>
    <hd-bars label="bad"><hd-bar value="-5">neg</hd-bar></hd-bars>
    <hd-waffle value="120" label="bad"></hd-waffle>
    <hd-flow label="bad"><hd-node id="a">A</hd-node><hd-edge from="a" to="ghost"/></hd-flow>
  </main>
</body></html>`;
  const res = renderDocument(bad);
  assert.ok(res.errors.some((e) => /data-archetype="unknown"/.test(e)));
  assert.ok(res.errors.some((e) => /data-register="neon"/.test(e)));
  assert.ok(res.errors.some((e) => /non-empty <title>/.test(e)));
  assert.ok(res.errors.some((e) => /duplicate id="dup"/.test(e)));
  assert.ok(res.errors.some((e) => /negative/.test(e)));
  assert.ok(res.errors.some((e) => /integer from 0 to 100/.test(e)));
  assert.ok(res.errors.some((e) => /unknown to="ghost"/.test(e)));
});

test("warns on skipped headings, banned fonts, and uncaptioned figures", () => {
  const src = `<!DOCTYPE html>
<html data-archetype="cheatsheet">
<head>
  <title>Quick Ref</title>
  <link rel="stylesheet" href="kit.css" data-hd-kit>
  <style>body { font-family: Inter, sans-serif; }</style>
</head>
<body>
  <main>
    <h1>Title</h1>
    <h3>Skipped h2</h3>
    <figure><svg viewBox="0 0 100 40" aria-label="box"><rect width="100" height="40"/></svg></figure>
  </main>
</body></html>`;
  const res = renderDocument(src);
  assert.deepEqual(res.errors, []);
  assert.ok(res.warnings.some((w) => /Inter\/Roboto\/Arial/.test(w)));
  assert.ok(res.warnings.some((w) => /skips from <h1> to <h3>/.test(w)));
  assert.ok(res.warnings.some((w) => /no <figcaption>/.test(w)));
});

test("CLI compiles .src.html to standalone .html and supports --lint", (t) => {
  const dir = makeTempDir(t);
  const srcPath = join(dir, "demo.src.html");
  const outPath = join(dir, "demo.html");
  writeFileSync(srcPath, SAMPLE_SRC, "utf8");

  const lintOut = execFileSync(process.execPath, [RENDER_CLI, srcPath, "--lint"], { encoding: "utf8" });
  assert.match(lintOut, /✓ lint passed/);

  const buildOut = execFileSync(process.execPath, [RENDER_CLI, srcPath, "--no-check"], { encoding: "utf8" });
  assert.match(buildOut, /✓ .*demo\.html/);
  const html = readFileSync(outPath, "utf8");
  assert.match(html, /<style data-hd-kit>/);
  assert.match(html, /<script data-hd-kit>/);

  // Default run invokes look.mjs (either passes Playwright check or skips cleanly if not installed)
  const fullOut = execFileSync(process.execPath, [RENDER_CLI, srcPath], { encoding: "utf8" });
  assert.match(fullOut, /Visual check (passed|skipped)/);
});

test("catches missing SVG aria-label and broken #fig cross-references", () => {
  const src = `<!DOCTYPE html>
<html data-archetype="definition">
<head><title>Term</title><link rel="stylesheet" href="kit.css" data-hd-kit></head>
<body>
  <main>
    <h1>Term</h1>
    <p>See <a href="#no-such-fig">Fig. 1</a>.</p>
    <figure><svg viewBox="0 0 100 40"><rect width="100" height="40"/></svg><figcaption><span class="fig-n">Fig. 1</span>Box</figcaption></figure>
  </main>
</body></html>`;
  const res = renderDocument(src);
  assert.ok(res.errors.some((e) => /aria-label/.test(e)));
  assert.ok(res.errors.some((e) => /does not match any numbered <figure/.test(e)));
});

test("lays out bidirectional <hd-flow> edges across columns and numbers <hd-callout kind=\"example\" numbered>", () => {
  const src = `<!DOCTYPE html>
<html data-archetype="explanation">
<head><title>Bidirectional Flow</title><link rel="stylesheet" href="kit.css" data-hd-kit></head>
<body>
  <main>
    <h1>Two-way cache flow</h1>
    <hd-callout kind="example" numbered title="Cache trace"><p>Trace.</p></hd-callout>
    <figure>
      <hd-flow dir="LR" label="Client, CDN, and Origin exchange requests and responses">
        <hd-node id="client">Client</hd-node>
        <hd-node id="cdn" kind="key">CDN</hd-node>
        <hd-node id="origin" kind="store">Origin</hd-node>
        <hd-edge from="client" to="cdn" label="GET"/>
        <hd-edge from="cdn" to="client" label="hit" style="hot"/>
        <hd-edge from="cdn" to="origin" label="miss" style="dashed"/>
        <hd-edge from="origin" to="cdn" label="304" style="dashed"/>
      </hd-flow>
      <figcaption><span class="fig-n">Fig. 1</span>Bidirectional lanes stay separate.</figcaption>
    </figure>
  </main>
</body></html>`;
  const res = renderDocument(src);
  assert.deepEqual(res.errors, []);
  assert.match(res.html, /<span class="chip ok ex-n">Example 1<\/span>/);
  // Three nodes must receive three distinct X coordinates (3 layers, not collapsed to column 0)
  const xs = [...res.html.matchAll(/class="hd-n[^"]*" transform="translate\((\d+) (\d+)\)"/g)].map((m) => Number(m[1]));
  assert.equal(xs.length, 3);
  assert.ok(xs[0] < xs[1] && xs[1] < xs[2], `expected strictly increasing x layers, got ${JSON.stringify(xs)}`);
});

test("resources/skills/html-doc passes kit.mjs supported resource scanner", () => {
  const found = [...files(resolve("resources/skills/html-doc"), ".agents/skills")].map((p) => p.replaceAll("\\", "/"));
  assert.ok(found.includes("SKILL.md"));
  assert.ok(found.includes("kit/kit.css"));
  assert.ok(found.includes("kit/defs.svg"));
  assert.ok(found.includes("kit/render.mjs"));
  assert.ok(found.includes("kit/look.mjs"));
  assert.ok(found.includes("references/archetypes/cheatsheet.md"));
});

test("supports --outline, --extract, auto .html->.src.html resolution, and generated-file notice", (t) => {
  const dir = makeTempDir(t);
  const srcPath = join(dir, "sample.src.html");
  const outPath = join(dir, "sample.html");
  writeFileSync(srcPath, SAMPLE_SRC, "utf8");

  // Outline directly on source
  const out = outlineDocument(SAMPLE_SRC, "sample.src.html");
  assert.match(out, /Source: sample\.src\.html \(\d+ lines · lecture-notes \/ paper\)/);
  assert.match(out, /<section#core>/);
  assert.match(out, /<figure#fig-flow> <hd-flow>/);
  assert.match(out, /<hd-callout#def-hit kind="def">/);
  assert.match(out, /<hd-code lang="ts" file="src\/cache\.ts">/);

  // Compile and verify generated-file banner
  execFileSync(process.execPath, [RENDER_CLI, srcPath, "--no-check"], { encoding: "utf8" });
  const compiled = readFileSync(outPath, "utf8");
  assert.match(compiled, /<!-- html-doc:source=sample\.src\.html — DO NOT EDIT THIS COMPILED FILE/);

  // CLI --outline passed the compiled .html auto-resolves to sibling .src.html
  const cliOutline = execFileSync(process.execPath, [RENDER_CLI, "--outline", outPath], { encoding: "utf8" });
  assert.match(cliOutline, /Source: .*sample\.src\.html/);
  assert.match(cliOutline, /<figure#fig-flow> <hd-flow>/);

  // Extract strips kit CSS/JS/defs back to clean source when .src.html is absent
  const extracted = extractSource(compiled);
  assert.ok(extracted);
  assert.match(extracted, /<link rel="stylesheet" href="kit\.css" data-hd-kit>/);
  assert.doesNotMatch(extracted, /<style data-hd-kit>/);
  assert.doesNotMatch(extracted, /<script data-hd-kit>/);
  assert.doesNotMatch(extracted, /html-doc:source=/);
  const recompiled = renderDocument(extracted);
  assert.deepEqual(recompiled.errors, []);

  // CLI --extract writes clean .src.html
  const orphanDir = makeTempDir(t);
  const orphanHtml = join(orphanDir, "orphan.html");
  const orphanSrc = join(orphanDir, "orphan.src.html");
  writeFileSync(orphanHtml, compiled, "utf8");
  const exOut = execFileSync(process.execPath, [RENDER_CLI, "--extract", orphanHtml], { encoding: "utf8" });
  assert.match(exOut, /✓ extracted editable source/);
  assert.match(readFileSync(orphanSrc, "utf8"), /<link rel="stylesheet" href="kit\.css" data-hd-kit>/);
});

const SAMPLE_MD = `---
title: B-Tree vs LSM-Tree Indexing
archetype: explanation
register: editorial
eyebrow: Storage Engines · Architecture
lead: B-Trees update pages in place; LSM-Trees buffer writes sequentially. See [Fig. 1](#fig-write).
meta: Comparative guide | Offline
tldr: Choose B-Trees for point reads and LSM-Trees for write-heavy streams.
---

\`\`\`hd-flow id="fig-write" dir="LR" label="Write path for B-Tree and LSM-Tree" caption="B-Trees mutate pages in place; LSM-Trees append sequentially."
c: Client
bt [key]: B-Tree | 4KB pages
wal [hot]: WAL | Sequential log
sst [store]: SSTables | Immutable
c -> bt: In-place
c -> wal: Append [hot]
wal --> sst: Flush
\`\`\`

## 01 · Latency | Random writes dominate B-Tree cost {#latency}

Press [[Ctrl]]+[[P]] to print. Writes flush to [WAL]{ref=wal}.^[Note: Sequential I/O avoids seeks.]

\`\`\`hd-bars id="fig-lat" unit="ms" label="Latency comparison" caption="Random writes take 3x longer than sequential writes."
Point Read: 2
Sequential Write: 4
Random Write: 12 [hot]
\`\`\`

| Metric | B-Tree | LSM-Tree |
|---|---|---|
| Write Speed | {warn:Random I/O} | {ok:Sequential} |
| Point Read | {ok:Fast} | {warn:Bloom + levels} |

## 02 · Implementation | Minimal MemTable flush {#impl}

\`\`\`ts file="src/memtable.ts" highlight="2" caption="Sorted flush."
function flush<K>(items: K[]): boolean {
  return items.length > 0 && items.length < 1000;
}
\`\`\`

:::def Write Amplification {#def-wa}
Ratio of physical bytes written to logical bytes written.
:::

:::pitfall B-Tree Page Splits
Splitting full leaves triggers cascading parent updates.
:::

## 03 · Self-Check | Verify your intuition {#quiz}

:::fold Why do LSM deletes use tombstones?
SSTables are immutable, so deletes append a **tombstone** reclaimed at compaction.
:::

## Sources

[Database Internals](https://example.com/db) · Illustrative latency figures.
`;

test("compiles Markdown-first (.doc.md) into identical standalone offline HTML with auto-TOC, chips, charts, and --outline", (t) => {
  const dir = makeTempDir(t);
  const mdPath = join(dir, "btree.doc.md");
  const outPath = join(dir, "btree.html");
  writeFileSync(mdPath, SAMPLE_MD, "utf8");

  const res = renderDocument(SAMPLE_MD, { filePath: mdPath });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.report.archetype, "explanation");
  assert.equal(res.report.register, "editorial");
  assert.equal(res.report.figures, 2);
  assert.equal(res.report.codeBlocks, 1);

  assert.match(res.html, /<nav class="hd-toc" data-layout="side"/);
  assert.match(res.html, /<a href="#fig-write">Fig\. 1<\/a>/);
  assert.match(res.html, /<span class="chip warn">Random I\/O<\/span>/);
  assert.match(res.html, /<span class="chip ok">Sequential<\/span>/);
  assert.match(res.html, /<kbd>Ctrl<\/kbd>\+<kbd>P<\/kbd>/);
  assert.match(res.html, /<span class="hd-ref" data-ref="wal" tabindex="0">WAL<\/span>/);
  assert.match(res.html, /<span class="hd-sidenote" role="note">/);
  assert.match(res.html, /<span class="hl">  return items\.length &gt; 0 &amp;&amp; items\.length &lt; 1000;<\/span>/);
  assert.match(res.html, /<span class="chip info def-n">Def\. 1<\/span>/);
  assert.match(res.html, /<details class="fold"><summary>Why do LSM deletes use tombstones\?<\/summary>/);

  // CLI compiles .doc.md -> .html with source banner and auto-resolves --outline from .html
  const buildOut = execFileSync(process.execPath, [RENDER_CLI, mdPath, "--no-check"], { encoding: "utf8" });
  assert.match(buildOut, /✓ .*btree\.html/);
  const compiled = readFileSync(outPath, "utf8");
  assert.match(compiled, /<!-- html-doc:source=btree\.doc\.md — DO NOT EDIT THIS COMPILED FILE/);

  const outline = execFileSync(process.execPath, [RENDER_CLI, "--outline", outPath], { encoding: "utf8" });
  assert.match(outline, /Source: .*btree\.doc\.md \(\d+ lines · md · explanation \/ editorial\)/);
  assert.match(outline, /```hd-flow id="fig-write"/);
  assert.match(outline, /```hd-bars id="fig-lat"/);
  assert.match(outline, /:::def Write Amplification/);
  assert.match(outline, /:::fold Why do LSM deletes use tombstones\?/);
  assert.match(outline, /table \(2 rows\)/);
});

test("inline widget scripts preserve blank lines after a raw HTML block", () => {
  const script = `<script>\nconst n = 1;\n\nif (n < 2) console.log(n);\n</script>`;
  const md = `---\ntitle: Search\narchetype: cheatsheet\n---\n## Results\n\n<div>Search</div>\n${script}\n\nDone.`;
  const r = renderDocument(md, { sourcePath: "search.doc.md" });
  assert.deepEqual(r.errors, []);
  assert.ok(r.html.includes(script));
  assert.match(r.html, /<p>Done\.<\/p>/);
});

test("flow replay builds a player from edge order without changing static flows", () => {
  const md = `---
title: Jobs
archetype: explanation
---
## Work
\`\`\`hd-flow replay="edges" label="Jobs" caption="Workers poll."
a: Worker
b: Queue
a -> b: Poll & wait
b -> a: Reply
\`\`\``;
  const render = (source) => renderDocument(source, { sourcePath: "jobs.doc.md" });
  const r = render(md);
  assert.deepEqual(r.errors, []);
  assert.match(r.html, /<figure class="hd-steps">/);
  assert.match(r.html, /<path [^>]*data-s="2"/);
  assert.match(r.html, /data-n="1\/2">Worker → Queue: Poll &amp; wait/);
  assert.match(r.html, /data-n="2\/2">Queue → Worker: Reply/);
  assert.doesNotMatch(render(md.replace('replay="edges"', "")).html, /<div class="hd-player">/);
});

test("crowded branch labels move into a transition key without losing conditions", () => {
  const r = renderDocument(`---
title: Outcomes
archetype: explanation
---
## Result
\`\`\`hd-flow dir="TB" label="Results" caption="Retry only on temporary failure."
a: Check
b: Retry
c: Stop
a -> b: Temporary failure with budget left
a -> c: Permanent failure or exhausted budget
\`\`\``, { sourcePath: "result.doc.md" });
  assert.deepEqual(r.errors, []);
  assert.match(r.html, /<td>Check<\/td><td>Temporary failure with budget left<\/td><td>Retry<\/td>/);
  assert.match(r.html, /<td>Permanent failure or exhausted budget<\/td>/);
  assert.doesNotMatch(r.html, /<text class="hd-el"/);
});

test("explanation warns once per 100+ word prose run, excluding folded notes", () => {
  const paragraph = "word ".repeat(50);
  const check = (body) => {
    const md = `---\ntitle: Retry\narchetype: explanation\n---\n\n## Recovery\n\n${body}`;
    const r = renderDocument(md, { sourcePath: "retry.doc.md" });
    assert.deepEqual(r.errors, []);
    return r.warnings.filter((w) => w.includes("consecutive prose"));
  };
  assert.equal(check([paragraph, paragraph, paragraph].join("\n\n")).length, 1);
  assert.equal(check(`${paragraph}\n\n### Retry\n\n${paragraph}\n\n:::fold Details\n${paragraph.repeat(3)}\n:::`).length, 0);
});

test("html-doc-writer subagent definition is synced by kit.mjs with lean isolated frontmatter", () => {
  const agents = [...files(resolve("resources/agents"), ".pi/agent/agents")].map((p) => p.replaceAll("\\", "/"));
  assert.ok(agents.includes("html-doc-writer.md"));
  const body = readFileSync(resolve("resources/agents/html-doc-writer.md"), "utf8");
  assert.match(body, /^name:\s*html-doc-writer$/m);
  assert.match(body, /^model:\s*antigravity-acp\/gemini-helium$/m);
  assert.match(body, /^thinking:\s*low$/m);
  assert.match(body, /^systemPromptMode:\s*replace$/m);
  assert.match(body, /^inheritSkills:\s*false$/m);
  assert.match(body, /^defaultContext:\s*fresh$/m);
});

test("md.mjs supports single-line :::kpi items inside :::kpis without swallowing following sections", () => {
  const md = `---
title: KPI Grid Test
archetype: feature-map
---

## 01 · Overview | Footprint {#sec-a}

:::kpis
:::kpi Plugins | 10 | pinned
:::kpi Skills | 16 | shared
:::

After KPIs.

## 02 · Next | Following Section {#sec-b}

Body text.
`;
  const r = renderDocument(md, { sourcePath: "kpi.doc.md" });
  assert.deepEqual(r.errors, []);
  const kpiBlock = r.html.match(/<div class="kpis">[\s\S]*?<\/div>\s*<p>After KPIs\.<\/p>/);
  assert.ok(kpiBlock, "kpis container should close cleanly before trailing paragraph");
  assert.equal((kpiBlock[0].match(/class="kpi"/g) || []).length, 2);
  assert.match(r.html, /<section id="sec-b">/);

  const outline = outlineDocument(md, "kpi.doc.md");
  assert.match(outline, /L8-11\s+:::kpis/);
  assert.match(outline, /## 02 · Next/);
});

test("md.mjs renders nested lists and indented fenced code blocks inside :::steps and avoids double-escaping &amp;", () => {
  const md = `---
title: Setup & Guide
archetype: cookbook
---

## 01 · Install & Verify | Run setup {#sec-install}

:::steps
1. **Install.** Pick your shell:
   - **Unix:**
     \`\`\`bash
     git clone repo && ./setup.sh
     \`\`\`
2. **Verify.** Run doctor.
:::

\`\`\`hd-flow id="fig-a" dir="LR" label="A & B flow" caption="Sync & verify."
a: Init & Setup | Node & Pi
b: Verify
a -> b: Check & Run
\`\`\`

:::pitfall Close Pi & Check Keys
Run \`doctor --keys\`.
:::
`;
  const r = renderDocument(md, { sourcePath: "steps.doc.md" });
  assert.deepEqual(r.errors, []);
  assert.equal((r.html.match(/&amp;amp;/g) || []).length, 0, "must not double-escape ampersands");
  assert.match(r.html, /<ol class="steps">/);
  assert.match(r.html, /<figure class="hd-code">[\s\S]*?data-lang="bash"[\s\S]*?git clone repo &amp;&amp; \.\/setup\.sh/);
  assert.match(r.html, /Close Pi &amp; Check Keys/);
  assert.match(r.html, /Node &amp; Pi/);
  assert.match(r.html, /Check &amp; Run/);
});

test("md.mjs preserves inline code inside sidenotes and pipes inside GFM tables", () => {
  const md = `---
title: Sidenotes & Pipes
archetype: lecture-notes
---

## 01 · Core | Sidenotes and tables {#sec-core}

Every frame paints into \`Screen\`.^[Layer note: Look at \`include/ftxui/\` and \`operator|\` in **C++**.]

| Term | Syntax | Notes |
|---|---|---|
| Pipe | \`text("Hi") | bold\` | Uses \`operator|\` |
| Escaped | a \\| b | Literal pipe \\| ok |
`;
  const r = renderDocument(md, { sourcePath: "sidenote-pipe.doc.md" });
  assert.deepEqual(r.errors, []);
  assert.equal(r.html.includes("undefined"), false, "sidenote code spans must not become undefined");
  assert.match(r.html, /<span class="hd-sidenote" role="note"><span class="hd-sidenote-lbl">1 · Layer note<\/span>Look at <code>include\/ftxui\/<\/code> and <code>operator\|<\/code> in <strong>C\+\+<\/strong>\.<\/span>/);
  const rows = r.html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1].match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal((row.match(/<td\b/g) || []).length, 3, `expected 3 cells in ${row}`);
  }
  assert.match(rows[0], /<code>text\(&quot;Hi&quot;\) \| bold<\/code>/);
  assert.match(rows[1], /<td>a \| b<\/td>/);
  assert.match(r.html, /\.has-margin\s*\{[^}]*max-width:\s*calc\(var\(--measure\)\s*\+\s*19rem\)/);
});

test("multiple hd-flow blocks may reuse local node IDs, size boxes to fit subtitles, and custom hd-svg injects defs.svg", () => {
  const md = `---
title: SVG & Flow Regression
archetype: explanation
---

## 01 · Flows | Reusable node IDs and custom SVG defs {#sec-svg}

\`\`\`hd-flow id="fig-1" dir="LR" label="First flow" caption="First flow."
a: Raw Stdin Bytes | termios raw mode
b [key]: Component Tree | OnEvent + OnRender
a -> b: OnEvent
\`\`\`

\`\`\`hd-flow id="fig-2" dir="TB" label="Second flow" caption="Second flow reusing node IDs."
a: Pass 1 | ComputeRequirement()
b [hot]: Pass 2 | SetBox(box)
a -> b: sizes
\`\`\`

<figure id="fig-custom">
<div class="frame">
<svg class="hd-svg" viewBox="0 0 320 80" aria-label="Custom SVG using kit classes">
  <path class="hd-e" d="M120 40 H200"/>
  <g class="hd-n" transform="translate(10 10)"><rect class="sh" width="110" height="60" rx="6"/><text x="55" y="30">A</text></g>
  <g class="hd-n is-key" transform="translate(200 10)"><rect class="sh" width="110" height="60" rx="6"/><text x="55" y="30">B</text></g>
</svg>
</div>
<figcaption><span class="fig-n">Fig. 3</span>Custom SVG gets kit defs automatically.</figcaption>
</figure>
`;
  const r = renderDocument(md, { sourcePath: "flows.doc.md" });
  assert.deepEqual(r.errors, []);
  assert.match(r.html, /<marker id="hd-ah"/, "defs.svg must be injected");
  // Dynamic NODE_W must grow beyond default 160 for 20-char subtitles like ComputeRequirement()
  const rectWidths = [...r.html.matchAll(/<rect class="sh" width="(\d+)" height="66"/g)].map((m) => Number(m[1]));
  assert.ok(rectWidths.some((w) => w >= 176), `expected widened hd-flow node width, got ${rectWidths}`);

  // Custom-only SVG (no hd-flow) must still trigger defs.svg injection
  const customOnly = `---
title: Custom SVG Only
archetype: explanation
---

## 01 · Diagram | Custom SVG defs {#sec-custom}

<figure id="fig-only">
<div class="frame">
<svg class="hd-svg" viewBox="0 0 240 60" aria-label="Simple arrow">
  <path class="hd-e" d="M20 30 H220"/>
</svg>
</div>
<figcaption><span class="fig-n">Fig. 1</span>Arrow uses #hd-ah.</figcaption>
</figure>
`;
  const r2 = renderDocument(customOnly, { sourcePath: "custom-only.doc.md" });
  assert.deepEqual(r2.errors, []);
  assert.match(r2.html, /<marker id="hd-ah"/, "custom .hd-e SVG without hd-flow must still inject defs.svg");
});
