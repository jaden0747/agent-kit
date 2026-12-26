# Archetype: Feature Map (`feature-map`)

Use for capability maps, product/library architecture inventories, module ownership maps, migration matrices, or RFC status dashboards. Designed to give a spatial overview plus fast filtering.

## Root & Register
```html
<html lang="en" data-archetype="feature-map" data-register="blueprint">
```

## Section Cadence
1. **Header (`.doc-head`)**: System/product eyebrow, `<h1>`, `.lead` (scope & boundary), `.meta` (version, commit/date, owner).
2. **Summary KPI Strip (`.kpis`)**: 3–4 quantitative tiles (e.g., total capabilities, % GA, gaps/planned) paired with `<hd-waffle>` or `<hd-stack>` so maturity is visible in two seconds.
3. **Spatial Architecture / Capability Tree (`<figure id="fig-map">`)**:
   - Use `<hd-flow dir="TB">` or `<hd-flow dir="LR">` (or custom blueprint SVG) showing how domains/subsystems relate.
   - Add `data-ref="..."` so hovering a domain highlights its nodes and related cards.
4. **Live Filter Bar (`.filter-bar`)**: Search input + status/domain tag buttons (`All`, `Stable`, `Beta`, `Planned`, `Deprecated`, plus domain tags) controlling the capability grid or matrix (`data-filter-group="features"`).
5. **Capability Domain Grid (`.bento`)**:
   - One `.card` per domain or feature (`data-filter-item="features" data-tags="stable core"`).
   - Always pair status with a shape+color `.chip` (`ok` Stable/GA, `info` Beta, `warn` Partial/Experimental, `risk` Gap/Deprecated, `neutral` Planned).
   - List concrete entry points (`<code>` files/endpoints), owner/layer, and key constraints.
6. **Comparison / Coverage Matrix (`.hd-table.compact`)**: Optional cross-cutting table comparing capabilities across platforms, tiers, or environments (with `.chip` cells and `.num` metrics).
7. **Sources (`.sources`)**: Repo paths, manifests, RFCs, or roadmap docs.

## Skeleton Pattern
```html
<div class="filter-bar" data-filter-group="features">
  <input type="search" placeholder="Filter capabilities, modules, or files...">
  <div class="filter-tags">
    <button type="button" data-filter-tag="all" aria-pressed="true">All</button>
    <button type="button" data-filter-tag="stable">Stable</button>
    <button type="button" data-filter-tag="beta">Beta</button>
    <button type="button" data-filter-tag="planned">Planned</button>
  </div>
  <span class="filter-count"></span>
</div>

<div class="bento">
  <article class="card" data-filter-item="features" data-tags="stable auth">
    <div class="card-head"><h3>Token Verification</h3><span class="chip ok">Stable</span></div>
    <p>Validates Ed25519 JWTs offline with rotating JWKS cache.</p>
    <p class="meta"><code>src/auth/verify.ts</code> · Owner: Platform</p>
  </article>
</div>
```

## Guardrails
- **Status uses shape + word (`.chip`), never color alone.**
- **Every capability names its concrete anchor** (module path, command, API route, or spec ID) — avoid vague marketing bullets.
- **Keep filter tags consistent** between `.filter-tags` buttons and `data-tags` on items.
