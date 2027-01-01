# DoAnything

**Say it, and it's done.** Tell your coding agent "on youtube.com hide Shorts" or "auto-skip the intro on this site". It looks at the live page in your own browser, writes a userscript, and the change is there right away and on every later visit.

## Why DoAnything

- **It stays done.** Browser agents like Claude in Chrome do the task again each time you ask. DoAnything does it once: the result is a script that runs on every visit, instantly, with no agent and no tokens.
- **You own the whole frontend.** Restyle any site, remove what you hate, add the button it is missing, rewrite how it behaves. If the page can do it, your script can.
- **Automate anything.** Auto-click, fill forms, skip, sort, download: write the automation you want, in plain JavaScript, for any site.
- **Your agent sees what DevTools sees.** Network requests and HAR, the API calls behind a button, event listeners, page sources, coverage, the values inside a running function, console, the accessibility tree. It reads how the site works before it changes it, so the script works the first time.
- **Any agent, your browser.** Claude Code, Codex, Cursor, OpenCode. Chrome, Brave, Edge, Zen or Firefox, with your own logins.
- **Your scripts, your files.** Kept in your browser's extension, versioned, optionally synced across your computers through a server you own. Tampermonkey scripts run too.

## Install

Easiest: ask your coding agent to do it:

```
Install DoAnything by following https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/INSTALL.md
```

It runs the steps and tells you which browser clicks are yours. Claude Code can also take the skill as a plugin: `/plugin install doanything --marketplace kemalilketuna/DoAnything` (it still needs `install.sh` for the `da` CLI).

By hand: requires macOS, Linux, or Windows 10/11, with Chrome, Brave, Edge, Zen or Firefox. No Node, git, pnpm or build.

macOS / Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh
da doctor
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1 | iex
da doctor
```

Then load the extension in your browser (a few clicks, see [browser setup](https://doanything-site.kemalilketuna.workers.dev/docs/chrome/)) and rerun `da doctor` until it passes.

Update: rerun the one-liner, then reload the extension in Chrome, Brave or Edge.

### Only want to run scripts

No agent, no `da`, no native host: `--no-host` installs just the extension.

```sh
curl -fsSL https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.sh | sh -s -- --no-host
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1))) --no-host
```

Want `da` later? Run the normal install command. Or without the installer: download `doanything-<version>-chrome.zip` or the `.xpi` from the [latest release](https://github.com/kemalilketuna/DoAnything/releases/latest). Chrome, Brave, Edge: unzip it, open `chrome://extensions`, turn on Developer mode and choose Load unpacked. Zen, Firefox: open the `.xpi`. Open a link to a `.user.js` file and the extension offers to install it. Each browser keeps its own scripts.

## Uninstall

```sh
~/.doanything/app/install.sh --uninstall
```

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.doanything\app\install.ps1" --uninstall
```

Scripts live in the extension, one set per browser profile, so removing the extension deletes them (turn on sync first to keep a copy). An old `~/.doanything/scripts` folder, if you had one, is left alone.

## Docs

[The docs site](https://doanything-site.kemalilketuna.workers.dev/docs/): browser setup, usage, the `da` commands, Zen/Firefox differences, sync across computers and the security model. [docs/GUIDE.md](docs/GUIDE.md) links every page and its source.

## Development

How to work on the repo, the checks and the rules: [CONTRIBUTING.md](CONTRIBUTING.md). In short: run `pnpm install` once (this also installs the server package). Checks: `pnpm test`, `pnpm typecheck`, `pnpm test:server`, `pnpm typecheck:server`. `pnpm run e2e:sync` runs a two-home sync round trip against your deployed server (temp homes, your real scripts are untouched).

Decisions taken so far: [docs/DECISIONS.md](docs/DECISIONS.md). What comes next: [docs/ROADMAP.md](docs/ROADMAP.md).
