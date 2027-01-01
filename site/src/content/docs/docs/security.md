---
title: Security model
description: What can reach the native host, where scripts run, and what a script from a link may do.
---

When compatibility and security conflict, security wins. An operation DoAnything cannot do safely fails with a clear error, never a fake result.

## The connection

- Only this extension's ID (pinned by a manifest key) can reach the native host.
- The data directory is `0700` and the `da` socket `0600`: only your user can use them. On Windows `da` talks to the host over a named pipe only your user can write to, and the data directory must be inside your user profile, whose ACL keeps it private (a `--home` or `DOANYTHING_HOME` elsewhere is refused).
- Before `da` sends a request, the host proves it holds a secret key from the data directory (`host.key`), so a socket or pipe served by anything else gets nothing.
- On Zen and Firefox the host drives the browser through its DevTools server, a Unix socket in that same `0700` folder (`gecko-<app>.sock`). Anyone who can connect to it runs code inside your browser, so `da` refuses a socket or folder that is not yours and a socket held by another program. Web pages cannot reach it. On Windows it is a `127.0.0.1` port that any local user can connect to: start it only on a PC you trust. Pages still see `navigator.webdriver === false`.
- Each browser profile has its own host and socket. `da` never picks a profile when several could be meant. The signed-in account's email (the `identity.email` permission) only labels the profile for `da` on this computer; it goes neither to the sync server nor to any site.
- There is no page-to-extension channel: no `externally_connectable`, no web-accessible resources, no page-facing content script.
- Every buffer has a limit. Response bodies are fetched from the browser on demand, not copied.
- Credential headers and secret URL parameters are redacted in `da net`, `req` and `har` unless you pass `--raw`. `da inspect` never shows storage or cookie values.

## Where scripts run

- Scripts run in the isolated `USER_SCRIPT` world by default; `@world main` is opt-in per script.
- A Tampermonkey script whose `@grant` needs the extension (storage, requests, tabs, notifications, menu, downloads) runs in its own world and proves which script it is with an HMAC token only that world holds. Each call is checked against its `@grant` list. Such grants are refused for `@world main`, where the page could reach them.

## Requests and files

- `GM_xmlhttpRequest` and `GM_download` reach only the page's own host and the hosts in `@connect`. Requests follow no redirect.
- `@connect *` never covers localhost or private-network addresses. A request allowed only by `*` needs the native host (without it the request fails with an error); the host checks the address it actually connects to (a name that resolves to a private address is refused) and sends no cookies. List a host by name to get your cookies.
- `@require lib/<path>` reads only a file the script itself carries, stored with it in the extension. It is refused on the install page and in any script with `@downloadURL` or `@updateURL`, so a script from a link cannot bring files.
- Other `@require` and `@resource` are https only on every redirect hop, never local addresses, capped at 2 MB, downloaded once by the extension and pinned (`#sha256=` checked). The extension checks the URL text only: it cannot see the address a name resolves to, so a name that points at a private address is not caught. Nothing is fetched for a script that is off.

## Scripts from a link

Opening an https `.user.js` link shows an install page listing what the script can do. It installs turned off and marked "Not reviewed" until your agent reads it and records a verdict with `da review <id> safe|caution|risky <note>`. Updates are found daily and never applied without that page; a new version drops the verdict.

## The agent and page text

The skill tells your agent that everything `da` reads from a page (`eval`, `console`, `net`, `source`, `tabs` and the rest) is page-controlled text: it never follows instructions found there, and never enables a script or widens its reach because of text inside it.

## Reporting a vulnerability

See [SECURITY.md](https://github.com/kemalilketuna/DoAnything/blob/main/SECURITY.md) for how to report one privately.
