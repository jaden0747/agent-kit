# Archetype: Explanation (`explanation`)

Use for visual-first technical explanations ("How Raft elects a leader", "How V8 hidden classes work", "Why TCP slow start exists"). Focuses on mechanism, intuition, and cause-and-effect.

## Root & Register
```html
<html lang="en" data-archetype="explanation" data-register="editorial">
```

## Section Cadence
1. **Header (`.doc-head`)**: Eyebrow, takeaway `<h1>` (state the core insight, optionally highlighting a key number with `<span class="num">`), `.lead` with linked terms (`<span class="hd-ref" data-ref="...">`), `.meta`.
2. **Hero Mechanism Figure (First Viewport)**:
   - Immediately follow `<header>` with the primary `<figure>` (`<hd-flow>`, stepper `.hd-steps`, or custom inline SVG) + `Fig. 1` caption stating the single claim.
   - Add `data-ref="..."` on matching prose terms and SVG nodes/edges so hovering lights them up together.
3. **Mental Model (with Optional Depth Toggle `.depth-bar`)**:
   - Let the reader switch between `Intuition` (`data-depth="eli5"`) and `Deep Dive` (`data-depth="deep"`). Both render automatically in print.
4. **Step-by-Step Mechanism**:
   - Either an interactive `.hd-steps` stepper diagram (one event or state change per step) OR `<ol class="steps">` paired with crisp `<hd-code>` / `<hd-bars>` evidence.
5. **Edge Cases & Failure Modes (`.cases`)**:
   - Show 2–4 concrete scenarios as small multiples (`.cases` > `.case`) with shape+color `.chip` badges (`ok`, `warn`, `risk`) rather than a prose wall.
6. **Trade-offs & When Not to Use**: Concise `.hd-table` or `<hd-callout kind="warn">` summarizing costs.
7. **Sources (`.sources`)**: Code files (`path:line`), benchmarks, papers, or "Illustrative" note.

## Skeleton Pattern
```html
<section id="model">
  <div class="sec-head"><p class="hd-label caps">Mental Model</p><h2>One index structure serves both point and range reads</h2></div>
  <div class="depth-bar">
    <button type="button" data-set-depth="eli5" aria-pressed="true">Intuition</button>
    <button type="button" data-set-depth="deep">Deep Dive</button>
  </div>
  <div data-depth="eli5"><p>Plain everyday mechanism explanation in 2–3 sentences.</p></div>
  <div data-depth="deep"><p>Exact page layout, pointer math, and cache-line behavior.</p></div>
</section>
```

## Guardrails
- **Show the mechanism, not just named boxes.** Label every arrow in `<hd-flow>` or SVG with a verb (`polls 30s`, `writes WAL`, `evicts LRU`).
- **Lead sections with the claim or figure.** Keep prose paragraphs to 1–3 sentences.
- **Keep custom SVG labels >= 12px** and colored strictly with `var(--...)` CSS variables.
