# Archetype: Cookbook (`cookbook`)

Use for practical, task-oriented how-to guides and recipe collections ("Docker Compose Cookbook", "SQLite Performance Recipes", "React Testing Patterns"). Each recipe solves one concrete problem end-to-end.

## Root & Register
```html
<html lang="en" data-archetype="cookbook" data-register="instrument">
```

## Section Cadence
1. **Header (`.doc-head`)**: Stack/domain eyebrow, title `<h1>`, `.lead` (target environment/versions), `.meta`, and `.tldr` (prerequisites or setup note).
2. **Search & Tag Filter Bar (`.filter-bar`)**: Always include when there are 3+ recipes (`data-filter-group="recipes"`) so readers jump directly to the problem they face.
3. **Recipe Cards (`<article class="recipe" id="r-..." data-filter-item="recipes" data-tags="...">`)**:
   - **`.recipe-head`**: `<h3><span class="recipe-n">Recipe 1</span>Actionable task title</h3>` + `.chip` (difficulty, safety, or category).
   - **`.recipe-grid` (Problem / Solution / When to use)**: Two or three tight `.recipe-box` cells summarizing **Problem**, **Solution**, and **Trade-off**.
   - **Steps (`<ol class="steps">`)**: Numbered, deterministic actions (skip if a single command/snippet is self-contained).
   - **Copyable Code (`<hd-code lang="..." file="..." highlight="...">`)**: Complete, runnable snippet with key lines highlighted.
   - **Why It Works**: 1–2 sentences explaining the underlying mechanism so readers can adapt it safely.
   - **Gotcha / Pitfall (`<hd-callout kind="pitfall">`)**: Concrete failure mode, edge case, or version caveat.
4. **Quick Index / Decision Table (Optional)**: `.hd-table` mapping symptom → `#r-...` recipe anchor.
5. **Sources (`.sources`)**: Official docs, config files, or tested runtime versions.

## Skeleton Pattern
```html
<article class="recipe" id="r-wal" data-filter-item="recipes" data-tags="sqlite concurrency write">
  <div class="recipe-head">
    <h3><span class="recipe-n">Recipe 1</span>Enable concurrent reads during writes with WAL</h3>
    <span class="chip ok">Safe default</span>
  </div>
  <div class="recipe-grid">
    <div class="recipe-box"><span class="hd-label caps">Problem</span><p>Readers block with <code>SQLITE_BUSY</code> whenever a writer commits.</p></div>
    <div class="recipe-box"><span class="hd-label caps">Solution</span><p>Switch journal mode to Write-Ahead Logging and set a busy timeout.</p></div>
  </div>
  <hd-code lang="sql" file="init.sql" highlight="1-2">
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
  </hd-code>
  <hd-callout kind="pitfall" title="Network filesystems">
    <p>WAL requires shared memory (<code>-shm</code>); never enable it on NFS or SMB mounts.</p>
  </hd-callout>
</article>
```

## Guardrails
- **Runnable over pseudo-code.** Include imports, flags, or pragmas needed to actually run the recipe.
- **One problem per recipe.** Split multi-purpose recipes into focused cards linked by tags.
- **Highlight the critical lines** in `<hd-code highlight="...">` so the reader spots the change immediately.
