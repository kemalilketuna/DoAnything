# Decisions

Only the decisions taken and why. The phase plans behind them are in git history (removed in the repo-structure cleanup).

## Decisions

### Core (phase 1)
- **The agent writes userscripts with no approval step.** They run right away in open tabs and on every later visit.
- **Scripts live in the extension (`chrome.storage.local`), and each browser profile has its own.** Running a script needs only the extension; the host is optional, the bridge for `da` (`install.sh --no-host` leaves it out). `da ls/cat/write/rm/enable/disable/version/review` are relayed to the extension, `--profile` or `--browser` picks one, and an agent copies between profiles with `da cat --profile a x | da write --profile b x -`. A script carries its own `lib/` files (`da write <id> <file>` sends `<dir>/lib/<path>` for each `@require lib/<path>`). `~/.doanything/scripts` (and the old `sync.json`) is imported once, by the first profile to connect, which the file `imported-by` names; every later profile starts empty, or a new account would get another's scripts and its sync store. The disk is left untouched. Uninstalling the extension deletes its scripts (sync covers it; `da export` is a follow-up).
- **The `da` CLI talks to a native host over a unix socket (a named pipe on Windows), and the host talks to the extension over native messaging; this is only for `da` (agents), not for running scripts.** Before `da` sends a request the host proves it holds `host.key` from the data dir. There is no `externally_connectable`, no `web_accessible_resources` and no remote code.
- **A wrapper `AbortController` runs each script.** Re-running a script aborts the old copy, so listeners do not pile up.
- **Node runs `.ts` directly**, so in a clone the host and CLI need no build step. The extension uses WXT, React and Tailwind.

### Inspection (phase 2)
- **Chrome uses `chrome.debugger` (CDP), attached per tab for a short time.** Attachment ends after 2 min idle, or 15 min while watching (device mode holds it, below).
- **Every buffer has a limit.** Bodies are not copied; they are fetched from Chrome on demand.
- **Secret headers, and values of secret keys in bodies, WebSocket frames and console text, are redacted by default** (`--raw` turns this off). Other body content is shown as is. `inspect` never shows storage or cookie values.

### Device view (`da device`)
- **`phone`/`tablet` are CDP emulation, held by the debugger until `off`, Cancel or the tab closes; no idle detach.** The user is looking at it. The mode is kept in `chrome.storage.session` and applied again after a service worker restart. `unwatch` and the watch idle time then end the capture only. The height is capped to the tab's so the whole screen is in view; no scaling, so click coordinates stay the page's.
- **The user agent is Android Chrome with matching client hints**, as DevTools sets one for its devices: sites that serve mobile pages by user agent would otherwise not. Never an iPhone or iPad one: the engine is Chromium.
- **No mouse-to-touch emulation** (`setEmitTouchEventsForMouse`): `da click` stays a trusted mouse click.
- **`both` is two same-URL iframes injected with `userScripts.execute`, in a tab that says it is a phone** (user agent, client hints, platform, touch). A browser has one identity per tab, so the tablet frame says phone too; the pixel ratio stays the screen's. It holds the debugger on Chrome and needs remote control on Zen/Firefox: a desktop identity in a phone-sized frame would be a fake result. It ends with the page, as the frames do; that load was still asked for as a phone. A site that refuses framing (`X-Frame-Options`, `frame-ancestors`, a script that hides the page in a frame) gets an error; security headers are never stripped. The page's own `frame-src` does not apply to frames an extension inserts. The frames are sandboxed without free top navigation so a frame-busting script cannot take the tab away.
- **On Zen/Firefox `phone`/`tablet` do what Responsive Design Mode does, without its toolbar** (`gecko/device.ts`): chrome code sizes the tab's `<browser>` and sets touch, pixel ratio, user agent and `inRDMPane` on its browsing context. No WebDriver BiDi, so `navigator.webdriver` stays `false`. A navigation can replace the browsing context and drops most overrides, so an observer in the browser sets them again; the state lives on the `<browser>`, not in the host, and ends with `off`, the tab closing or moving to another window. `off` also drops the tab's back/forward cache, whose pages would come back emulated. The user agent is Firefox for Android's: the engine is Gecko. `off` works without remote control.

### Background tabs (`da awake`)
- **Never on by default.** Measured on Chrome 159: a tab `da open` made draws 0.3 frames a second and runs a 50 ms timer about once a second. CDP focus emulation makes it draw and run as in front, but it needs the debugger held (the bar shows) and costs CPU, so it is asked for per tab. Held, stored and ended as device mode is.
- **Chrome only.** On Zen/Firefox it is an error, not a silent no-op.

### Zen / Firefox (phase 3)
- **Zen is the first target, Firefox release the second.**
- **Gecko has no CDP, so devtools ops go through the browser's own DevTools server (Firefox remote debugging protocol), driven by the native host** (the `gecko/` package). The extension cannot reach it.
- **No WebDriver BiDi, no Remote Agent, no Marionette.** They set `navigator.webdriver` to `true`, which sites read as "automated browser". The DevTools server leaves it `false`.
- **The server listens on a Unix socket in the 0700 data dir** (`gecko-<app>.sock`; `da start` passes `--start-debugger-server <path>`). It needs three prefs, which the installer (and `da start --profile`) write into `user.js`: `devtools.debugger.remote-enabled`, `devtools.chrome.enabled`, `devtools.debugger.prompt-connection=false`; the flag alone does not set them. Web pages cannot reach it: the protocol is raw TCP/Unix framing, not WebSocket.
- **Anyone who can connect gets chrome-privileged code execution in the browser** (cookies, passwords, every tab), because the server always allows the parent process. Firefox creates the socket file 0666, so the 0700 data dir is the protection; `da` also refuses a socket or folder that is not ours, and a socket held by another program than the browser (`lsof`; without `lsof` the folder check stands alone). On Windows there is no Unix socket here, so the server listens on `127.0.0.1:<port>`: any local user or process can connect. `da` checks who holds the port: it must be your process, named like the browser (the binary `da start` recorded, or the app's own .exe for a browser started by hand), listening on loopback only. A name proves little, so this narrows the risk rather than closing it. That risk is accepted and written down, as the BiDi port was, but it is larger because the access is chrome-privileged.
- **The remote-control cue (robot icon, striped address bar) stays visible.** It is the honest "this browser can be driven" warning, like Chrome's yellow bar; sites cannot see it.
- **There is one WXT extension, built twice** (`chrome-mv3`, `firefox-mv3`), rather than a second extension package.
- **Setup is easy:** `./install.sh` plus one click, `da start` for remote control, and `da doctor` to say what is broken.
- **`da start --install` installs the XPI permanently through the parent process's AddonManager** (no prompt); if that fails it prints the by-hand command.
- **Zen and Firefox install the release's AMO-signed XPI.** Unsigned add-ons in Zen (`xpinstall.signatures.required=false`) are opt-in, default No, only for an extension you built yourself.
- **Chrome `coverage` counts calls with conditional breakpoints:** acorn finds function starts, each gets a breakpoint whose condition bumps a counter (capped at 20, shown `20+`) and never pauses; a new script gets the same through an instrumentation breakpoint. The counters live in a random `__da…` global per frame, which the page can see while coverage runs. Limits: 5 MB of source and 20 000 breakpoints (noted when hit); cross-site iframes are not covered; counts of frames that navigated are reported lost.
- **Gecko `coverage` runs a SpiderMonkey Debugger in the tab's content process:** the RDP server has no coverage API, and a breakpoint that pauses over the remote protocol would stall the page. Handlers run in-process and only bump counters; `onNewScript` covers scripts loaded later. Same-process frames present at start are covered (not iframes added later, not cross-site iframes); it cleans itself up after 15 minutes; navigation is reported.
- **`trace` is its own command on the code `coverage` runs on** (`extension/lib/recording.ts`, `gecko/recording.ts`): an agent picks commands by name, and one command whose output changes with its flags is easily misread. One recording per tab.
- **`trace --at` never pauses:** on Chrome the breakpoint's condition stores the values in a random `__da…` global and returns false (as `coverage` does); on Gecko the in-process Debugger reads them with `frame.eval`, so the expression has the page's rights only. **`--xhr` and `--event` pause Chrome** for a few ms per record, the only way to list a function's variables there, and always resume; on Gecko `http-on-opening-request` and `DebuggerNotificationObserver` give the frame in-process, without a pause. Values are read without calling getters, capped, and masked by the expression's name and by key.
- **`record`'s page events come from the extension's own content script, on both browsers** (`extension/entrypoints/record.content.ts`, `extension/lib/recorder.ts`): one code instead of a CDP and an RDP one, it follows the tab over navigations, processes and cross-site iframes, and the page can neither see it nor forge events. It is registered only while something is recorded and needs the `scripting` permission on Chrome (no new warning). Requests and console are the ones `watch` has; on Gecko the host adds them (`gecko/record.ts`).
- **`record` never reads what is typed:** the field, never a value, a length or a plain key, so the recorder itself adds nothing private. What the site puts in an address, a request or a message (a search term) still shows there, as in `net` and `console`. The log objects are kept by the recording, so an early end of the watch loses nothing and is said in the output.
- **`da click`, `type` and `key` on Chrome wait for the page's first frame:** Chrome drops input before it without an error, and the command said "clicked".
- **Stacks need async parents:** Chrome drops them whenever the Debugger is turned off, so `debuggerOff` (`extension/lib/cdp.ts`) sets the depth again for a watch. On Gecko the first frame comes with the request and the rest is read by `req`.
- **`sources` and `source` on Gecko list what the server announces as `source` resources** (page, same-process and cross-process iframe, and worker scripts), under the same output as Chrome. Watching `source` attaches the thread, which would pause the page on `debugger;`, so every thread is quieted first (`shouldPauseOnDebuggerStatement:false`, no pause on exceptions, skip breakpoints), resumed if paused, and the source watch is dropped right after reading; a page is never left pausable. Differences: the server hides `eval`/`Function` code without a `//# sourceURL`; ids are the 1-based position in a stable order (the server mints new source actors at each watch), so they hold while the page loads no new script; the page can pause for a few milliseconds while the thread attaches.
- **`click` and `key` on Gecko are trusted synthesized input, not OS input:** chrome code in the content process hosting the frame (the tab's, or the out-of-process iframe that holds the focus) hands `pointerdown`/`mousedown`/`pointerup`/`mouseup` (the browser makes the click) or `keydown`/`keypress`/`keyup` to the presShell (`isTrusted`, default actions run, works with the window inactive). There is no OS hit test, so `click` checks noMatch/noBox/covered itself first; no hover, drag or wheel; `key` has no modifiers (as on Chrome). `key` shows a page only what real Firefox shows it: a page-visible `keypress` for printable keys and Enter, while Backspace/Delete run their editor command, Tab moves focus and arrows etc. get a browser-only `keypress` (`dispatchEventToChromeOnly`). Never `dispatchEvent`.
- **`da start --restart` does not quit the user's browser itself:** the user quits it (Cmd+Q). `browser.close` does not quit Zen.
- **Known risks are accepted and written down:** the DevTools server has no password (see above), and Firefox allows one remote-debugging client per connection, not per browser.

### Chrome's debugging bar
- **Hiding it is the user's choice, per start** (`da start chrome`, or the "Google Chrome (DoAnything)" launcher): `--silent-debugger-extension-api` hides the bar for every extension, so a Chrome started the usual way keeps its warning. `da start chrome` checks that the flag took, because a running Chrome ignores it without an error.

### Windows, Brave and Edge
- **Brave and Edge each get their own host and `--browser` name**, so all Chromium browsers can be connected at once. On macOS Brave reads Chrome's manifest folder, so the two share one launcher that tells them apart by the browser that started it.
- **On Windows the host is registered under `HKCU`**, and the data dir must sit inside the user profile, whose ACL keeps it private; anywhere else is refused.
- **`reg.exe` and `powershell.exe` run by absolute path**, and the Gecko port check uses `Get-NetTCPConnection` in place of `lsof`.
- **CI runs the tests on Linux, macOS and Windows.**

### Profiles
- **One host, one socket per browser profile** (`da-<browser>-<id>.sock`, a pipe on Windows), named by a random id the extension makes once and sends first on every connection. One shared socket meant that the profile to connect last silently took over from the others.
- **`da` never guesses a profile.** With several connected it needs `--profile`/`--browser`, or a tab that only one of them has; a pattern that fits two is refused. A script or a click in the wrong account is worse than an extra flag.
- **The label is the signed-in account's email** (`identity.email`, Chromium only), because a random id or a browser's "Profile 1" tells a person nothing. It stays on the computer: the socket, the sync space and everything sent use the id.
- **An extension from before profiles still works** on the old shared socket, after the host has waited 3 s for the hello; ops it would misread (`sync leave`, `sync setup`, `profile`) are refused until it is reloaded.
- **Gecko remote control stays one per app.** The DevTools socket belongs to the profile `da start` opened. A tab is found by a nonce its own extension leaves in it, so a command for another profile finds no tab and fails; it cannot act on the wrong one.

### Sync
- **The extension syncs, not the host** (`da sync setup`, an alarm every minute), so each profile syncs its own scripts. Each user runs their own Cloudflare Worker + D1 (`server/`); there is no shared service.
- **The server has named spaces, and a profile gets its own unless the user links it to another.** `default` is the store from before spaces: its table and its `/scripts` routes are unchanged, so older extensions go on. The other spaces share a second table. Changing the space or URL, or `da sync leave`, drops the base revisions: compared with another store's base, a missing script would read as a delete. `setup` and `leave` wait for a running sync, which would write its base back.
- **Writes are compare-and-swap by `rev`.** Only a tombstone deletes a local script. On a conflict the local edit is kept as a disabled `<id>-conflict` script.
- **A pull must not gain power.** A new script, any code change to an enabled script, or a wider header (including `@updateURL`/`@downloadURL`) lands off, listed by `da sync status` until the user turns it on; a pull never turns on a script the user switched off. Your own push is recorded as synced, so it never comes back gated.
- **Cloudflare work uses the `cf` CLI**, not wrangler.

### Tampermonkey compatibility
- **When compatibility and security conflict, security wins (aim for the sweet spot).** A compat feature is added only if it costs no security and little code: regex `@include`, `GM_addValueChangeListener`, xhr abort, `responseType: document`.
- **@require and @resource downloads check the URL text only** (https, no literal local IP or intranet name) and **refuse every redirect** (`redirect: 'error'`: an extension cannot read a redirect's Location, so a redirect could reach a local address before its URL is seen; the author must use the final URL). An extension cannot see the address a request resolves to, so the resolved-IP check the host makes is not possible there.
- **`@connect *` GM requests need the host** (the extension cannot make them safely); without it they fail with a clear error.
- **Skipped on purpose:** the `@connect` permission prompt, following redirects, streaming xhr, and downloads over 4 min.
- **`unsafeWindow` is the page's window or says it is not, never silently something else.** A script whose grants reach the extension runs in its own world, and Chrome offers no safe way to read the page's variables from there (only the DOM is shared); moving the script into the page would put its token where the page can take it. So there `unsafeWindow` is the script's own window behind a Proxy that logs once per name when the script reads a name that is missing or sets one, and the install page and `da write` say so up front. It is not refused: many scripts grant it out of habit and only use the DOM. A task that needs both is two scripts talking through DOM events (skill). Open: Firefox may allow the real page window from its sandbox (`wrappedJSObject`); not tried, and it would make one script act differently per browser.

### Site
- **One Astro + Starlight project in `site/`, styled with Tailwind** (the docs through `@astrojs/starlight-tailwind`); styled on the extension's own tokens: `site/src/styles/theme.css` imports `extension/assets/tokens.css` and the extension's fonts, so the site and the extension cannot drift apart.
- **The `da` reference is generated from `da help` at build time** (`site/gen-reference.ts`), so it cannot drift from the CLI.
- **Hashed files (`/_astro/*`) are cached for a year** (`site/public/_headers`) and the two Latin fonts are preloaded, so moving between docs pages does not flash the fallback font.
- **The theme button is the extension's** (one sun and moon; untouched it follows the system), shared by the docs and the landing page under Starlight's `starlight-theme` key.
- **`llms.txt`, `llms-full.txt` and `robots.txt` are built from the docs collection** in the sidebar's order (`site/src/docs-nav.mjs`), so they list exactly the pages the site has.
- **Deployed as an assets-only Worker with `cf deploy ./dist`** (`pnpm site:deploy`), no Worker code.

### Release
- **A `v*` tag triggers CI**, which builds, signs (AMO) and publishes. The AMO keys live only in GitHub secrets.
- **With a release, `install.sh` downloads the prebuilt build**, so users need no pnpm.
- **Release installs need no Node: `da`, the host and the installer are one binary**, the same TypeScript compiled by Bun (`host/compile.ts`, entry `host/bin.ts`). Not Rust or Go: the extension stays TypeScript, so the code in `shared/` would live twice. The price is size (about 40-55 MB to download per platform). A clone keeps running the `.ts` files with Node; so does a system the binary cannot run on (musl).
- **The binary is compiled with Bun's `.env` and `bunfig.toml` loading off.** By default it reads both from the current folder, and a `bunfig.toml` preload is code: `da` called inside a hostile clone would run it. `host/bin.test.ts` checks it.

## Roadmap

See [ROADMAP.md](ROADMAP.md).
