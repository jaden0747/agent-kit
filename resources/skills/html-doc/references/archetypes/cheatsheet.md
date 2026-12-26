# Archetype: Cheatsheet (`cheatsheet`)

Use for high-density quick references: CLI flags, keyboard shortcuts, language syntax, API verbs, SQL/regex patterns, or exam review sheets.

## Root & Register
```html
<html lang="en" data-archetype="cheatsheet" data-register="instrument">
```

## Section Cadence
1. **Compact Header (`.doc-head`)**: Keep vertical height minimal. Eyebrow + concise `<h1>` + 1-line `.meta` (version/tool/scope). Skip long `.lead` paragraphs.
2. **Optional Filter Bar (`.filter-bar`)**: Include when there are 8+ cards or 20+ commands so the reader can filter live by keyword or category tag.
3. **Dense Multi-Column Bento Grid (`<div class="bento dense">`)**:
   - Group related items into scannable `.card` panels (`<article class="card" data-filter-item="cs" data-tags="...">`).
   - Open each card with `.card-head` (`<h3>` + optional `.chip` or `.doc-pill`).
   - Prefer `.hd-table.compact` for flag/shortcut/operator tables (`<kbd>` for shortcuts, `<code>` for flags, `class="num"` for complexity/limits).
   - Use short `<hd-code lang="...">` snippets for copy-pasteable commands or idioms.
   - Use `.card.span-2` sparingly for one wide comparison table or workflow diagram.
4. **Gotchas Strip**: One compact `<hd-callout kind="pitfall">` or `.card` listing the top 3–5 footguns.
5. **Sources (`.sources`)**: Official man page, docs version, or config file paths.

## Skeleton Pattern
```html
<div class="bento dense">
  <article class="card" data-filter-item="cs" data-tags="search files">
    <div class="card-head"><h3>Search &amp; Filter</h3><span class="doc-pill">rg</span></div>
    <div class="hd-table compact">
      <table>
        <thead><tr><th>Flag</th><th>Effect</th></tr></thead>
        <tbody>
          <tr><td><code>-g '!*.lock'</code></td><td>Exclude glob pattern</td></tr>
          <tr><td><code>-F</code></td><td>Fixed literal string (no regex)</td></tr>
          <tr><td><code>-l</code></td><td>Print matching file paths only</td></tr>
        </tbody>
      </table>
    </div>
  </article>
</div>
```

## Guardrails
- **Zero fluff prose.** Every cell is a command, shortcut, signature, complexity bound, or 4–10 word explanation.
- **No nested cards.** Put tables, lists, or `<hd-code>` directly inside `.card`.
- **1–2 page print target.** Keep card count and row height disciplined; `@media print` automatically shrinks base type to 13px and avoids mid-card page splits.
