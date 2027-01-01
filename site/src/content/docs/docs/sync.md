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

`sync:deploy` writes the server URL and token to `~/.doanything/sync.json` (mode `0600`) and prints the URL. Rerunning it redeploys and keeps the token; `--rotate` makes a new one. Then run `da sync setup <url>` as below.

## In every browser profile

Sync runs in the extension, so each browser profile is set up on its own (a second one on the same computer too). After `install.sh`, with that profile connected:

```sh
da sync setup <url>                  # a space of this profile's own
da sync setup <url> --space <name>   # or share the scripts of a space that is there
```

Paste the token from `sync.json` on the first computer when asked. With several profiles connected, add `--profile`. `da sync` syncs once and `da sync status` shows the last result. Once configured, the extension syncs shortly after a local change and every minute while the browser runs.

## Spaces

The server keeps scripts in named spaces, and a profile syncs with one. Profiles share scripts only when you link them to the same space:

- `da sync setup <url>` makes a space for this profile, `profile-<id>`, and lists the other spaces on the server. Run again with the same URL (a new token, say) it keeps the space in use.
- `--space <name>` links the profile to that space: two profiles, or yours on two computers. From then on they have the same scripts: what one has goes to the other, and **a delete in one deletes in all**. A name that does not exist yet makes a new space.
- `da sync leave` stops syncing in this profile. Its scripts stay, and nothing changes on the server. `da sync leave`, then `setup` again, moves a profile from a shared space to its own; delete the scripts you do not want there after the leave, not before.
- `da sync status` shows the space.

What was synced before spaces existed is the space `default`, and a browser set up then keeps using it. Spaces need the current server: on an older one setup asks you to rerun `sync:deploy`. It leaves the stored scripts as they are.

Every profile with the token can read and write every space: spaces keep scripts apart, they are not a lock.

## What arrives turned off

A pulled script arrives disabled, and `da sync status` lists it with the reason, when it is:

- new in this profile;
- widened: a new `@match` or `@include`, a removed `@exclude`, a new `@grant`, `@connect`, `@require` or `@resource`, a `@world` change, running in frames, or a `@run-at` change;
- one you had turned off that the server edited.

Review it, then `da enable <id>`. Edits within the same scope keep their state. `@review` lines in pulled code are dropped, and a server version older than one already synced is refused.

## Conflicts

If a script was edited in two places before they synced, the other one's version wins at `<id>` and your edit is kept as a disabled `<id>-conflict` script. Compare them, keep one, delete the other.

## The token

It gives full read and write access to your scripts, and scripts run on every site they match. Treat it like a password and keep `sync.json` private.
