---
name: simplify
description: Simplify recent changes via 3 parallel read-only subagent reviews (reuse, quality, efficiency), then apply valid fixes. Use for /skill:simplify.
disable-model-invocation: true
---

## Simplify

Review recent changes for reuse, code quality, and efficiency, then apply clear fixes without changing behavior.

### Phase 1: Inspect scope

Use the available shell tool to inspect `git status --short` and `git diff HEAD` so staged, unstaged, and untracked files stay in scope (read untracked files directly). If the working tree is clean, inspect the most recent commit (`git show --stat HEAD` and `git show HEAD`) or the files the user named. Collect the diff and touched file paths.

### Phase 2: Parallel read-only review

Launch 3 parallel read-only subagents following the session's delegation routing, passing the diff and touched file paths to each:
- Inside Herdr Core (`HC_TERMINAL_ID` set, unless `pi-subagents` is requested): use `hc run --bg` with the `scout` and `reviewer` templates (or direct `pi --no-session` excluding `edit,write,apply_patch` on Windows), instructing each child to report back with `hc send $HC_TERMINAL_ID '<summary>'`, then collect results with `hc wait --children all` (one wait per tool call; do not sleep or poll).
- Otherwise: use Pi's `subagent` tool with all 3 in parallel and `output: false`.

1. **Reuse (`scout`)**: Find existing helpers, utilities, or shared logic in the repo (use `read`, the available shell tool, and graph tools if available) that can replace duplicated or hand-rolled code in the diff. Explicitly instruct `scout` not to edit or write files.
2. **Quality (`reviewer`)**: Flag redundant state, parameter sprawl, copy-paste blocks, leaky abstractions, stringly-typed values, and unnecessary "what" comments (preserve non-obvious "why" comments).
3. **Efficiency (`reviewer`)**: Flag N+1 or redundant work, missed concurrency, hot-path bloat, recurring no-op updates, TOCTOU existence checks, listener or resource leaks, and overly broad reads.

Require each subagent to cite `path:line` and concrete evidence, stay read-only (no file edits or writes, no nested subagents), and return "no findings" when clean.

### Phase 3: Aggregate and fix

Collect all findings and drop false positives, speculative tweaks, and style-only preferences quietly. Fix valid, low-risk issues directly in place (use narrow edits), re-run the relevant check or targeted test via `bash` if code changed, and report a concise summary of fixes applied and anything intentionally skipped.
