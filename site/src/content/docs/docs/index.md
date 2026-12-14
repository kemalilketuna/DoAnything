---
title: Getting started
description: Install DoAnything with your coding agent, then ask it to change any site.
---

DoAnything has three parts: the `da` CLI with a small native host, a browser extension, and a skill that teaches your coding agent to use `da`. Your agent inspects the live page in your own browser, writes a userscript, and the extension runs it right away and on every later visit.

## Install with your agent

Paste this into Claude Code, Codex, Cursor or OpenCode:

```text
Install DoAnything by following https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/INSTALL.md
```

The agent runs every command and tells you which browser clicks are yours. It is done when `da doctor` passes for your browser.

## Install by hand

Requires macOS, Linux or Windows 10/11, Node 22.18 or newer, and Chrome, Brave, Edge, Zen or Firefox. No git, pnpm or build:

```sh
curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh
da doctor
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1 | iex
da doctor
```

The installer puts the latest release in `~/.doanything/app`, registers the native host for every browser it finds, links `da` into `~/.local/bin` (Windows: `%USERPROFILE%\.doanything\bin`, added to the User PATH), and installs the skill into `~/.claude/skills` and `~/.agents/skills`. The release files are checked against the release's `SHA256SUMS` before anything is unpacked; a mismatch aborts. If the GitHub CLI is logged in, it also runs `gh attestation verify`.

Claude Code can take the skill as a plugin instead (it still needs `install.sh` for `da` and the extension):

```text
/plugin install doanything --marketplace kemalilketuna/DoAnything
```

The installer ends by listing the browser steps left. Then connect your browser: [Chrome, Brave or Edge](/docs/chrome/), or [Zen and Firefox](/docs/zen-firefox/).

## Use it

Ask your agent, for example: "on youtube.com hide the Shorts shelf". The skill loads in a new session of your agent, so restart it once after installing.

Scripts are plain files in `~/.doanything/scripts`. The extension's popup and manager page turn them on and off and edit them; `da disable <id>` or `da rm <id>` undoes one from the terminal.

## For agents

These docs are also plain text, for an agent to read in one request:

- [`/llms.txt`](/llms.txt): what DoAnything is, how to install it, and a link to every page.
- [`/llms-full.txt`](/llms-full.txt): every page in full, the `da` reference included.

## Update and uninstall

Update: rerun the install command (in a clone: `git pull && ./install.sh`, or `git pull` then `.\install.ps1` on Windows), then reload the extension in Chrome, Brave or Edge. Rerun it too after installing another browser: it registers the host only for browsers it finds.

Uninstall: `~/.doanything/app/install.sh --uninstall` removes the launcher, host manifests, `da` link, skill copies and `~/.doanything/app`. On Windows, `powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.doanything\app\install.ps1" --uninstall` also removes the registry entries and Start Menu shortcuts. Your scripts are kept. Remove the extension in the browser.
