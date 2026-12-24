---
title: Getting started
description: Install DoAnything with your coding agent, then ask it to change any site.
---

DoAnything has three parts: a browser extension, the `da` CLI with a small native host, and a skill that teaches your coding agent to use `da`. The extension stores and runs your scripts by itself; `da` and the host are how your agent reaches it. Your agent inspects the live page in your own browser, writes a userscript, and the extension runs it right away and on every later visit.

## Install with your agent

Paste this into Claude Code, Codex, Cursor or OpenCode:

```text
Install DoAnything by following https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/INSTALL.md
```

The agent runs every command and tells you which browser clicks are yours. It is done when `da doctor` passes for your browser.

## Only want to run scripts

`--no-host` installs just the extension: no `da`, no native host, no agent skill.

```sh
curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh -s -- --no-host
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1))) --no-host
```

It ends with the browser steps left. To add `da` later, run the normal install command below; to go back, uninstall first, then run this one.

Without the installer, take `doanything-<version>-chrome.zip` or the `.xpi` from the [latest release](https://github.com/kemalilketuna/DoAnything/releases/latest). In Chrome, Brave or Edge, unzip it, open `chrome://extensions`, turn on Developer mode and choose Load unpacked. In Zen or Firefox, open the `.xpi`. Then open a link to a `.user.js` file and install it from the page that shows. Each browser keeps its own scripts.

## Install by hand

Requires macOS, Linux or Windows 10/11, and Chrome, Brave, Edge, Zen or Firefox. No Node, git, pnpm or build (`da` is one self-contained binary; on Alpine and other musl Linux, where it does not run, the installer uses Node 22.18 or newer):

```sh
curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh
da doctor
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1 | iex
da doctor
```

The installer puts the latest release in `~/.doanything/app`, registers the native host for every browser it finds, links `da` into `~/.local/bin` (Windows: `%USERPROFILE%\.doanything\bin`, added to the User PATH), and installs the skill into `~/.claude/skills` and `~/.agents/skills`. The release files are checked against the release's `SHA256SUMS` before anything is unpacked (`sha256sum` or `shasum`, `Get-FileHash` on Windows); a mismatch, or a release without `SHA256SUMS`, aborts. If the GitHub CLI (`gh`) is installed and logged in, it also runs `gh attestation verify`, which proves the release workflow built the files (the checksums alone cannot, since they sit in the same release). A failed attestation aborts; if `gh` is not logged in, the installer warns and continues with the checksum only.

From a clone (`git clone https://github.com/kemalilketuna/DoAnything.git && cd DoAnything && ./install.sh`, or `powershell -ExecutionPolicy Bypass -File .\install.ps1` on Windows) it uses the release too, and builds only when your extension sources differ from it (for example unreleased changes on main; it then fetches pnpm if missing). A clone runs `da` and the host from its own `.ts` files, so it needs Node 22.18 or newer.

Options are passed through: `--no-host` installs only the extension, `--user-data-dir <dir>` also registers the host for a custom Chrome profile dir, `--home <dir>` installs into another home. `NO_OPEN=1` (`$env:NO_OPEN = 1` in PowerShell) skips opening the browser and file manager.

Claude Code can take the skill as a plugin instead (it still needs `install.sh` for `da`):

```text
/plugin install doanything --marketplace kemalilketuna/DoAnything
```

The installer ends by listing the browser steps left. Then connect your browser: [Chrome, Brave or Edge](/docs/chrome/), or [Zen and Firefox](/docs/zen-firefox/).

## Use it

Ask your agent, for example: "on youtube.com hide the Shorts shelf". The skill loads in a new session of your agent, so restart it once after installing.

The skill (`skills/doanything/SKILL.md`) goes to `~/.claude/skills` and `~/.agents/skills`, which Claude Code, Codex, Cursor and OpenCode read. Scripts live in the browser's extension, each browser its own. The extension's popup and manager page turn them on and off and edit them; `da ls`, `da cat <id>` and `da write <id> <file>` do the same from the terminal, and `da disable <id>` or `da rm <id>` undoes one. With several browsers connected, pass `--browser`.

## For agents

These docs are also plain text, for an agent to read in one request:

- [`/llms.txt`](/llms.txt): what DoAnything is, how to install it, and a link to every page.
- [`/llms-full.txt`](/llms-full.txt): every page in full, the `da` reference included.

## Update and uninstall

Update: rerun the install command (in a clone: `git pull && ./install.sh`, or `git pull` then `.\install.ps1` on Windows), then reload the extension in Chrome, Brave or Edge. Rerun it too after installing another browser: it registers the host only for browsers it finds.

Uninstall: `~/.doanything/app/install.sh --uninstall` removes the launcher, host manifests, `da` link, skill copies and `~/.doanything/app`. On Windows, `powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.doanything\app\install.ps1" --uninstall` also removes the HKCU registry entries, `.cmd` launchers, the `da.cmd` shim, Start Menu shortcuts, skill copies and `%USERPROFILE%\.doanything\app`. In a clone, run `./install.sh --uninstall` (`.\install.ps1 --uninstall` on Windows). Remove the extension in the browser; its scripts go with it, so turn on [sync](/docs/sync/) first if you want a copy. An old `~/.doanything/scripts` folder is left alone.
