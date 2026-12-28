---
name: blast-radius
description: "Find what a change could break somewhere else before it ships, beyond the diff, and prove the one fact it's safe because of by running real code instead of writing it up. Use for 'blast radius of X', 'what could this break', or reviewing a small diff you don't trust."
disable-model-invocation: true
---

# Blast radius

Find what a change breaks somewhere else, before it ships. Use for "blast radius of X", "what could this break", or reviewing a small diff you don't trust yet.

Companion to `how` and `why`. `how` tells you what the code does. `why` tells you why it is shaped that way. Blast radius tells you what it breaks somewhere else.

Listing the callers is not the job. `rg` finds those in a second. The job is the breakage grep will not show you.

## Don't trust your own writeup

A blast-radius writeup that sounds right is worthless. It reads as convincing whether or not it is true. Do not hand back a prose analysis on its own. Find the one or two facts the whole thing depends on and prove them by running code.

### How sure are you

For each fact the change's safety depends on, push it as far down this list as is cheap, and state where it stopped.

1. You said so. Worthless on its own.
2. You pointed at the line. A real `file:line`, or the dependency's own source.
3. You showed the bad case can't happen. You walked the failure step by step and it does not reach.
4. You ran it. A script or test that calls the real code and fails loud if you are wrong.
5. You reproduced it in the running app.

Step 4 is usually one small script or one-liner run via `bash` that imports the exact module or pinned dependency the app ships and calls the function you are worried about.

## Steps

0. **CRG first, Graphify second, source search last.** Reuse Pi's automatic review context; don't repeat a completed check or query. Inside git repos, Pi's preflight and `crg_*` tools auto-build a missing `.code-review-graph/graph.db` and auto-update stale/incomplete indexes unless read-only or opted out (`--no-crg-update`, `--no-crg-build`, `--no-crg`). If no preflight ran and permissions allow, check `code-review-graph status --json` and `git status --porcelain`; build a missing index or run `code-review-graph update --no-follow-symlinks` once on a stale/incomplete index or dirty tree and recheck status. Respect read-only requests, opt-outs (`--no-crg-update`, `--no-crg-build`), and tool restrictions. Never install packages from this skill. If CRG is missing, fails, or cannot answer, use the Graphify skill to query an existing index, then targeted source search if needed. Do not retry a failed preflight.
1. Read the change. Inspect the real diff (`git diff`, `git show`, or `gh pr diff` and commits), the symbols it adds, changes, and deletes, and what it now does differently, including behavior the diff does not spell out.
2. Find the one fact it is safe because of. Most changes that look risky are safe because of a single fact, like "this call only drops already-dead cache entries and does nothing else". Find that fact. If it holds, most risky cases clear at once. Spend your time here, not on a long list of maybes.
   - **Use compact CRG results by default.** If not already supplied, get `crg_impact({files: ["src/example.ts"]})` for the actual changed paths. Use `crg_callers` or `crg_tests` only for gaps. Avoid expanded output and duplicate searches. Verify leads in current code; graph results cannot replace step 5.
3. Look where grep stops. Use `read` and `bash` to inspect the installed source of any library you call (such as `node_modules/`), its pinned version in the lockfile, and any local patch. Work out when things run: microtasks, startup and shutdown order, unmount and teardown, concurrency and re-entrancy. Follow what a symbol search misses: the JSON an API returns, a DB column, a wire format, persisted files on disk, another process or language reading the same bytes, a feature flag, or code three hops downstream.
4. Be honest about each risk. Give it a real chance of happening and a real cost if it does. Keep the risks you confirmed. List the ones you checked and cleared separately. Cite a real `file:line`. A search that finds nothing is still an answer. Never make up a caller or an API.
5. Prove the one fact. Run a focused test or throwaway repro script via `bash` (put scratch scripts in `/tmp`, or `$env:TEMP` on Windows, and clean them up so the repo stays clean) against the real code, and paste the exact command and output. Do not modify tracked project files just to run the check.
6. For a big or wide change, if delegation is authorized, follow the session's routing instructions. Inside Herdr Core use `hc` when available unless the user requests pi-subagents or `antigravity-agent`. Otherwise use Pi's `subagent` with `output: false`. Give independent read-only reviewers the same diff and question. Use `antigravity-agent` only when requested. Merge their findings, but still prove the load-bearing facts yourself.

## What to hand back

- **What it does.** What changed, including the part that is not obvious.
- **The one fact it's safe because of.** State it, say which step you got it to, and paste the command and proof. If you could not prove it, write `unproven`.
- **Risks.** Each names how it breaks, the `file:line`, how likely and how bad, and how to check. Paste the proof for the ones that matter.
- **Cleared.** What you checked and why it is fine.
- **Before you merge.** The cheapest test or repro that catches the real bug, including the script or command you ran.

Write it through `unslop` (read `~/.agents/skills/unslop/SKILL.md` if needed), cite real code, and strip anything private before it goes anywhere public.

**Reply:** the writeup above, with the one safety fact either proven or marked `unproven`.
