# Live Statusline, Dashboard & Notifications

Footer indicators, provider quota tracking, idle compaction fallback, `/dashboard` estimates,
`/cache-misses`, and optional completion notifications.

## Live statusline

- **Prompt glow rate (`/glow-fps`):** Shows the current prompt glow rate. Use `/glow-fps low`
  (12.5 FPS) or `/glow-fps high` (20 FPS, default) until reload or restart.
- **Quota visibility (`/toggle-quota`):** `/toggle-quota` (or `/toggle-quota on` /
  `/toggle-quota off`) hides or shows all provider quota windows in the footer and persists across
  reloads and restarts (`~/.pi/agent/powerline-quota.json`). Quotas remain available in
  `/dashboard`.
- **Cachepoint & idle compaction:** The compress icon marks Cachepoint status; its countdown is for
  compaction, not cache expiry. For providers outside Cachepoint's list (including GitHub Copilot),
  the TUI requests normal Pi compaction after five idle minutes following a successful reply. This
  may cost a model request. At or below `compaction.keepRecentTokens` (20,000 by default), the
  footer shows `Too small to compact` instead: Pi keeps those recent messages intact. Even larger
  chats can lack a valid split point; Pi skips those too. New input, changing models or branches,
  and manual compaction cancel the countdown. Set `compaction.enabled` to `false` to disable this
  fallback.
- **Toggle idle fallback (`/auto-compact`):** Toggles that five-minute fallback until reload or
  session change. `/auto-compact off` cancels a pending countdown; `/auto-compact on` enables
  scheduling after the next successful reply if `compaction.enabled` is enabled. Cachepoint and
  Pi's context threshold are unaffected.
- **Quota left:** Row 2 can show `Left 5h ▰▰▰▰▱ 82%  7d ▰▰▰▱▱ 61%` (or
  `Left 30d ▰▰▰▱▱ 52% (982/1900)` on GitHub Copilot). This is remaining allowance, not context
  usage or cache reuse. Colors change at 25% and 10% left. At 20% or below, `↻` shows time to reset
  if reported and space permits. Compact layouts drop bars and secondary details first, then hide
  quotas rather than clipping the existing stats.
- **Provider quota sources:**
  - *Anthropic:* observes normal HTTP headers with no extra API requests.
  - *OpenAI Codex (`5h` + `7d`):* observes HTTP headers and `codex.rate_limits` stream events and
    refreshes from `/backend-api/wham/usage` (so quotas appear over WebSocket transport and before
    the first turn).
  - *GitHub Copilot (`30d` monthly quota with remaining credit count)* and *Antigravity (`5h` +
    `7d` per model group, via the `antigravity-acp` event bus with `agy usage --json` fallback):*
    prewarms configured providers in parallel and caches snapshots per provider and Antigravity
    model group in memory and on disk (`~/.pi/agent/powerline-quota-cache.json`) for instant
    display on startup and model switches, while revalidating in near real time after turns, during
    multi-turn runs, and on a lightweight background poll (45s for Codex/Copilot, 65s for
    Antigravity).
  - If a provider supplies no usable data, no quota is invented. Cached snapshots expire after 30
    minutes or at the reported reset.
- **Tool activity:** The editor border shows `Reading settings.json...`, `Editing app.ts...`,
  `Running tests...`, or a parallel count. Only shortened filenames and fixed action labels are
  shown, never raw commands, full paths, or file contents. Unknown tools get a generic label.

## Session dashboard and estimates

Use `/dashboard` for a snapshot. Scroll with ↑/↓ or Page Up/Page Down; close with Esc, Enter, or
`q`. It also works before login. Session totals cover stored entries across branches. Turns are
assistant responses (including tool turns), tools are recorded results, and average speed uses only
responses with measured durations and token counts. Git changes are tracked differences against
`HEAD`, not changes attributed to Pi. Session age includes inactive time.

The footer shows first-token latency when space permits. The estimates below appear in the
dashboard:

- **`↯ 1.2s` (first-token latency):** Measures the latest request to its first nonempty streaming
  delta, including reasoning or tool-call output. It falls back to turn start if the provider hook
  is unavailable. Not reconstructed from history.
- **`~18 turns` (compaction forecast, dashboard-only):** Estimates how many assistant turns remain
  before Pi's **context threshold**, not Cachepoint's idle deadline. Uses the median of up to six
  recent token increases on the active branch, requiring at least three. Model changes, compaction,
  and context decreases break the sample. Hidden if automatic compaction is disabled or data is
  insufficient. Large prompts and tool results can change the forecast quickly.
- **Cache savings (dashboard-only):** Estimates the difference between normal input pricing and the
  recorded cost of cache reads **and writes** on assistant responses. It is a price comparison, not
  a subscription refund or confirmed bill. Missing pricing suppresses the estimate. Dashboard cache
  reuse is weighted across session prompt tokens; the footer percentage is for the last response.

## Prompt-cache misses

Use `/cache-misses` to inspect recorded misses on the active branch, including history before
compaction. Use `/cache-misses --all-branches` for the entire session tree. Requests are compared
only with prior requests on their own path, and shared history is counted once. The viewer is
read-only: it does not change the branch, session, or model context. It follows Pi's list key
bindings: by default, use ↑/↓ or Page Up/Page Down to scroll and Esc or Enter to close.
`q` always closes the viewer. The border uses the current effort level’s theme color and is
omitted in very small panes to leave room for the report.

The viewer uses Pi 1.12's cache-waste estimate, independently of transcript notice settings. It
counts only when more than 1,024 tokens from the overlapping prompt were not read from cache.
Compaction and branch summaries reset the comparison; a recorded cache warm can provide the next
baseline. Extra cost compares paid input and cache-write rates with the cache-read rate; it is not
a confirmed bill. Model switches and idle gaps of five minutes or more are clues, not proof of
why a cache missed.

## Optional background completion notifications

Off by default. Set a minimum run duration in seconds **before starting Pi**. For example, to
notify only after a minute:

```sh
PI_KIT_NOTIFY_AFTER=60 pi
```

```powershell
$env:PI_KIT_NOTIFY_AFTER = '60'
pi.cmd
```

Unset the variable or set it to `0` to disable. Only successful, settled tasks without active
subagents qualify, and only when Pi observes a terminal focus-out report. Use fullscreen mode with
a terminal that reports focus; unsupported or unknown focus stays quiet. Notifications contain
elapsed time and optional tracked Git totals only. Delivery is best effort via macOS `osascript`,
Linux `notify-send`, or Windows PowerShell toasts (also WSL). OS notification permissions and
availability of the helper apply.
