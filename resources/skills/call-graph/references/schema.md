# Call-Graph Canonical JSON Schema

Write `/tmp/callgraph-work/<slug>.lsp.json` (and optional `.search.json`) using this shape for `scripts/render_mermaid.py`.

## Core (required)

```json
{
  "target": {
    "id": "target", "name": "Foo::bar", "qualified": "Foo.bar", "kind": "method",
    "file": "src/foo.cpp", "line": 42, "signature": "optional", "summary": "1-line purpose"
  },
  "meta": {"repo": "name", "sources": ["lsp"], "up_depth": 2, "down_depth": 2},
  "mental_model": ["3-5 concise bullets: purpose, entry triggers, flow, side effects"],
  "nodes": [
    {
      "id": "u1", "label": "caller()", "qualified": "caller", "kind": "function",
      "file": "src/a.cpp", "line": 10, "role": "target|internal|upstream|downstream|external",
      "depth": 1, "source": "lsp|graphify|search",
      "group": "optional group id", "subtitle": "optional 3-6 words", "path": "error|fixed|none"
    }
  ],
  "edges": [
    {
      "from": "u1", "to": "target",
      "relation": "calls|inherits|implements|overrides|imports|contains|references",
      "source": "lsp|graphify|search", "confidence": "verified|extracted|inferred",
      "note": "optional concise verb/reason", "path": "error|fixed"
    }
  ]
}
```

## Required Diagram Sections (`sequences`, `states`, `classes` — `>= 1` entry each)

```json
{
  "sequences": [{
    "title": "Highlight Flow", "summary": "optional",
    "participants": [{"id": "a", "label": "Actor A", "kind": "actor|participant"}],
    "steps": [
      {"from": "a", "to": "b", "message": "call()", "arrow": "->>|-->>|-)|-x", "activate": true, "path": "error|fixed"},
      {"type": "alt", "label": "cond", "steps": [], "else_label": "otherwise", "else_steps": []},
      {"type": "loop|opt|rect", "label": "cond", "steps": []},
      {"type": "note", "over": ["a", "b"], "text": "..."}
    ]
  }],
  "states": [{
    "title": "Lifecycle", "summary": "optional", "direction": "TB|LR",
    "states": [{"id": "s1", "label": "Init", "path": "error|fixed"}],
    "transitions": [{"from": "[*]", "to": "s1", "label": "trigger", "path": "error|fixed"}],
    "notes": [{"state": "s1", "position": "right of", "text": "..."}]
  }],
  "classes": [{
    "title": "Type Hierarchy", "summary": "optional", "direction": "TB|LR",
    "classes": [{"id": "base", "name": "Base<T>", "stereotype": "abstract", "members": ["+run() void"]}],
    "relations": [{"from": "sub", "to": "base", "type": "inherits|implements|composes|aggregates|uses|depends", "label": "optional", "from_card": "1", "to_card": "0..1"}]
  }]
}
```

## Optional Top-Level Fields (`groups`, bugfix `paths`)

```json
{
  "groups": [{"id": "entry", "label": "1. Entry & Setup"}, {"id": "core", "label": "2. Core Flow"}],
  "paths": {"error": [["u1", "target", "d_old"]], "fixed": [["u1", "target", "d_new"]]}
}
```
