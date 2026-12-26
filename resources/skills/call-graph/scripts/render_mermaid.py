#!/usr/bin/env python3
"""Merge LSP, Graphify, and Search call-graph JSONs (LSP > Graphify > Search)
and render a deterministic, validated Mermaid Markdown report in tmp/callgraph/.

Usage:
    python3 render_mermaid.py --repo /path/to/repo \
        [--lsp /tmp/callgraph-work/foo.lsp.json] \
        [--graphify /tmp/callgraph-work/foo.graphify.json] \
        [--search /tmp/callgraph-work/foo.search.json] \
        [--input /tmp/callgraph-work/foo.json] \
        [--out tmp/callgraph/foo.md] \
        [--direction TB|LR] [--layout elk|dagre] [--max-nodes 40] [--max-per-hop 12] \
        [--error-path "A -> B -> C"] [--fixed-path "A -> D -> C"]
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

SOURCE_PRIORITY = {"lsp": 3, "graphify": 2, "search": 1}
ROLE_PRIORITY = {"target": 5, "internal": 4, "upstream": 3, "downstream": 2, "external": 1}
CONCRETE_RELATIONS = {"calls", "overrides", "inherits", "implements", "extends", "imports", "imports_from", "method", "contains"}
STDLIB_NOISE_NAMES = {
    "cstdlib", "cstdint", "cstring", "cstdio", "cmath", "cstddef", "cassert", "climits", "cfloat",
    "string", "vector", "map", "unordered_map", "set", "unordered_set", "memory", "iostream",
    "sstream", "fstream", "algorithm", "functional", "utility", "type_traits", "tuple", "array",
    "optional", "variant", "atomic", "mutex", "thread", "chrono", "limits", "new", "stdexcept",
    "stdlib", "stdint", "stdio", "stddef", "stdbool", "inttypes", "errno", "math",
    "os", "sys", "re", "json", "typing", "pathlib", "collections", "itertools", "functools",
    "subprocess", "argparse", "datetime", "logging", "dataclasses", "abc", "enum", "time",
    "bool", "void", "int", "float", "double", "char", "size_t", "uint8_t", "uint16_t", "uint32_t",
    "uint64_t", "int8_t", "int16_t", "int32_t", "int64_t", "uintptr_t", "intptr_t",
    "callback", "gdextensionbool",
}
PATH_ALIASES = {
    "error": "error",
    "err": "error",
    "bug": "error",
    "buggy": "error",
    "wrong": "error",
    "bad": "error",
    "before": "error",
    "fixed": "fixed",
    "fix": "fixed",
    "correct": "fixed",
    "corrected": "fixed",
    "good": "fixed",
    "after": "fixed",
    "none": "none",
    "normal": "none",
    "neutral": "none",
}
VALID_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
SAFE_EDGE_RE = re.compile(r"[^A-Za-z0-9 _./:+!?,-]+")


def mermaid_frontmatter_lines(layout: str) -> List[str]:
    if not layout:
        return []
    return [
        "---",
        "config:",
        f"  layout: {layout}",
        "---",
    ]


def skip_mermaid_frontmatter(raw_lines: List[str]) -> Tuple[int, Optional[str]]:
    if not raw_lines or raw_lines[0].strip() != "---":
        return 0, None
    try:
        end_idx = next(i for i in range(1, len(raw_lines)) if raw_lines[i].strip() == "---")
    except StopIteration:
        return 0, "Unclosed Mermaid YAML frontmatter (missing closing '---')."
    return end_idx + 1, None


def norm_path_tag(val: Any) -> str:
    return PATH_ALIASES.get(str(val or "").strip().lower(), "")


def parse_path_steps(spec: Any) -> List[List[str]]:
    """Normalize a path specification (string, list of steps, or list of paths) into list[list[str]]."""
    if not spec:
        return []
    if isinstance(spec, str):
        parts = [p.strip() for p in re.split(r"\s*(?:->|=>|,)\s*", spec.strip()) if p.strip()]
        return [parts] if parts else []
    if isinstance(spec, list):
        if not spec:
            return []
        if all(isinstance(x, str) for x in spec):
            if len(spec) == 1 and re.search(r"->|=>|,", spec[0]):
                return parse_path_steps(spec[0])
            cleaned = [x.strip() for x in spec if x.strip()]
            return [cleaned] if cleaned else []
        paths: List[List[str]] = []
        for item in spec:
            paths.extend(parse_path_steps(item))
        return paths
    return []


def norm_path(p: str, repo: Optional[Path] = None) -> str:
    if not p:
        return ""
    s = p.replace("\\", "/").strip()
    if repo is not None:
        repo_str = repo.as_posix().rstrip("/") + "/"
        if s.startswith(repo_str):
            s = s[len(repo_str):]
    while s.startswith("./"):
        s = s[2:]
    return s


def norm_symbol(s: str) -> str:
    s = (s or "").strip()
    if s.endswith("()"):
        s = s[:-2]
    s = s.replace("::", ".").lstrip(".")
    return s.lower()


def short_symbol(s: str) -> str:
    ns = norm_symbol(s)
    return ns.split(".")[-1] if "." in ns else ns


def slugify(text: str) -> str:
    s = (text or "callgraph").strip().lower()
    s = s.replace("::", "-").replace("/", "-").replace("\\", "-").replace(".", "-")
    s = re.sub(r"[^a-z0-9_-]+", "-", s)
    s = re.sub(r"-{2,}", "-", s).strip("-_")
    return (s or "callgraph")[:80]


def source_rank(src: str) -> int:
    return SOURCE_PRIORITY.get((src or "").lower(), 0)


def format_sources(sources: List[str]) -> str:
    ordered = sorted(set(s.lower() for s in sources if s), key=lambda s: -source_rank(s))
    pretty = {"lsp": "LSP", "graphify": "Graphify", "search": "Search"}
    return "+".join(pretty.get(s, s) for s in ordered) or "Unknown"


def format_location(file_path: str, line: int) -> str:
    if not file_path:
        return "external"
    return f"{file_path}:{line}" if line and line > 0 else file_path


def truncate_text(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 3)].rstrip() + "..."


def truncate_middle(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit <= 6:
        return truncate_text(text, limit)
    avail = limit - 3
    head = max(3, int(avail * 0.42))
    tail = max(3, avail - head)
    return text[:head].rstrip() + "..." + text[-tail:].lstrip()


def format_compact_location(file_path: str, line: int, max_len: int = 44) -> str:
    if not file_path:
        return "external"
    parts = [p for p in file_path.strip("/").split("/") if p]
    compact = "/".join(parts[-2:]) if len(parts) > 2 else file_path
    suffix = f":{line}" if line and line > 0 else ""
    if len(compact) + len(suffix) <= max_len:
        return compact + suffix
    if len(parts) > 1 and len(parts[-1]) + len(suffix) <= max_len:
        return parts[-1] + suffix
    base_limit = max(8, max_len - len(suffix))
    return truncate_middle(compact, base_limit) + suffix


def escape_mermaid_text(text: str, max_len: int = 54, middle: bool = False) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    s = truncate_middle(s, max_len) if middle else truncate_text(s, max_len)
    s = s.replace("&", "&amp;")
    s = s.replace('"', "&quot;")
    s = s.replace("<", "&lt;")
    s = s.replace(">", "&gt;")
    s = s.replace("#", "&#35;")
    s = s.replace("`", "'")
    return s


def escape_edge_label(text: str, max_len: int = 42) -> str:
    raw = (text or "").strip().replace("->", ".")
    s = SAFE_EDGE_RE.sub(" ", raw)
    s = re.sub(r"\s+", " ", s).strip()
    return truncate_text(s, max_len)


def escape_seq_text(text: str, max_len: int = 86) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    s = s.replace(";", ",")
    s = s.replace("`", "'")
    return truncate_text(s, max_len)


def escape_md_cell(text: str) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    return s.replace("|", "\\|")


def load_input(path: str, forced_source: Optional[str]) -> Dict[str, Any]:
    p = Path(path).expanduser().resolve()
    if not p.is_file():
        raise FileNotFoundError(f"Input JSON not found: {p}")
    with p.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if forced_source:
        for n in data.get("nodes") or []:
            if not n.get("source"):
                n["source"] = forced_source
        for e in data.get("edges") or []:
            if not e.get("source"):
                e["source"] = forced_source
        meta = data.setdefault("meta", {})
        if not meta.get("sources"):
            meta["sources"] = [forced_source]
    return data


def merge_inputs(
    inputs: List[Tuple[str, Dict[str, Any]]],
    repo: Path,
) -> Dict[str, Any]:
    """Merge canonical payloads ordered by priority (highest first)."""
    merged_target: Dict[str, Any] = {
        "id": "target",
        "name": "",
        "qualified": "",
        "kind": "",
        "file": "",
        "line": 0,
        "signature": "",
        "summary": "",
    }
    merged_nodes: Dict[str, Dict[str, Any]] = {}
    merged_edges: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
    collected_paths: Dict[str, List[List[str]]] = {"error": [], "fixed": []}
    collected_groups: List[Dict[str, str]] = []
    seen_group_keys: Set[str] = set()
    collected_sequences: List[Dict[str, Any]] = []
    seen_seq_keys: Set[str] = set()
    collected_states: List[Dict[str, Any]] = []
    seen_state_keys: Set[str] = set()
    collected_classes: List[Dict[str, Any]] = []
    seen_class_keys: Set[str] = set()
    mental_model: List[str] = []
    notes: List[str] = []
    all_sources: Set[str] = set()
    up_depth = 2
    down_depth = 2
    repo_name = repo.name

    canonical_counter = 0

    def find_matching_node(cand: Dict[str, Any], is_target: bool) -> Optional[str]:
        if is_target and "target" in merged_nodes:
            return "target"
        c_file = cand["file"]
        c_qual = cand["qualified"]
        c_short = short_symbol(c_qual or cand["label"])
        c_line = cand["line"]
        c_role = cand["role"]

        # 1. Exact (file, qualified)
        if c_file and c_qual:
            for cid, existing in merged_nodes.items():
                if existing["file"] == c_file and existing["qualified"] == c_qual:
                    return cid
        # 2. Same (file, short_symbol) with close or missing line numbers
        if c_file and c_short:
            for cid, existing in merged_nodes.items():
                if existing["file"] != c_file:
                    continue
                if short_symbol(existing["qualified"] or existing["label"]) != c_short:
                    continue
                if c_line == 0 or existing["line"] == 0 or abs(existing["line"] - c_line) <= 5:
                    return cid
        # 3. Exact (file, line) with same broad role
        if c_file and c_line > 0:
            for cid, existing in merged_nodes.items():
                if existing["file"] == c_file and existing["line"] == c_line:
                    if existing["role"] == c_role or "target" in (existing["role"], c_role):
                        return cid
        # 4. External symbol match (no file on either side)
        if not c_file and c_qual:
            for cid, existing in merged_nodes.items():
                if not existing["file"] and existing["qualified"] == c_qual:
                    return cid
        return None

    for default_src, payload in inputs:
        meta = payload.get("meta") or {}
        if meta.get("repo"):
            repo_name = str(meta["repo"])
        if meta.get("up_depth") is not None:
            up_depth = max(up_depth, int(meta["up_depth"]))
        if meta.get("down_depth") is not None:
            down_depth = max(down_depth, int(meta["down_depth"]))
        for s in meta.get("sources") or ([default_src] if default_src else []):
            all_sources.add(str(s).lower())
        for note in meta.get("notes") or []:
            ns = str(note).strip()
            if ns and ns not in notes:
                notes.append(ns)
        for bullet in payload.get("mental_model") or []:
            bs = str(bullet).strip()
            if bs and bs not in mental_model:
                mental_model.append(bs)
        for raw_g in payload.get("groups") or []:
            if isinstance(raw_g, dict):
                gid = str(raw_g.get("id") or raw_g.get("label") or "").strip()
                glbl = str(raw_g.get("label") or gid).strip()
            else:
                gid = str(raw_g or "").strip()
                glbl = gid
            gkey = gid.lower()
            if gid and gkey not in seen_group_keys:
                seen_group_keys.add(gkey)
                collected_groups.append({"id": gid, "label": glbl})
        for raw_seq in payload.get("sequences") or []:
            if not isinstance(raw_seq, dict):
                continue
            seq_title = str(raw_seq.get("title") or "").strip()
            skey = seq_title.lower() if seq_title else f"seq_{len(collected_sequences) + 1}"
            if skey not in seen_seq_keys and (raw_seq.get("steps") or []):
                seen_seq_keys.add(skey)
                collected_sequences.append(raw_seq)
        for raw_st in payload.get("states") or []:
            if not isinstance(raw_st, dict):
                continue
            st_title = str(raw_st.get("title") or "").strip()
            st_key = st_title.lower() if st_title else f"state_{len(collected_states) + 1}"
            if st_key not in seen_state_keys and (raw_st.get("transitions") or raw_st.get("states")):
                seen_state_keys.add(st_key)
                collected_states.append(raw_st)
        for raw_cd in payload.get("classes") or []:
            if not isinstance(raw_cd, dict):
                continue
            cd_title = str(raw_cd.get("title") or "").strip()
            cd_key = cd_title.lower() if cd_title else f"class_{len(collected_classes) + 1}"
            if cd_key not in seen_class_keys and (raw_cd.get("classes") or raw_cd.get("relations")):
                seen_class_keys.add(cd_key)
                collected_classes.append(raw_cd)

        raw_target = payload.get("target") or {}
        raw_target_id = str(raw_target.get("id") or "target")
        if raw_target:
            for field in ("name", "qualified", "kind", "signature", "summary"):
                val = str(raw_target.get(field) or "").strip()
                if val and not merged_target.get(field):
                    merged_target[field] = val
            t_file = norm_path(str(raw_target.get("file") or ""), repo)
            if t_file and not merged_target["file"]:
                merged_target["file"] = t_file
            t_line = int(raw_target.get("line") or 0)
            if t_line and not merged_target["line"]:
                merged_target["line"] = t_line

        local_to_canonical: Dict[str, str] = {}

        # Ensure a target node exists even if omitted from nodes[]
        raw_nodes = list(payload.get("nodes") or [])
        has_explicit_target = any(
            str(n.get("id") or "") == raw_target_id or str(n.get("role") or "") == "target"
            for n in raw_nodes
        )
        if not has_explicit_target and raw_target.get("name"):
            raw_nodes.insert(0, {
                "id": raw_target_id,
                "label": raw_target.get("name"),
                "qualified": raw_target.get("qualified") or norm_symbol(str(raw_target.get("name"))),
                "kind": raw_target.get("kind") or "symbol",
                "file": raw_target.get("file") or "",
                "line": raw_target.get("line") or 0,
                "role": "target",
                "depth": 0,
                "source": default_src or "lsp",
                "summary": raw_target.get("summary") or "",
            })

        for raw_n in raw_nodes:
            if not isinstance(raw_n, dict):
                continue
            lid = str(raw_n.get("id") or "")
            if not lid:
                continue
            src = str(raw_n.get("source") or default_src or "search").lower()
            all_sources.add(src)
            label = str(raw_n.get("label") or lid).strip()
            qual = norm_symbol(str(raw_n.get("qualified") or label))
            role = str(raw_n.get("role") or "downstream").lower()
            is_target = role == "target" or lid == raw_target_id
            if is_target:
                role = "target"
            cand = {
                "label": label,
                "qualified": qual,
                "kind": str(raw_n.get("kind") or "symbol").lower(),
                "file": norm_path(str(raw_n.get("file") or ""), repo),
                "line": int(raw_n.get("line") or 0),
                "role": role,
                "depth": 0 if role in ("target", "internal") else max(1, int(raw_n.get("depth") or 1)),
                "source": src,
                "sources": [src],
                "community": str(raw_n.get("community") or "").strip(),
                "summary": str(raw_n.get("summary") or "").strip(),
                "subtitle": str(raw_n.get("subtitle") or raw_n.get("role_hint") or raw_n.get("hint") or "").strip(),
                "group": str(raw_n.get("group") or raw_n.get("layer") or "").strip(),
                "path": norm_path_tag(raw_n.get("path") or raw_n.get("highlight") or raw_n.get("status")),
            }

            match_id = find_matching_node(cand, is_target)
            if match_id is None:
                if is_target:
                    cid = "target"
                else:
                    canonical_counter += 1
                    cid = f"n_{canonical_counter}"
                cand["id"] = cid
                merged_nodes[cid] = cand
                local_to_canonical[lid] = cid
            else:
                existing = merged_nodes[match_id]
                local_to_canonical[lid] = match_id
                if src not in existing["sources"]:
                    existing["sources"].append(src)
                # Higher priority source upgrades structural metadata
                if source_rank(src) > source_rank(existing["source"]):
                    existing["source"] = src
                    existing["label"] = cand["label"] or existing["label"]
                    existing["qualified"] = cand["qualified"] or existing["qualified"]
                    existing["kind"] = cand["kind"] or existing["kind"]
                    if cand["file"]:
                        existing["file"] = cand["file"]
                    if cand["line"] > 0:
                        existing["line"] = cand["line"]
                    if cand["summary"]:
                        existing["summary"] = cand["summary"]
                    if cand["subtitle"]:
                        existing["subtitle"] = cand["subtitle"]
                    if cand["group"]:
                        existing["group"] = cand["group"]
                    if cand["path"]:
                        existing["path"] = cand["path"]
                else:
                    if not existing["file"] and cand["file"]:
                        existing["file"] = cand["file"]
                    if existing["line"] == 0 and cand["line"] > 0:
                        existing["line"] = cand["line"]
                    if not existing["summary"] and cand["summary"]:
                        existing["summary"] = cand["summary"]
                    if not existing["subtitle"] and cand["subtitle"]:
                        existing["subtitle"] = cand["subtitle"]
                    if not existing["group"] and cand["group"]:
                        existing["group"] = cand["group"]
                    if not existing["path"] and cand["path"]:
                        existing["path"] = cand["path"]
                if not existing["community"] and cand["community"]:
                    existing["community"] = cand["community"]
                if ROLE_PRIORITY.get(cand["role"], 0) > ROLE_PRIORITY.get(existing["role"], 0):
                    existing["role"] = cand["role"]
                if existing["role"] in ("target", "internal"):
                    existing["depth"] = 0
                else:
                    existing["depth"] = min(existing["depth"], cand["depth"])

        for raw_e in payload.get("edges") or []:
            if not isinstance(raw_e, dict):
                continue
            f_raw = str(raw_e.get("from") or raw_e.get("source_id") or "")
            t_raw = str(raw_e.get("to") or raw_e.get("target_id") or "")
            f_id = local_to_canonical.get(f_raw)
            t_id = local_to_canonical.get(t_raw)
            if not f_id or not t_id:
                continue
            rel = str(raw_e.get("relation") or "calls").lower()
            src = str(raw_e.get("source") or default_src or "search").lower()
            all_sources.add(src)
            default_conf = "verified" if src == "lsp" else ("extracted" if src == "graphify" else "inferred")
            conf = str(raw_e.get("confidence") or default_conf).lower()
            call_site = norm_path(str(raw_e.get("call_site") or ""), repo)
            note = str(raw_e.get("note") or "").strip()
            edge_path = norm_path_tag(raw_e.get("path") or raw_e.get("highlight") or raw_e.get("status"))
            if edge_path == "none":
                edge_path = ""

            def merge_into_edge(ex: Dict[str, Any]) -> None:
                if src not in ex["sources"]:
                    ex["sources"].append(src)
                if source_rank(src) > source_rank(ex["source"]):
                    ex["source"] = src
                    ex["confidence"] = conf
                    if call_site:
                        ex["call_site"] = call_site
                    if note:
                        ex["note"] = note
                else:
                    if not ex["call_site"] and call_site:
                        ex["call_site"] = call_site
                    if not ex["note"] and note:
                        ex["note"] = note

            key = (f_id, t_id, rel, edge_path)
            if key in merged_edges:
                merge_into_edge(merged_edges[key])
            elif edge_path and (f_id, t_id, rel, "") in merged_edges:
                # Upgrade existing unannotated edge with explicit error/fixed highlight
                ex = merged_edges.pop((f_id, t_id, rel, ""))
                ex["path"] = edge_path
                merge_into_edge(ex)
                merged_edges[key] = ex
            elif not edge_path and any(
                (f_id, t_id, rel, p) in merged_edges for p in ("error", "fixed")
            ):
                # Merge unannotated lower/peer edge into existing highlighted edge(s)
                for p in ("error", "fixed"):
                    if (f_id, t_id, rel, p) in merged_edges:
                        merge_into_edge(merged_edges[(f_id, t_id, rel, p)])
            else:
                merged_edges[key] = {
                    "from": f_id,
                    "to": t_id,
                    "relation": rel,
                    "source": src,
                    "sources": [src],
                    "confidence": conf,
                    "call_site": call_site,
                    "note": note,
                    "path": edge_path,
                }

        # Collect top-level path specs (mapping local node IDs to canonical IDs immediately)
        raw_paths = payload.get("paths") or {}
        if isinstance(raw_paths, dict):
            for raw_tag, raw_spec in raw_paths.items():
                tag = norm_path_tag(raw_tag)
                if tag not in ("error", "fixed"):
                    continue
                for seq in parse_path_steps(raw_spec):
                    mapped = [local_to_canonical.get(step, step) for step in seq]
                    collected_paths[tag].append(mapped)

    # Drop redundant generic 'references' edges when a concrete relation exists for the same pair
    concrete_pairs = {
        (e["from"], e["to"], e["path"])
        for e in merged_edges.values()
        if e["relation"] in CONCRETE_RELATIONS
    }
    concrete_any = {(f, t) for (f, t, _) in concrete_pairs}
    final_edges = [
        e for e in merged_edges.values()
        if not (
            e["relation"] == "references"
            and (
                (e["from"], e["to"], e["path"]) in concrete_pairs
                or (not e["path"] and (e["from"], e["to"]) in concrete_any)
            )
        )
    ]

    # Sync merged_target with canonical target node
    if "target" in merged_nodes:
        tn = merged_nodes["target"]
        if not merged_target["name"]:
            merged_target["name"] = tn["label"]
        if not merged_target["qualified"]:
            merged_target["qualified"] = tn["qualified"]
        if not merged_target["kind"]:
            merged_target["kind"] = tn["kind"]
        if not merged_target["file"]:
            merged_target["file"] = tn["file"]
        if not merged_target["line"]:
            merged_target["line"] = tn["line"]
        if not merged_target["summary"]:
            merged_target["summary"] = tn["summary"]
        if merged_target["summary"] and not tn["summary"]:
            tn["summary"] = merged_target["summary"]
    if not merged_target["kind"]:
        merged_target["kind"] = "symbol"

    return {
        "target": merged_target,
        "meta": {
            "repo": repo_name,
            "sources": sorted(all_sources, key=lambda s: -source_rank(s)),
            "up_depth": up_depth,
            "down_depth": down_depth,
            "notes": notes,
        },
        "mental_model": mental_model,
        "groups": collected_groups,
        "sequences": collected_sequences,
        "states": collected_states,
        "classes": collected_classes,
        "paths": collected_paths,
        "nodes": list(merged_nodes.values()),
        "edges": final_edges,
    }


def apply_path_highlights(
    merged: Dict[str, Any],
    cli_error_paths: Optional[List[str]] = None,
    cli_fixed_paths: Optional[List[str]] = None,
) -> List[str]:
    """Apply top-level JSON `paths` and CLI `--error-path`/`--fixed-path` highlights to edges & nodes."""
    warnings: List[str] = []
    nodes = merged["nodes"]
    edges = merged["edges"]
    by_id = {n["id"]: n for n in nodes}

    def resolve_step(token: str) -> Optional[str]:
        tok = token.strip()
        if not tok:
            return None
        if tok in by_id:
            return tok
        tok_low = tok.lower()
        for n in nodes:
            if n["label"].strip().lower() == tok_low:
                return n["id"]
        tok_norm = norm_symbol(tok)
        for n in nodes:
            if n["qualified"] == tok_norm or norm_symbol(n["label"]) == tok_norm:
                return n["id"]
        tok_short = short_symbol(tok)
        short_matches = [
            n["id"] for n in nodes
            if short_symbol(n["qualified"] or n["label"]) == tok_short
        ]
        if len(short_matches) == 1:
            return short_matches[0]
        if len(short_matches) > 1:
            warnings.append(f"Ambiguous path step '{tok}' matched {len(short_matches)} nodes; specify qualified name or node id.")
            return short_matches[0]
        return None

    all_specs: List[Tuple[str, List[str]]] = []
    json_paths = merged.get("paths") or {}
    for tag in ("error", "fixed"):
        for seq in json_paths.get(tag) or []:
            all_specs.append((tag, list(seq)))
    for raw in cli_error_paths or []:
        for seq in parse_path_steps(raw):
            all_specs.append(("error", seq))
    for raw in cli_fixed_paths or []:
        for seq in parse_path_steps(raw):
            all_specs.append(("fixed", seq))

    for tag, seq in all_specs:
        resolved: List[str] = []
        for step in seq:
            nid = resolve_step(step)
            if nid is None:
                warnings.append(f"Unresolved {tag}-path step '{step}' (skipped).")
            else:
                resolved.append(nid)
        if not resolved:
            continue
        if len(resolved) == 1:
            node = by_id[resolved[0]]
            if node.get("path") != "none":
                node["path"] = tag
            continue
        for u, v in zip(resolved, resolved[1:]):
            matching = [e for e in edges if e["from"] == u and e["to"] == v]
            if not matching:
                edges.append({
                    "from": u,
                    "to": v,
                    "relation": "calls",
                    "source": "search",
                    "sources": ["search"],
                    "confidence": "inferred",
                    "call_site": "",
                    "note": "",
                    "path": tag,
                })
                continue
            # Prefer upgrading an unannotated edge; avoid duplicating if already tagged with same tag
            if any(e.get("path") == tag for e in matching):
                continue
            unannotated = [e for e in matching if not e.get("path")]
            if unannotated:
                for e in unannotated:
                    e["path"] = tag
            else:
                # Existing edge has the opposite highlight (e.g. error vs fixed): clone so both render
                base = dict(matching[0])
                base["sources"] = list(base.get("sources") or [base["source"]])
                base["path"] = tag
                edges.append(base)

    return warnings


def compute_node_highlights(
    nodes: List[Dict[str, Any]],
    edges: List[Dict[str, Any]],
) -> Dict[str, str]:
    """Resolve effective highlight ('error', 'fixed', or '') for each node id.

    Rules:
    - Explicit node['path'] ('error' or 'fixed') always wins (including on target).
    - Explicit node['path'] == 'none' forces normal role styling.
    - Otherwise, non-target nodes exclusively incident to 'error' edges get 'error',
      and non-target nodes exclusively incident to 'fixed' edges get 'fixed'.
      Shared branch/merge nodes touching both error and fixed edges stay normal.
    """
    incident_tags: Dict[str, Set[str]] = defaultdict(set)
    for e in edges:
        ep = e.get("path") or ""
        if ep in ("error", "fixed"):
            incident_tags[e["from"]].add(ep)
            incident_tags[e["to"]].add(ep)

    highlights: Dict[str, str] = {}
    for n in nodes:
        nid = n["id"]
        explicit = n.get("path") or ""
        if explicit in ("error", "fixed"):
            highlights[nid] = explicit
        elif explicit == "none" or n["role"] == "target":
            highlights[nid] = ""
        else:
            tags = incident_tags.get(nid, set())
            if tags == {"error"}:
                highlights[nid] = "error"
            elif tags == {"fixed"}:
                highlights[nid] = "fixed"
            else:
                highlights[nid] = ""
    return highlights


def prune_noise(
    nodes: List[Dict[str, Any]],
    edges: List[Dict[str, Any]],
    priority_ids: Set[str],
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Prune unverified stdlib/type tokens and disconnected non-LSP internal leaves."""
    inc_rels: Dict[str, Set[str]] = defaultdict(set)
    for e in edges:
        inc_rels[e["from"]].add(e["relation"])
        inc_rels[e["to"]].add(e["relation"])

    # Step 1: drop unverified external stdlib/type noise (keep LSP, grouped, highlighted, or file-backed)
    drop_ids: Set[str] = set()
    for n in nodes:
        nid = n["id"]
        if nid in priority_ids or n["role"] != "external":
            continue
        if n["source"] == "lsp" or n.get("file") or n.get("group") or n.get("subtitle"):
            continue
        rels = inc_rels.get(nid, set())
        name_key = short_symbol(n.get("qualified") or n.get("label", ""))
        if (
            name_key in STDLIB_NOISE_NAMES
            or not rels
            or rels.issubset({"imports", "imports_from", "references"})
        ):
            drop_ids.add(nid)

    rem_nodes = [n for n in nodes if n["id"] not in drop_ids]
    rem_edges = [e for e in edges if e["from"] not in drop_ids and e["to"] not in drop_ids]

    # Step 2: drop disconnected non-LSP internal leaves/islands when connected internals or external links exist
    adj: Dict[str, Set[str]] = defaultdict(set)
    for e in rem_edges:
        if e["relation"] in ("contains", "method"):
            continue
        adj[e["from"]].add(e["to"])
        adj[e["to"]].add(e["from"])

    seeds: Set[str] = set(priority_ids)
    for n in rem_nodes:
        nid = n["id"]
        if n["role"] != "internal":
            if adj.get(nid):
                seeds.add(nid)
        elif n["source"] == "lsp" or n.get("group") or n.get("subtitle"):
            seeds.add(nid)

    reachable: Set[str] = set(seeds)
    queue = list(seeds)
    while queue:
        curr = queue.pop()
        for nxt in adj.get(curr, ()):
            if nxt not in reachable:
                reachable.add(nxt)
                queue.append(nxt)

    internal_nodes = [n for n in rem_nodes if n["role"] == "internal"]
    kept_internals = [n for n in internal_nodes if n["id"] in reachable]
    if internal_nodes and kept_internals:
        for n in internal_nodes:
            if n["id"] not in reachable:
                drop_ids.add(n["id"])
        rem_nodes = [n for n in rem_nodes if n["id"] not in drop_ids]
        rem_edges = [e for e in rem_edges if e["from"] not in drop_ids and e["to"] not in drop_ids]

    return rem_nodes, rem_edges


def select_diagram_nodes(
    nodes: List[Dict[str, Any]],
    max_nodes: int,
    max_per_hop: int,
    priority_ids: Optional[Set[str]] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
    """Select nodes to draw in Mermaid, returning (kept_nodes, omitted_counts_by_bucket)."""
    priority_set = priority_ids or set()
    by_role: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for n in nodes:
        by_role[n["role"]].append(n)

    def sort_key(n: Dict[str, Any]) -> Tuple[Any, ...]:
        return (
            0 if n["id"] in priority_set else 1,
            n["depth"],
            -source_rank(n["source"]),
            n["file"],
            n["line"],
            n["label"].lower(),
        )

    kept: List[Dict[str, Any]] = []
    omitted: Dict[str, int] = {"upstream": 0, "internal": 0, "downstream": 0}

    # Always keep target
    for t in by_role.get("target", []):
        kept.append(t)

    # Cap per-hop within upstream, internal, and downstream+external
    def cap_bucket(bucket_name: str, items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        by_depth: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
        for item in items:
            by_depth[item["depth"]].append(item)
        result: List[Dict[str, Any]] = []
        for d in sorted(by_depth.keys()):
            group = sorted(by_depth[d], key=sort_key)
            if len(group) > max_per_hop:
                result.extend(group[:max_per_hop])
                omitted[bucket_name] += len(group) - max_per_hop
            else:
                result.extend(group)
        return result

    up_kept = cap_bucket("upstream", by_role.get("upstream", []))
    int_kept = cap_bucket("internal", by_role.get("internal", []))
    down_kept = cap_bucket(
        "downstream",
        by_role.get("downstream", []) + by_role.get("external", []),
    )

    # Enforce overall max_nodes budget fairly across buckets (always keeping target)
    budget = max(1, max_nodes - len(kept))
    pools = [
        ("internal", int_kept),
        ("upstream", up_kept),
        ("downstream", down_kept),
    ]
    total_candidates = sum(len(p[1]) for p in pools)
    if total_candidates <= budget:
        for _, grp in pools:
            kept.extend(grp)
    else:
        # Round-robin across non-empty pools so both upstream and downstream remain represented
        cursors = {name: 0 for name, _ in pools}
        pool_map = {name: grp for name, grp in pools}
        taken = 0
        while taken < budget:
            progressed = False
            for name, grp in pools:
                idx = cursors[name]
                if idx < len(grp) and taken < budget:
                    kept.append(grp[idx])
                    cursors[name] += 1
                    taken += 1
                    progressed = True
            if not progressed:
                break
        for name, grp in pools:
            if cursors[name] < len(grp):
                omitted[name] += len(grp) - cursors[name]

    return kept, omitted


def build_mermaid(
    merged: Dict[str, Any],
    direction: str,
    max_nodes: int,
    max_per_hop: int,
    layout: str = "elk",
    keep_noise: bool = False,
) -> Tuple[str, Dict[str, str], Dict[str, int], int, Dict[str, Any]]:
    """Generate deterministic Mermaid flowchart text + id map + omitted counts + edge count + stats."""
    nodes = merged["nodes"]
    edges = merged["edges"]
    node_highlights = compute_node_highlights(nodes, edges)
    priority_ids: Set[str] = {nid for nid, h in node_highlights.items() if h in ("error", "fixed")}
    for e in edges:
        if e.get("path") in ("error", "fixed"):
            priority_ids.add(e["from"])
            priority_ids.add(e["to"])

    if not keep_noise:
        nodes, edges = prune_noise(nodes, edges, priority_ids)

    kept_nodes, omitted = select_diagram_nodes(nodes, max_nodes, max_per_hop, priority_ids)

    def stable_sort(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        return sorted(items, key=lambda n: (n["depth"], n["file"], n["line"], n["label"].lower()))

    targets = [n for n in kept_nodes if n["role"] == "target"]
    internals = stable_sort([n for n in kept_nodes if n["role"] == "internal"])
    upstreams = stable_sort([n for n in kept_nodes if n["role"] == "upstream"])
    downstreams = stable_sort([n for n in kept_nodes if n["role"] == "downstream"])
    externals = stable_sort([n for n in kept_nodes if n["role"] == "external"])

    id_map: Dict[str, str] = {}
    for idx, n in enumerate(targets):
        id_map[n["id"]] = f"T{idx}"
    for idx, n in enumerate(upstreams, 1):
        id_map[n["id"]] = f"U{idx}"
    for idx, n in enumerate(internals, 1):
        id_map[n["id"]] = f"I{idx}"
    for idx, n in enumerate(downstreams, 1):
        id_map[n["id"]] = f"D{idx}"
    for idx, n in enumerate(externals, 1):
        id_map[n["id"]] = f"E{idx}"

    error_nodes_count = 0
    fixed_nodes_count = 0
    used_classes: Set[str] = set()

    def render_node(mid: str, n: Dict[str, Any]) -> str:
        nonlocal error_nodes_count, fixed_nodes_count
        lbl = escape_mermaid_text(n["label"], 48, middle=True)
        sub = escape_mermaid_text(n.get("subtitle", ""), 44) if n.get("subtitle") else ""
        loc_raw = format_compact_location(n["file"], n["line"], 44)
        loc = escape_mermaid_text(loc_raw, 44, middle=True)
        parts = [lbl]
        if sub:
            parts.append(f"<i>{sub}</i>")
        if loc and loc != lbl:
            parts.append(loc)
        body = "<br/>".join(parts)
        role = n["role"]
        hl = node_highlights.get(n["id"], "")
        if hl == "error":
            css_cls = "errorPath"
            error_nodes_count += 1
        elif hl == "fixed":
            css_cls = "fixedPath"
            fixed_nodes_count += 1
        else:
            css_cls = role
        used_classes.add(css_cls)
        if role == "target":
            return f'    {mid}(["{body}"]):::{css_cls}'
        if role == "internal":
            return f'    {mid}("{body}"):::{css_cls}'
        if role == "external":
            return f'    {mid}[["{body}"]]:::{css_cls}'
        return f'    {mid}["{body}"]:::{css_cls}'

    lines: List[str] = mermaid_frontmatter_lines(layout)
    lines.append(f"flowchart {direction}")

    # Track which subgraph each rendered node belongs to (for dropping redundant same-box contains edges)
    node_subgraph: Dict[str, str] = {}
    has_custom_groups = any(n.get("group") for n in kept_nodes)

    if has_custom_groups:
        declared_groups: List[Dict[str, str]] = merged.get("groups") or []
        group_lookup: Dict[str, Tuple[str, str]] = {}
        ordered_group_keys: List[str] = []
        group_labels: Dict[str, str] = {}

        for g in declared_groups:
            gid = g["id"].strip()
            glbl = g["label"].strip() or gid
            gkey = gid.lower()
            if gkey not in group_labels:
                ordered_group_keys.append(gkey)
                group_labels[gkey] = glbl
            group_lookup[gkey] = (gkey, glbl)
            group_lookup[glbl.lower()] = (gkey, glbl)

        grouped_nodes: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        ungrouped_nodes: List[Dict[str, Any]] = []
        for n in kept_nodes:
            raw_g = (n.get("group") or "").strip()
            if not raw_g:
                ungrouped_nodes.append(n)
                continue
            rk = raw_g.lower()
            if rk in group_lookup:
                gkey, _ = group_lookup[rk]
            else:
                gkey = rk
                if gkey not in group_labels:
                    ordered_group_keys.append(gkey)
                    group_labels[gkey] = raw_g
                group_lookup[rk] = (gkey, raw_g)
            grouped_nodes[gkey].append(n)

        role_order = {"target": 0, "upstream": 1, "internal": 2, "downstream": 3, "external": 4}
        g_idx = 0
        for gkey in ordered_group_keys:
            gnodes = grouped_nodes.get(gkey) or []
            if not gnodes:
                continue
            g_idx += 1
            sg_id = f"G{g_idx}"
            sg_lbl = escape_mermaid_text(group_labels[gkey], 52)
            lines.append(f'  subgraph {sg_id}["{sg_lbl}"]')
            for n in sorted(
                gnodes,
                key=lambda x: (role_order.get(x["role"], 9), x["depth"], x["file"], x["line"], x["label"].lower()),
            ):
                mid = id_map[n["id"]]
                node_subgraph[mid] = sg_id
                lines.append(render_node(mid, n))
            lines.append("  end")

        # Any ungrouped nodes fall back to standard buckets
        if ungrouped_nodes:
            for sg_id, sg_title, roles in [
                ("Upstream", "Upstream (Callers & Importers)", {"upstream"}),
                ("Focus", "Target", {"target", "internal"}),
                ("Downstream", "Downstream (Callees & Dependencies)", {"downstream", "external"}),
            ]:
                bucket = stable_sort([n for n in ungrouped_nodes if n["role"] in roles])
                if not bucket:
                    continue
                lines.append(f'  subgraph {sg_id}["{sg_title}"]')
                for n in bucket:
                    mid = id_map[n["id"]]
                    node_subgraph[mid] = sg_id
                    lines.append(render_node(mid, n))
                lines.append("  end")

        if omitted["upstream"] > 0:
            lines.append(f'  OU["... +{omitted["upstream"]} more upstream"]:::overflow')
            used_classes.add("overflow")
        if omitted["internal"] > 0:
            lines.append(f'  OI["... +{omitted["internal"]} more internal"]:::overflow')
            used_classes.add("overflow")
        if omitted["downstream"] > 0:
            lines.append(f'  OD["... +{omitted["downstream"]} more downstream"]:::overflow')
            used_classes.add("overflow")
    else:
        # Upstream subgraph
        if upstreams or omitted["upstream"] > 0:
            lines.append('  subgraph Upstream["Upstream (Callers & Importers)"]')
            for n in upstreams:
                mid = id_map[n["id"]]
                node_subgraph[mid] = "Upstream"
                lines.append(render_node(mid, n))
            if omitted["upstream"] > 0:
                lines.append(f'    OU["... +{omitted["upstream"]} more upstream"]:::overflow')
                used_classes.add("overflow")
            lines.append("  end")

        # Focus subgraph
        lines.append('  subgraph Focus["Target"]')
        for n in targets:
            mid = id_map[n["id"]]
            node_subgraph[mid] = "Focus"
            lines.append(render_node(mid, n))
        for n in internals:
            mid = id_map[n["id"]]
            node_subgraph[mid] = "Focus"
            lines.append(render_node(mid, n))
        if omitted["internal"] > 0:
            lines.append(f'    OI["... +{omitted["internal"]} more internal"]:::overflow')
            used_classes.add("overflow")
        lines.append("  end")

        # Downstream subgraph
        if downstreams or externals or omitted["downstream"] > 0:
            lines.append('  subgraph Downstream["Downstream (Callees & Dependencies)"]')
            for n in downstreams:
                mid = id_map[n["id"]]
                node_subgraph[mid] = "Downstream"
                lines.append(render_node(mid, n))
            for n in externals:
                mid = id_map[n["id"]]
                node_subgraph[mid] = "Downstream"
                lines.append(render_node(mid, n))
            if omitted["downstream"] > 0:
                lines.append(f'    OD["... +{omitted["downstream"]} more downstream"]:::overflow')
                used_classes.add("overflow")
            lines.append("  end")

    # Render edges deterministically
    rendered_edges: List[Tuple[str, str, str, str, str]] = []
    for e in edges:
        f_mid = id_map.get(e["from"])
        t_mid = id_map.get(e["to"])
        if not f_mid or not t_mid:
            continue
        edge_path = e.get("path") or ""
        rel = e["relation"]
        # Drop visually redundant containment spokes when parent & child share a subgraph
        if (
            rel in ("contains", "method")
            and node_subgraph.get(f_mid)
            and node_subgraph.get(f_mid) == node_subgraph.get(t_mid)
            and not edge_path
            and not e.get("note")
        ):
            continue
        if e["source"] == "lsp" or e["confidence"] == "verified":
            arrow = "==>"
        elif e["source"] == "graphify" and e["confidence"] == "extracted":
            arrow = "-->"
        else:
            arrow = "-.->"
        if f_mid == t_mid:
            rel_lbl = f"{rel} recursive"
        elif e.get("note"):
            rel_lbl = e["note"] if rel == "calls" else f"{rel}: {e['note']}"
        elif edge_path in ("error", "fixed"):
            rel_lbl = edge_path if rel == "calls" else f"{rel}: {edge_path}"
        else:
            rel_lbl = rel
        safe_lbl = escape_edge_label(rel_lbl)
        rendered_edges.append((f_mid, t_mid, arrow, safe_lbl, edge_path))

    rendered_edges.sort(key=lambda item: (item[0], item[1], item[4], item[3], item[2]))
    lsp_link_indices: List[int] = []
    error_link_indices: List[int] = []
    fixed_link_indices: List[int] = []
    for edge_idx, (f_mid, t_mid, arrow, safe_lbl, edge_path) in enumerate(rendered_edges):
        if safe_lbl:
            lines.append(f"  {f_mid} {arrow}|{safe_lbl}| {t_mid}")
        else:
            lines.append(f"  {f_mid} {arrow} {t_mid}")
        if edge_path == "error":
            error_link_indices.append(edge_idx)
        elif edge_path == "fixed":
            fixed_link_indices.append(edge_idx)
        elif arrow == "==>":
            lsp_link_indices.append(edge_idx)

    # Connect overflow nodes to T0
    overflow_edges_count = 0
    t0 = id_map.get("target") or (f"T0" if targets else None)
    if t0:
        if omitted["upstream"] > 0:
            lines.append(f"  OU -.->|truncated| {t0}")
            overflow_edges_count += 1
        if omitted["internal"] > 0:
            lines.append(f"  {t0} -.->|truncated| OI")
            overflow_edges_count += 1
        if omitted["downstream"] > 0:
            lines.append(f"  {t0} -.->|truncated| OD")
            overflow_edges_count += 1

    # Thin connector styles (default 1px, LSP 1.5px, highlighted paths 1.75px)
    if rendered_edges or overflow_edges_count > 0:
        lines.append("")
        lines.append("  linkStyle default stroke-width:1px")
        if lsp_link_indices:
            idx_csv = ",".join(str(i) for i in lsp_link_indices)
            lines.append(f"  linkStyle {idx_csv} stroke-width:1.5px")
        if error_link_indices:
            idx_csv = ",".join(str(i) for i in error_link_indices)
            lines.append(f"  linkStyle {idx_csv} stroke:#dc2626,stroke-width:1.75px,color:#dc2626")
        if fixed_link_indices:
            idx_csv = ",".join(str(i) for i in fixed_link_indices)
            lines.append(f"  linkStyle {idx_csv} stroke:#16a34a,stroke-width:1.75px,color:#16a34a")

    # Consistent high-contrast borderless styling for light & dark themes (neutral slate downstream; green reserved for fixedPath)
    lines.extend([
        "",
        "  classDef target fill:#eef2ff,stroke:none,stroke-width:0px,color:#1e1b4b",
        "  classDef upstream fill:#ecfeff,stroke:none,stroke-width:0px,color:#0f172a",
        "  classDef internal fill:#fce7f3,stroke:none,stroke-width:0px,color:#0f172a",
        "  classDef downstream fill:#f1f5f9,stroke:none,stroke-width:0px,color:#0f172a",
        "  classDef external fill:#fefce8,stroke:none,stroke-width:0px,color:#0f172a",
        "  classDef overflow fill:#f8fafc,stroke:none,stroke-width:0px,color:#475569",
    ])
    if error_nodes_count > 0:
        lines.append("  classDef errorPath fill:#fecaca,stroke:none,stroke-width:0px,color:#7f1d1d")
    if fixed_nodes_count > 0:
        lines.append("  classDef fixedPath fill:#bbf7d0,stroke:none,stroke-width:0px,color:#14532d")

    highlight_stats: Dict[str, Any] = {
        "error_nodes": error_nodes_count,
        "error_edges": len(error_link_indices),
        "fixed_nodes": fixed_nodes_count,
        "fixed_edges": len(fixed_link_indices),
        "used_classes": sorted(used_classes),
    }
    return "\n".join(lines), id_map, omitted, len(rendered_edges), highlight_stats


def validate_mermaid(text: str) -> List[str]:
    """Validate Mermaid flowchart structure so broken diagrams fail loudly."""
    errors: List[str] = []
    raw_lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    if not raw_lines:
        errors.append("Diagram is empty.")
        return errors

    idx, fm_err = skip_mermaid_frontmatter(raw_lines)
    if fm_err:
        errors.append(fm_err)
        return errors

    if idx >= len(raw_lines) or not raw_lines[idx].startswith("flowchart "):
        errors.append("Diagram must start with 'flowchart TB' or 'flowchart LR' (after optional frontmatter).")
        return errors

    subgraph_depth = 0
    declared_ids: Set[str] = set()
    declared_classes: Set[str] = set()
    used_classes: List[Tuple[int, str]] = []
    edge_refs: List[Tuple[str, str]] = []
    link_style_refs: List[Tuple[int, int]] = []

    node_decl_re = re.compile(r"^\s*([A-Za-z][A-Za-z0-9_]*)\s*(?:\(\[|\[\[|\(\(|\(|\[\"|\[)")
    node_cls_re = re.compile(r":::([A-Za-z][A-Za-z0-9_]*)\s*$")
    edge_re = re.compile(r"^\s*([A-Za-z][A-Za-z0-9_]*)\s+(?:==>|-->|-\.->)(?:\|[^|]*\|)?\s+([A-Za-z][A-Za-z0-9_]*)\s*$")
    link_style_re = re.compile(r"^linkStyle\s+(default|\d+(?:,\d+)*)\s+\S+")
    class_def_re = re.compile(r"^classDef\s+([A-Za-z][A-Za-z0-9_]*)\s+\S+")

    for lineno, ln in enumerate(raw_lines[idx + 1 :], idx + 2):
        stripped = ln.strip()
        cdm = class_def_re.match(stripped)
        if cdm:
            declared_classes.add(cdm.group(1))
            continue
        lsm = link_style_re.match(stripped)
        if lsm:
            if lsm.group(1) != "default":
                for raw_idx in lsm.group(1).split(","):
                    link_style_refs.append((lineno, int(raw_idx)))
            continue
        if stripped.startswith("subgraph "):
            subgraph_depth += 1
            if stripped.count('"') % 2 != 0:
                errors.append(f"Line {lineno}: unbalanced quotes in subgraph header.")
            continue
        if stripped == "end":
            subgraph_depth -= 1
            if subgraph_depth < 0:
                errors.append(f"Line {lineno}: unexpected 'end' without matching subgraph.")
            continue
        em = edge_re.match(ln)
        if em:
            edge_refs.append((em.group(1), em.group(2)))
            continue
        nm = node_decl_re.match(ln)
        if nm:
            nid = nm.group(1)
            if not VALID_ID_RE.match(nid):
                errors.append(f"Line {lineno}: invalid node ID '{nid}'.")
            declared_ids.add(nid)
            if stripped.count('"') % 2 != 0:
                errors.append(f"Line {lineno}: unbalanced quotes in node '{nid}'.")
            cm = node_cls_re.search(stripped)
            if cm:
                used_classes.append((lineno, cm.group(1)))
            continue
        errors.append(f"Line {lineno}: unrecognized Mermaid statement: {stripped}")

    if subgraph_depth != 0:
        errors.append(f"Unbalanced subgraph/end blocks (remaining depth={subgraph_depth}).")
    if not declared_ids:
        errors.append("No nodes declared in Mermaid diagram.")
    for src, dst in edge_refs:
        if src not in declared_ids:
            errors.append(f"Edge references undeclared source node '{src}'.")
        if dst not in declared_ids:
            errors.append(f"Edge references undeclared target node '{dst}'.")
    total_edges = len(edge_refs)
    for lineno, link_idx in link_style_refs:
        if link_idx < 0 or link_idx >= total_edges:
            errors.append(f"Line {lineno}: linkStyle index {link_idx} out of range (total edges={total_edges}).")
    for lineno, cls_name in used_classes:
        if cls_name not in declared_classes:
            errors.append(f"Line {lineno}: node references undeclared classDef '{cls_name}'.")
    return errors


SEQ_ARROW_ALIASES = {
    "->>": "->>",
    "-->>": "-->>",
    "->": "->",
    "-->": "-->",
    "-)": "-)",
    "--)": "--)",
    "-x": "-x",
    "--x": "--x",
    "call": "->>",
    "sync": "->>",
    "return": "-->>",
    "reply": "-->>",
    "response": "-->>",
    "async": "-)",
    "async_return": "--)",
    "fail": "-x",
    "error": "-x",
    "line": "->",
    "dotted": "-->",
}

SEQ_RECT_COLORS = {
    "error": "rgba(220, 38, 38, 0.12)",
    "fixed": "rgba(22, 163, 74, 0.12)",
    "default": "rgba(100, 116, 139, 0.10)",
}
SAFE_COLOR_RE = re.compile(r"^(?:rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*(?:0?\.\d+|1(?:\.0+)?|0))?\s*\)|#[0-9A-Fa-f]{3,8})$")


def build_sequence_mermaid(seq: Dict[str, Any], layout: str = "elk") -> Tuple[str, Dict[str, Any]]:
    """Render a canonical sequence spec into deterministic Mermaid sequenceDiagram text."""
    title = str(seq.get("title") or "Execution Flow").strip()
    summary = str(seq.get("summary") or "").strip()
    autonumber = bool(seq.get("autonumber", True))

    ordered_pids: List[str] = []
    p_meta: Dict[str, Dict[str, str]] = {}

    def register_participant(raw_id: Any, label: Optional[str] = None, kind: str = "participant") -> Optional[str]:
        pid = str(raw_id or "").strip()
        if not pid:
            return None
        key = pid.lower()
        if key not in p_meta:
            ordered_pids.append(key)
            p_kind = "actor" if str(kind or "").lower() == "actor" else "participant"
            p_meta[key] = {
                "mid": f"P{len(ordered_pids)}",
                "label": escape_seq_text(label or pid, 40),
                "kind": p_kind,
            }
        return p_meta[key]["mid"]

    for raw_p in seq.get("participants") or []:
        if isinstance(raw_p, dict):
            pid = raw_p.get("id") or raw_p.get("label")
            lbl = raw_p.get("label") or pid
            register_participant(pid, str(lbl or ""), str(raw_p.get("kind") or "participant"))
        else:
            register_participant(raw_p, str(raw_p or ""), "participant")

    # Pre-scan steps so any undeclared participant is declared in order of first appearance
    def scan_steps(steps: List[Any]) -> None:
        for st in steps:
            if not isinstance(st, dict):
                continue
            st_type = str(st.get("type") or "message").lower()
            if st_type == "note":
                ov = st.get("over")
                if isinstance(ov, list):
                    for item in ov:
                        register_participant(item)
                elif ov:
                    register_participant(ov)
                if st.get("participant"):
                    register_participant(st.get("participant"))
            elif st_type in ("loop", "opt", "alt", "par", "rect", "critical", "break"):
                scan_steps(st.get("steps") or [])
                scan_steps(st.get("else_steps") or [])
                scan_steps(st.get("and_steps") or [])
                for br in st.get("branches") or []:
                    if isinstance(br, dict):
                        scan_steps(br.get("steps") or [])
            else:
                register_participant(st.get("from"))
                register_participant(st.get("to"))

    raw_steps = list(seq.get("steps") or [])
    scan_steps(raw_steps)

    # sequenceDiagram does not use graph layout engines (elk/dagre).
    lines: List[str] = ["sequenceDiagram"]
    if autonumber:
        lines.append("  autonumber")
    for key in ordered_pids:
        pm = p_meta[key]
        lines.append(f"  {pm['kind']} {pm['mid']} as {pm['label']}")

    active_depth: Dict[str, int] = defaultdict(int)
    step_count = 0
    has_error = False
    has_fixed = False

    def resolve_pid(raw_id: Any) -> Optional[str]:
        pid = str(raw_id or "").strip().lower()
        return p_meta[pid]["mid"] if pid in p_meta else None

    def emit_step(st: Dict[str, Any], indent: str) -> None:
        nonlocal step_count, has_error, has_fixed
        st_type = str(st.get("type") or "message").lower()

        if st_type == "note":
            text = escape_seq_text(str(st.get("text") or st.get("message") or ""), 84)
            if not text:
                return
            ov = st.get("over")
            if ov:
                raw_list = ov if isinstance(ov, list) else [ov]
                mids = [m for m in (resolve_pid(x) for x in raw_list) if m]
                if not mids:
                    return
                target_span = mids[0] if len(mids) == 1 else f"{mids[0]},{mids[-1]}"
                lines.append(f"{indent}Note over {target_span}: {text}")
                step_count += 1
            else:
                pos = str(st.get("position") or "right of").strip().lower()
                if pos not in ("left of", "right of"):
                    pos = "right of"
                mid = resolve_pid(st.get("participant") or st.get("from"))
                if not mid:
                    return
                lines.append(f"{indent}Note {pos} {mid}: {text}")
                step_count += 1
            return

        if st_type in ("loop", "opt", "critical", "break"):
            inner = st.get("steps") or []
            if not inner:
                return
            lbl = escape_seq_text(str(st.get("label") or st_type), 72)
            lines.append(f"{indent}{st_type} {lbl}")
            emit_step_list(inner, indent + "  ")
            lines.append(f"{indent}end")
            return

        if st_type == "rect":
            inner = st.get("steps") or []
            if not inner:
                return
            ptag = norm_path_tag(st.get("path") or st.get("highlight"))
            raw_color = str(st.get("color") or "").strip()
            if ptag == "error":
                color = SEQ_RECT_COLORS["error"]
                has_error = True
            elif ptag == "fixed":
                color = SEQ_RECT_COLORS["fixed"]
                has_fixed = True
            elif raw_color and SAFE_COLOR_RE.match(raw_color):
                color = raw_color
            else:
                color = SEQ_RECT_COLORS["default"]
            lines.append(f"{indent}rect {color}")
            lbl = escape_seq_text(str(st.get("label") or ""), 72)
            if lbl and ordered_pids:
                first_mid = p_meta[ordered_pids[0]]["mid"]
                last_mid = p_meta[ordered_pids[-1]]["mid"]
                span = first_mid if first_mid == last_mid else f"{first_mid},{last_mid}"
                lines.append(f"{indent}  Note over {span}: {lbl}")
            emit_step_list(inner, indent + "  ")
            lines.append(f"{indent}end")
            return

        if st_type in ("alt", "par"):
            sep_kw = "else" if st_type == "alt" else "and"
            branches: List[Dict[str, Any]] = []
            if isinstance(st.get("branches"), list) and st["branches"]:
                branches = [b for b in st["branches"] if isinstance(b, dict) and (b.get("steps") or [])]
            else:
                if st.get("steps"):
                    branches.append({"label": st.get("label") or "", "steps": st.get("steps")})
                other_steps = st.get("else_steps") if st_type == "alt" else st.get("and_steps")
                other_lbl = st.get("else_label") if st_type == "alt" else st.get("and_label")
                if other_steps:
                    branches.append({"label": other_lbl or "", "steps": other_steps})
            if not branches:
                return
            for b_idx, br in enumerate(branches):
                kw = st_type if b_idx == 0 else sep_kw
                blbl = escape_seq_text(str(br.get("label") or ""), 72)
                lines.append(f"{indent}{kw} {blbl}" if blbl else f"{indent}{kw}")
                emit_step_list(br.get("steps") or [], indent + "  ")
            lines.append(f"{indent}end")
            return

        # Standard message step
        f_mid = resolve_pid(st.get("from"))
        t_mid = resolve_pid(st.get("to"))
        if not f_mid or not t_mid:
            return
        raw_arrow = str(st.get("arrow") or "->>").strip().lower()
        arrow = SEQ_ARROW_ALIASES.get(raw_arrow, "->>")
        msg = escape_seq_text(str(st.get("message") or st.get("label") or st.get("text") or "call"), 86)
        lines.append(f"{indent}{f_mid}{arrow}{t_mid}: {msg}")
        step_count += 1
        if st.get("activate"):
            lines.append(f"{indent}activate {t_mid}")
            active_depth[t_mid] += 1
        if st.get("deactivate") and active_depth[f_mid] > 0:
            lines.append(f"{indent}deactivate {f_mid}")
            active_depth[f_mid] -= 1

    def emit_step_list(steps: List[Any], indent: str) -> None:
        nonlocal has_error, has_fixed
        open_rect_tag = ""
        for raw_st in steps:
            if not isinstance(raw_st, dict):
                continue
            st_type = str(raw_st.get("type") or "message").lower()
            step_path = norm_path_tag(raw_st.get("path") or raw_st.get("highlight")) if st_type != "rect" else ""
            if step_path not in ("error", "fixed"):
                step_path = ""
            if step_path != open_rect_tag:
                if open_rect_tag:
                    lines.append(f"{indent}end")
                    open_rect_tag = ""
                if step_path:
                    if step_path == "error":
                        has_error = True
                    else:
                        has_fixed = True
                    lines.append(f"{indent}rect {SEQ_RECT_COLORS[step_path]}")
                    open_rect_tag = step_path
            cur_indent = indent + "  " if open_rect_tag else indent
            emit_step(raw_st, cur_indent)
        if open_rect_tag:
            lines.append(f"{indent}end")

    emit_step_list(raw_steps, "  ")

    # Auto-close any active lifelines so Mermaid never hits unbalanced activation
    for key in ordered_pids:
        mid = p_meta[key]["mid"]
        while active_depth[mid] > 0:
            lines.append(f"  deactivate {mid}")
            active_depth[mid] -= 1

    meta = {
        "title": title,
        "summary": summary,
        "participants": len(ordered_pids),
        "steps": step_count,
        "has_error": has_error,
        "has_fixed": has_fixed,
    }
    return "\n".join(lines), meta


def validate_sequence_mermaid(text: str) -> List[str]:
    """Validate Mermaid sequenceDiagram syntax so broken diagrams fail loudly."""
    errors: List[str] = []
    raw_lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    if not raw_lines:
        return ["Sequence diagram is empty."]
    idx, fm_err = skip_mermaid_frontmatter(raw_lines)
    if fm_err:
        return [fm_err]
    if idx >= len(raw_lines) or raw_lines[idx].strip() != "sequenceDiagram":
        return ["Sequence diagram must start with 'sequenceDiagram' (after optional frontmatter)."]

    declared: Set[str] = set()
    block_stack: List[str] = []
    active_depth: Dict[str, int] = defaultdict(int)
    event_count = 0

    part_re = re.compile(r"^(participant|actor)\s+([A-Za-z][A-Za-z0-9_]*)(?:\s+as\s+.+)?$")
    msg_re = re.compile(r"^([A-Za-z][A-Za-z0-9_]*)(?:-->>|->>|-->|->|--\)|-\)|--x|-x)([A-Za-z][A-Za-z0-9_]*)\s*:\s*\S.*$")
    note_over_re = re.compile(r"^Note\s+over\s+([A-Za-z][A-Za-z0-9_]*)(?:\s*,\s*([A-Za-z][A-Za-z0-9_]*))?\s*:\s*\S.*$")
    note_side_re = re.compile(r"^Note\s+(?:left of|right of)\s+([A-Za-z][A-Za-z0-9_]*)\s*:\s*\S.*$")
    act_re = re.compile(r"^(activate|deactivate)\s+([A-Za-z][A-Za-z0-9_]*)$")
    block_open_re = re.compile(r"^(loop|alt|opt|par|rect|critical|break)\b(.*)$")

    for lineno, ln in enumerate(raw_lines[idx + 1 :], idx + 2):
        s = ln.strip()
        if ";" in s:
            errors.append(f"Line {lineno}: stray ';' in sequence statement: {s}")
            continue
        if s == "autonumber":
            continue
        pm = part_re.match(s)
        if pm:
            declared.add(pm.group(2))
            continue
        am = act_re.match(s)
        if am:
            op, pid = am.group(1), am.group(2)
            if pid not in declared:
                errors.append(f"Line {lineno}: {op} references undeclared participant '{pid}'.")
            elif op == "activate":
                active_depth[pid] += 1
            else:
                if active_depth[pid] <= 0:
                    errors.append(f"Line {lineno}: deactivate '{pid}' without matching activate.")
                else:
                    active_depth[pid] -= 1
            continue
        nom = note_over_re.match(s)
        if nom:
            for pid in (nom.group(1), nom.group(2)):
                if pid and pid not in declared:
                    errors.append(f"Line {lineno}: Note references undeclared participant '{pid}'.")
            event_count += 1
            continue
        nsm = note_side_re.match(s)
        if nsm:
            if nsm.group(1) not in declared:
                errors.append(f"Line {lineno}: Note references undeclared participant '{nsm.group(1)}'.")
            event_count += 1
            continue
        if s == "end":
            if not block_stack:
                errors.append(f"Line {lineno}: unexpected 'end' without matching block.")
            else:
                block_stack.pop()
            continue
        if s == "else" or s.startswith("else "):
            if not block_stack or block_stack[-1] != "alt":
                errors.append(f"Line {lineno}: 'else' outside 'alt' block.")
            continue
        if s == "and" or s.startswith("and "):
            if not block_stack or block_stack[-1] != "par":
                errors.append(f"Line {lineno}: 'and' outside 'par' block.")
            continue
        bm = block_open_re.match(s)
        if bm:
            block_stack.append(bm.group(1))
            continue
        mm = msg_re.match(s)
        if mm:
            src, dst = mm.group(1), mm.group(2)
            if src not in declared:
                errors.append(f"Line {lineno}: message references undeclared source '{src}'.")
            if dst not in declared:
                errors.append(f"Line {lineno}: message references undeclared target '{dst}'.")
            event_count += 1
            continue
        errors.append(f"Line {lineno}: unrecognized sequenceDiagram statement: {s}")

    if block_stack:
        errors.append(f"Unclosed sequence block(s): {', '.join(block_stack)}.")
    for pid, depth in active_depth.items():
        if depth != 0:
            errors.append(f"Unbalanced activate/deactivate for participant '{pid}' (remaining={depth}).")
    if event_count == 0:
        errors.append("Sequence diagram contains no messages or notes.")
    return errors


def escape_state_text(text: str, max_len: int = 64) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    s = s.replace("::", ".").replace(":", " -")
    s = s.replace('"', "'").replace(";", ",").replace("`", "'").replace("{", "(").replace("}", ")")
    s = re.sub(r"\s+", " ", s).strip()
    return truncate_text(s, max_len)


def build_state_mermaid(spec: Dict[str, Any], layout: str = "elk") -> Tuple[str, Dict[str, Any]]:
    """Render a canonical state machine spec into deterministic Mermaid stateDiagram-v2."""
    title = str(spec.get("title") or "State Lifecycle").strip()
    summary = str(spec.get("summary") or "").strip()
    direction = str(spec.get("direction") or "TB").strip().upper()
    if direction not in ("TB", "LR", "BT", "RL"):
        direction = "TB"

    state_meta: Dict[str, Dict[str, Any]] = {}
    ordered_top_keys: List[str] = []
    child_keys: Set[str] = set()
    counter = 0

    def register_state(raw_id: Any, label: Optional[str] = None, path_tag: str = "", is_child: bool = False) -> Optional[str]:
        nonlocal counter
        sid = str(raw_id or "").strip()
        if not sid or sid == "[*]":
            return "[*]" if sid == "[*]" else None
        key = sid.lower()
        if key not in state_meta:
            counter += 1
            state_meta[key] = {
                "mid": f"S{counter}",
                "label": escape_state_text(label or sid, 48),
                "path": norm_path_tag(path_tag),
                "children": [],
                "transitions": [],
            }
            if is_child:
                child_keys.add(key)
            else:
                ordered_top_keys.append(key)
        else:
            if label:
                state_meta[key]["label"] = escape_state_text(label, 48)
            pt = norm_path_tag(path_tag)
            if pt:
                state_meta[key]["path"] = pt
        return state_meta[key]["mid"]

    def ingest_state_list(raw_list: List[Any], is_child: bool = False) -> List[str]:
        keys: List[str] = []
        for item in raw_list:
            if isinstance(item, dict):
                sid = item.get("id") or item.get("label") or item.get("name")
                lbl = item.get("label") or item.get("name") or sid
                pt = item.get("path") or item.get("highlight") or ""
                mid = register_state(sid, str(lbl or ""), str(pt), is_child=is_child)
                if mid and mid != "[*]":
                    k = str(sid).strip().lower()
                    keys.append(k)
                    sub_states = item.get("states") or []
                    if sub_states:
                        state_meta[k]["children"] = ingest_state_list(sub_states, is_child=True)
                    sub_trans = item.get("transitions") or []
                    if sub_trans:
                        state_meta[k]["transitions"] = list(sub_trans)
                        for tr in sub_trans:
                            if isinstance(tr, dict):
                                for ep in (tr.get("from"), tr.get("to")):
                                    if ep and str(ep).strip() != "[*]" and str(ep).strip().lower() not in state_meta:
                                        register_state(ep, str(ep), is_child=True)
                                        state_meta[k]["children"].append(str(ep).strip().lower())
            else:
                mid = register_state(item, str(item), is_child=is_child)
                if mid and mid != "[*]":
                    keys.append(str(item).strip().lower())
        return keys

    ingest_state_list(spec.get("states") or [], is_child=False)

    top_transitions = list(spec.get("transitions") or [])
    for tr in top_transitions:
        if isinstance(tr, dict):
            register_state(tr.get("from"))
            register_state(tr.get("to"))

    raw_notes = list(spec.get("notes") or [])
    for nt in raw_notes:
        if isinstance(nt, dict):
            register_state(nt.get("state") or nt.get("target"))

    def resolve_state(raw_id: Any) -> Optional[str]:
        sid = str(raw_id or "").strip()
        if sid == "[*]":
            return "[*]"
        key = sid.lower()
        return state_meta[key]["mid"] if key in state_meta else None

    # Omit layout frontmatter on stateDiagram-v2: Mermaid 11 throws
    # "Unknown layout algorithm: elk" when @mermaid-js/layout-elk is not registered.
    lines: List[str] = ["stateDiagram-v2"]
    if direction:
        lines.append(f"  direction {direction}")

    error_states: List[str] = []
    fixed_states: List[str] = []
    transition_count = 0
    has_error = False
    has_fixed = False

    def emit_state_decl(key: str, indent: str) -> None:
        nonlocal transition_count, has_error, has_fixed
        sm = state_meta[key]
        mid = sm["mid"]
        if sm["path"] == "error":
            error_states.append(mid)
            has_error = True
        elif sm["path"] == "fixed":
            fixed_states.append(mid)
            has_fixed = True

        if sm["children"] or sm["transitions"]:
            lines.append(f'{indent}state "{sm["label"]}" as {mid} {{')
            seen_local: Set[str] = set()
            for ck in sm["children"]:
                if ck not in seen_local:
                    seen_local.add(ck)
                    emit_state_decl(ck, indent + "  ")
            for tr in sm["transitions"]:
                if isinstance(tr, dict):
                    emit_transition(tr, indent + "  ")
            lines.append(f"{indent}}}")
        else:
            lines.append(f'{indent}state "{sm["label"]}" as {mid}')

    def emit_transition(tr: Dict[str, Any], indent: str) -> None:
        nonlocal transition_count, has_error, has_fixed
        f_mid = resolve_state(tr.get("from"))
        t_mid = resolve_state(tr.get("to"))
        if not f_mid or not t_mid:
            return
        lbl = escape_state_text(str(tr.get("label") or tr.get("event") or tr.get("trigger") or ""), 64)
        pt = norm_path_tag(tr.get("path") or tr.get("highlight"))
        if pt == "error":
            has_error = True
            if lbl and "[ERROR]" not in lbl.upper():
                lbl = f"[ERROR] {lbl}"
            elif not lbl:
                lbl = "[ERROR]"
        elif pt == "fixed":
            has_fixed = True
            if lbl and "[FIXED]" not in lbl.upper():
                lbl = f"[FIXED] {lbl}"
            elif not lbl:
                lbl = "[FIXED]"
        if lbl:
            lines.append(f"{indent}{f_mid} --> {t_mid} : {lbl}")
        else:
            lines.append(f"{indent}{f_mid} --> {t_mid}")
        transition_count += 1

    for key in ordered_top_keys:
        if key not in child_keys:
            emit_state_decl(key, "  ")

    for tr in top_transitions:
        if isinstance(tr, dict):
            emit_transition(tr, "  ")

    for nt in raw_notes:
        if not isinstance(nt, dict):
            continue
        smid = resolve_state(nt.get("state") or nt.get("target"))
        txt = escape_state_text(str(nt.get("text") or nt.get("note") or ""), 72)
        if not smid or smid == "[*]" or not txt:
            continue
        pos = str(nt.get("position") or "right of").strip().lower()
        if pos not in ("left of", "right of"):
            pos = "right of"
        lines.append(f"  note {pos} {smid} : {txt}")

    if error_states:
        lines.append("  classDef errorState fill:#fecaca,stroke:none,stroke-width:0px,color:#7f1d1d")
        lines.append(f"  class {','.join(error_states)} errorState")
    if fixed_states:
        lines.append("  classDef fixedState fill:#bbf7d0,stroke:none,stroke-width:0px,color:#14532d")
        lines.append(f"  class {','.join(fixed_states)} fixedState")

    meta = {
        "title": title,
        "summary": summary,
        "states": len(state_meta),
        "transitions": transition_count,
        "has_error": has_error,
        "has_fixed": has_fixed,
    }
    return "\n".join(lines), meta


def validate_state_mermaid(text: str) -> List[str]:
    """Validate Mermaid stateDiagram-v2 syntax."""
    errors: List[str] = []
    raw_lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    if not raw_lines:
        return ["State diagram is empty."]
    idx, fm_err = skip_mermaid_frontmatter(raw_lines)
    if fm_err:
        return [fm_err]
    if idx >= len(raw_lines) or raw_lines[idx].strip() != "stateDiagram-v2":
        return ["State diagram must start with 'stateDiagram-v2' (after optional frontmatter)."]

    declared: Set[str] = {"[*]"}
    declared_classes: Set[str] = set()
    used_classes: List[Tuple[int, str, str]] = []
    trans_refs: List[Tuple[int, str, str]] = []
    note_refs: List[Tuple[int, str]] = []
    brace_depth = 0

    dir_re = re.compile(r"^direction\s+(TB|LR|BT|RL)$")
    state_decl_re = re.compile(r'^state\s+"[^"]+"\s+as\s+([A-Za-z][A-Za-z0-9_]*)(?:\s*\{)?$')
    trans_re = re.compile(r"^(\[\*\]|[A-Za-z][A-Za-z0-9_]*)\s+-->\s+(\[\*\]|[A-Za-z][A-Za-z0-9_]*)(?:\s*:\s*([^:\n;]+))?$")
    note_re = re.compile(r"^note\s+(?:left of|right of)\s+([A-Za-z][A-Za-z0-9_]*)\s*:\s*([^:\n;]+)$")
    class_def_re = re.compile(r"^classDef\s+([A-Za-z][A-Za-z0-9_]*)\s+\S+")
    class_apply_re = re.compile(r"^class\s+([A-Za-z][A-Za-z0-9_]*(?:,[A-Za-z][A-Za-z0-9_]*)*)\s+([A-Za-z][A-Za-z0-9_]*)$")

    for lineno, ln in enumerate(raw_lines[idx + 1 :], idx + 2):
        s = ln.strip()
        if ";" in s:
            errors.append(f"Line {lineno}: stray ';' in stateDiagram statement: {s}")
            continue
        if dir_re.match(s):
            continue
        if s == "}":
            brace_depth -= 1
            if brace_depth < 0:
                errors.append(f"Line {lineno}: unexpected '}}' without matching composite state.")
            continue
        sdm = state_decl_re.match(s)
        if sdm:
            declared.add(sdm.group(1))
            if s.endswith("{"):
                brace_depth += 1
            continue
        tm = trans_re.match(s)
        if tm:
            trans_refs.append((lineno, tm.group(1), tm.group(2)))
            continue
        nm = note_re.match(s)
        if nm:
            note_refs.append((lineno, nm.group(1)))
            continue
        cdm = class_def_re.match(s)
        if cdm:
            declared_classes.add(cdm.group(1))
            continue
        cam = class_apply_re.match(s)
        if cam:
            for sid in cam.group(1).split(","):
                used_classes.append((lineno, sid, cam.group(2)))
            continue
        errors.append(f"Line {lineno}: unrecognized stateDiagram-v2 statement: {s}")

    if brace_depth != 0:
        errors.append(f"Unbalanced composite state braces (remaining depth={brace_depth}).")
    if not trans_refs:
        errors.append("State diagram contains no transitions.")
    for lineno, src, dst in trans_refs:
        if src not in declared:
            errors.append(f"Line {lineno}: transition references undeclared source state '{src}'.")
        if dst not in declared:
            errors.append(f"Line {lineno}: transition references undeclared target state '{dst}'.")
    for lineno, sid in note_refs:
        if sid not in declared:
            errors.append(f"Line {lineno}: note references undeclared state '{sid}'.")
    for lineno, sid, cls_name in used_classes:
        if sid not in declared:
            errors.append(f"Line {lineno}: class references undeclared state '{sid}'.")
        if cls_name not in declared_classes:
            errors.append(f"Line {lineno}: state references undeclared classDef '{cls_name}'.")
    return errors


CLASS_REL_SPECS: Dict[str, Tuple[str, bool]] = {
    # relation_type -> (mermaid_arrow, flip_endpoints_so_parent_is_left)
    "inherits": ("<|--", True),
    "extends": ("<|--", True),
    "implements": ("<|..", True),
    "composes": ("*--", False),
    "owns": ("*--", False),
    "aggregates": ("o--", False),
    "holds": ("o--", False),
    "associates": ("-->", False),
    "uses": ("-->", False),
    "references": ("-->", False),
    "depends": ("..>", False),
    "calls": ("..>", False),
    "links": ("--", False),
    "<|--": ("<|--", False),
    "--|>": ("--|>", False),
    "<|..": ("<|..", False),
    "..|>": ("..|>", False),
    "*--": ("*--", False),
    "--*": ("--*", False),
    "o--": ("o--", False),
    "--o": ("--o", False),
    "-->": ("-->", False),
    "<--": ("<--", False),
    "..>": ("..>", False),
    "<..": ("<..", False),
    "--": ("--", False),
    "..": ("..", False),
}
CLASS_ARROW_LEGEND: List[Tuple[str, str]] = [
    ("inherits", "`<|--` Inheritance (hollow △, solid)"),
    ("implements", "`<|..` Implements (hollow △, dashed)"),
    ("composes", "`*--` Composition / owns (filled ◆)"),
    ("aggregates", "`o--` Aggregation / holds (hollow ◇)"),
    ("associates", "`-->` Association / uses (solid →)"),
    ("depends", "`..>` Dependency (dashed ⇢)"),
    ("links", "`--` Link (solid)"),
    ("dashed_link", "`..` Dashed link"),
]
CLASS_ARROW_CATEGORY: Dict[str, str] = {
    "<|--": "inherits",
    "--|>": "inherits",
    "<|..": "implements",
    "..|>": "implements",
    "*--": "composes",
    "--*": "composes",
    "o--": "aggregates",
    "--o": "aggregates",
    "-->": "associates",
    "<--": "associates",
    "..>": "depends",
    "<..": "depends",
    "--": "links",
    "..": "dashed_link",
}
TEMPLATE_ANGLE_RE = re.compile(r"<([A-Za-z0-9_:, *&./]+)>")


def escape_class_label(text: str, max_len: int = 48) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    s = s.replace('"', "'").replace(";", ",").replace("`", "'").replace("{", "(").replace("}", ")")
    s = truncate_text(s, max_len)
    s = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return s


def escape_class_member(text: str, max_len: int = 64) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    s = TEMPLATE_ANGLE_RE.sub(r"~\1~", s)
    s = s.replace('"', "'").replace(";", ",").replace("`", "'").replace("{", "(").replace("}", ")")
    return truncate_text(s, max_len)


def build_class_mermaid(spec: Dict[str, Any], layout: str = "elk") -> Tuple[str, Dict[str, Any]]:
    """Render a canonical class/ownership spec into deterministic Mermaid classDiagram."""
    title = str(spec.get("title") or "Type & Ownership Model").strip()
    summary = str(spec.get("summary") or "").strip()
    direction = str(spec.get("direction") or "TB").strip().upper()
    if direction not in ("TB", "LR", "BT", "RL"):
        direction = "TB"

    ordered_keys: List[str] = []
    cls_meta: Dict[str, Dict[str, Any]] = {}

    def register_class(
        raw_id: Any,
        name: Optional[str] = None,
        stereotype: str = "",
        members: Optional[List[Any]] = None,
        path_tag: str = "",
    ) -> Optional[str]:
        cid = str(raw_id or "").strip()
        if not cid:
            return None
        key = cid.lower()
        if key not in cls_meta:
            ordered_keys.append(key)
            cls_meta[key] = {
                "mid": f"C{len(ordered_keys)}",
                "name": escape_class_label(name or cid, 48),
                "stereotype": escape_state_text(stereotype, 28) if stereotype else "",
                "members": [escape_class_member(str(m)) for m in (members or []) if str(m).strip()],
                "path": norm_path_tag(path_tag),
            }
        else:
            if name:
                cls_meta[key]["name"] = escape_class_label(name, 48)
            if stereotype:
                cls_meta[key]["stereotype"] = escape_state_text(stereotype, 28)
            if members:
                for m in members:
                    ms = escape_class_member(str(m))
                    if ms and ms not in cls_meta[key]["members"]:
                        cls_meta[key]["members"].append(ms)
            pt = norm_path_tag(path_tag)
            if pt:
                cls_meta[key]["path"] = pt
        return cls_meta[key]["mid"]

    for raw_c in spec.get("classes") or []:
        if isinstance(raw_c, dict):
            cid = raw_c.get("id") or raw_c.get("name") or raw_c.get("label")
            cname = raw_c.get("name") or raw_c.get("label") or cid
            register_class(
                cid,
                str(cname or ""),
                str(raw_c.get("stereotype") or raw_c.get("kind") or ""),
                list(raw_c.get("members") or []) + list(raw_c.get("fields") or []) + list(raw_c.get("methods") or []),
                str(raw_c.get("path") or raw_c.get("highlight") or ""),
            )
        else:
            register_class(raw_c, str(raw_c))

    raw_rels = list(spec.get("relations") or [])
    for rel in raw_rels:
        if isinstance(rel, dict):
            register_class(rel.get("from"))
            register_class(rel.get("to"))

    def resolve_cls(raw_id: Any) -> Optional[str]:
        key = str(raw_id or "").strip().lower()
        return cls_meta[key]["mid"] if key in cls_meta else None

    lines: List[str] = mermaid_frontmatter_lines(layout)
    lines.append("classDiagram")
    if direction:
        lines.append(f"  direction {direction}")

    error_classes: List[str] = []
    fixed_classes: List[str] = []

    for key in ordered_keys:
        cm = cls_meta[key]
        mid = cm["mid"]
        if cm["path"] == "error":
            error_classes.append(mid)
        elif cm["path"] == "fixed":
            fixed_classes.append(mid)

        body_lines: List[str] = []
        if cm["stereotype"]:
            body_lines.append(f"    <<{cm['stereotype']}>>")
        for m in cm["members"]:
            body_lines.append(f"    {m}")

        if body_lines:
            lines.append(f'  class {mid}["{cm["name"]}"] {{')
            lines.extend(body_lines)
            lines.append("  }")
        else:
            lines.append(f'  class {mid}["{cm["name"]}"]')

    rel_count = 0
    used_arrow_cats: Set[str] = set()
    for rel in raw_rels:
        if not isinstance(rel, dict):
            continue
        f_mid = resolve_cls(rel.get("from"))
        t_mid = resolve_cls(rel.get("to"))
        if not f_mid or not t_mid:
            continue
        raw_type = str(rel.get("type") or rel.get("relation") or "associates").strip().lower()
        arrow, flip = CLASS_REL_SPECS.get(raw_type, ("-->", False))
        cat = CLASS_ARROW_CATEGORY.get(arrow)
        if cat:
            used_arrow_cats.add(cat)
        f_card = escape_state_text(str(rel.get("from_card") or ""), 12)
        t_card = escape_state_text(str(rel.get("to_card") or ""), 12)
        if flip:
            left_mid, right_mid = t_mid, f_mid
            left_card, right_card = t_card, f_card
        else:
            left_mid, right_mid = f_mid, t_mid
            left_card, right_card = f_card, t_card
        lbl = escape_state_text(str(rel.get("label") or rel.get("note") or ""), 48)
        lc = f' "{left_card}"' if left_card else ""
        rc = f' "{right_card}"' if right_card else ""
        suffix = f" : {lbl}" if lbl else ""
        lines.append(f"  {left_mid}{lc} {arrow}{rc} {right_mid}{suffix}")
        rel_count += 1

    if error_classes:
        lines.append("  classDef errorClass fill:#fecaca,stroke:none,stroke-width:0px,color:#7f1d1d")
        lines.append(f"  class {','.join(error_classes)} errorClass")
    if fixed_classes:
        lines.append("  classDef fixedClass fill:#bbf7d0,stroke:none,stroke-width:0px,color:#14532d")
        lines.append(f"  class {','.join(fixed_classes)} fixedClass")

    meta = {
        "title": title,
        "summary": summary,
        "classes": len(ordered_keys),
        "relations": rel_count,
        "used_arrows": [cat for cat, _ in CLASS_ARROW_LEGEND if cat in used_arrow_cats],
        "has_error": bool(error_classes),
        "has_fixed": bool(fixed_classes),
    }
    return "\n".join(lines), meta


def validate_class_mermaid(text: str) -> List[str]:
    """Validate Mermaid classDiagram syntax."""
    errors: List[str] = []
    raw_lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    if not raw_lines:
        return ["Class diagram is empty."]
    idx, fm_err = skip_mermaid_frontmatter(raw_lines)
    if fm_err:
        return [fm_err]
    if idx >= len(raw_lines) or raw_lines[idx].strip() != "classDiagram":
        return ["Class diagram must start with 'classDiagram' (after optional frontmatter)."]

    declared: Set[str] = set()
    declared_styles: Set[str] = set()
    used_styles: List[Tuple[int, str, str]] = []
    rel_refs: List[Tuple[int, str, str]] = []
    in_class_block = False

    dir_re = re.compile(r"^direction\s+(TB|LR|BT|RL)$")
    cls_decl_re = re.compile(r'^class\s+([A-Za-z][A-Za-z0-9_]*)(?:\["[^"]+"\])?(?:\s*\{)?$')
    rel_re = re.compile(
        r'^([A-Za-z][A-Za-z0-9_]*)(?:\s+"[^"]+")?\s+'
        r'(?:<\|--|--\|>|<\|\.\.|\.\.\|>|\*--|--\*|o--|--o|-->|<--|\.\.>|\<\.\.|--|\.\.)'
        r'(?:\s+"[^"]+")?\s+([A-Za-z][A-Za-z0-9_]*)(?:\s*:\s*\S.*)?$'
    )
    class_def_re = re.compile(r"^classDef\s+([A-Za-z][A-Za-z0-9_]*)\s+\S+")
    class_apply_re = re.compile(r"^class\s+([A-Za-z][A-Za-z0-9_]*(?:,[A-Za-z][A-Za-z0-9_]*)*)\s+([A-Za-z][A-Za-z0-9_]*)$")

    for lineno, ln in enumerate(raw_lines[idx + 1 :], idx + 2):
        s = ln.strip()
        s_no_ent = re.sub(r"&(?:amp|lt|gt|quot|#\d+);", "", s)
        if ";" in s_no_ent:
            errors.append(f"Line {lineno}: stray ';' in classDiagram statement: {s}")
            continue
        if in_class_block:
            if s == "}":
                in_class_block = False
            elif "{" in s or "}" in s:
                errors.append(f"Line {lineno}: unexpected brace inside class body: {s}")
            continue
        if dir_re.match(s):
            continue
        cdm = class_def_re.match(s)
        if cdm:
            declared_styles.add(cdm.group(1))
            continue
        cam = class_apply_re.match(s)
        if cam and not s.endswith("{") and '["' not in s:
            for cid in cam.group(1).split(","):
                used_styles.append((lineno, cid, cam.group(2)))
            continue
        cm = cls_decl_re.match(s)
        if cm:
            declared.add(cm.group(1))
            if s.endswith("{"):
                in_class_block = True
            continue
        rm = rel_re.match(s)
        if rm:
            rel_refs.append((lineno, rm.group(1), rm.group(2)))
            continue
        errors.append(f"Line {lineno}: unrecognized classDiagram statement: {s}")

    if in_class_block:
        errors.append("Unclosed class body block (missing '}').")
    if not declared:
        errors.append("Class diagram declares no classes.")
    for lineno, src, dst in rel_refs:
        if src not in declared:
            errors.append(f"Line {lineno}: relation references undeclared class '{src}'.")
        if dst not in declared:
            errors.append(f"Line {lineno}: relation references undeclared class '{dst}'.")
    for lineno, cid, sty in used_styles:
        if cid not in declared:
            errors.append(f"Line {lineno}: class style references undeclared class '{cid}'.")
        if sty not in declared_styles:
            errors.append(f"Line {lineno}: class references undeclared classDef '{sty}'.")
    return errors


def build_markdown(
    merged: Dict[str, Any],
    mermaid_text: str,
    title_override: Optional[str] = None,
    highlight_stats: Optional[Dict[str, Any]] = None,
    rendered_sequences: Optional[List[Dict[str, Any]]] = None,
    rendered_states: Optional[List[Dict[str, Any]]] = None,
    rendered_classes: Optional[List[Dict[str, Any]]] = None,
) -> str:
    target = merged["target"]
    meta = merged["meta"]

    title = title_override or f"Call Graph: `{target['name'] or 'Unknown'}`"
    ts = dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    loc = format_location(target.get("file", ""), int(target.get("line") or 0))
    sources_str = format_sources(meta.get("sources") or [])

    out: List[str] = [
        f"# {title}",
        "",
        "| Field | Value |",
        "| --- | --- |",
        f"| **Target** | `{escape_md_cell(target.get('name', ''))}` ({escape_md_cell(target.get('kind', 'symbol'))}) |",
        f"| **Location** | `{escape_md_cell(loc)}` |",
        f"| **Repository** | `{escape_md_cell(meta.get('repo', ''))}` |",
        f"| **Backends** | {escape_md_cell(sources_str)} (priority: LSP > Graphify > Search) |",
        f"| **Depth** | {meta.get('up_depth', 2)} hops upstream / {meta.get('down_depth', 2)} hops downstream |",
        f"| **Generated** | {ts} |",
        "",
    ]

    if target.get("signature"):
        out.extend([
            f"**Signature:** `{escape_md_cell(target['signature'])}`",
            "",
        ])

    # Short explanation (Mental Model)
    out.append("## Mental Model")
    out.append("")
    bullets = merged.get("mental_model") or []
    if bullets:
        for b in bullets:
            out.append(f"- {b}")
    elif target.get("summary"):
        out.append(f"- {target['summary']}")
    else:
        up_count = sum(1 for n in merged["nodes"] if n["role"] == "upstream")
        down_count = sum(1 for n in merged["nodes"] if n["role"] in ("downstream", "external"))
        out.append(
            f"- Traced `{target.get('name', '')}` ({target.get('kind', 'symbol')}) at `{loc}`: "
            f"**{up_count}** upstream caller/importer node(s) and **{down_count}** downstream callee/dependency node(s)."
        )
    out.append("")

    # Dynamic legend lines (Arrows + Blocks actually present in diagram)
    arrow_parts = [
        "`==>` LSP verified",
        "`-->` Graphify AST",
        "`-.->` Inferred/Search",
    ]
    hstats = highlight_stats or {}
    if hstats.get("error_edges", 0) > 0:
        arrow_parts.append("**Red** error path")
    if hstats.get("fixed_edges", 0) > 0:
        arrow_parts.append("**Green** fixed path")

    used_cls = set(hstats.get("used_classes") or [])
    block_labels = [
        ("target", "**Indigo** Target"),
        ("upstream", "**Cyan** Upstream"),
        ("internal", "**Pink** Internal"),
        ("downstream", "**Slate** Downstream"),
        ("external", "**Yellow** External"),
        ("errorPath", "**Red** Error path"),
        ("fixedPath", "**Green** Fixed path"),
        ("overflow", "**Gray** Truncated"),
    ]
    block_parts = [lbl for cls, lbl in block_labels if cls in used_cls]

    # Diagram section (ends the report — no trailing tables or notes)
    legend_lines = [f"> **Arrows:** {' · '.join(arrow_parts)}  "]
    if block_parts:
        legend_lines.append(f"> **Blocks:** {' · '.join(block_parts)}")
    else:
        legend_lines[0] = legend_lines[0].rstrip()

    out.extend([
        "## Diagram",
        "",
        *legend_lines,
        "",
        "```mermaid",
        mermaid_text,
        "```",
        "",
    ])

    if rendered_sequences:
        out.extend(["## Key Flows", ""])
        for idx, seq_item in enumerate(rendered_sequences, 1):
            seq_title = seq_item.get("title") or f"Flow {idx}"
            out.append(f"### {idx}. {seq_title}")
            out.append("")
            if seq_item.get("summary"):
                out.append(seq_item["summary"])
                out.append("")
            if seq_item.get("has_error") or seq_item.get("has_fixed"):
                shade_parts = []
                if seq_item.get("has_error"):
                    shade_parts.append("**Red box** error/before path")
                if seq_item.get("has_fixed"):
                    shade_parts.append("**Green box** fixed/after path")
                out.append(f"> **Shading:** {' · '.join(shade_parts)}")
                out.append("")
            out.extend([
                "```mermaid",
                seq_item["mermaid"],
                "```",
                "",
            ])

    if rendered_states:
        out.extend(["## Lifecycles & States", ""])
        for idx, st_item in enumerate(rendered_states, 1):
            st_title = st_item.get("title") or f"Lifecycle {idx}"
            out.append(f"### {idx}. {st_title}")
            out.append("")
            if st_item.get("summary"):
                out.append(st_item["summary"])
                out.append("")
            if st_item.get("has_error") or st_item.get("has_fixed"):
                hl_parts = []
                if st_item.get("has_error"):
                    hl_parts.append("**Red / `[ERROR]`** invalid or buggy state/transition")
                if st_item.get("has_fixed"):
                    hl_parts.append("**Green / `[FIXED]`** corrected state/transition")
                out.append(f"> **Highlights:** {' · '.join(hl_parts)}")
                out.append("")
            out.extend([
                "```mermaid",
                st_item["mermaid"],
                "```",
                "",
            ])

    if rendered_classes:
        out.extend(["## Type & Ownership Model", ""])
        for idx, cd_item in enumerate(rendered_classes, 1):
            cd_title = cd_item.get("title") or f"Types {idx}"
            out.append(f"### {idx}. {cd_title}")
            out.append("")
            if cd_item.get("summary"):
                out.append(cd_item["summary"])
                out.append("")
            used_arrows = set(cd_item.get("used_arrows") or [])
            arrow_parts = [lbl for cat, lbl in CLASS_ARROW_LEGEND if cat in used_arrows]
            cd_legend_lines: List[str] = []
            if arrow_parts:
                cd_legend_lines.append(f"> **Arrows:** {' · '.join(arrow_parts)}")
            if cd_item.get("has_error") or cd_item.get("has_fixed"):
                hl_parts = []
                if cd_item.get("has_error"):
                    hl_parts.append("**Red** error class")
                if cd_item.get("has_fixed"):
                    hl_parts.append("**Green** fixed class")
                if cd_legend_lines:
                    cd_legend_lines[-1] += "  "
                cd_legend_lines.append(f"> **Highlights:** {' · '.join(hl_parts)}")
            if cd_legend_lines:
                out.extend(cd_legend_lines)
                out.append("")
            out.extend([
                "```mermaid",
                cd_item["mermaid"],
                "```",
                "",
            ])

    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Merge LSP/Graphify/Search call-graph JSONs and render deterministic Mermaid Markdown."
    )
    parser.add_argument("--repo", default=".", help="Repository root (default: cwd)")
    parser.add_argument("--lsp", action="append", default=[], help="Canonical JSON from LSP trace (priority 1, repeatable)")
    parser.add_argument("--graphify", action="append", default=[], help="Canonical JSON from Graphify query (priority 2, repeatable)")
    parser.add_argument("--search", action="append", default=[], help="Canonical JSON from search fallback (priority 3, repeatable)")
    parser.add_argument("--input", default=None, help="Single unified canonical JSON")
    parser.add_argument("--out", default=None, help="Output Markdown path (default: <repo>/tmp/callgraph/<slug>.md)")
    parser.add_argument("--json-out", default=None, help="Optional path to write merged canonical JSON")
    parser.add_argument("--direction", default="TB", choices=["TB", "LR"], help="Mermaid flowchart direction (default: TB)")
    parser.add_argument("--layout", default="elk", choices=["elk", "dagre"], help="Mermaid layout engine (default: elk)")
    parser.add_argument("--max-nodes", type=int, default=40, help="Max nodes in Mermaid diagram (default: 40)")
    parser.add_argument("--max-per-hop", type=int, default=12, help="Max nodes per hop/role in diagram (default: 12)")
    parser.add_argument(
        "--error-path",
        action="append",
        default=[],
        help="Highlight wrong/buggy call path in red (repeatable, e.g. 'Caller -> Target -> BuggyCallee')",
    )
    parser.add_argument(
        "--fixed-path",
        action="append",
        default=[],
        help="Highlight corrected/fixed call path in green (repeatable, e.g. 'Caller -> Target -> FixedCallee')",
    )
    parser.add_argument("--title", default=None, help="Optional custom Markdown title")
    parser.add_argument(
        "--keep-noise",
        action="store_true",
        default=False,
        help="Disable pruning of unverified stdlib/type tokens and disconnected AST leaves",
    )
    args = parser.parse_args()

    repo = Path(args.repo).expanduser().resolve()
    inputs: List[Tuple[str, Dict[str, Any]]] = []

    try:
        for p in args.lsp:
            inputs.append(("lsp", load_input(p, "lsp")))
        for p in args.graphify:
            inputs.append(("graphify", load_input(p, "graphify")))
        for p in args.search:
            inputs.append(("search", load_input(p, "search")))
        if args.input:
            inputs.append(("", load_input(args.input, None)))
    except Exception as exc:
        print(f"Error loading input JSON: {exc}", file=sys.stderr)
        return 2

    if not inputs:
        print("Error: provide at least one of --lsp, --graphify, --search, or --input.", file=sys.stderr)
        return 2

    merged = merge_inputs(inputs, repo)
    path_warnings = apply_path_highlights(merged, args.error_path, args.fixed_path)
    for w in path_warnings:
        print(f"Warning: {w}", file=sys.stderr)
    mermaid_text, id_map, omitted, rendered_edge_count, highlight_stats = build_mermaid(
        merged, args.direction, args.max_nodes, args.max_per_hop, args.layout, args.keep_noise
    )

    validation_errors = validate_mermaid(mermaid_text)
    if validation_errors:
        print("Mermaid validation failed:", file=sys.stderr)
        for err in validation_errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    rendered_sequences: List[Dict[str, Any]] = []
    for idx, raw_seq in enumerate(merged.get("sequences") or [], 1):
        seq_mermaid, seq_meta = build_sequence_mermaid(raw_seq, args.layout)
        seq_errors = validate_sequence_mermaid(seq_mermaid)
        if seq_errors:
            print(f"Mermaid sequence #{idx} ('{seq_meta['title']}') validation failed:", file=sys.stderr)
            for err in seq_errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        seq_meta["mermaid"] = seq_mermaid
        rendered_sequences.append(seq_meta)

    rendered_states: List[Dict[str, Any]] = []
    for idx, raw_st in enumerate(merged.get("states") or [], 1):
        st_mermaid, st_meta = build_state_mermaid(raw_st, args.layout)
        st_errors = validate_state_mermaid(st_mermaid)
        if st_errors:
            print(f"Mermaid state diagram #{idx} ('{st_meta['title']}') validation failed:", file=sys.stderr)
            for err in st_errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        st_meta["mermaid"] = st_mermaid
        rendered_states.append(st_meta)

    rendered_classes: List[Dict[str, Any]] = []
    for idx, raw_cd in enumerate(merged.get("classes") or [], 1):
        cd_mermaid, cd_meta = build_class_mermaid(raw_cd, args.layout)
        cd_errors = validate_class_mermaid(cd_mermaid)
        if cd_errors:
            print(f"Mermaid class diagram #{idx} ('{cd_meta['title']}') validation failed:", file=sys.stderr)
            for err in cd_errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        cd_meta["mermaid"] = cd_mermaid
        rendered_classes.append(cd_meta)

    markdown = build_markdown(
        merged,
        mermaid_text,
        args.title,
        highlight_stats,
        rendered_sequences,
        rendered_states,
        rendered_classes,
    )

    if args.out:
        out_path = Path(args.out).expanduser()
        if not out_path.is_absolute():
            out_path = repo / out_path
    else:
        slug = slugify(merged["target"].get("name") or "callgraph")
        out_path = repo / "tmp" / "callgraph" / f"{slug}.md"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(markdown, encoding="utf-8")

    if args.json_out:
        jpath = Path(args.json_out).expanduser()
        jpath.parent.mkdir(parents=True, exist_ok=True)
        jpath.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")

    summary = {
        "out_path": str(out_path),
        "target": merged["target"]["name"],
        "sources": merged["meta"]["sources"],
        "nodes_total": len(merged["nodes"]),
        "nodes_rendered": len(id_map),
        "edges_total": len(merged["edges"]),
        "edges_rendered": rendered_edge_count,
        "sequences_rendered": len(rendered_sequences),
        "states_rendered": len(rendered_states),
        "classes_rendered": len(rendered_classes),
        "highlights": highlight_stats,
        "path_warnings": path_warnings,
        "omitted": omitted,
        "validated": True,
    }
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
