---
title: Troubleshooting
description: What each failing da doctor line means and the command that fixes it.
---

Start with `da doctor`. It checks every link, changes nothing, and prints one `FIX:` command per `✗` line. Lines for browsers you do not use can be ignored.

Lines about a connected profile name it: `chrome/me@example.com: …`.

| Line | What is wrong | Fix |
| --- | --- | --- |
| `node: vX (need >= 22.18)` | Only in a clone (or on musl Linux), where `da` runs on Node: it is too old | Install a newer Node |
| `da: on PATH` | `~/.local/bin` (Windows: `%USERPROFILE%\.doanything\bin`) is not on your PATH | Add the PATH line `install.sh` prints to your shell profile; on Windows rerun `install.ps1` and open a new terminal |
| `chrome: native manifest` (or `brave`, `edge`) | The host is not registered for that browser | Rerun the installer |
| `chrome: host connected` | The browser is closed, or the extension is not loaded | Open the browser with the extension enabled |
| `chrome: extension connected` | The host runs but the extension is not talking to it | Open the browser with the extension enabled; reload it in the extensions page if it is |
| `chrome: extension version` | The loaded extension differs from the installed release | Rerun the installer, then reload the extension |
| `chrome: userScripts granted` | "Allow User Scripts" is off | Turn it on in the extension's Details |
| `zen: native manifest`, `firefox: native manifest` | The host is not registered for Gecko | Rerun the installer |
| `zen: user.js block`, `firefox: user.js block` | The profile settings are missing | Rerun the installer |
| `zen: unsigned add-ons allowed` | Needed only for an extension you built | `install.sh --allow-unsigned` |
| `zen: remote control`, `firefox: remote control` | The browser was not started by `da start` | `da start zen --restart` (asks you to quit first) |

`i sync: not configured` is information, not a failure: see [Sync](/docs/sync/).

## Other problems

- **"DoAnything is not connected to a browser"** or any connection error: this is about `da` only. Scripts keep running in the browser without the host. Run `da doctor` and follow its `FIX:` lines.
- **A script is written but does not apply:** "Allow User Scripts" is off in the extension's details. The popup shows the status.
- **A script throws:** `da eval <tab> 'globalThis.__da?.errors'` lists errors of scripts in the page's world; scripts with extension grants log to `da console <tab>`.
- **`da shot` fails:** it only captures the visible tab of a window.
- **Scripts differ between browsers or profiles:** each profile keeps its own. Copy one: `da cat --profile work <id> | da write --profile home <id> -`.
- **"several profiles are connected":** pass `--profile <label>` (`da profiles` lists them) or `--browser <name>`, or set `DA_PROFILE` or `DA_BROWSER`.
- **A profile is missing, or is listed as `(older extension, reload it)`:** reload the extension in that profile's extensions page.
- **"socket … is held by …" or "… is accessible to other users" on Zen or Firefox:** `da` only talks to a DevTools socket that is yours, in a folder only you can open, held by your browser. Fix the folder (`chmod 700 ~/.doanything`) or quit the other program. On Windows the message names a port instead: free it or pass `--port`.
- **Coverage misses an iframe:** cross-site iframes are not covered on Chrome or Zen/Firefox, and on Zen/Firefox neither are iframes added after `da coverage start`. Coverage slows each function's first 20 calls, so start it right before the action and stop it right after.
