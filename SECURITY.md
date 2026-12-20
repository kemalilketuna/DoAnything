# Security

DoAnything runs code in your browser, and agents drive it through a native host, so security bugs matter here. The model is described under [Security model](https://doanything-site.kemalilketuna.workers.dev/docs/security/) page.

## Reporting

Please do not open a public issue for a vulnerability. Report it privately through GitHub: the repository's **Security** tab, then **Report a vulnerability**. Include what an attacker controls (a web page, a userscript from a link, a synced script, ...), what they get, and steps to reproduce.

You will get an answer within a week. Fixes go out as a new release; the advisory is published once users can update.

## In scope

The extension, the native host and `da` CLI, `install.sh`, the sync server in `server/`, and the market (once it exists). Scripts users write or install themselves are not, unless DoAnything lets one reach further than its header says.
