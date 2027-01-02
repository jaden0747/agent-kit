---
name: bughunter-perf
description: Narrow hot-path performance audit (read-only) with bottleneck analysis and code fix sketches. Use for /skill:bughunter-perf.
disable-model-invocation: true
---

## Bughunter Perf

Audit hot paths for real, measurable performance bottlenecks. Read-only: report confirmed issues with concrete code fix sketches, and do not apply edits.

### Phase 1: Locate hot paths

Use `bash` (`git status --short`, `git diff HEAD`, or the scope the user named) and targeted `read` calls to identify loops, per-request/per-event handlers, render loops, file/network pipelines, and frequently called helpers (delegate impact/caller tracing to `reviewer` when needed).

### Phase 2: Audit bottlenecks

Check hot paths for:
- Algorithmic complexity (`O(n^2)` scans, repeated sorts, unindexed lookups)
- Async and concurrency waste (serialized independent awaits, missing batching or caching)
- N+1 queries or repeated data/file access
- Memory, listener, timer, or resource leaks
- Hot-path blocking I/O or excessive serialization
- Regex backtracking or heavy string/array churn
- UI render thrash (missing memoization, redundant layout/wrapping work)

### Phase 3: Strict skeptic pass

Keep a finding only if it sits on a real hot path, occurs at realistic input sizes, and causes measurable impact. Drop one-time startup work, build/test scripts, cold error paths, and speculative micro-optimizations.

### Phase 4: Report

Start with the summary line:
`Total confirmed perf issues: N | High impact: H | Medium impact: M`

Then output a markdown table with columns: `Impact | Hot Path | Dominant Bottleneck | Location | Code Fix Sketch`. Do not modify any files.
