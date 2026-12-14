# DoAnything

Tell your coding agent (Claude Code, Codex, ...) "on site X I want Y". It inspects the live page in your own Chrome through the `da` CLI, writes a userscript, and the extension applies it immediately and on every later visit.

## Setup

Easiest: ask your coding agent (Claude Code, Codex, Cursor, OpenCode, ...) to do it:

```
Install DoAnything by following https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/INSTALL.md
```

It runs the steps below and tells you which browser clicks are yours. Claude Code can also take the skill as a plugin: `/plugin install doanything --marketplace kemalilketuna/DoAnything` (it still needs `install.sh` for the `da` CLI and the extension).

By hand: requires Node 22.18+ and macOS, Linux, or Windows 10/11, with Chrome, Brave, Edge, Zen or Firefox. No git, pnpm or build:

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

This puts the latest release in `~/.doanything/app` (`%USERPROFILE%\.doanything\app` on Windows) and installs from there with the prebuilt extension. The release's source tarball and Chrome zip are built by CI and checked against the release's `SHA256SUMS` (`sha256sum` or `shasum`, `Get-FileHash` on Windows) before anything is unpacked; a mismatch, or a release without `SHA256SUMS`, aborts. If the GitHub CLI (`gh`) is installed and logged in it also runs `gh attestation verify` (a failure aborts; if `gh` is not logged in, the installer warns and continues with the checksum only), which proves the release workflow built the files (the checksums alone cannot, since they sit in the same release).
From a clone (`git clone https://github.com/kemalilketuna/DoAnything.git && cd DoAnything && ./install.sh`, or `powershell -ExecutionPolicy Bypass -File .\install.ps1` on Windows) it uses the release too, and builds only when your extension sources differ from it (e.g. unreleased changes on main; then it fetches pnpm if missing).

The installer gets the extension, registers the host for every browser it finds and prints what is left for each. `da doctor` checks every link (read-only) and prints one fix command per problem; rerun it after each step below.

**Chrome.** Once, in Chrome (the script opens `chrome://extensions` and shows the folder on macOS and Windows):

1. Turn on "Developer mode".
2. "Load unpacked" and pick the folder the installer prints (`~/.doanything/app/extension/.output/chrome-mv3`, or `extension/.output/chrome-mv3` in a clone).
3. In the extension's details, turn on "Allow User Scripts".

**Brave.** Once, in Brave (on Windows `install.ps1` opens `brave://extensions` and Explorer; when several Chromium browsers are installed it opens Brave first, then Chrome, then Edge):

1. Open `brave://extensions` and turn on "Developer mode" (top right).
2. "Load unpacked" and pick the folder the installer prints (`%USERPROFILE%\.doanything\app\extension\.output\chrome-mv3` on Windows, `~/.doanything/app/extension/.output/chrome-mv3` elsewhere, or `extension/.output/chrome-mv3` in a clone).
3. In the extension's details, turn on "Allow User Scripts".

Brave gets its own host and `da --browser brave`. Where it looks for the host: on Windows the `HKCU\Software\Chromium\NativeMessagingHosts` key (Brave is a Chromium-branded build and does not read a Brave-named key; a Chromium build installed next to Brave reads the same key), on Linux `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts`, on macOS Chrome's folder (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts`), so there Brave and Chrome share one launcher that tells them apart by the browser that started it.

**Edge.** Once, in Edge (on Windows `install.ps1` opens `edge://extensions` and Explorer):

1. Turn on "Developer mode" (left sidebar).
2. "Load unpacked" and pick the folder the installer prints (`%USERPROFILE%\.doanything\app\extension\.output\chrome-mv3`, or `extension\.output\chrome-mv3` in a clone).
3. In the extension's details, turn on "Allow User Scripts".

**Zen.** The installer installs the release's signed XPI. It also asks "Allow unsigned add-ons in Zen? [y/N]" (default No; yes sets `xpinstall.signatures.required=false` in your Zen profile, and `--uninstall` reverts it), needed only for an extension you built yourself. Then it runs `da start zen --restart --install <xpi>`: it asks you to quit Zen (Cmd+Q on macOS, Ctrl+Shift+Q on Windows/Linux; your tabs come back), starts it with remote control on and installs the extension. Click "Grant permissions" on the page the extension opens, then run `da doctor`. Daily use: open "Zen (DoAnything)" from Applications (macOS/Linux) or the Start Menu (Windows), or run `da start zen`.

**Firefox.** Needs a signed build: the installer downloads the signed XPI from the release and prints the install command (`open -a Firefox <xpi>` on macOS, `da start firefox --install <xpi>` on Windows). Click "Grant permissions" in the extension's page, then `da doctor`. For devtools commands start it with `da start firefox`.

Update: rerun the one-liner (in a clone: `git pull && ./install.sh`, or `git pull` then `powershell -ExecutionPolicy Bypass -File .\install.ps1` on Windows), then reload the extension in Chrome, Brave or Edge. Rerun the installer too after installing another browser (it registers the host only for browsers it finds). Uninstall: `~/.doanything/app/install.sh --uninstall` (`powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.doanything\app\install.ps1" --uninstall` on Windows; in a clone, run `./install.sh --uninstall` or `.\install.ps1 --uninstall`).
Options (passed through): `--user-data-dir <dir>` to also register the host for a custom Chrome profile dir, `--home <dir>` to install into another home. `NO_OPEN=1` (`$env:NO_OPEN = 1` in PowerShell) skips opening the browser and file manager.

Maintainers: bump `extension/package.json`, then push the tag `v<version>`; `.github/workflows/release.yml` tests, builds, signs the Firefox XPI and publishes the release (repo secrets `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` from addons.mozilla.org). `pnpm firefox:sign` signs locally.

## Usage

Just ask your agent, e.g. "on youtube.com make titles use a serif font". The installed skill (`skills/doanything/SKILL.md`; `install.sh` puts it in `~/.claude/skills` and `~/.agents/skills`, which Claude Code, Codex, Cursor and OpenCode read) does the rest. Scripts are plain files in `~/.doanything/scripts`; the popup and manager page also edit them.

Tampermonkey scripts run too: open a script's https `.user.js` link (for example the install button on greasyfork.org) and DoAnything shows what it can do before you install it. Most `GM_*` functions, `@require`, `@resource`, `@include` and `@connect` are supported; see the skill for the list.

## `da` commands

```
page:     da tabs | open <url> | close <tab> | eval <tab> <code|-> | shot <tab> <out.png> | inspect <tab> | ax <tab> [selector]
network:  da watch <tab> [--reload] | unwatch <tab> | net <tab> [--all] [--grep re] [--json] [--raw] | req <tab> <n> [--raw]
          da har <tab> <out.har> | console <tab> | net-diff <a.json> <b.json>
code:     da listeners <tab> <selector> | sources <tab> | source <tab> <id|url> [--grep re] | coverage start|stop <tab>
actions:  da click <tab> <selector> | type <tab> <selector> <text|-> | key <tab> <key> | nav <tab> <url> | wait <tab> <selector> [ms]
scripts:  da ls | cat <id> | write <id> <file|-> | enable|disable|rm <id>
          da version <id> [new <file|-> [note] [--by <name>] | use <n>]
```

### Zen/Firefox differences

Userscripts work the same. The devtools commands (`watch`, `net`, `shot`, `inspect`, actions, ...) need the browser started with remote control (`da start`), and differ a little:

- `da start` and every command check with `lsof` that the process on the remote-control port is your browser and listens on loopback only; if not it refuses ("port N is held by …"), and without `lsof` it stops with a message (free the port or pass `--port`).

- `listeners`, `ax` and `coverage` are not available (Firefox exposes no API for them); `sources` and `source` are partial (script elements and loaded script files, no eval or worker scripts).
- `net` has no initiator column, and WebSocket frames are not captured.
- While remote control is on, Firefox shows a robot icon and `navigator.webdriver` is `true` in pages; some sites treat that as a bot.
- One automation client at a time: close other WebDriver/Marionette tools first.
- `da start --restart` asks you to quit the browser yourself and waits; your tabs come back through session restore.

### Debugging infobar

`watch`, `inspect`, `listeners`, `coverage` and the actions use the Chrome debugger API, so Chrome shows a yellow "DoAnything started debugging this browser" bar while attached. Run `da unwatch <tab>` when done; sessions also detach automatically after idle. If you launch Chrome with `--silent-debugger-extension-api`, the bar is hidden.

## Sync across computers

Optional. Your scripts sync through a tiny server you own (a Cloudflare Worker + D1 database, free tier is plenty). Nothing is shared with anyone else.

On the first computer:

```sh
pnpm install                                    # the server tooling is not installed by ./install.sh
pnpm --filter @doanything/server exec cf login  # once: log in to your Cloudflare account (a free account works)
pnpm run sync:deploy                            # deploys the Worker, creates the database, makes a token
```

`sync:deploy` writes the server URL and token to `~/.doanything/sync.json` (0600) and prints the URL. Rerunning it redeploys the code and keeps the token; `--rotate` makes a new one.

On every other computer, after `./install.sh`:

```sh
da sync setup <url>      # paste the token (from sync.json on the first computer) when asked
```

`da sync` syncs once and `da sync status` shows the last result. Once configured, the host also syncs on start, shortly after a local change, and every 60 seconds while Chrome is running.

A script pulled from the server that is new on this computer, or whose edit widens its reach (new `@match`/`@include`, a removed `@exclude`, new `@grant`/`@connect`/`@require`/`@resource`, a `@world` change, running in frames, a `@run-at` change), or that you had turned off and the server edited, arrives turned off and is listed by `da sync` and `da sync status` with the reason; review it, then `da enable <id>`. Edits within the same scope keep their enabled state. `@review` lines in pulled code are dropped, and a server version older than one already synced is refused.

If a script was edited on two computers before they synced, the other computer's version wins at `<id>` and your edit is kept as a disabled `<id>-conflict` script. Compare them, keep one, delete the other.

The token gives full read and write access to your scripts, and scripts run on every site you match, so treat it like a password and keep `sync.json` private.

## Security

- Only this extension's ID (pinned by a manifest key) can reach the native host.
- The data dir is 0700, the `da` socket 0600; only your user can use it. Before `da` sends a request, the host proves it holds a secret key from the data dir (`host.key`), so a socket or pipe served by anything else gets nothing. On Windows, `da` talks to the host over a named pipe (`\\.\pipe\doanything-...`) that only your user can write to; the data dir must be inside your user profile, whose ACL keeps it private (a `--home` or `DOANYTHING_HOME` elsewhere is refused).
- No page-to-extension channel (no `externally_connectable`, no web-accessible resources, no page-facing content script).
- Scripts run in the isolated USER_SCRIPT world by default; `@world main` is opt-in per script.
- Tampermonkey scripts: a script whose `@grant` needs the extension (storage, requests, tabs, notifications, menu, downloads) runs in its own user-script world and proves which script it is with an HMAC token only that world holds; each call is checked against its `@grant` list. Such grants are refused for `@world main`, where the page could reach them.
- `GM_xmlhttpRequest` and `GM_download` reach only the page's own host and the hosts in `@connect`. Requests follow no redirect, and `*` never covers localhost or private-network addresses (list those by name). A `GM_xmlhttpRequest` or `GM_download` allowed only by `*` is made by the native host, which checks the address it actually connects to (so a name that resolves to a private address is refused) and sends no cookies; list a host by name in `@connect` to get your cookies.
- `@require lib/<path>` reads only from `~/.doanything/lib` (symlinks out of it are refused) and is refused on the install page and, by the host, in any script with `@downloadURL`/`@updateURL`, so a script from a link cannot read those files.
- Other `@require` and `@resource` are https only on every redirect hop, never local addresses, capped at 2 MB, downloaded once and pinned (`#sha256=` checked); nothing is fetched for a script that is off.
- Opening an https `.user.js` link shows an install page listing what the script can do; it installs turned off and marked "Not reviewed" until your agent records a verdict with `da review`. Updates are found daily and never applied without that page.

## Uninstall

`install.sh --uninstall` removes the launcher, host manifests, `da` symlink, skill copies and `~/.doanything/app` (scripts are kept). On Windows, `install.ps1 --uninstall` removes the HKCU registry entries, `.cmd` launchers, `da.cmd` shim, Start Menu shortcuts, skill copies and `%USERPROFILE%\.doanything\app` (scripts are kept). Remove the extension in Chrome, Brave or Edge.

## Development

How to work on the repo, the checks and the rules: [CONTRIBUTING.md](CONTRIBUTING.md). In short: run `pnpm install` once (this also installs the server package). Checks: `pnpm test`, `pnpm typecheck`, `pnpm test:server`, `pnpm typecheck:server`. `pnpm run e2e:sync` runs a two-home sync round trip against your deployed server (temp homes, your real scripts are untouched).

Decisions taken so far: [docs/DECISIONS.md](docs/DECISIONS.md). What comes next: [docs/ROADMAP.md](docs/ROADMAP.md).
