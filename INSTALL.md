# Installing DoAnything (for AI agents)

You are a coding agent (Claude Code, Codex, Cursor, OpenCode, ...) and the user asked you to install DoAnything. Do the steps below in order. Run every command yourself; only the browser clicks in step 3 need the user's hands. Do not stop after step 1: the install is done only when `da doctor` passes for the user's browser.

DoAnything has three parts: the `da` CLI and a native host (installed by `install.sh`, or `install.ps1` on Windows; only for agents, the extension runs scripts without them; if the user wants only that, pass `--no-host` in step 2 and skip step 4), a browser extension, and a skill that teaches you to use `da`.

## 1. Check requirements

- macOS, Linux, or Windows 10/11.
- No Node.js: `da` is one self-contained binary. Only where it cannot run (Alpine and other musl Linux) the installer asks for Node.js 22.18 or newer; then ask the user how they manage Node and install it that way.
- macOS/Linux: `curl`, `unzip`, and `sha256sum` or `shasum`. Windows: PowerShell (built in).
- Chrome, Brave, Edge, Zen or Firefox. Ask the user which browser they want DoAnything in if more than one is installed.

## 2. Run the installer

```sh
curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1 | iex
```

It downloads the latest release into `~/.doanything/app` (checksum-verified), registers the native host for every browser it finds, links `da` into `~/.local/bin` (Windows: `da.cmd` in `%USERPROFILE%\.doanything\bin`, added to the User PATH; open a new terminal afterwards), and installs the skill into:

- `~/.claude/skills/doanything` (Claude Code, also read by Cursor and OpenCode)
- `~/.agents/skills/doanything` (Codex, Cursor, OpenCode)

Only the extension, no `da`, host or skill: `curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh -s -- --no-host`, on Windows `& ([scriptblock]::Create((irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1))) --no-host`.

Without a terminal it asks nothing. If it prints that `~/.local/bin` is not on PATH, add it to the user's shell profile (`~/.zshrc` or `~/.bashrc`): `export PATH="$HOME/.local/bin:$PATH"`. Read the end of its output: it lists the browser steps left.

Claude Code users can take the skill from the plugin instead (it updates with the repo); run it before `install.sh`, or rerun `install.sh` after it, so the skill is not installed twice:

```
/plugin install doanything --marketplace kemalilketuna/DoAnything
```

(Claude Code older than 2.1.275: `/plugin marketplace add kemalilketuna/DoAnything`, then `/plugin install doanything@doanything`.)

## 3. Connect the browser (the user's part)

The user must click these; you cannot. Tell them exactly what to do, then wait for them to say it is done.

**Chrome, Brave or Edge** (the installer opens the extensions page on macOS and Windows; use `brave://extensions` or `edge://extensions` there):

1. Turn on "Developer mode" (top right of `chrome://extensions`).
2. Click "Load unpacked" and pick `~/.doanything/app/extension/.output/chrome-mv3` (`%USERPROFILE%\.doanything\app\extension\.output\chrome-mv3` on Windows).
3. Open the extension's "Details" and turn on "Allow User Scripts".

**Zen**: run `da start zen --restart --install ~/.doanything/app/dist/doanything-<version>.xpi` (the exact command is in the installer output). It asks the user to quit Zen first; tabs come back. The user clicks "Grant permissions" on the page the extension opens.

**Firefox**: open the signed XPI the installer printed (`open -a Firefox <xpi>` on macOS, `da start firefox --install <xpi>` on Linux and Windows), the user confirms the install and clicks "Grant permissions". Then `da start firefox` for the devtools commands.

Never run `da start ... --restart` without asking the user: it quits their browser.

## 4. Verify

```sh
da doctor
```

Every line for the user's browser must be `✓`. For each `✗` line run its `FIX:` command (or ask the user for the click it needs), then run `da doctor` again. Lines for browsers the user does not use can be ignored. Then `da tabs` must list their open tabs.

## 5. Finish

Tell the user:

- It works now: they can ask you things like "on youtube.com hide the Shorts shelf". The skill loads in a new session of their agent, so they may need to restart it.
- Scripts live in the extension, each browser profile its own (`da ls`, `da cat`, `da write`; with several profiles connected, `da profiles` and `--profile`); the popup turns them on and off.
- Update: rerun the install command, then reload the extension in the browser. Uninstall: `~/.doanything/app/install.sh --uninstall`, on Windows `powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.doanything\app\install.ps1" --uninstall` (scripts live in the extension and stay until it is removed).

Do not set up sync (`pnpm run sync:deploy`) unless the user asks: it deploys a server to their Cloudflare account.
