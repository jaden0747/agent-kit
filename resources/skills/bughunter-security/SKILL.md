---
name: bughunter-security
description: Narrow OWASP-aligned exploit-driven security audit (read-only) with CWE tags and code fix sketches. Use for /skill:bughunter-security.
disable-model-invocation: true
---

## Bughunter Security

Perform a narrow, exploit-driven security audit aligned with OWASP categories. Read-only: report confirmed vulnerabilities with concrete code fix sketches, and do not apply edits.

### Phase 1: Map attack surface

Use `bash` (`git status --short`, `git diff HEAD`, or the scope the user named) and targeted `read` calls to locate untrusted entry points, parsers, file/path operations, shell/command execution, SQL/queries, auth/session checks, crypto, and network sinks (delegate impact/caller tracing to `reviewer` when needed).

### Phase 2: Trace exploits

Trace untrusted data from source to sink for OWASP classes: injection (SQL, command, template), broken access control or auth bypass, path traversal/symlink escape, SSRF, XSS, unsafe deserialization, secret exposure, and weak randomness or crypto misuse.

### Phase 3: Strict skeptic pass

Keep a finding only when you can name:
1. A concrete attacker-to-sink data path
2. A specific trigger or exploit payload
3. A real security impact and confidence score from `1` to `10`

Drop every finding scored below `8`. Exclude DoS, style, lint, test-only, docs, and theoretical or defense-in-depth issues.

### Phase 4: Report

Start with the summary line:
`Total confirmed vulnerabilities: N | Max confidence: X/10` (or `0 | N/A` when none survive).

Then output a markdown table with columns: `CWE | Confidence | Location | Concrete Exploit | Code Fix Sketch`. Do not modify any files.
