#!/usr/bin/env python3
"""Query graphify-out/graph.json with bidirectional BFS and emit canonical call-graph JSON.

Usage:
    python3 query_graphify.py --graph graphify-out/graph.json --target "Class::method" \
        [--kind auto|function|method|class|file|module] [--up-depth 2] [--down-depth 2] \
        [--max-nodes 60] [--out /tmp/callgraph-work/target.graphify.json]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict, deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

CALL_RELATIONS = {"calls", "indirect_call", "invokes", "overrides", "references"}
UPSTREAM_FN_RELATIONS = {"calls", "indirect_call", "invokes", "overrides", "references", "imports"}
DOWNSTREAM_FN_RELATIONS = {"calls", "indirect_call", "invokes", "overrides", "references"}
CLASS_INHERIT_RELATIONS = {"inherits", "implements", "extends"}
IMPORT_RELATIONS = {"imports", "imports_from"}
CONTAINMENT_RELATIONS = {"contains", "method"}

FILE_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,8}$")


def parse_line(loc: Any) -> int:
    if loc is None:
        return 0
    if isinstance(loc, int):
        return max(0, loc)
    text = str(loc).strip()
    m = re.search(r"L?(\d+)", text)
    return int(m.group(1)) if m else 0


def norm_path(p: str) -> str:
    if not p:
        return ""
    s = p.replace("\\", "/").strip()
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


def map_confidence(raw: Optional[str]) -> str:
    val = (raw or "").upper()
    if val == "EXTRACTED":
        return "extracted"
    if val in ("INFERRED", "AMBIGUOUS"):
        return "inferred"
    return "extracted"


class GraphIndex:
    def __init__(self, data: Dict[str, Any]) -> None:
        self.nodes_by_id: Dict[str, Dict[str, Any]] = {}
        self.out_edges: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        self.in_edges: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        self.owner_class: Dict[str, str] = {}  # method_id -> class_id
        self.owner_file: Dict[str, str] = {}   # symbol_id -> file_node_id
        self.display_label: Dict[str, str] = {}
        self.qualified_name: Dict[str, str] = {}
        self.node_kind: Dict[str, str] = {}

        for raw in data.get("nodes") or []:
            if not isinstance(raw, dict) or "id" not in raw:
                continue
            nid = str(raw["id"])
            self.nodes_by_id[nid] = raw

        links = data.get("links")
        if links is None:
            links = data.get("edges") or []

        for raw_edge in links:
            if not isinstance(raw_edge, dict):
                continue
            src = str(raw_edge.get("source", ""))
            dst = str(raw_edge.get("target", ""))
            if src not in self.nodes_by_id or dst not in self.nodes_by_id:
                continue
            rel = str(raw_edge.get("relation") or "references").lower()
            edge = {
                "source": src,
                "target": dst,
                "relation": rel,
                "confidence": map_confidence(raw_edge.get("confidence")),
                "confidence_score": float(raw_edge.get("confidence_score") or 1.0),
                "source_file": norm_path(str(raw_edge.get("source_file") or "")),
                "source_line": parse_line(raw_edge.get("source_location")),
            }
            self.out_edges[src].append(edge)
            self.in_edges[dst].append(edge)
            if rel == "method":
                self.owner_class[dst] = src
            elif rel == "contains":
                self.owner_file[dst] = src

        self._derive_names_and_kinds()

    def _derive_names_and_kinds(self) -> None:
        for nid, node in self.nodes_by_id.items():
            raw_label = str(node.get("label") or nid)
            src_file = norm_path(str(node.get("source_file") or ""))
            is_callable = bool(node.get("_callable"))
            is_class = bool(node.get("_callable_class")) or any(
                e["relation"] == "method" for e in self.out_edges.get(nid, [])
            )

            # Determine kind
            if nid in self.owner_class or raw_label.startswith("."):
                kind = "method"
            elif is_class:
                kind = "class"
            elif is_callable or raw_label.endswith("()"):
                kind = "function"
            elif src_file and (
                raw_label == Path(src_file).name
                or norm_path(raw_label) == src_file
                or FILE_EXT_RE.search(raw_label)
            ):
                kind = "file"
            else:
                kind = "symbol"
            self.node_kind[nid] = kind

            # Build qualified name & clean display label
            if nid in self.owner_class:
                cls_node = self.nodes_by_id[self.owner_class[nid]]
                cls_name = str(cls_node.get("label") or "").strip()
                clean_m = raw_label.lstrip(".")
                disp = f"{cls_name}.{clean_m}" if cls_name else clean_m
                qual = norm_symbol(disp)
            else:
                meta = node.get("metadata") or {}
                type_path = meta.get("type_path") if isinstance(meta, dict) else None
                disp = raw_label
                qual = norm_symbol(str(type_path)) if type_path else norm_symbol(raw_label)

            self.display_label[nid] = disp
            self.qualified_name[nid] = qual

    def degree(self, nid: str) -> int:
        return len(self.out_edges.get(nid, [])) + len(self.in_edges.get(nid, []))

    def make_canonical_node(self, nid: str, role: str, depth: int) -> Dict[str, Any]:
        raw = self.nodes_by_id[nid]
        src_file = norm_path(str(raw.get("source_file") or ""))
        line = parse_line(raw.get("source_location"))
        community = str(raw.get("community_name") or "").strip()
        summary = ""
        if community and community != self.display_label[nid]:
            summary = f"Community: {community}"
        return {
            "id": nid,
            "label": self.display_label[nid],
            "qualified": self.qualified_name[nid],
            "kind": self.node_kind[nid],
            "file": src_file,
            "line": line,
            "role": role,
            "depth": depth,
            "source": "graphify",
            "community": community,
            "summary": summary,
        }

    def match_module_files(self, query: str) -> List[str]:
        q = norm_path(query).rstrip("/")
        if not q:
            return []
        prefix = q + "/"
        matched: List[str] = []
        for nid, node in self.nodes_by_id.items():
            if self.node_kind[nid] != "file":
                continue
            sf = norm_path(str(node.get("source_file") or ""))
            if sf.startswith(prefix):
                matched.append(nid)
        return sorted(matched, key=lambda x: norm_path(str(self.nodes_by_id[x].get("source_file") or "")))

    def score_candidates(self, query: str, kind_hint: str = "auto") -> List[Tuple[int, str]]:
        file_filter: Optional[str] = None
        sym_query = query.strip()

        # Support "path/to/file.cpp:Class::method" and "path/to/file.py:SymbolName" disambiguation
        m_file_sym = re.match(r"^([^:]+):([^:].*)$", sym_query)
        if m_file_sym:
            left, right = m_file_sym.group(1), m_file_sym.group(2)
            if "/" in left or "." in left:
                file_filter = norm_path(left).lower()
                sym_query = right.strip()

        q_path = norm_path(sym_query).lower()
        q_norm = norm_symbol(sym_query)
        q_short = short_symbol(sym_query)

        scored: List[Tuple[int, str]] = []
        for nid, node in self.nodes_by_id.items():
            src_file = norm_path(str(node.get("source_file") or "")).lower()
            if file_filter and not (src_file == file_filter or src_file.endswith("/" + file_filter) or src_file.endswith(file_filter)):
                continue

            kind = self.node_kind[nid]
            disp = self.display_label[nid]
            qual = self.qualified_name[nid]
            raw_label = str(node.get("label") or "")
            raw_norm = norm_symbol(raw_label)
            short_n = short_symbol(qual)

            score = 0
            if nid == sym_query:
                score = 100
            elif src_file and src_file == q_path and kind == "file":
                score = 98
            elif qual == q_norm and q_norm:
                score = 95
            elif raw_norm == q_norm and q_norm:
                score = 90
            elif disp.lower() == sym_query.lower():
                score = 88
            elif src_file and src_file.endswith("/" + q_path) and kind == "file":
                score = 85
            elif short_n == q_short and q_short and "." not in q_norm:
                score = 78
            elif q_norm and qual.endswith("." + q_norm):
                score = 75
            elif q_norm and q_norm in qual:
                score = 55
            elif q_path and src_file and q_path in src_file and kind == "file":
                score = 50

            if score == 0:
                continue

            if file_filter:
                score += 15
            if kind_hint != "auto":
                if kind_hint == kind or (kind_hint == "function" and kind == "method"):
                    score += 10
                else:
                    score -= 10

            file_type = str(node.get("file_type") or "").lower()
            if file_type and file_type != "code":
                score -= 25

            # Tie-breaker toward more connected code nodes
            score_with_deg = score * 1000 + min(self.degree(nid), 999)
            scored.append((score_with_deg, nid))

        scored.sort(key=lambda pair: (-pair[0], self.display_label[pair[1]], pair[1]))
        return scored


def make_edge(raw: Dict[str, Any], from_id: Optional[str] = None, to_id: Optional[str] = None) -> Dict[str, Any]:
    call_site = ""
    if raw["source_file"]:
        call_site = f"{raw['source_file']}:{raw['source_line']}" if raw["source_line"] else raw["source_file"]
    return {
        "from": from_id or raw["source"],
        "to": to_id or raw["target"],
        "relation": raw["relation"],
        "source": "graphify",
        "confidence": raw["confidence"],
        "call_site": call_site,
        "note": "",
    }


NON_PROD_PATH_RE = re.compile(
    r"(?:^|/)(?:tests?|__tests__|examples?|samples?|demos?|benchmarks?|tools?|docs?|docs_vitepress|\.github|third_party|vendor)/"
    r"|(?:_test|_spec|test_|\.test\.|\.spec\.)",
    re.IGNORECASE,
)
TEST_ONLY_PATH_RE = re.compile(
    r"(?:^|/)(?:tests?|__tests__|\.github)/|(?:_test|_spec|test_|\.test\.|\.spec\.)",
    re.IGNORECASE,
)


def is_code_node(idx: GraphIndex, nid: str) -> bool:
    """Exclude document/concept/rationale nodes from code call-graph traversals."""
    n = idx.nodes_by_id.get(nid)
    if not n:
        return False
    ft = str(n.get("file_type") or "").lower()
    return not ft or ft == "code"


def traverse_symbol(
    idx: GraphIndex,
    target_id: str,
    up_depth: int,
    down_depth: int,
    max_nodes: int,
) -> Tuple[Dict[str, Dict[str, Any]], List[Dict[str, Any]], List[str]]:
    notes: List[str] = []
    kind = idx.node_kind[target_id]
    nodes: Dict[str, Dict[str, Any]] = {
        target_id: idx.make_canonical_node(target_id, "target", 0)
    }
    edges: List[Dict[str, Any]] = []
    seen_edges: Set[Tuple[str, str, str]] = set()

    def add_edge(e: Dict[str, Any]) -> None:
        key = (e["from"], e["to"], e["relation"])
        if key not in seen_edges:
            seen_edges.add(key)
            edges.append(e)

    internal_ids: Set[str] = set()
    up_seeds: List[Tuple[str, int]] = [(target_id, 0)]
    down_seeds: List[Tuple[str, int]] = [(target_id, 0)]

    # For classes or files, collect internal members/symbols first
    if kind in ("class", "file"):
        member_rel = "method" if kind == "class" else "contains"
        member_candidates = [
            e["target"]
            for e in idx.out_edges.get(target_id, [])
            if e["relation"] == member_rel
        ]
        # Rank internal members by connectivity so the most important appear first
        member_candidates.sort(key=lambda mid: (-idx.degree(mid), idx.display_label[mid]))
        internal_cap = max(8, max_nodes // 3)
        if len(member_candidates) > internal_cap:
            notes.append(
                f"Target {kind} defines {len(member_candidates)} members; showing top {internal_cap} by connectivity."
            )
            member_candidates = member_candidates[:internal_cap]

        for mid in member_candidates:
            internal_ids.add(mid)
            nodes[mid] = idx.make_canonical_node(mid, "internal", 0)
            for e in idx.out_edges.get(target_id, []):
                if e["target"] == mid and e["relation"] == member_rel:
                    add_edge(make_edge(e))
                    break
            up_seeds.append((mid, 0))
            down_seeds.append((mid, 0))

        # Capture internal-to-internal calls within the class/file
        for mid in internal_ids:
            for e in idx.out_edges.get(mid, []):
                if e["target"] in internal_ids and e["relation"] in CALL_RELATIONS:
                    add_edge(make_edge(e))

    focus_set = {target_id} | internal_ids
    up_allowed = (
        UPSTREAM_FN_RELATIONS
        | (CLASS_INHERIT_RELATIONS if kind == "class" else set())
        | (IMPORT_RELATIONS if kind == "file" else set())
    )
    down_allowed = (
        DOWNSTREAM_FN_RELATIONS
        | (CLASS_INHERIT_RELATIONS if kind == "class" else set())
        | (IMPORT_RELATIONS if kind == "file" else set())
    )

    # Upstream BFS (incoming edges: neighbor -> current); reserve half budget for downstream when needed
    remaining_budget = max(0, max_nodes - len(nodes))
    up_node_cap = len(nodes) + (remaining_budget + 1) // 2 if (up_depth > 0 and down_depth > 0) else max_nodes
    visited_up: Dict[str, int] = {nid: 0 for nid in focus_set}
    q_up: deque[Tuple[str, int]] = deque(up_seeds)
    while q_up and len(nodes) < up_node_cap:
        curr, d = q_up.popleft()
        if d >= up_depth:
            continue
        in_list = sorted(
            idx.in_edges.get(curr, []),
            key=lambda e: (
                bool(NON_PROD_PATH_RE.search(norm_path(str(idx.nodes_by_id[e["source"]].get("source_file") or "")))),
                -e["confidence_score"],
                -idx.degree(e["source"]),
                idx.display_label[e["source"]],
            ),
        )
        for e in in_list:
            if e["relation"] not in up_allowed:
                continue
            src = e["source"]
            if not is_code_node(idx, src):
                continue
            if src in focus_set:
                if curr in focus_set and src == curr and e["relation"] in CALL_RELATIONS:
                    add_edge(make_edge(e))
                continue
            next_d = d + 1
            if src not in nodes:
                if len(nodes) >= up_node_cap:
                    notes.append(f"Graphify upstream BFS reached cap={up_node_cap}; remaining upstream nodes truncated.")
                    break
                nodes[src] = idx.make_canonical_node(src, "upstream", next_d)
            add_edge(make_edge(e))
            if src not in visited_up or next_d < visited_up[src]:
                visited_up[src] = next_d
                q_up.append((src, next_d))

    # Downstream BFS (outgoing edges: current -> neighbor)
    visited_down: Dict[str, int] = {nid: 0 for nid in focus_set}
    q_down: deque[Tuple[str, int]] = deque(down_seeds)
    while q_down and len(nodes) < max_nodes:
        curr, d = q_down.popleft()
        if d >= down_depth:
            continue
        out_list = sorted(
            idx.out_edges.get(curr, []),
            key=lambda e: (-e["confidence_score"], -idx.degree(e["target"]), idx.display_label[e["target"]]),
        )
        for e in out_list:
            if e["relation"] not in down_allowed:
                continue
            dst = e["target"]
            if not is_code_node(idx, dst):
                continue
            if dst in focus_set:
                if curr == dst and e["relation"] in CALL_RELATIONS:
                    add_edge(make_edge(e))
                continue
            next_d = d + 1
            if dst not in nodes:
                if len(nodes) >= max_nodes:
                    notes.append(f"Graphify BFS reached max_nodes={max_nodes}; remaining downstream nodes truncated.")
                    break
                role = "downstream"
                if not idx.nodes_by_id[dst].get("source_file"):
                    role = "external"
                nodes[dst] = idx.make_canonical_node(dst, role, next_d)
            add_edge(make_edge(e))
            if dst not in visited_down or next_d < visited_down[dst]:
                visited_down[dst] = next_d
                q_down.append((dst, next_d))

    # Keep only edges whose endpoints are in nodes
    edges = [e for e in edges if e["from"] in nodes and e["to"] in nodes]
    return nodes, edges, notes


def traverse_module(
    idx: GraphIndex,
    module_prefix: str,
    file_ids: List[str],
    up_depth: int,
    down_depth: int,
    max_nodes: int,
) -> Tuple[Dict[str, Any], Dict[str, Dict[str, Any]], List[Dict[str, Any]], List[str]]:
    clean_prefix = norm_path(module_prefix).rstrip("/")
    notes: List[str] = [f"Module target matched {len(file_ids)} file(s) under '{clean_prefix}/'."]
    mod_id = f"module::{clean_prefix}"

    target_obj = {
        "id": mod_id,
        "name": clean_prefix + "/",
        "qualified": clean_prefix,
        "kind": "module",
        "file": clean_prefix,
        "line": 0,
        "signature": "",
        "summary": f"Module directory containing {len(file_ids)} indexed code files.",
    }
    nodes: Dict[str, Dict[str, Any]] = {
        mod_id: {
            "id": mod_id,
            "label": clean_prefix + "/",
            "qualified": clean_prefix,
            "kind": "module",
            "file": clean_prefix,
            "line": 0,
            "role": "target",
            "depth": 0,
            "source": "graphify",
            "community": "",
            "summary": target_obj["summary"],
        }
    }
    edges: List[Dict[str, Any]] = []
    seen_edges: Set[Tuple[str, str, str]] = set()

    def add_edge(e: Dict[str, Any]) -> None:
        key = (e["from"], e["to"], e["relation"])
        if key not in seen_edges:
            seen_edges.add(key)
            edges.append(e)

    # All nodes belonging to any file inside this module
    mod_file_paths = {norm_path(str(idx.nodes_by_id[fid].get("source_file") or "")) for fid in file_ids}
    all_mod_member_ids = {
        nid
        for nid, n in idx.nodes_by_id.items()
        if norm_path(str(n.get("source_file") or "")) in mod_file_paths
    }

    # Pick top internal file nodes by degree
    ranked_files = sorted(file_ids, key=lambda fid: (-idx.degree(fid), idx.display_label[fid]))
    internal_cap = max(8, max_nodes // 3)
    if len(ranked_files) > internal_cap:
        notes.append(f"Showing top {internal_cap} of {len(ranked_files)} module files by connectivity.")
        ranked_files = ranked_files[:internal_cap]

    for fid in ranked_files:
        nodes[fid] = idx.make_canonical_node(fid, "internal", 0)
        add_edge({
            "from": mod_id,
            "to": fid,
            "relation": "contains",
            "source": "graphify",
            "confidence": "extracted",
            "call_site": "",
            "note": "",
        })

    # External upstream (importers/callers from outside the module)
    up_allowed = UPSTREAM_FN_RELATIONS | IMPORT_RELATIONS | CLASS_INHERIT_RELATIONS
    down_allowed = DOWNSTREAM_FN_RELATIONS | IMPORT_RELATIONS | CLASS_INHERIT_RELATIONS

    def map_internal_anchor(nid: str) -> str:
        if nid in nodes:
            return nid
        owner = idx.owner_file.get(nid)
        if owner and owner in nodes:
            return owner
        return mod_id

    # Hop 1 from module boundary, then BFS up to up_depth / down_depth
    # Reserve half of remaining budget for downstream so upstream callers never starve downstream
    remaining_budget = max(0, max_nodes - len(nodes))
    up_node_cap = len(nodes) + (remaining_budget + 1) // 2 if (up_depth > 0 and down_depth > 0) else max_nodes

    boundary_in: List[Tuple[str, Dict[str, Any]]] = []
    for mid in all_mod_member_ids:
        for e in idx.in_edges.get(mid, []):
            if e["relation"] not in up_allowed:
                continue
            src = e["source"]
            if src in all_mod_member_ids or not is_code_node(idx, src):
                continue
            boundary_in.append((mid, e))
    boundary_in.sort(
        key=lambda item: (
            bool(NON_PROD_PATH_RE.search(norm_path(str(idx.nodes_by_id[item[1]["source"]].get("source_file") or "")))),
            -item[1]["confidence_score"],
            -idx.degree(item[1]["source"]),
            idx.display_label[item[1]["source"]],
        )
    )

    q_up: deque[Tuple[str, int]] = deque()
    visited_up: Dict[str, int] = {}
    for mid, e in boundary_in:
        src = e["source"]
        if src not in nodes and len(nodes) < up_node_cap:
            nodes[src] = idx.make_canonical_node(src, "upstream", 1)
        if src in nodes:
            add_edge(make_edge(e, from_id=src, to_id=map_internal_anchor(mid)))
            if src not in visited_up:
                visited_up[src] = 1
                q_up.append((src, 1))

    while q_up and len(nodes) < up_node_cap:
        curr, d = q_up.popleft()
        if d >= up_depth:
            continue
        for e in idx.in_edges.get(curr, []):
            if e["relation"] not in up_allowed:
                continue
            src = e["source"]
            if src in all_mod_member_ids or src == curr or not is_code_node(idx, src):
                continue
            if src not in nodes:
                if len(nodes) >= up_node_cap:
                    break
                nodes[src] = idx.make_canonical_node(src, "upstream", d + 1)
            add_edge(make_edge(e))
            if src not in visited_up:
                visited_up[src] = d + 1
                q_up.append((src, d + 1))

    boundary_out: List[Tuple[str, Dict[str, Any]]] = []
    for mid in all_mod_member_ids:
        for e in idx.out_edges.get(mid, []):
            if e["relation"] not in down_allowed:
                continue
            dst = e["target"]
            if dst in all_mod_member_ids or not is_code_node(idx, dst):
                continue
            boundary_out.append((mid, e))
    boundary_out.sort(
        key=lambda item: (
            bool(NON_PROD_PATH_RE.search(norm_path(str(idx.nodes_by_id[item[1]["target"]].get("source_file") or "")))),
            -item[1]["confidence_score"],
            -idx.degree(item[1]["target"]),
            idx.display_label[item[1]["target"]],
        )
    )

    q_down: deque[Tuple[str, int]] = deque()
    visited_down: Dict[str, int] = {}
    for mid, e in boundary_out:
        dst = e["target"]
        if dst not in nodes and len(nodes) < max_nodes:
            role = "downstream" if idx.nodes_by_id[dst].get("source_file") else "external"
            nodes[dst] = idx.make_canonical_node(dst, role, 1)
        if dst in nodes:
            add_edge(make_edge(e, from_id=map_internal_anchor(mid), to_id=dst))
            if dst not in visited_down:
                visited_down[dst] = 1
                q_down.append((dst, 1))

    while q_down and len(nodes) < max_nodes:
        curr, d = q_down.popleft()
        if d >= down_depth:
            continue
        for e in idx.out_edges.get(curr, []):
            if e["relation"] not in down_allowed:
                continue
            dst = e["target"]
            if dst in all_mod_member_ids or dst == curr or not is_code_node(idx, dst):
                continue
            if dst not in nodes:
                if len(nodes) >= max_nodes:
                    break
                role = "downstream" if idx.nodes_by_id[dst].get("source_file") else "external"
                nodes[dst] = idx.make_canonical_node(dst, role, d + 1)
            add_edge(make_edge(e))
            if dst not in visited_down:
                visited_down[dst] = d + 1
                q_down.append((dst, d + 1))

    edges = [e for e in edges if e["from"] in nodes and e["to"] in nodes]
    return target_obj, nodes, edges, notes


def build_overview(idx: GraphIndex, top_n: int = 12) -> Dict[str, Any]:
    """Emit a compact code-only architecture summary (god nodes, modules, inheritance) to seed LSP traces."""
    test_sym_re = re.compile(r"^(?:TEST|TEST_F|TEST_P|TYPED_TEST|BENCHMARK|FUZZ_TEST)(?:\(\))?$")

    def make_prod_filter(exclude_re: re.Pattern[str]):
        def _is_prod(nid: str) -> bool:
            if not is_code_node(idx, nid):
                return False
            sf = norm_path(str(idx.nodes_by_id[nid].get("source_file") or ""))
            if not sf or exclude_re.search(sf):
                return False
            if test_sym_re.match(idx.display_label[nid]):
                return False
            return True
        return _is_prod

    is_prod_code = make_prod_filter(NON_PROD_PATH_RE)
    if not any(is_prod_code(nid) for nid in idx.nodes_by_id):
        # Fallback for repos whose primary code lives in tools/scripts/examples
        is_prod_code = make_prod_filter(TEST_ONLY_PATH_RE)

    # 1. Code-only god nodes (excluding file containers & non-prod dirs)
    god_candidates = [
        nid for nid in idx.nodes_by_id
        if is_prod_code(nid) and idx.node_kind[nid] != "file"
    ]
    god_candidates.sort(key=lambda nid: (-idx.degree(nid), idx.display_label[nid]))
    god_nodes = []
    for nid in god_candidates[:top_n]:
        n = idx.nodes_by_id[nid]
        god_nodes.append({
            "label": idx.display_label[nid],
            "kind": idx.node_kind[nid],
            "file": norm_path(str(n.get("source_file") or "")),
            "line": parse_line(n.get("source_location")),
            "in": len(idx.in_edges.get(nid, [])),
            "out": len(idx.out_edges.get(nid, [])),
        })

    # 2. Module directory map + cross-module dependencies
    def module_of(sf: str) -> str:
        parts = [p for p in sf.split("/") if p]
        if len(parts) <= 1:
            return parts[0] if parts else ""
        # Group up to 3 directory components (e.g. src/ftxui/component)
        return "/".join(parts[: min(3, len(parts) - 1)])

    mod_files: Dict[str, Set[str]] = defaultdict(set)
    for nid, n in idx.nodes_by_id.items():
        if not is_prod_code(nid):
            continue
        sf = norm_path(str(n.get("source_file") or ""))
        mod = module_of(sf)
        if mod:
            mod_files[mod].add(sf)

    mod_edges: Dict[Tuple[str, str], int] = defaultdict(int)
    inter_rels = CALL_RELATIONS | IMPORT_RELATIONS | CLASS_INHERIT_RELATIONS
    for nid in idx.nodes_by_id:
        if not is_prod_code(nid):
            continue
        src_mod = module_of(norm_path(str(idx.nodes_by_id[nid].get("source_file") or "")))
        for e in idx.out_edges.get(nid, []):
            if e["relation"] not in inter_rels:
                continue
            dst = e["target"]
            if not is_code_node(idx, dst) or not is_prod_code(dst):
                continue
            dst_mod = module_of(norm_path(str(idx.nodes_by_id[dst].get("source_file") or "")))
            if src_mod and dst_mod and src_mod != dst_mod:
                mod_edges[(src_mod, dst_mod)] += 1

    modules = [
        {"module": m, "files": len(fs)}
        for m, fs in sorted(mod_files.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:top_n]
    ]
    module_deps = [
        {"from": a, "to": b, "edges": c}
        for (a, b), c in sorted(mod_edges.items(), key=lambda kv: (-kv[1], kv[0]))[:top_n]
    ]

    # 3. Inheritance / implementation edges in production code
    inh_seen: Set[Tuple[str, str, str]] = set()
    inheritance = []
    for nid in idx.nodes_by_id:
        if not is_prod_code(nid):
            continue
        for e in idx.out_edges.get(nid, []):
            if e["relation"] not in CLASS_INHERIT_RELATIONS:
                continue
            dst = e["target"]
            src_lbl = idx.display_label[nid]
            dst_lbl = idx.display_label[dst]
            key = (src_lbl, dst_lbl, e["relation"])
            if key in inh_seen:
                continue
            inh_seen.add(key)
            entry: Dict[str, Any] = {
                "from": src_lbl,
                "to": dst_lbl,
                "file": e["source_file"],
                "line": e["source_line"],
            }
            if e["relation"] != "inherits":
                entry["rel"] = e["relation"]
            inheritance.append(entry)
    inheritance.sort(key=lambda x: (x["to"], x["from"]))

    return {
        "stats": {
            "total_nodes": len(idx.nodes_by_id),
            "prod_code_files": sum(len(fs) for fs in mod_files.values()),
            "modules": len(mod_files),
            "inheritance_edges": len(inheritance),
        },
        "modules": modules,
        "module_dependencies": module_deps,
        "god_nodes": god_nodes,
        "inheritance": inheritance[:top_n],
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Traverse graphify-out/graph.json (upstream + downstream) and emit canonical JSON."
    )
    parser.add_argument("--graph", default="graphify-out/graph.json", help="Path to graphify graph.json")
    parser.add_argument("--target", default=None, help="Symbol, Class::method, file path, file:symbol, or module dir")
    parser.add_argument("--overview", action="store_true", help="Emit compact code-only architecture overview and exit")
    parser.add_argument("--top", type=int, default=12, help="Max items per section for --overview / --list-candidates (default: 12)")
    parser.add_argument(
        "--kind",
        default="auto",
        choices=["auto", "function", "method", "class", "file", "module"],
        help="Target kind hint (default: auto)",
    )
    parser.add_argument("--up-depth", type=int, default=2, help="Upstream traversal hops (default: 2)")
    parser.add_argument("--down-depth", type=int, default=2, help="Downstream traversal hops (default: 2)")
    parser.add_argument("--max-nodes", type=int, default=60, help="Max total nodes to collect (default: 60)")
    parser.add_argument("--list-candidates", action="store_true", help="Print top matching nodes and exit")
    parser.add_argument("--strict", action="store_true", help="Exit 3 if top matches are ambiguous")
    parser.add_argument("--out", default=None, help="Output JSON path (default: stdout)")
    args = parser.parse_args()

    if not args.overview and not args.target:
        parser.error("provide --target or --overview")

    graph_path = Path(args.graph).expanduser().resolve()
    if not graph_path.is_file():
        print(f"Error: graph.json not found at {graph_path}", file=sys.stderr)
        return 4

    with graph_path.open("r", encoding="utf-8") as fh:
        raw_graph = json.load(fh)

    idx = GraphIndex(raw_graph)

    if args.overview:
        text = json.dumps(build_overview(idx, top_n=args.top), separators=(",", ":"))
        if args.out:
            out_path = Path(args.out).expanduser()
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(text + "\n", encoding="utf-8")
        else:
            print(text)
        return 0

    # Check module mode first if requested or if directory matches files
    mod_files = idx.match_module_files(args.target)
    if args.kind == "module" or (args.kind == "auto" and mod_files and not idx.score_candidates(args.target, "auto")):
        if not mod_files:
            print(f"Error: no indexed files found under module '{args.target}'", file=sys.stderr)
            return 4
        target_obj, nodes, edges, notes = traverse_module(
            idx, args.target, mod_files, args.up_depth, args.down_depth, args.max_nodes
        )
    else:
        candidates = idx.score_candidates(args.target, args.kind)
        if args.list_candidates:
            out_cands = []
            for sc, nid in candidates[: min(args.top, 10)]:
                n = idx.nodes_by_id[nid]
                out_cands.append({
                    "label": idx.display_label[nid],
                    "kind": idx.node_kind[nid],
                    "file": norm_path(str(n.get("source_file") or "")),
                    "line": parse_line(n.get("source_location")),
                    "score": sc // 1000,
                    "degree": idx.degree(nid),
                })
            print(json.dumps(out_cands, separators=(",", ":")))
            return 0 if out_cands else 4

        if not candidates:
            if mod_files:
                target_obj, nodes, edges, notes = traverse_module(
                    idx, args.target, mod_files, args.up_depth, args.down_depth, args.max_nodes
                )
            else:
                print(f"Error: target '{args.target}' not found in {graph_path}", file=sys.stderr)
                return 4
        else:
            top_score = candidates[0][0] // 1000
            tied = [
                nid for sc, nid in candidates[:8]
                if (sc // 1000) == top_score
            ]
            if args.strict and len(tied) > 1:
                print("Ambiguous target; disambiguate with FILE:SYMBOL. Candidates:", file=sys.stderr)
                for nid in tied:
                    n = idx.nodes_by_id[nid]
                    print(
                        f"  - {norm_path(str(n.get('source_file') or ''))}:{idx.display_label[nid]} (L{parse_line(n.get('source_location'))})",
                        file=sys.stderr,
                    )
                return 3

            target_id = candidates[0][1]
            nodes, edges, notes = traverse_symbol(
                idx, target_id, args.up_depth, args.down_depth, args.max_nodes
            )
            if len(tied) > 1:
                alts = [
                    f"{norm_path(str(idx.nodes_by_id[nid].get('source_file') or ''))}:{idx.display_label[nid]}"
                    for nid in tied[1:5]
                ]
                notes.append(
                    f"Target '{args.target}' matched multiple candidates; selected highest-connectivity match. Other matches: {', '.join(alts)}"
                )

            tnode = nodes[target_id]
            target_obj = {
                "id": target_id,
                "name": tnode["label"],
                "qualified": tnode["qualified"],
                "kind": tnode["kind"],
                "file": tnode["file"],
                "line": tnode["line"],
                "signature": "",
                "summary": tnode["summary"],
            }

    repo_name = graph_path.parent.parent.name if graph_path.parent.name == "graphify-out" else graph_path.parent.name
    payload = {
        "target": target_obj,
        "meta": {
            "repo": repo_name,
            "sources": ["graphify"],
            "up_depth": args.up_depth,
            "down_depth": args.down_depth,
            "notes": notes,
        },
        "mental_model": [],
        "nodes": list(nodes.values()),
        "edges": edges,
    }

    text = json.dumps(payload, separators=(",", ":"))
    if args.out:
        out_path = Path(args.out).expanduser()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(text + "\n", encoding="utf-8")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
