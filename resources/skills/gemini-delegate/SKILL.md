---
name: gemini-delegate
description: Delegate tasks to Antigravity CLI (agy) with model and effort selection, read-only or edit/command execution modes, multi-turn conversation resume, and quota checks. Use when the user asks to use Antigravity, agy, or Gemini for coding, edits, debugging, review, planning, or a second opinion.
---

# Antigravity CLI delegation (`agy`)

Delegate bounded tasks to Antigravity via the `agy` CLI in non-interactive `--print` mode.

## 1. Check quota (when requested or before heavy runs)

Run `agy usage --json` (or `agy usage` for a plain table) when the user asks about quota/usage or before starting a large multi-turn run. Summarize remaining percentages for relevant models from `command.data.groups[].buckets[]` rather than dumping raw JSON.

## 2. Select model and effort

Run `agy models` to list available model IDs for the current CLI and account.

- **Default for routine work**: **Gemini 4 Hydrogen** at Medium effort (e.g., `gemini-4-hydrogen-medium`).
- **Default for hard work** (complex coding, debugging, review, planning): **Gemini 4 Neon** at High effort (e.g., `gemini-4-neon-high`).
- **Explicit requests**: Honor any user-specified model family or effort (`none`, `low`, `medium`, `high`, `xhigh`, `max`).
  - Pass the exact ID from column 1 of `agy models` to `--model`.
  - Prefer a listed variant that already encodes the requested effort (e.g., `gemini-4-neon-xhigh`). Pass `--effort <level>` when overriding effort or when the model ID does not encode it.
  - If the preferred default effort is unavailable, pick another listed variant in the same family unless the user explicitly requested that effort.
  - If `agy models` fails or an explicitly requested model/effort is unavailable, report the limitation instead of guessing an ID or silently switching models.

## 3. Choose execution mode

Pick the narrowest `--mode` that fits the task:

- `plan` (default): Read-only analysis, code review, planning, or second opinions. No file edits or commands.
- `accept-edits`: Allow file edits when the user asks Antigravity to modify code without running arbitrary shell commands.
- `auto`: Allow both file edits and command execution (tests, builds, scripts) when the task calls for implementation or debugging with tool execution. Add `--sandbox` when you want terminal restrictions enabled.

Add `--add-dir <path>` (repeatable) if the task needs access to directories outside the current working directory.

## 4. Run a turn (`--print`)

From the intended project directory, build a self-contained prompt with the objective, relevant files/context, constraints, and expected output. Share only what is needed and exclude secrets.

```bash
agy --model MODEL_ID --mode MODE --output-format json --print "$(command cat <<'PROMPT'
Describe the bounded task, relevant files, constraints, and expected output here.
PROMPT
)"
```

On native Windows PowerShell, use a single-quoted here-string (`$prompt = @' ... '@`) and pass `--print $prompt` instead of a bash heredoc.

Useful optional flags:
- `--effort <none|low|medium|high|xhigh|max>` when overriding reasoning effort.
- `--sandbox` to restrict terminal execution in `auto` mode.
- `--print-timeout <duration>` (e.g. `5m`) to bound long-running turns.
- `--json-schema <schema-or-file>` when structured output is required.

## 5. Resume multi-turn conversations

Every `--output-format json` response includes `conversation_id`.

- **Continue a specific conversation**: pass `--conversation <CONVERSATION_ID>` (or `-r <ID>`) with `--print`.
- **Continue the latest conversation**: pass `--continue` (or `-c`) with `--print`.
- **Find past conversations**: run `agy conversations list --limit 20 --sort age`.

You can transition modes across turns (for example, start in `--mode plan`, review the plan, then resume the same `--conversation <ID>` with `--mode accept-edits` or `--mode auto` to implement it).

```bash
agy --conversation CONVERSATION_ID --model MODEL_ID --mode MODE --output-format json --print "$(command cat <<'PROMPT'
Follow-up instructions here.
PROMPT
)"
```

## 6. Verify and report

1. Check the process exit code and the JSON `status` field before trusting the response.
2. If `agy` edited files or ran commands (`accept-edits` or `auto`), inspect `git status` and `git diff` and verify behavior/tests yourself before accepting the result.
3. Report: model (and effort if set), mode, `conversation_id` (so the user or next turn can resume), key findings or changes made, and any errors.

## Guardrails

- Do not use `--dangerously-skip-permissions` unless the user explicitly asks for it.
- Do not upgrade `agy` (`agy update`) or change authentication (`agy login` / `agy logout`) without permission.
- Never include secrets or credentials in prompts.
