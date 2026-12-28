---
title: Chrome, Brave and Edge
description: Load the DoAnything extension in Chrome, Brave or Edge and allow user scripts.
---

The installer registers the native host for every Chromium browser it finds. On macOS it opens the extensions page (Brave first, then Chrome, then Edge when several are installed) and shows the extension folder; on Windows `install.ps1` opens the extensions page and Explorer (Brave first, then Chrome, then Edge when several are installed); on Linux it opens the folder. Then, once per browser:

1. Open `chrome://extensions` (`brave://extensions`, `edge://extensions`) and turn on **Developer mode** (top right; in Edge, the left sidebar).
2. Click **Load unpacked** and pick the folder the installer prints: `~/.doanything/app/extension/.output/chrome-mv3` (Windows: `%USERPROFILE%\.doanything\app\extension\.output\chrome-mv3`; in a clone: `extension/.output/chrome-mv3`, on Windows `extension\.output\chrome-mv3`).
3. Open the extension's **Details** and turn on **Allow User Scripts**.

Run `da doctor`: every line for your browser should be `✓`, and `da tabs` lists your open tabs.

## Several browsers

Brave and Edge each get their own host, so all three can be connected at once. Pass `--browser chrome|brave|edge` (or set `DA_BROWSER`) to pick one.

Where Brave looks for the host: on Windows the `HKCU\Software\Chromium\NativeMessagingHosts` key (Brave does not read a Brave-named key; a Chromium build installed next to it reads the same one), on Linux `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts`, on macOS Chrome's folder (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts`), where Brave and Chrome share one launcher that tells them apart by the browser that started it.

## The debugging bar

`watch`, `inspect`, `listeners`, `coverage`, `trace`, `record` and the actions (`click`, `type`, `key`, `nav`, `wait`) use the browser's debugger API, so it shows a "DoAnything started debugging this browser" bar while attached. `da unwatch <tab>` detaches; sessions also detach after 2 minutes idle, or 15 minutes while watching, covering or tracing.

To hide the bar, start Chrome from "Google Chrome (DoAnything)" in the Applications folder of your home (macOS), the app menu (Linux) or the Start Menu (Windows), or run `da start chrome`. On macOS you can drag it to the Dock. Things to know:

- Chrome reads this only when it starts. If it is already running, quit it first; `da start chrome --restart` waits for you to quit it. A Chrome opened any other way shows the bar again.
- It hides the bar for every extension that may use the debugger, not only DoAnything, and with it the **Cancel** button: use `da unwatch <tab>` and `da device <tab> off`.
- For Brave and Edge, start the browser with `--silent-debugger-extension-api` yourself.

## A hidden Chrome

`da start chrome --hidden` (macOS) starts a second Chrome that never shows a window, for `da` to work in while yours stays as it is. It is an ordinary Chrome, not a headless one: sites see the same browser as yours. Drive it with `--browser chrome-hidden` (or `DA_BROWSER=chrome-hidden`); commands without it never go there.

- It has its own profile in `~/.doanything/chrome-hidden`, so your logins are not in it. The first start opens it visibly and prints the steps: load the extension, allow user scripts, log in to your sites. Quit it, and from the next start on it is hidden.
- Click its Dock icon to see the window, for a login or a captcha. Quit it from the Dock.
- A site that opens a popup window of its own (some logins do) brings the hidden Chrome on screen.
- If you turn on Chrome sync there, it goes both ways: what `da` visits lands in your account's history, and what is deleted there is deleted everywhere.
- Every tab has the debugger attached, without the bar: macOS does not draw a hidden window, and this keeps its pages visible and running.

## Phone and tablet view

`da device <tab> phone` or `tablet` shows the tab 390 px or 768 px wide in portrait (the height is capped to the tab's), with touch (`pointer: coarse`, `hover: none`) and an Android Chrome user agent. It stays, with the debugging bar, until `da device <tab> off`, **Cancel** on the bar, or closing the tab. Reload the page for sites that pick their version on load.

`da device <tab> both` puts the two widths side by side in two frames of the current page. Both frames tell the site they are a phone (user agent and touch), so a site that picks its version by user agent shows the phone one in the tablet frame too; use `tablet` for that. A reload ends it. A site that refuses to be framed gets an error; use `phone` or `tablet` there. On a narrow window the two scroll sideways.

## Other Chrome profiles

`install.sh --user-data-dir <dir>` (or `install.ps1 --user-data-dir <dir>`) also registers the host for a Chrome profile directory other than the default.

## Updating

After rerunning the installer, reload the extension in the browser's extensions page. `da doctor` reports an extension version that differs from the installed release.
