---
title: Zen and Firefox
description: Install the signed extension in Zen or Firefox and start it with remote control for the devtools commands.
---

Userscripts work the same as in Chrome. The devtools commands (`watch`, `net`, `shot`, `inspect`, the actions) go through the browser's own DevTools server, so the browser has to be started with remote control by `da start`. Pages cannot tell: `navigator.webdriver` stays `false`.

## Zen

`install.sh` installs the release's signed XPI. It asks "Allow unsigned add-ons in Zen? [y/N]"; the default is no; yes sets `xpinstall.signatures.required=false` in your Zen profile, and you need it only for an extension you built yourself (`install.sh --uninstall` reverts it). Then it runs:

```sh
da start zen --restart --install <xpi>
```

It asks you to quit Zen (Cmd+Q on macOS, Ctrl+Shift+Q on Windows and Linux; your tabs come back), starts it with remote control on and installs the extension. Click **Grant permissions** on the page the extension opens, then run `da doctor`.

Daily use: open "Zen (DoAnything)" from Applications (macOS, Linux) or the Start Menu (Windows), or run `da start zen`.

## Firefox

The installer downloads the signed XPI and prints the command to open it (`open -a Firefox <xpi>` on macOS, `da start firefox --install <xpi>` on Linux and Windows). Confirm the install, click **Grant permissions**, then run `da doctor`. For the devtools commands start Firefox with `da start firefox`.

## What differs from Chrome

- `sources` and `source` also list worker scripts, but not `eval`/`new Function` code without a `//# sourceURL`; a script id is its position in the list, so it can shift if the page loads a new script in between (a url part is stable). `listeners` (jQuery and other framework listeners are shown with a `[jQuery]` tag; `window` and `#document` listeners are listed under their own names; no `passive`/`once` flags), `ax` (turns the accessibility engine on only while it runs; a cross-origin iframe shows as its `Iframe` node), `click`, `key`, `eval`, `inspect`, `shot`, `nav`, `wait`, `type`, `watch`, `unwatch`, `net`, `req`, `har` and `console` work as on Chrome.
- `da device <tab> phone|tablet|both` needs remote control (`da start`) and uses a Firefox for Android user agent. There is no debugging bar: it ends with `da device <tab> off`, closing the tab or moving it to another window (`both` also with a reload). Close Responsive Design Mode on that tab first. `off` works without remote control.
- `coverage` and `trace` do not cover iframes added after they started, nor cross-site iframes. `trace` never pauses the page (on Chrome `--xhr` and `--event` do, for a few ms), and it ends when the page navigates.
- `record` works as on Chrome, and there is no yellow bar that ends it.
- `net` and `req` show the code that sent a request, as on Chrome; WebSocket frames are not captured.
- While remote control is on, Firefox shows a robot icon and a striped address bar. That is its own warning that the browser can be driven; pages cannot see it, and `navigator.webdriver` stays `false`.
- On macOS and Linux the DevTools server is a Unix socket in your DoAnything data folder (`gecko-zen.sock`). Anyone who can open it controls the browser with full privileges, so `da start` and every command check that the folder is private to you (mode 700) and the socket is yours and held by your browser (`lsof`; without it only the folder is checked), and refuse otherwise. On Windows there is no such socket: the server listens on `127.0.0.1` with the port from `--port` (default 9333 for Zen), and any local user or program can connect to it, so only start it on a PC you trust. The port owner is checked with `Get-NetTCPConnection`.
- If `da start` says the DevTools server did not open: a first run of a new Zen profile can make Zen relaunch itself without the flag. Quit it and run `da start` again.
- `da start --restart` asks you to quit the browser yourself and waits. It never quits it for you.

- Remote control reaches one profile per app: the one `da start` opened. In another profile of the same browser the commands that need it fail (`could not match tab …`); `tabs`, `eval`, `open`, `close` and the script commands work in every profile.

When several browsers or profiles are connected, pass `--browser` or `--profile`: see [Several profiles](/docs/chrome/#several-profiles).
