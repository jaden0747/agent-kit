#!/usr/bin/env python3
"""Check, build, or incrementally update graphify-out/graph.json (AST-only, zero LLM cost).

Usage:
    python3 graphify_sync.py --repo /path/to/repo [--check-only] [--force] [--timeout 120]

Emits a single JSON object to stdout describing Graphify availability, graph path,
freshness status, action taken, and node/edge counts.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

CODE_EXTENSIONS = {
    ".py", ".pyi", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
    ".c", ".h", ".cc", ".hh", ".cpp", ".hpp", ".cxx", ".hxx", ".inl",
    ".rs", ".go", ".java", ".kt", ".kts", ".cs", ".swift", ".rb",
    ".php", ".scala", ".lua", ".sh", ".bash", ".zsh", ".zig", ".dart",
    ".ex", ".exs", ".erl", ".hrl", ".ml", ".mli", ".fs", ".fsx",
    ".gd", ".glsl", ".wgsl", ".m", ".mm", ".r", ".jl", ".pl",
}

IGNORED_DIRS = {
    ".git", "graphify-out", "tmp", "node_modules", ".venv", "venv",
    "__pycache__", "build", "cmake-build", "dist", "target", ".next",
}


def detect_runner() -> Optional[List[str]]:
    """Locate graphify CLI, uvx fallback, or python module."""
    graphify_bin = shutil.which("graphify")
    if graphify_bin:
        return [graphify_bin]
    uvx_bin = shutil.which("uvx")
    if uvx_bin:
        return [uvx_bin, "--from", "graphifyy", "graphify"]
    if importlib.util.find_spec("graphify") is not None:
        return [sys.executable, "-m", "graphify"]
    return None


def resolve_graph_path(repo: Path, explicit_graph: Optional[str]) -> Path:
    if explicit_graph:
        p = Path(explicit_graph).expanduser()
        if not p.is_absolute():
            p = repo / p
        return p.resolve()
    env_out = os.environ.get("GRAPHIFY_OUT", "").strip()
    if env_out:
        p = Path(env_out).expanduser()
        if not p.is_absolute():
            p = repo / p
        if p.suffix == ".json":
            return p.resolve()
        return (p / "graph.json").resolve()
    return (repo / "graphify-out" / "graph.json").resolve()


def inspect_graph(graph_path: Path) -> Tuple[bool, int, int, bool, List[str]]:
    """Return (valid, node_count, edge_count, has_semantic_nodes, warnings)."""
    warnings: List[str] = []
    if not graph_path.is_file():
        return False, 0, 0, False, warnings
    try:
        with graph_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        warnings.append(f"Failed to parse {graph_path}: {exc}")
        return False, 0, 0, False, warnings

    nodes = data.get("nodes") or []
    links = data.get("links")
    if links is None:
        links = data.get("edges") or []

    has_semantic = False
    for node in nodes:
        if not isinstance(node, dict):
            continue
        file_type = node.get("file_type")
        origin = node.get("_origin")
        if file_type and file_type != "code":
            has_semantic = True
            break
        if origin and origin not in ("ast", ""):
            has_semantic = True
            break

    return True, len(nodes), len(links), has_semantic, warnings


def check_staleness(repo: Path, graph_path: Path) -> Tuple[bool, List[str]]:
    """Return (is_stale, reasons). Fast pure-Python check using manifest.json and git."""
    reasons: List[str] = []
    if not graph_path.is_file():
        return True, ["graph.json does not exist"]

    graph_mtime = graph_path.stat().st_mtime
    manifest_path = graph_path.parent / "manifest.json"
    manifest: Dict[str, Any] = {}
    if manifest_path.is_file():
        try:
            with manifest_path.open("r", encoding="utf-8") as fh:
                loaded = json.load(fh)
                if isinstance(loaded, dict):
                    manifest = loaded
        except Exception as exc:
            reasons.append(f"Unreadable manifest.json: {exc}")

    # 1. Check files recorded in manifest.json for modification or deletion
    modified_count = 0
    deleted_count = 0
    for rel_path, meta in manifest.items():
        if not isinstance(rel_path, str):
            continue
        full_path = repo / rel_path
        if not full_path.exists():
            deleted_count += 1
            continue
        recorded_mtime = None
        if isinstance(meta, dict):
            recorded_mtime = meta.get("mtime")
        try:
            current_mtime = full_path.stat().st_mtime
        except OSError:
            continue
        threshold = float(recorded_mtime) if recorded_mtime is not None else graph_mtime
        if current_mtime > threshold + 0.5:
            modified_count += 1

    if modified_count:
        reasons.append(f"{modified_count} indexed file(s) modified since last build")
    if deleted_count:
        reasons.append(f"{deleted_count} indexed file(s) deleted since last build")

    # 2. If inside a git repo, check git status & newly added tracked code files
    if (repo / ".git").exists():
        try:
            proc = subprocess.run(
                ["git", "status", "--porcelain"],
                cwd=str(repo),
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if proc.returncode == 0:
                changed_code = 0
                for line in proc.stdout.splitlines():
                    if len(line) < 4:
                        continue
                    rel = line[3:].strip()
                    if " -> " in rel:
                        rel = rel.split(" -> ", 1)[1].strip()
                    p = Path(rel)
                    if p.parts and p.parts[0] in IGNORED_DIRS:
                        continue
                    if p.suffix.lower() not in CODE_EXTENSIONS:
                        continue
                    full = repo / p
                    if full.is_file():
                        if full.stat().st_mtime > graph_mtime + 0.5 or rel not in manifest:
                            changed_code += 1
                if changed_code and not modified_count:
                    reasons.append(f"{changed_code} uncommitted/unindexed code file(s) newer than graph.json")
        except Exception:
            pass

        # Also check if HEAD commit timestamp is newer than graph.json (e.g. after git pull/checkout)
        try:
            proc = subprocess.run(
                ["git", "log", "-1", "--format=%ct"],
                cwd=str(repo),
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip().isdigit():
                commit_ts = int(proc.stdout.strip())
                if commit_ts > graph_mtime + 1.0:
                    # Only flag if at least one tracked code file is newer or missing from manifest
                    reasons.append("HEAD commit is newer than graph.json")
        except Exception:
            pass

    return bool(reasons), reasons


def run_graphify_update(
    runner: List[str],
    repo: Path,
    graph_path: Path,
    force: bool,
    timeout: int,
) -> Tuple[bool, str, str]:
    """Run `graphify update <repo>` (AST-only, no LLM). Returns (ok, stdout, stderr)."""
    default_graph = (repo / "graphify-out" / "graph.json").resolve()
    cmd = list(runner)
    if graph_path == default_graph:
        cmd.extend(["update", str(repo)])
        if force:
            cmd.append("--force")
    else:
        # Non-default output directory: use extract --code-only --out <parent_of_graphify_out>
        out_root = graph_path.parent.parent if graph_path.parent.name == "graphify-out" else graph_path.parent
        cmd.extend(["extract", str(repo), "--code-only", "--out", str(out_root)])
        if force:
            cmd.append("--force")

    try:
        proc = subprocess.run(
            cmd,
            cwd=str(repo),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, "", f"Timed out after {timeout}s running: {' '.join(cmd)}"
    except Exception as exc:
        return False, "", f"Failed to run {' '.join(cmd)}: {exc}"

    return proc.returncode == 0, proc.stdout, proc.stderr


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Check, build, or update graphify-out/graph.json (AST-only, zero LLM cost)."
    )
    parser.add_argument("--repo", default=".", help="Repository root directory (default: cwd)")
    parser.add_argument("--graph", default=None, help="Explicit path to graph.json")
    parser.add_argument("--check-only", action="store_true", help="Inspect only; never build or update")
    parser.add_argument("--force", action="store_true", help="Force rebuild even if fresh or node count shrinks")
    parser.add_argument("--timeout", type=int, default=120, help="Subprocess timeout in seconds (default: 120)")
    args = parser.parse_args()

    t0 = time.monotonic()
    repo = Path(args.repo).expanduser().resolve()
    graph_path = resolve_graph_path(repo, args.graph)
    runner = detect_runner()

    result: Dict[str, Any] = {
        "available": runner is not None,
        "runner": runner,
        "repo": str(repo),
        "graph_path": str(graph_path),
        "exists": graph_path.is_file(),
        "status": "unknown",
        "action_taken": "none",
        "has_semantic_nodes": False,
        "node_count": 0,
        "edge_count": 0,
        "stale_reasons": [],
        "duration_ms": 0,
        "warnings": [],
    }

    valid, nodes, edges, has_semantic, inspect_warns = inspect_graph(graph_path)
    result["warnings"].extend(inspect_warns)
    result["node_count"] = nodes
    result["edge_count"] = edges
    result["has_semantic_nodes"] = has_semantic

    was_missing = not valid
    is_stale, reasons = check_staleness(repo, graph_path) if valid else (True, ["graph.json missing or invalid"])
    result["stale_reasons"] = reasons

    if not is_stale and not args.force:
        result["status"] = "fresh"
        result["duration_ms"] = int((time.monotonic() - t0) * 1000)
        print(json.dumps(result, indent=2))
        return 0

    if args.check_only:
        result["status"] = "missing" if was_missing else "stale"
        result["duration_ms"] = int((time.monotonic() - t0) * 1000)
        print(json.dumps(result, indent=2))
        return 0

    if runner is None:
        result["status"] = "unavailable" if was_missing else "stale_no_runner"
        result["warnings"].append(
            "Neither 'graphify' nor 'uvx' was found on PATH; skipping build/update."
        )
        result["duration_ms"] = int((time.monotonic() - t0) * 1000)
        print(json.dumps(result, indent=2))
        return 0

    if has_semantic:
        result["warnings"].append(
            "Existing graph.json contains non-code/semantic nodes; running code-only 'graphify update' preserves doc/semantic content where supported."
        )

    ok, stdout, stderr = run_graphify_update(runner, repo, graph_path, args.force, args.timeout)
    if not ok:
        combined = (stderr or stdout or "").strip()
        if "Timed out" in combined:
            result["status"] = "timeout"
        else:
            result["status"] = "error"
        if combined:
            result["warnings"].append(combined[-600:])
        # Re-check if an older usable graph.json still exists
        valid_after, nodes_after, edges_after, sem_after, _ = inspect_graph(graph_path)
        result["exists"] = valid_after
        result["node_count"] = nodes_after
        result["edge_count"] = edges_after
        result["has_semantic_nodes"] = sem_after
        result["duration_ms"] = int((time.monotonic() - t0) * 1000)
        print(json.dumps(result, indent=2))
        return 0

    valid_after, nodes_after, edges_after, sem_after, post_warns = inspect_graph(graph_path)
    result["warnings"].extend(post_warns)
    result["exists"] = valid_after
    result["node_count"] = nodes_after
    result["edge_count"] = edges_after
    result["has_semantic_nodes"] = sem_after
    result["action_taken"] = "built" if was_missing else "updated"
    result["status"] = "built" if was_missing else "updated"
    result["stale_reasons"] = []
    result["duration_ms"] = int((time.monotonic() - t0) * 1000)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
