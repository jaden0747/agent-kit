# Kit Reference (`references/kit.md`)

Everything you need to author a `.src.html` file. Do not read `kit/kit.css` or `kit/kit.js`.

## Minimal `.src.html` Shell

```html
<!DOCTYPE html>
<html lang="en" data-archetype="lecture-notes" data-register="paper">
<head>
  <meta charset="UTF-8">
  <title>Concise Document Title</title>
  <link rel="stylesheet" href="kit.css" data-hd-kit>
</head>
<body>
  <main>
    <header class="doc-head">
      <p class="eyebrow">Topic · Series</p>
      <h1>Main takeaway or subject title</h1>
      <p class="lead">One or two crisp sentences framing the scope.</p>
      <p class="meta"><span>Archetype</span><span>Scope or date</span></p>
      <p class="tldr"><strong>Summary:</strong> One-sentence takeaway for skimmers.</p>
    </header>

    <section id="sec-1">
      <div class="sec-head"><p class="hd-label caps">01 · Concept</p><h2>Takeaway heading</h2></div>
      <p>Body prose capped automatically at 65ch.</p>
    </section>

    <section class="sources" aria-label="Sources">
      <p class="hd-label caps">Sources</p>
      <p><code>path/to/file.ts:12–48</code> · Official spec or book reference.</p>
    </section>
  </main>
</body>
</html>
```

`render.mjs` automatically injects `charset`, `viewport`, inline SVG favicon, `kit.css`, `defs.svg` (when SVG markers/patterns are used), and `kit.js` (utility bar with Light/Dark toggle, Print, Expand all, copy buttons, TOC scrollspy, filters, steppers, linked refs).

If you omit `data-register`, `render.mjs` assigns the archetype's default (`paper`, `instrument`, `blueprint`, or `editorial`).

---

## Build-Time Semantic Tags (`<hd-*>`)

### 1. Callouts (`<hd-callout>`)
Kinds: `def`, `theorem`, `tip`, `warn`, `pitfall`, `note`, `example`.
`def` and `theorem` auto-number (`Def. 1`, `Theorem 1`); add `numbered` on `example` to number it too.

```html
<hd-callout kind="def" title="Idempotency" id="def-idem">
  <p>An operation <dfn>f</dfn> is idempotent when applying it twice yields the same state as applying it once.</p>
</hd-callout>

<hd-callout kind="pitfall" title="Retry storms">
  <p>Retrying non-idempotent POST requests without an idempotency key duplicates writes.</p>
</hd-callout>
```

### 2. Copyable Code Cards (`<hd-code>`)
Write raw code directly inside `<hd-code>` — **do not HTML-escape `<` or `&`**. Leading indentation is automatically stripped.

```html
<hd-code lang="ts" file="src/cache.ts" highlight="2,4-5" caption="Read-through cache lookup.">
async function getUser(id: string): Promise<User | null> {
  const hit = await redis.get(`user:${id}`);
  if (hit) return JSON.parse(hit);
  const row = await db.findUser(id);
  if (row) await redis.set(`user:${id}`, JSON.stringify(row), { EX: 60 });
  return row;
}
</hd-code>
```

### 3. Tufte Margin Sidenotes (`<hd-sidenote>`)
Inside a section with `class="has-margin"`, sidenotes float into the right margin on wide screens and collapse cleanly inline on narrow screens and print.

```html
<section class="has-margin" id="complexity">
  <p>Amortized insertion takes O(1) time.<hd-sidenote label="Proof note">Each doubling copies n elements after at least n/2 cheap inserts.</hd-sidenote></p>
</section>
```

### 4. Auto-Laid-Out Flow & Tree Diagrams (`<hd-flow>`)
Grid-routed SVG without manual coordinates. `dir="LR"` (default) or `dir="TB"`.
Node `kind`: omit (normal), `key` (accent border), `hot` (accent fill+border), `muted` (dashed), `store` (cylinder).
Edge `style`: omit (solid), `hot` (accent), `dashed` or `async` (dashed).
Supports `data-ref` and `data-s` on nodes and edges.

```html
<figure id="fig-pipeline">
  <hd-flow dir="LR" label="Client calls API which checks Redis before falling back to Postgres.">
    <hd-node id="c">Client</hd-node>
    <hd-node id="a" kind="key" sub="user-service">API</hd-node>
    <hd-node id="r" kind="hot" sub="TTL 60s">Redis</hd-node>
    <hd-node id="p" kind="store">Postgres</hd-node>
    <hd-edge from="c" to="a" label="GET /user"/>
    <hd-edge from="a" to="r" label="hit 1ms" style="hot"/>
    <hd-edge from="a" to="p" label="miss 9ms" style="dashed"/>
  </hd-flow>
  <figcaption><span class="fig-n">Fig. 1</span>94% of reads return from Redis in 1 ms.</figcaption>
</figure>
```

### 5. Data Tags (`<hd-bars>`, `<hd-waffle>`, `<hd-stack>`)
```html
<hd-bars unit="ms" max="10" label="Cache hit takes 1 ms versus 9 ms on miss">
  <hd-bar value="1" hot>hit</hd-bar>
  <hd-bar value="9">miss</hd-bar>
</hd-bars>

<hd-waffle value="94" note="6 misses" label="94 of 100 reads hit Redis"></hd-waffle>

<hd-stack unit="%" label="Time spent across pipeline stages">
  <hd-bar value="60" hot>Parse</hd-bar>
  <hd-bar value="25">Plan</hd-bar>
  <hd-bar value="15">Emit</hd-bar>
</hd-stack>
```

---

## Layout & Component Classes

| Pattern | Markup | Notes |
|---|---|---|
| Section nav (4+ sections) | `<nav class="hd-toc" data-layout="side"><div><a href="#s1">Intro</a><a class="sub" href="#s1a">Sub</a></div><span class="pos"></span></nav>` before `<main>` | Sticky top bar on narrow screens; fixed left rail on wide screens when `data-layout="side"` |
| Section opener | `<div class="sec-head"><p class="hd-label caps">01 · Core</p><h2>Takeaway</h2></div>` | 2-column label+heading with top hairline |
| Bento / cheatsheet grid | `<div class="bento dense"><article class="card">...</article></div>` | Add `.cols-2` for 2-col or `.span-2` on a wide `.card` |
| Side-by-side split | `<div class="split">...</div>` | Ideal for Example vs Non-Example, Formal vs Intuition |
| Recipe card | `<article class="recipe"><div class="recipe-head"><h3><span class="recipe-n">Recipe 1</span>Title</h3>...</div><div class="recipe-grid"><div class="recipe-box">...</div></div></article>` | Auto-numbers `.recipe-n` |
| Numbered steps | `<ol class="steps"><li><div>...</div></li></ol>` | Circled mono step counters |
| Table / Matrix | `<div class="hd-table compact"><table><thead>...</thead><tbody>...</tbody></table></div>` | Use `class="num"` on numeric cells; omit `compact` for airy tables |
| KPI strip | `<div class="kpis"><div class="kpi"><span class="hd-label">Hit rate</span><span class="val">94<span class="unit">%</span></span>...</div></div>` | Pair with `<hd-waffle>` or `<hd-bars>` |
| Status chips | `<span class="chip ok">Stable</span>` | `ok` (circle), `warn` (triangle), `risk` (square), `info` (diamond), `neutral` |
| Keycaps & terms | `<kbd>Ctrl</kbd>+<kbd>K</kbd>`, `<dfn>invariant</dfn>` | Micro-typography tokens |
| Quiz / Deep fold | `<details class="fold"><summary>Self-check: Why?</summary><p>Answer...</p></details>` | Auto-expands on Print; utility bar gets `Expand all` if 2+ folds exist |
| Live search & tag filter | `<div class="filter-bar" data-filter-group="g1"><input type="search" placeholder="Filter..."><div class="filter-tags"><button type="button" data-filter-tag="all" aria-pressed="true">All</button><button type="button" data-filter-tag="auth">Auth</button></div><span class="filter-count"></span></div>` | Mark filterable cards/rows with `data-filter-item="g1" data-tags="auth stable"` |
| ELI5 / Deep toggle | `<div class="depth-bar"><button type="button" data-set-depth="eli5" aria-pressed="true">Intuition</button><button type="button" data-set-depth="deep">Deep Dive</button></div>` | Wrap blocks in `data-depth="eli5"` and `data-depth="deep"`; print shows both |
| Stepper figure | `<figure class="hd-steps">...<div class="hd-player"><ol class="hd-cap"><li data-n="1/3">Step 1</li>...</ol><button data-go="-1">←</button><button data-play>Play</button><input type="range"><button data-go="1">→</button></div><figcaption>...</figcaption></figure>` | Mark SVG elements with `data-s="1"` or `data-s="0 2 3"` |
| Linked highlight | `<span class="hd-ref" data-ref="redis" tabindex="0">Redis</span>` | Lights matching `[data-ref="redis"]` elements on hover/focus |

## Auto-Numbering & Cross-References

- `<span class="fig-n">Fig. 1</span>` auto-numbers sequentially (`Fig. 1`, `Fig. 2`, ...) in document order.
- `<a href="#fig-pipeline">Fig. 1</a>` updates its label automatically to match the target `<figure id="fig-pipeline">` and fails compilation if the ID is missing.
- `<span class="def-n">`, `<span class="thm-n">`, and `<span class="recipe-n">` auto-number automatically.
