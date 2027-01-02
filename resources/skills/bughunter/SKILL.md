---
name: bughunter
description: Four-phase read-only bug hunt with skeptic pass and code fix sketches. Does not edit files. Use for /skill:bughunter.
disable-model-invocation: true
---

## Bughunter

Find real, triggerable bugs in the current changes or requested scope. Read-only: report findings with concrete code fix sketches, and do not apply edits.

### Phase 1: Map scope

Use `bash` (`git status --short`, `git diff HEAD`, `git log -n 5 --oneline`, or the scope the user named) and targeted `read` calls to select 5–7 critical files (delegate impact/caller tracing to `reviewer` when needed). Read surrounding context and callers, not just diff hunks.

### Phase 2: Hunt

Inspect the selected files for:
- Logic errors and off-by-one or boundary mistakes
- Async and concurrency bugs (races, missing awaits, stale state, unhandled rejections)
- Error handling gaps (swallowed errors, partial failures, bad fallbacks)
- Security flaws (injection, traversal, unsafe deserialization, auth/validation bypass)
- Null, undefined, and type-safety hazards
- Data consistency and state-transition bugs

### Phase 3: Skeptic pass

For every candidate bug, trace a concrete trigger path from input or caller to the failure. Assign confidence (`HIGH`, `MEDIUM`, `LOW`). Drop `LOW` confidence items and exclude style, lint, formatting, docs, and test-only noise. Note severity as `Critical` or `Medium` (weight: Critical = 3, Medium = 1).

### Phase 4: Report

Start with the summary line:
`Total confirmed bugs: N | Critical: C | Medium: M | Weighted score: X`

Then output a markdown table with columns: `Severity | Confidence | Location | Trigger & Impact | Code Fix Sketch`. Follow with a concise follow-up question asking which findings (if any) the user wants fixed. If none survive, report `Total confirmed bugs: 0 | Critical: 0 | Medium: 0 | Weighted score: 0`.
