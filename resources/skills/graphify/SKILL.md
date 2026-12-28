---
name: graphify
description: Search or explore a codebase. Use when asked to find an implementation, locate code by behavior, trace callers or dependencies, or map an unfamiliar repo. Not for web search or Mermaid reports.
---

# Graphify

Use Graphify as a read-only discovery index, not as proof. Prefer LSP for exact symbols and references, and use an existing code-review graph when available for callers or impact. Skip graph work when one lookup answers the question.

For broad or cross-module discovery, set `scripts` to `../call-graph/scripts/` resolved from this skill's directory. Use `python` if `python3` is unavailable:

```sh
python3 "$scripts/graphify_sync.py" --repo "$repo" --check-only
python3 "$scripts/query_graphify.py" --graph "$graph" --overview --top 6
python3 "$scripts/query_graphify.py" --graph "$graph" --target "$target" --strict --up-depth 1 --down-depth 1 --max-nodes 20
```

- Set `repo` to the repository root and `graph` to the returned `graph_path`. Probe once; query only a usable index. Use `--overview` to find anchors, or query a known symbol or repo-relative path directly. On ambiguity, use `--list-candidates --top 6` and retry with `path/to/file:Symbol`.
- Treat stale results as leads. Without a shell, skim `graphify-out/GRAPH_REPORT.md` if present. If Graphify isn't usable or the user opts out, fall back to LSP or the allowed search tools (`rg`/`grep` for literals, `find` for paths). Don't install dependencies, build or refresh an index, or widen subagent tool permissions for routine search.
- Verify key hits against current source or LSP, then report relevant `path:line` locations. Limit results and expand depth only if needed. For a rendered report, use `/skill:call-graph` instead.
