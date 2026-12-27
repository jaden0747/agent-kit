---
name: html-doc
description: Generate standardized, 100% offline, single-file HTML knowledge documents. Use for lecture notes, cheatsheets, definitions or glossaries, technical explanations, cookbooks, and feature maps.
license: MIT
compatibility: Requires Node.js 18+ to compile .doc.md or .src.html to standalone .html. Optional playwright-core for visual QA and contact sheets. Strictly zero network requests.
argument-hint: "[lecture-notes | cheatsheet | definition | explanation | cookbook | feature-map] <topic>"
metadata:
  version: "1.1.0"
---

# Standardized HTML Knowledge Documents (`html-doc`)

Turn technical knowledge into a single, portable, print-ready HTML file that works offline forever via `file://`. The compiler (`kit/render.mjs`) owns the design tokens, layout kit, accessibility checks, and print rules so every document stays visually consistent without CSS boilerplate.

## Fast / Low-Cost Delegation (Recommended in Pi)

HTML typesetting is mechanical formatting. If the `html-doc-writer` subagent is available (runs on a lightweight model with low thinking, fresh context, and bundled `.doc.md` rules):
- **Create:** Gather the accurate facts, code snippets, metrics, and target output path in your main session, then delegate writing + compiling `<name>.doc.md` -> `<name>.html` to `html-doc-writer` with a concise structured brief.
- **Update:** Delegate the requested edits + target file path directly to `html-doc-writer` (it runs `--outline`, reads only the target line windows, edits, and recompiles).

## Direct Authoring Workflow (When Authoring Inline)

1. **Choose the source format:**
   - **Default (token-efficient): `<name>.doc.md`** — Markdown + fenced `hd-flow`/`hd-bars`/code + `:::callout`/`:::fold` blocks. Read `references/markdown.md` (60 lines) and, only if unsure of structure, the one matching file under `references/archetypes/`.
   - **Advanced HTML: `<name>.src.html`** — Use when you need custom interactive `.hd-steps` animations, custom `.filter-bar` grids, or custom topic-motif `<style>`. Read `references/kit.md` (and `references/style-guide.md` only for custom CSS/SVG).
2. **Never read `kit/kit.css`, `kit/kit.js`, or `kit/*.mjs`** to author a document.
3. **Compile and validate:**
   ```bash
   node <this-skill-dir>/kit/render.mjs <name>.doc.md
   ```
   (Accepts `<name>.doc.md` or `<name>.src.html`.) Flags: `-o <out.html>`, `--lint`, `--outline` (section/figure line map), `--extract` (recover `.src.html` from compiled `.html`), `--no-check`, `--open`.
4. **Fix every `✗` error** with small edits to the source file and re-render. Never rewrite the entire file from scratch, and never write ad-hoc Playwright scripts.
5. **Keep `<name>.doc.md` (or `.src.html`) beside `<name>.html`** for future surgical edits unless the user asks for only the compiled `.html`.

## Updating an Existing Document (Token-Efficient)

1. **Never read the compiled `<name>.html`.** Always target sibling `<name>.doc.md` or `<name>.src.html` (if missing, run `node <this-skill-dir>/kit/render.mjs --extract <name>.html` first).
2. **Skip `references/*.md`** for routine edits when the source file already demonstrates the syntax you need.
3. **Run `node <this-skill-dir>/kit/render.mjs --outline <target>`** first (auto-resolves `.doc.md` or `.src.html`) to get exact `Lstart-Lend` line ranges (~150 tokens).
4. **Read only the target line windows** (`read` with `offset`/`limit`), apply batched minimal `edit`s, and recompile with `node <this-skill-dir>/kit/render.mjs <target>`.

## Archetypes

| Archetype (`data-archetype`) | Default Register | Core Shape | Read (optional) |
|---|---|---|---|
| `lecture-notes` | `paper` | 65ch prose + right margin sidenotes, objectives, definitions/theorems, worked examples, quiz folds | `references/archetypes/lecture-notes.md` |
| `cheatsheet` | `instrument` | Dense 2–3 col bento grid, keycaps/flags, compact tables, copy snippets, 1–2p print | `references/archetypes/cheatsheet.md` |
| `definition` | `paper` | Atomic concept card: 1-line formal def, plain intuition, example vs non-example, related terms | `references/archetypes/definition.md` |
| `explanation` | `editorial` | Visual-first narrative: answer + hero diagram, mental model, stepped flow, ELI5/Deep toggle, edge cases | `references/archetypes/explanation.md` |
| `cookbook` | `instrument` | Searchable recipe cards: Problem, Solution, Why, numbered steps, copyable code, Pitfalls | `references/archetypes/cookbook.md` |
| `feature-map` | `blueprint` | Spatial capability grid + tree/flow SVG, shape+color status chips, matrix, live search & tag filter | `references/archetypes/feature-map.md` |

## Non-Negotiable Rules

- For ordered workflows use `hd-flow replay="edges"` in `.doc.md` to generate an offline player from labeled edges in declaration order. Keep mutually exclusive branches static.

- **Visual-first explanations:** Lead with the answer and a figure. Give each distinct mechanism or decision its own flow, compare measured values with bars per unit, and show phases as steps. Prefer a useful visual in each substantive section. Keep transitions under 60 words; fold optional detail, not essential caveats. Never repeat a graphic in prose just to fill space.

- **Strictly 100% offline.** Zero external `http(s)://` stylesheets, fonts, scripts, CDNs, or images. `render.mjs` rejects any external asset URL. (Normal `<a href="https://...">` reference links in prose/sources are allowed.)
- **Plain, direct prose.** State takeaways in headings ("B-trees minimize disk seeks", not "B-trees"). One idea per sentence. Active voice. Cite concrete sources in `## Sources` / `<section class="sources">`.
- **Math without CDNs.** Use native Unicode (`≤`, `×`, `→`, `∑`, `O(n log n)`) inline and native `<math display="block">` (MathML) for multi-term equations.
- **Anti-slop bans.** Never override fonts with Inter, Roboto, or Arial. Never add neon glows, purple gradients, glassmorphism, emoji-as-icons, decorative hero banners, or nested cards inside cards.
- **Accessible by construction.** Every diagram needs a descriptive `label`/`aria-label`. Never encode status by color alone; use `{ok|warn|risk|info|neutral:...}` / `.chip` (shape + word).
