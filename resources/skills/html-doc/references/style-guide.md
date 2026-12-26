# Style Guide (`references/style-guide.md`)

`kit.css` enforces the tokens, spacing scale, contrast ratios (WCAG AA >= 4.5:1 in light and dark modes), and print stylesheet. Follow these rules for content choices, topic motifs, and custom inline SVGs.

## 1. Visual Registers

Pick the register that fits the document's cognitive task (each archetype has a default):

| Register | Best For | Typography (100% Local) | Surface & Accent |
|---|---|---|---|
| `paper` | Lecture notes, definitions, formal theory | Serif display (`Iowan Old Style` / `Charter` / `Georgia`) + humanist sans body | Warm paper ground + ink blue accent; margin sidenotes |
| `instrument` | Cheatsheets, cookbooks, dense engineering refs | Crisp UI sans + tabular local mono | Neutral zinc ground + amber/blue accent (light/dark); tight 6px radius |
| `blueprint` | Feature maps, architecture specs, matrices | Geometric sans (`IBM Plex Sans` fallback) + crisp mono | Cool slate + blueprint blue accent + 24px schematic grid on `.frame`; sharp 4px corners |
| `editorial` | Explanations, mental-model narratives | Editorial serif display (`New York` / `Baskerville`) + clean sans | High-contrast warm white + vermilion accent |

## 2. Topic Motif (Optional, 2–3 Touches Max)

Because `kit.css` puts tokens inside `:where(:root)`, a short `<style>` block in `.src.html` can tint the document to its subject cleanly:

- **Subject accent hue:** Override `--accent` and `--accent-dim` (keep >= 4.5:1 contrast in both light and dark, e.g., Rust copper, Postgres steel blue). Do not hijack `--ok`, `--warn`, or `--risk`.
- **Domain typography habit:** Monospace timestamps for incident notes, tabular numbers (`.num`) for benchmarks, `<kbd>` for CLI/editor cheatsheets.
- **Cut decorative fluff:** No gradients, background blobs, glowing drop shadows, emojis as bullet markers, or centered walls of text.

## 3. Typography & Prose Rules

- **Measure:** Keep reading prose at `--measure` (`65ch`). Wide tables, bento grids, and diagrams may span the full container.
- **Headings state takeaways:** Write "Indexes trade write speed for O(log n) reads", not "Index tradeoffs".
- **Sentence case headings.** Straight quotes in code; standard typographic symbols (`–`, `×`, `≤`, `→`, `O(n log n)`) in prose where helpful.
- **No bold-colon restatements:** Avoid `**Caching:** Caching reduces latency.` Lead directly with the fact.
- **Tabular numerals:** Put `class="num"` on numeric table cells so columns align cleanly.

## 4. Math & Code

- **Inline formulas:** Use clean Unicode or inline `<math>` (`O(n log n)`, `∑_{i=1}^n x_i`, `f(x) ≤ g(x)`).
- **Block equations:** Use native MathML `<math display="block">` — renders crisply offline in modern Chrome, Safari, and Firefox with zero external scripts.
- **Code snippets:** Always use `<hd-code lang="..." file="...">` so every snippet gets horizontal scroll, copy button, and optional line highlights. Never paste unstyled `<pre>` walls.

## 5. Custom Inline SVG Rules

Use `<hd-flow>`, `<hd-bars>`, `<hd-waffle>`, or `<hd-stack>` first. When you draw a custom inline `<svg class="hd-svg" viewBox="...">`:

- Always include `aria-label="..."` and `viewBox="0 0 W H"`.
- Color shapes and text **only with CSS variables** (`var(--text)`, `var(--text-dim)`, `var(--accent)`, `var(--surface)`, `var(--border-bright)`) so light mode, dark mode, and print stay coherent automatically. Never leave SVG `<text>` with default black fill.
- Keep SVG labels at `>= 12px` effective rendered size (`font-size: 13px`–`14px` in a `<= 800` wide viewBox).
- Give edge labels class `.hd-el` so their `--bg` halo prevents lines from cutting through text.
- Draw edges before nodes so arrowheads never paint over boxes.

## 6. Print / PDF Discipline

Every document must print cleanly without edits:
- Avoid relying on hover-only tooltips for essential facts.
- Put quiz answers and extra proofs inside `<details class="fold">` (they auto-expand in print).
- For `cheatsheet`, keep card density tight so the entire sheet fits cleanly on 1–2 printed pages.
