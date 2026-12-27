---
name: interrogate
description: Use for "interrogate", "adversarial review", "multi-model review", "challenge this", "stress test this code", "find blind spots", or "tear this apart". Adversaries try to break a change or design, and only findings proven by a run survive.
disable-model-invocation: true
---

## Interrogate

Adversaries try to break a change or a design. A finding survives only when a run proves it. Report the findings. Do not apply fixes.

## Frame

The scope is what the user names. Otherwise it is the branch diff from its merge base with the base branch, through the working tree. Restate the intent in plain words (read `~/.agents/skills/in-your-own-words/SKILL.md` if needed) from the user's message, the commits, and the PR description. Ask the user when the intent is unclear.

## Fan out

Spawn 2+ independent adversarial reviewers in parallel following the session's delegation routing:
- Inside Herdr Core (`HC_TERMINAL_ID` set): launch `hc run --bg` with the `reviewer` template (or direct `pi --no-session --thinking high` on Windows).
- Otherwise: use `pi-subagents` (`subagents_enable` first if needed) with `reviewer`, and include `antigravity-agent` if the user asks for multi-model review.

If adversaries need to run repro scripts without touching the main working tree, give each its own scratch worktree (with the scope's uncommitted changes copied in) or an isolated temp directory, and clean them up afterward. Give each adversary the scope, the intent, and this brief:

> Break this change. Prove each finding with a run against the real code, such as a failing test, a repro script, or command output that shows the wrong behavior. For a design or plan, run a prototype or probe the current tree. Keep repros in your own scratch worktree or temp directory — never modify the main working tree. Report each finding with a title, the exact command, the output it printed, and the output the intent requires. Leave out anything you did not run. That covers style, naming, structure, and risks that need a future change to matter. No findings is a valid result.

## Verify

Independently rerun each reported finding's command against the real tree. Keep a finding only when the output reproduces the failure and the failure breaks the stated intent. Drop the rest (unreproducible, speculative, or outside the intent). Merge findings that share a root cause, keeping every verified finding across all adversaries.

## Output

- *Intent* : the restatement.
- *Findings* : for each verified finding, the command, its output, how it breaks the intent, and the adversaries that found it. Say "no verified findings" when none survive.
- *Dropped* : for each adversary, the count of dropped findings and why.
