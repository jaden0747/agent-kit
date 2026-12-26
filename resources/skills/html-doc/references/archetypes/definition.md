# Archetype: Definition / Glossary (`definition`)

Use for an atomic deep definition of one concept (e.g., "What is Backpressure?", "CAP Theorem", "Closure") or a curated glossary of closely related terms.

## Root & Register
```html
<html lang="en" data-archetype="definition" data-register="paper">
```

## Section Cadence (Single Concept)
1. **Header (`.doc-head`)**: Domain eyebrow, exact term as `<h1>`, `.meta` (aliases, domain, related specs), and `.tldr` containing the **one-sentence canonical definition**.
2. **Formal vs. Plain Intuition (`.split`)**:
   - Left: `<hd-callout kind="def" title="Formal definition">` (precise, exact conditions).
   - Right: `<hd-callout kind="note" title="Plain intuition">` (concrete mental picture in everyday engineering terms).
3. **Minimal Visual or Code Example**: One `<figure>` (`<hd-flow>` or small SVG) OR one short `<hd-code>` showing the concept in its smallest non-trivial form.
4. **Example vs. Non-Example (`.split`)**:
   - Left `.card` with `<span class="chip ok">Is this</span>` — concrete valid case and why it qualifies.
   - Right `.card` with `<span class="chip risk">Not this</span>` — common lookalike/confusion and the exact boundary it violates.
5. **Contrast Table (`.hd-table`)**: Compare the term against 2–4 frequently confused neighbors (columns: Term, Distinguishing property, When it applies).
6. **Sources (`.sources`)**: Standard, RFC, paper, or textbook citation.

## Section Cadence (Multi-Term Glossary)
- Add a `.filter-bar` at the top with category tags.
- Render each term as an `<article class="card" id="term-..." data-filter-item="gl" data-tags="...">` containing `<dfn>` term heading, 1-line definition, concrete example, and "Not to be confused with" cross-links (`<a href="#term-...">`).

## Skeleton Pattern
```html
<section id="boundary">
  <div class="sec-head"><p class="hd-label caps">Boundary</p><h2>Distinguish true idempotency from mere safety</h2></div>
  <div class="split">
    <article class="card">
      <div class="card-head"><h3>DELETE /orders/42</h3><span class="chip ok">Idempotent</span></div>
      <p>Repeating the request leaves order 42 deleted. State after 1 call equals state after N calls.</p>
    </article>
    <article class="card">
      <div class="card-head"><h3>POST /orders/42/charge</h3><span class="chip risk">Not idempotent</span></div>
      <p>Without an idempotency key, each retry creates a new charge and mutates balance again.</p>
    </article>
  </div>
</section>
```

## Guardrails
- Never define a term circularly using its own root word.
- Always include at least one concrete **non-example** — boundaries make definitions stick.
- Keep the single-concept page tight enough to print as a 1–2 page study card.
