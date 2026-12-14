# Decisions

Only the decisions taken and why. The phase plans behind them are in git history (removed in the repo-structure cleanup).

## Decisions

### Core (phase 1)
- **The agent writes userscripts with no approval step.** They run right away in open tabs and on every later visit.
- **The scripts directory is the single source of truth** (`~/.doanything/scripts`). `*.user.js` means enabled, `*.user.js.disabled` means disabled. The browser UI also writes through the host, so every change takes one path.
- **The `da` CLI talks to a Node host over a unix socket (a named pipe on Windows), and the host talks to the extension over native messaging.** Before `da` sends a request the host proves it holds `host.key` from the data dir. There is no `externally_connectable`, no `web_accessible_resources` and no remote code.
- **A wrapper `AbortController` runs each script.** Re-running a script aborts the old copy, so listeners do not pile up.
- **Node runs `.ts` directly**, so the host and CLI need no build step. The extension uses WXT, React and Tailwind.

### Inspection (phase 2)
- **Chrome uses `chrome.debugger` (CDP), attached per tab for a short time.** Attachment ends after 2 min idle, or 15 min while watching.
- **Every buffer has a limit.** Bodies are not copied; they are fetched from Chrome on demand.
- **Secret headers are redacted by default** (`--raw` turns this off). `inspect` never shows storage or cookie values.

### Zen / Firefox (phase 3)
- **Zen is the first target, Firefox release the second.**
- **Gecko has no CDP, so devtools ops go through WebDriver BiDi from the native host** (the `gecko/` package). The extension cannot reach BiDi.
- **There is one WXT extension, built twice** (`chrome-mv3`, `firefox-mv3`), rather than a second extension package.
- **Setup is easy:** `./install.sh` plus one click, `da start` for remote control, and `da doctor` to say what is broken.
- **Zen and Firefox install the release's AMO-signed XPI.** Unsigned add-ons in Zen (`xpinstall.signatures.required=false`) are opt-in, default No, only for an extension you built yourself.
- **Ops Gecko cannot do fail with a clear error**, never a fake result: `listeners`, `ax`, `coverage`. `sources`/`source` are partial.
- **`da start --restart` does not quit the user's browser itself:** the user quits it (Cmd+Q). `browser.close` does not quit Zen.
- **Known risks are accepted and written down:** the remote port has no password, `navigator.webdriver` is `true`, and only one automation client can run at a time.

### Windows, Brave and Edge
- **Brave and Edge each get their own host and `--browser` name**, so all Chromium browsers can be connected at once. On macOS Brave reads Chrome's manifest folder, so the two share one launcher that tells them apart by the browser that started it.
- **On Windows the host is registered under `HKCU`**, and the data dir must sit inside the user profile, whose ACL keeps it private; anywhere else is refused.
- **`reg.exe` and `powershell.exe` run by absolute path**, and the Gecko port check uses `Get-NetTCPConnection` in place of `lsof`.
- **CI runs the tests on Linux, macOS and Windows.**

### Sync
- **The host syncs, not the extension.** Each user runs their own Cloudflare Worker + D1 (`server/`); there is no shared service.
- **Writes are compare-and-swap by `rev`.** Only a tombstone deletes a local script. On a conflict the local edit is kept as a disabled `<id>-conflict` script.
- **Cloudflare work uses the `cf` CLI**, not wrangler.

### Tampermonkey compatibility
- **When compatibility and security conflict, security wins (aim for the sweet spot).** A compat feature is added only if it costs no security and little code: regex `@include`, `GM_addValueChangeListener`, xhr abort, `responseType: document`.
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

## Roadmap

See [ROADMAP.md](ROADMAP.md).
