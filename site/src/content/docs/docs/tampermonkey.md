---
title: Tampermonkey compatibility
description: Which userscript headers and GM functions work, and what is left out on purpose.
---

Tampermonkey scripts run too. Open a script's https `.user.js` link (for example the install button on greasyfork.org) and DoAnything shows what it can do before you install it.

## Headers

`@match`, `@exclude-match`, `@include` and `@exclude` (globs or `/regex/flags`), `@run-at`, `@noframes`, `@all-frames`, `@version`, `@namespace`, `@require`, `@resource`, `@connect`, `@grant`, `@downloadURL`, `@updateURL`, and DoAnything's own `@world user|main`.

With a regex `@include`, or `@match` plus `@include`, the script runs on a match or an include, minus excludes.

## Grants

`GM_info`, `GM_log` (same as `console.log`: it prints to the tab's console, readable with `da console`), `GM_addStyle`, `GM_addElement`, `GM_setClipboard`, `GM_getResourceText`, `GM_getResourceURL`, `GM_getValue`, `GM_setValue`, `GM_deleteValue`, `GM_listValues`, `GM_addValueChangeListener`, `GM_removeValueChangeListener`, `GM_openInTab`, `GM_notification`, `GM_registerMenuCommand` (shown in the popup), `GM_unregisterMenuCommand` (takes the id `GM_registerMenuCommand` returned and removes that entry), `GM_xmlhttpRequest` and `GM_download`, plus their `GM.*` promise forms and `unsafeWindow`.

- A script with any `@grant` follows Tampermonkey: every frame unless `@noframes`. `@grant none` runs in the page.
- Values are live across tabs; `remote` is true for another tab's change.
- `GM_xmlhttpRequest` supports `abort()` and `responseType: 'document'`.

## `unsafeWindow`

It is the page's window only when the script runs in the page. A script whose grants reach the extension runs in its own world, where the DOM is shared but the page's variables are not. There `unsafeWindow` is the script's own window, and each page variable it reads logs `unsafeWindow.<name>: page variables are not visible` in `da console`. The install page and `da write` say so up front.

A task that needs both is two scripts: a `@grant none` one that touches the page's variables and a granted one for storage or requests, talking through DOM events.

## Left out on purpose

- The `@connect` permission prompt: a host is either listed or refused.
- Following redirects in `GM_xmlhttpRequest`.
- Streaming responses, and downloads longer than 4 minutes.

These cost security or a lot of code. They come back only on request.
