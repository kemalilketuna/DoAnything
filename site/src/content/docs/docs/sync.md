---
title: Sync across computers
description: Sync your scripts through a Cloudflare Worker and D1 database you own.
---

Optional. Your scripts sync through a small server you own: a Cloudflare Worker with a D1 database. The free tier is plenty, and nothing is shared with anyone else.

## On the first computer

From a clone of the repo:

```sh
pnpm install                                    # the server tooling is not installed by install.sh
pnpm --filter @doanything/server exec cf login  # once, a free Cloudflare account works
pnpm run sync:deploy                            # deploys the Worker, creates the database, makes a token
```

`sync:deploy` writes the server URL and token to `~/.doanything/sync.json` (mode `0600`) and prints the URL. Rerunning it redeploys and keeps the token; `--rotate` makes a new one. Then run `da sync setup <url>` as below for each browser.

## In every browser

Sync runs in the extension, so each browser is set up on its own (a second browser on the same computer too). After `install.sh`, with that browser connected:

```sh
da sync setup <url>      # paste the token from sync.json on the first computer when asked
```

With several browsers connected, add `--browser`. `da sync` syncs once and `da sync status` shows the last result. Once configured, the extension syncs shortly after a local change and every minute while the browser runs.

## What arrives turned off

A pulled script arrives disabled, and `da sync status` lists it with the reason, when it is:

- new on this computer;
- widened: a new `@match` or `@include`, a removed `@exclude`, a new `@grant`, `@connect`, `@require` or `@resource`, a `@world` change, running in frames, or a `@run-at` change;
- one you had turned off that the server edited.

Review it, then `da enable <id>`. Edits within the same scope keep their state. `@review` lines in pulled code are dropped, and a server version older than one already synced is refused.

## Conflicts

If a script was edited on two computers before they synced, the other computer's version wins at `<id>` and your edit is kept as a disabled `<id>-conflict` script. Compare them, keep one, delete the other.

## The token

It gives full read and write access to your scripts, and scripts run on every site they match. Treat it like a password and keep `sync.json` private.
