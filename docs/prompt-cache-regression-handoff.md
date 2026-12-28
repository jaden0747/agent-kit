# Escalation handoff: prompt-cache misses after lazy tool activation

## Follow-up

- **Checklist fix (local, not deployed):** `workflow.ts` now records a hidden snapshot of open tasks at the next user-run boundary after a checklist update or compaction. Within a run, `kit_tasks` updates the widget and branch state without rewriting earlier model input. Project notes remain transient. `test/workflow.test.mjs` covers prefix stability, resume, branch navigation, completion, and clearing. The observations below describe the pre-fix behavior.
- **Copilot question (open):** Pi's [compatibility flags](https://docs.earendil.com/pi/latest/models-configuration) describe supported request formats, not cache guarantees. [Pi PR #11142](https://github.com/earendil-works/pi/pull/11142) reports successful cache reuse after a serializer fix on earlier models, but not `gpt-6.2-sol`. [GitHub's general guidance](https://docs.github.com/en/copilot/tutorials/optimize-ai-usage#4-preserve-the-cache) warns about mid-session tool changes without distinguishing append-only declarations. The controlled A/B/C below is still needed before changing lazy-loading defaults.

## Original investigation

**Environment:** Pi 1.12.0, GitHub Copilot `gpt-6.2-sol`, `openai-responses` transport, with Agent Kit and `pi-web-access` 0.48.0. **Status:** Investigated from local session logs and an offline replay. No production settings or runtime code changed; no new provider requests were sent for the investigation.

## What needs attention

1. **Provider/Pi investigation:** All three lazy tool activations observed in the affected session were followed by zero cache reads on the next parent request. An offline replay with Pi 1.12.0 preserved the old serialized input and appended tool changes as `additional_tools`. Please confirm whether GitHub Copilot is expected to reuse the prefix when tools are added or removed this way, and whether Pi should distinguish “accepts incremental tool declarations” from “preserves prompt-cache reuse.”
2. **Agent Kit fix:** Separately, checklist updates rewrite an earlier part of the outgoing prompt. Fix this regardless of the outcome of the provider investigation. This is the larger of the two identified patterns in this session.

These are **parent-session model requests**, not subagent model requests. The session recorded six subagent usage entries separately; `/cache-misses` does not count them.

## Observed evidence

| Activation | Gap to next request | Cache read before → after | Cache write before → after | Estimated re-billed tokens |
| --- | ---: | ---: | ---: | ---: |
| `web_enable` | 2 s | 0 → 0 | 2,392 → 3,236 | 2,395 |
| `lsp_enable` | 1 s | 11,231 → 0 | 1,755 → 13,531 | 12,989 |
| `subagents_enable` | 3 s | 0 → 0 | 19,084 → 19,914 | 19,087 |
| **Total** | | | | **34,471** |

- **LSP is the clearest example:** a parent request went from 11,231 cached tokens to zero within one second. Web and subagents are weaker evidence on their own: the preceding request already read zero, but it had reported a cache write and the following request did not reuse it.
- In a local scan of the 30 most recent project session files, four contained matching Copilot model requests. Among same-model transitions within five minutes, **0 of 92 ordinary tool continuations** registered a significant miss, versus **3 of 3 lazy activations** and **3 of 3 checklist updates**. This is observational: the three activation samples are from one session, not independent replications.
- The original eight misses were three lazy activations (34,471 tokens), three checklist updates (65,703), and two parent requests after other recorded system-context updates (54,989). Total estimated overlap not read from cache: **155,163 tokens**. A later request added a ninth miss. These are Pi-style overlap estimates, not provider-confirmed causes or invoice amounts.

## What the offline replay established

The installed catalog for Copilot `gpt-6.2-sol` sets `supportsMidConvoSystemMessages: true` and `supportsAdditionalTools: true`. Reconstructing the requests from the recorded session and replaying them through the installed Pi 1.12.0 Responses serializer gave:

| Activation | Previous serialized input items preserved | Top-level tool field |
| --- | ---: | --- |
| Web | 3/3 | Unchanged |
| LSP | 22/22 | Unchanged |
| Subagents | 38/38 | Unchanged |

The replay appended the tool call/result, developer notices, and an `additional_tools` item. This is **not a live wire capture**: it establishes the serializer's behavior for the recorded transcript, not the exact request after all runtime hooks or how Copilot constructs its cache key. The log does not contain a provider reason for the misses.

At the time of the investigation, Agent Kit's `lazyTools()` changed active tools on the next request, generally replacing the loader with the previously allowed suite. `pi-web-access` implements web activation separately; the installer then set `toolActivation: "dynamic"` when unset. For this model, web's `"auto"` consults the same compatibility flags and still chooses lazy activation; `"eager"` declares web tools from the start when using direct exposure.

## Separate confirmed prompt rewrite: checklist updates

[`resources/extensions/workflow.ts`](../resources/extensions/workflow.ts#L319) inserts a synthetic message containing current project notes and open tasks **before** the latest user message or compaction summary on each model request. `kit_tasks` changes the content of that synthetic message even several requests into the same user turn. In the reconstructed requests, all three checklist updates diverged at the same earlier input item once checklist injection was modeled; the underlying recorded transcript without that injection was prefix-stable for those transitions.

Live cache reads dropped to exactly **5,102 tokens** after each of those three updates (from 19,914, 22,328, and 36,631). Keep the TUI and persisted checklist state, but stop re-inserting mutable state into the historical prefix. If the model needs restored state, use a stable, recorded snapshot or an explicit read on resume rather than rewriting the past on every request.

## Proposed follow-up

1. **Reproduce with a minimal, non-sensitive Copilot A/B.** Use a fixed model, effort, and prompt above the caching threshold; disable checklist and other prompt-mutating extensions. Warm each arm and verify a non-zero cache read before the measured transition. Keep the session/cache key stable within each arm and run transitions seconds apart. Compare (A) an ordinary tool continuation with unchanged tools; (B) an append-only `additional_tools` addition; and (C) the same addition plus the loader-removal notice. Repeat over fresh sessions and record cache read/write counts and provider request IDs. For payload comparison, capture only sanitized structural metadata or local hashes; do not share raw prompts, credentials, or session logs.
2. **Fix checklist prefix stability.** Add a regression test that compares model-bound messages before and after `kit_tasks` within the same turn. Preserve checklist display, branch history, and resume behavior without retroactively changing earlier input.
3. **Offer a conservative mitigation if A/B confirms the tool effect.** Provide an opt-in eager loadout for commonly used tools on Copilot, chosen before the first request of a new session. Keep restricted child allowlists intact; do not silently broaden child permissions or change existing sessions. Measure the larger initial prompt against avoided misses. Avoid assuming that switching to another dynamic loader fixes this: it may still append tool declarations mid-session.
