# Herdr TUI and Herdr Core

Herdr TUI (`herdr`) setup, automatic tab placement, `repair-herdr`, `config.toml` sync, and
Herdr Core (`hc`) routing.

## Repair an existing setup (including over SSH)

Run `node ~/agent-kit/kit.mjs repair-herdr` with Herdr and Pi already installed, then restart Pi.
For Unix tab placement use `pi-subagents` 0.91.0 or newer
(`pi install npm:pi-subagents@0.91.0 --no-approve`); 0.90.0 can reject the scout's extensions even
after path migration.

`repair-herdr`:

- Installs the Pi integration without updating packages or syncing other kit resources.
- On Linux, WSL, and macOS, explicitly enables local placement for compatible profiles even outside
  Herdr.
- Removes the obsolete `toolActivation` key from the subagent config.
- Backs up changed settings under `~/.agent-kit-backups/`.
- Sets `~/.pi/agent` and its `pi-subagents` directory to mode `0700`.
- On native Windows, installs the integration only.

In WSL, run from a Linux login shell and check `command -v node pi herdr` for Windows paths. For
Pi-managed Node, use `export PATH="$HOME/.local/share/pi-node/current/bin:$HOME/.local/bin:$PATH"`
in the Linux shell profile rather than pasting an expanded Windows `PATH` into Bash.

## Automatic Pi tab placement

| Platform | From the repository root | Automatic Pi tabs |
| --- | --- | --- |
| macOS / Linux | `AGENT_KIT_HERDR_TABS=1 ./setup.sh` | Supported |
| Windows PowerShell | `.\setup.ps1` | TUI and Pi integration only |
| Windows with WSL | Run the Linux command inside WSL | Use Linux Pi and Herdr together in WSL |

Launch `herdr`, then `pi` inside it. For existing installs run `node update.mjs` inside Herdr or
set `AGENT_KIT_HERDR_TABS=1` for the update. Native Windows is excluded from tab placement because
`pi-subagents` 0.91.0 rejects `machine: local` on Windows.

On macOS/Linux, installing or updating inside Herdr also enables tabs by default:

- Writes **persistent user-wide** `machine: "local"` overrides in `~/.pi/agent/settings.json` for
  `delegate`, `scout`, `worker`, `reviewer`, `researcher`, and `evidence-auditor`. `oracle` uses
  forked context and external CLI runners do not support this placement.
- Changes `~/.pi/agent` and its `pi-subagents` directory to mode `0700` for allocation locks.
- Replaces kit extension paths with npm sources and removes explicit local workflow
  script paths. Child workflow tools may be unavailable. Model choices stay intact.

Outside a supported host, pinned agents can fail to launch. Set `AGENT_KIT_HERDR_TABS=0` to skip
this migration; that does not undo existing pins. To revert, restore the previous `subagents`
settings from the kit backup or set each role's `machine` to `false` and restart Pi.

Verify with a fresh scout and `herdr tab list`. Use `subagent_steer` while it runs, or
`subagent_resume` with the completed run ID for a follow-up in the saved session. Finished tabs
stay open; close an idle tab with `herdr tab close <tab_id>`.

## Automatic Herdr TUI setup and config sync

`kit.json` enables `"herdr": { "tui": true, "integrations": ["pi"] }` so `setup.sh`, `setup.ps1`,
`node kit.mjs install`, and `node update.mjs` set up **Herdr TUI** (`herdr`) automatically across
Linux, macOS, and Windows (skip with `--no-herdr`, `--offline`, or `PI_OFFLINE=1`):

- **Binary install (when missing):** Runs the official `https://herdr.dev/install.sh` on
  Linux/macOS (`~/.local/bin/herdr`) or `irm https://herdr.dev/install.ps1 | iex` on Windows
  (`%LOCALAPPDATA%\Programs\Herdr\bin\herdr.exe` and
  `%USERPROFILE%\.herdr\packages\standalone\current\herdr.exe`). Failures warn without aborting the
  rest of the install.
- **Pi integration:** Runs `herdr integration install pi`, which writes
  `~/.pi/agent/extensions/herdr-agent-state.ts`. That file is excluded from kit capture so Herdr
  manages updates per machine.
- **Config sync:** Captures and restores **only** `config.toml` between
  `resources/herdrConfig/config.toml` and `~/.config/herdr/config.toml` (Linux/macOS) or
  `%APPDATA%\herdr\config.toml` (Windows). Runtime sockets, logs, locks, and session snapshots
  inside that directory are ignored. No `config.toml` is bundled by default; run
  `herdr --default-config > ~/.config/herdr/config.toml`, customize it, and run
  `node update.mjs --capture` to replicate it across machines.
- **Doctor check:** `node kit.mjs doctor` warns if `herdr` or the Pi integration is missing.

## Herdr TUI vs. Herdr Core (`hc`)

Herdr TUI (`herdr`) and Herdr Desktop App / Herdr Core (`hc`) are separate runtimes.
`resources/extensions/subagent-routing.ts` gives static guidance for authorized delegation:

- **Inside Herdr Desktop App / Herdr Core** (`HC_TERMINAL_ID` set with a shell tool available):
  routes delegation through `hc` (`hc run --bg`, `hc templates`, `hc wait --children`) so child Pi
  sessions appear in the Herdr side panel on Windows, macOS, and Linux (see
  `/skill:herdr-subagents` and `resources/herdrTemplates/`, installed to
  `~/.config/herdr-core/templates` on Unix and `%APPDATA%\herdr-core\templates` on Windows).
- **Outside Herdr Core** (such as Rex terminal or headless runs): directs the model to
  `pi-subagents` (`subagent`).

It does not activate tools, authorize delegation, or launch agents itself.

### Child models

Core starts standalone Pi processes. The templates and fallback commands set
`KIT_HC_CHILD=1` and `KIT_HC_ROLE` so `resources/extensions/hc-role-model.ts` can select
the role's model at startup instead of using Pi's global default. Keep model IDs out
of templates: configure `subagents.agentOverrides.<role>.model` in
`~/.pi/agent/settings.json` or trusted project settings. A deliberate CLI `--model`
overrides role selection. If a configured model cannot be selected, fix the model ID
or provider authentication before retrying.

Use native `pi-subagents` when the child needs the parent's live model, provider-specific
overrides, or forked context. Omit `model` on native launches unless explicitly overriding
the role, including on parallel batches.
