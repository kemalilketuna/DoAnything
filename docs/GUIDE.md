# DoAnything docs

The user docs live on the site; the pages are written in this repo. Each line: the deployed page, then its source.

- [Getting started](https://doanything-site.kemalilketuna.workers.dev/docs/): install, usage, update, uninstall ([source](../site/src/content/docs/docs/index.md))
- [Chrome, Brave and Edge](https://doanything-site.kemalilketuna.workers.dev/docs/chrome/): load the extension ([source](../site/src/content/docs/docs/chrome.md))
- [Zen and Firefox](https://doanything-site.kemalilketuna.workers.dev/docs/zen-firefox/): signed XPI, remote control, differences ([source](../site/src/content/docs/docs/zen-firefox.md))
- [da reference](https://doanything-site.kemalilketuna.workers.dev/docs/reference/): every command, generated from `da help` ([generator](../site/gen-reference.ts))
- [Tampermonkey compatibility](https://doanything-site.kemalilketuna.workers.dev/docs/tampermonkey/): headers and `GM_*` ([source](../site/src/content/docs/docs/tampermonkey.md))
- [Sync across computers](https://doanything-site.kemalilketuna.workers.dev/docs/sync/): your own Worker and D1 ([source](../site/src/content/docs/docs/sync.md))
- [Security model](https://doanything-site.kemalilketuna.workers.dev/docs/security/) ([source](../site/src/content/docs/docs/security.md))
- [Troubleshooting](https://doanything-site.kemalilketuna.workers.dev/docs/troubleshooting/): `da doctor` lines and fixes ([source](../site/src/content/docs/docs/troubleshooting.md))
- Releasing (maintainers): [CONTRIBUTING.md](../CONTRIBUTING.md#releasing)
