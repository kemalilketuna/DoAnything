---
title: Zen and Firefox
description: Install the signed extension in Zen or Firefox and start it with remote control for the devtools commands.
---

Userscripts work the same as in Chrome. The devtools commands (`watch`, `net`, `shot`, `inspect`, the actions) go through WebDriver BiDi, so the browser has to be started with remote control by `da start`.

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

- `listeners`, `ax` and `coverage` fail with a clear error: Firefox has no API for them.
- `sources` and `source` are partial: script elements and loaded script files, no eval or worker scripts.
- `net` has no initiator column, and WebSocket frames are not captured.
- While remote control is on, Firefox shows a robot icon and `navigator.webdriver` is `true` in pages; some sites treat that as a bot.
- One automation client at a time: close other WebDriver or Marionette tools first.
- `da start` and every command check that the process on the remote-control port is your browser, belongs to you and listens on loopback only (`lsof` on macOS and Linux, `Get-NetTCPConnection` on Windows). If not, they refuse ("port N is held by …"); without `lsof` they stop with a message.
- `da start --restart` asks you to quit the browser yourself and waits. It never quits it for you.

When several browsers are connected, pass `--browser chrome|brave|edge|zen|firefox` (or set `DA_BROWSER`).
