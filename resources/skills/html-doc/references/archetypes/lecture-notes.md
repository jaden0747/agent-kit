# Archetype: Lecture Notes (`lecture-notes`)

Use for structured study notes, course lectures, textbook chapters, paper walkthroughs, or deep technical tutorials meant to be read, annotated, and reviewed later.

## Root & Register
```html
<html lang="en" data-archetype="lecture-notes" data-register="paper">
```

## Section Cadence
1. **Side TOC (`<nav class="hd-toc" data-layout="side">`)** before `<main>` when there are 4+ sections.
2. **Header (`.doc-head`)**: Course/topic eyebrow, takeaway `<h1>`, `.lead`, `.meta` (module, prerequisites, reading time), and a `.tldr` strip listing 3–4 concrete learning objectives.
3. **Core Sections (`<section class="has-margin" id="...">`)**:
   - Open each section with `.sec-head` (section number + takeaway `<h2>`).
   - Keep prose at 65ch; place side remarks, historical context, and edge-case footnotes in `<hd-sidenote>` so the main argument never detours.
   - Anchor formal terms in `<hd-callout kind="def" title="...">` and key results in `<hd-callout kind="theorem" title="...">` (auto-numbered `Def. N`, `Theorem N`).
   - Pair every abstract mechanism with a `<figure>` (`<hd-flow>` or inline SVG) and a `Fig. N` caption.
   - Include at least one concrete worked example (`<hd-callout kind="example" numbered title="...">` + `<hd-code>` or `<ol class="steps">`).
4. **Common Pitfalls**: 1–3 `<hd-callout kind="pitfall">` blocks for frequent misunderstandings.
5. **Self-Check Review**: 2–5 `<details class="fold"><summary>Question...</summary><p>Concise answer + why.</p></details>` blocks.
6. **Sources (`.sources`)**: Textbook sections, papers, lecture slides, or codebase files.

## Skeleton Pattern
```html
<section class="has-margin" id="s1">
  <div class="sec-head"><p class="hd-label caps">01 · Core Model</p><h2>B+ trees keep all records in leaves</h2></div>
  <p>Internal nodes store only routing keys, maximizing fan-out per disk page.<hd-sidenote label="Fan-out">A 16 KB page with 16-byte key/pointer pairs holds ~1,000 children.</hd-sidenote></p>
  <hd-callout kind="def" title="Order m B+ tree" id="def-bplus">
    <p>Every internal node except the root has between ⌈m/2⌉ and m children.</p>
  </hd-callout>
  <details class="fold">
    <summary>Self-check: Why are range scans faster in a B+ tree than a B-tree?</summary>
    <p>Leaves form a linked list, so range scans walk sibling pointers without revisiting internal nodes.</p>
  </details>
</section>
```

## Guardrails
- Keep every `<hd-sidenote>` short (1–3 sentences); long tangents belong in `<details class="fold">`.
- Use native `<math display="block">` for multi-term equations; avoid ASCII art formulas.
- Verify print output: sidenotes fold inline and quiz answers expand automatically.
