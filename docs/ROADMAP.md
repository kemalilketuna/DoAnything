# Roadmap

What comes next, in order. Decisions already taken are in [DECISIONS.md](DECISIONS.md); when an item here is done, its lasting decisions move there and the item is ticked.

## Known bugs and gaps

Found while updating the docs (2026-12-14); fix before the next release.

- [x] `install.sh` prints `open -a Firefox <xpi>` on Linux too (`install.sh:196`); that command is macOS only. Linux needs its own line (e.g. `da start firefox --install <xpi>`, as on Windows).
- [x] `install.sh` opens only Chrome's extensions page on macOS; with Brave or Edge alone nothing opens. `install.ps1` opens Brave, Chrome and Edge on Windows.
- [x] `GM_log` and `GM_unregisterMenuCommand` work (`shared/gm.ts` `GM_NAMES`) but the Tampermonkey docs page does not list them.
- [x] User docs live twice: `docs/GUIDE.md` and `site/src/content/docs/`. Pick one source (e.g. GUIDE becomes a link to the site once it is deployed), or they drift again.

## Phase 0: repo hygiene

Small, and each one unblocks something later.

- [x] `LICENSE` (MIT) (nobody can legally reuse or contribute without one; the plugin directory also requires it).
- [x] GitHub description, topics (`userscript`, `tampermonkey`, `browser-extension`, `claude-code`, `ai-agents`); homepage once the site exists.
- [x] PR CI: `.github/workflows/ci.yml` runs `pnpm test`, `pnpm typecheck`, `pnpm build` and the server checks on every push and PR.
- [x] `SECURITY.md` (how to report a vulnerability privately) and issue templates: bug, and "on site X I want Y" (a script request; feeds the examples and the market).

## Phase 1: installed by agents

Nobody installs by hand anymore; the user tells their agent "install DoAnything" and the agent does it.

- [x] The repo is a Claude Code plugin and its own marketplace (`/plugin install doanything --marketplace kemalilketuna/DoAnything`).
- [x] `install.sh` puts the skill in `~/.claude/skills` and `~/.agents/skills` (Claude Code, Codex, Cursor, OpenCode).
- [x] `INSTALL.md`: setup written for an agent, ending in a passing `da doctor`. The skill points there when `da` is missing.
- [ ] Try the one-line install end to end in Claude Code, Codex, Cursor and OpenCode; fix what each trips on.
- [ ] `da doctor` checks that the skill is installed for each agent it finds.

## Phase 2: show what it does

- [ ] A 20–30 s demo at the top of the README: the prompt, the agent probing the page, the page changing.
- [x] README down to pitch, install and uninstall. Setup details, browser differences, sync and security moved to `docs/GUIDE.md` and the site.
- [ ] A comparison with Tampermonkey / Stylus: the agent writes the script, the security model, sync on your own server.
- [ ] 5–8 examples in `examples/`, each with the prompt that made it, a before/after image and the script: hide cookie banners, a feed without recommendations, a dark mode, file sizes on GitHub, auto-click "continue".

## Phase 3: site (Astro + Starlight)

One Astro project in `site/`: the landing page, the docs and, from phase 4, the market UI. Deployed on Cloudflare like the rest.

- [x] Landing: pitch, demo, the install line.
- [x] Docs: getting started per browser, `da` reference (generated from `da help` at build time so it never drifts), security model, Tampermonkey compatibility, sync, troubleshooting by `da doctor` line.
- [ ] Examples gallery generated from `examples/`; each "Install" button is the script's raw `.user.js` URL, which the extension's install page already handles.

## Phase 4: the market

A public place to share userscripts, rated by people and usable by agents through the skill.

### Shape

- **A new Worker + D1 in `market/`, separate from `server/`.** `server/` is a private per-user sync store; the market is one public, multi-user service with a different trust model, so they share no code path or database.
- **Installing reuses what exists.** Every published version is served at an immutable URL (`/s/<slug>/<version>.user.js`) with `@downloadURL`/`@updateURL`, so the extension's install page, the "Not reviewed" mark, `da review` and the daily update check work unchanged. The extension gets no new install path.
- **Reading is anonymous; writing needs a GitHub account** (publish, vote, report). OAuth on the site, the device flow for `da market login`. One account, one vote: this is what keeps votes honest.

### Data

- `scripts`: slug, author, title, description, hosts (from `@match`/`@include`), created.
- `versions`: script, number, code, sha256, the parsed header (grants, `@connect`, `@world`, `@require`), created. Immutable.
- `votes`: account, script, +1 or −1. One row per account and script; changing it overwrites.
- `reports`: account, version, kind (`broken` or `malicious`), browser and extension version, note, created.

### Votes

- Up or down, once per account per script, changeable and removable.
- Ranking uses the Wilson lower bound of the up share, not up − down, so 3 up / 0 down does not beat 300 up / 20 down.
- A new version keeps the script's votes; whether it works is the job of the broken status below, per version.

### Broken warnings

A site redesign breaks scripts quietly. The market says so before the user finds out.

- **Signals:** explicit `broken` reports from people or agents (`da market report <slug> broken "<what>"`), and, opt-in only, counts of `__da.errors` per market script version sent by the extension (counts and the version, never URLs or page content).
- **Status per version:** `ok`, `reports of breakage` (reports from 3+ distinct accounts in 7 days, or an error-count jump), `broken` (the author confirms, or 10+ reports). A new version starts at `ok`.
- **Where it shows:** the market page and the install page; the popup and `da ls` mark an installed script whose version has a warning; `da market check` lists installed market scripts with their status and available updates.
- **The way out:** the author ships a fix, or anyone publishes a fork; the warning links to newer forks that work.

### Agents

The skill gets a market section:

1. Before writing a new script for a site, `da market search <host>`. A well-rated script without a warning is offered first; writing a new one stays the default when nothing fits.
2. `da market install <slug>` opens the same install page; the agent reads the code and records `da review <id> safe|caution|risky`, as for any script from a link.
3. When an installed market script breaks, the agent fixes the local copy (browser first, as always), offers to `da market report` it, and offers to publish the fix as a new version or a fork. Publishing and reporting are outward-facing: only with the user's yes.

`da market`: `login | search <host|text> | info <slug> | install <slug> | vote <slug> up|down|none | report <slug> broken|malicious <note> | publish <id> | check`.

### Safety

- At publish the Worker parses the header with `shared/userscript.ts` and refuses what an installed copy would refuse: `@require lib/...`, over 256 KiB, an invalid header. External `@require`/`@resource` must carry `#sha256=`.
- The listing shows reach up front: hosts, grants, `@connect`, `@world main`, external requires. Scripts with wide reach get a visible mark.
- Installs stay off and "Not reviewed" until the user's agent reviews them, as today. The market's votes never mark a script safe.
- `malicious` reports from 3+ distinct accounts hide the script until a maintainer looks; maintainers are a GitHub account allowlist and can take a script or an account down.

### Open questions

- Domain and name of the market.
- License of published scripts: require a permissive one (MIT) at publish?
- Import from Greasy Fork, or only original publishing?
- Error-count telemetry: worth its privacy cost, or explicit reports only?

## Phase 5: distribution

- [ ] Chrome Web Store listing (`userScripts` is allowed there; the native host and debugger permissions may lengthen review). Removes Developer mode and Load unpacked.
- [ ] AMO listing (signing works already).
- [ ] Announce once the demo, the site and some examples exist: Show HN, r/userscripts, r/ClaudeAI.

## Repo development

Ongoing, alongside the phases: what makes the repo easy to work on, for people and their agents.

- [x] `CONTRIBUTING.md`: setup (`pnpm install`), the checks, the e2e runs (`pnpm build && pnpm e2e`; `e2e:firefox` briefly writes the real Gecko host manifest), commit style (conventional commits scoped `extension|host|shared|gecko|server`), "browser first, repo last" for examples, and the rule that security wins over compatibility (DECISIONS.md).
- [x] `AGENTS.md` (and a `CLAUDE.md` pointing to it) for contributors' agents: the same rules in short, plus: commit only your own paths (`git add <paths>`, never `-A`), since several agent sessions may work in one checkout.
- [ ] Chrome e2e in CI: Chrome for Testing under xvfb, on pushes to main and on tags. Today `pnpm e2e` runs only by hand.
- [x] A test that every `da` command the skill mentions exists in `da help`, so the skill cannot drift from the CLI.
- [x] Release notes: `release.yml` writes the `feat`/`fix` subjects since the previous tag into the GitHub release.
- [x] ~~Dependabot~~ turned off (its single-package PRs broke the server toolchain): actions and npm packages are updated by hand, the server toolchain (`vite-plus`, its `vite` alias, `vitest`) always together.
- [ ] Once others contribute: `main` requires a green CI, changes come through PRs.
- [ ] Pin the plugin to release tags once people use it, so the skill does not run ahead of the installed `da` (today it follows `main`).

## Later

| When | Item |
|---|---|
| Soon | Coverage: plan again for Chrome and Firefox together (Firefox: JS tracer or SpiderMonkey Debugger API). Zen/Firefox `da coverage` fails with a clear error until then. |
| Soon | Windows: the Gecko DevTools server is a TCP port any local user can reach; look for a per-user transport (see DECISIONS). |
| If needed | Firefox: initiator stacks in `req` and WebSocket frames (the rest of the Firefox gaps are closed by the DevTools protocol, RDP). |
| Only on request | The skipped Tampermonkey items (`@connect` prompt, redirects, streaming/long downloads). |
| Only on request | Windows. |
