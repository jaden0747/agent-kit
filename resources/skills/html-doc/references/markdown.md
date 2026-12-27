# Markdown-First Authoring (`references/markdown.md`)

Write `<name>.doc.md` and compile with `node <skill-dir>/kit/render.mjs <name>.doc.md` → standalone `<name>.html`. Uses the exact same `kit.css`, `kit.js`, light/dark toggle, print stylesheet, and validator as `.src.html`, with ~40% fewer tokens.

## Frontmatter
```yaml
---
title: Concise Document Title
archetype: explanation   # lecture-notes|cheatsheet|definition|explanation|cookbook|feature-map
register: editorial      # optional: paper|instrument|blueprint|editorial
eyebrow: Domain · Category
lead: One or two crisp sentences framing the takeaway.
meta: Scope | Offline · Print-ready
tldr: One-sentence summary for skimmers.
toc: auto                # auto (side TOC if >=3 sections) | side | top | false
---
```

## Sections & Inline Syntax
- Section opener: `## 01 · Short Label | Takeaway heading {#sec-id}` (`## Sources` renders the footer sources block).
- Subheadings: `### Subheading`, `#### Detail`.
- Tables: standard GFM pipe tables (auto-wrapped in `.hd-table`; numeric cells auto-aligned).
- Status chips (shape + color): `{ok:Fast}`, `{warn:Medium}`, `{risk:High}`, `{info:Note}`, `{neutral:N/A}`.
- Keycaps: `[[Ctrl]]+[[K]]` · Sidenotes: `^[Label: Margin note text]` · Linked highlights: `[Redis]{ref=redis}` · Cross-refs: `[Fig. 1](#fig-id)`.
- Math without CDNs: Unicode (`≤`, `×`, `→`, `O(log n)`) or raw `<math display="block">...</math>`.

## Fenced Blocks
- **Code card** (raw code, no HTML escaping):
  ````markdown
  ```ts file="src/cache.ts" highlight="2,4-5" caption="Read-through lookup."
  const hit = await redis.get(key);
  ```
  ````
- **Flow diagram** (`dir`: `LR`|`TB`; node kinds: `key`, `hot`, `store`, `muted`; edge styles: `hot`, `dashed` or `-->`):
  ````markdown
  ```hd-flow id="fig-pipe" dir="LR" label="Client calls API then Redis or Postgres" caption="94% of reads hit Redis."
  c: Client
  a [key]: API | user-service
  r [hot]: Redis | TTL 60s
  p [store]: Postgres
  c -> a: GET /user
  a -> r: hit 1ms [hot]
  a --> p: miss 9ms
  ```
  ````
  For a chronological trace, add `replay="edges"` to the fence. Each edge becomes one player step in source order, with its endpoint names and action as the caption. Nodes stay visible. This overrides manual `s` markers. Leave the branching example above static: a hit and a miss are alternatives.
- **Bar / Stack charts** (`hd-bars` or `hd-stack`):
  ````markdown
  ```hd-bars id="fig-lat" unit="ms" label="Latency comparison" caption="Random writes cost 3x sequential writes."
  Point Read: 2
  Sequential Write: 4
  Random Write: 12 [hot]
  ```
  ````
- **Waffle**: ```` ```hd-waffle value="94" note="6 misses" label="94 of 100 reads hit Redis" ``` ````

## Container Blocks (`:::`)
- **Callouts:** `:::def Title {#id}`, `:::theorem Title`, `:::tip Title`, `:::warn Title`, `:::pitfall Title`, `:::note Title`, `:::example Title {numbered}` ... `:::`.
- **Collapsible quiz / FAQ:** `:::fold Question text?` ... `:::`.
- **Layouts:** `:::bento .dense`, `:::card Title`, `:::split`, `:::kpis` + `:::kpi Label | 94 | %`, `:::recipe Title`, `:::steps` (around `1.` list), `:::depth eli5` / `:::depth deep`.
- Raw HTML/SVG passthrough works anywhere for custom components (e.g. `.filter-bar`, `.hd-steps`, custom `<svg>`).
