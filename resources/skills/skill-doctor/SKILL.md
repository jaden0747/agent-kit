---
name: skill-doctor
description: Report-only audit of installed Pi skills, context cost, and unused skills. Does not edit files. Use for /skill:skill-doctor.
disable-model-invocation: true
---

## Skill Doctor

Audit installed Pi skills and report context overhead, invocation-cost size, and pruning candidates. Report-only: do not modify, move, or delete any files.

### Phase 1: Discover skills and `manual-skills.ts`

Use `bash` to list installed `SKILL.md` files across:
- `~/.agents/skills`
- `~/.pi/agent/skills`
- project `.agents/skills` and `.pi/skills` (when present)

Check whether `manual-skills.ts` is installed/active (for example under `~/.pi/agent/extensions/manual-skills.ts`). When active, it clears the system-prompt skill index so catalog loaded cost is ~0 tokens; note that state explicitly.

### Phase 2: Measure frontmatter, cost, and usage

For each discovered skill, use `bash` (`wc -c` and targeted frontmatter inspection via `read` or shell) to check:
- Whether YAML frontmatter sets `disable-model-invocation: true` (flag any non-hidden skills missing it)
- `SKILL.md` byte size via `wc -c` and estimated invocation cost (`bytes / 4` approx tokens)
- Whether extra reference files exist in the skill directory (note that extra files are on-demand, not charged on initial skill invocation)
- Current-session usage (informational only): whether `<skill name="<skill>">` appeared in the current session transcript/context
- Cross-session usage: scan recent session transcripts (`.jsonl`) under `~/.pi/agent/sessions/` for `<skill name="...">` invocations (matching both raw and JSON-escaped quotes, e.g., `rg -o '<skill name=\\?"[^"\\]+\\?"' ~/.pi/agent/sessions/`, ignoring obvious code snippets). Record the count of distinct recent sessions invoking each skill and note the scan window or transcript count inspected (or note if `~/.pi/agent/sessions/` is unavailable/empty).

### Phase 3: Report

State the catalog status (`manual-skills.ts` active -> ~0 catalog tokens, or inactive -> describe exposed skill descriptions). Output a markdown table:

`Skill | Scope | Hidden (disable-model-invocation) | SKILL.md bytes | ~Invocation tokens | Extra files | Used this session (info) | Recent sessions (~/.pi/agent/sessions/) | Recommendation`

Follow with concise pruning or frontmatter-hardening recommendations (e.g., skills missing `disable-model-invocation: true`, oversized `SKILL.md` bodies to split into on-demand references, or overlapping skills). Base prune recommendations only on cross-session inactivity (and call out when transcript history is limited or missing) — never recommend pruning a skill solely because it was unused in the current session. Make no edits.
