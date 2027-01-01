# Contributing

Thanks for helping. Security reports go through [SECURITY.md](SECURITY.md), not issues.

## Setup

Node 22.18+ and pnpm (the version in `package.json` under `packageManager`). Then:

```sh
pnpm install
```

Node runs the `.ts` files of the host, CLI and scripts directly; only the extension has a build (`pnpm build`, WXT). Releases ship the CLI and host as one binary compiled with Bun (`node host/compile.ts darwin-arm64`); `pnpm test` compiles and runs it when `bun` is on your PATH, and skips that test otherwise.

## Checks

CI runs these on every push to `main` and every pull request; run them before you push:

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm typecheck:server && pnpm test:server   # when you touch server/
```

End-to-end runs are by hand for now:

- `pnpm build && pnpm e2e`: a real Chrome for Testing, headless, with temp homes.
- `pnpm build && pnpm e2e:firefox`: a real Zen, headless, with a temporary profile. Zen ignores `$HOME` for native messaging, so the test points its own Zen at a manifest in the temp folder; yours is not touched.
- `pnpm e2e:sync`: a two-home sync round trip against your own deployed server (`pnpm sync:deploy`).

## Commits

[Conventional commits](https://www.conventionalcommits.org), scoped by package: `feat(extension): ...`, `fix(host): ...`, also `shared`, `gecko`, `server`; other scopes where they fit (`install`, `gm`, `release`). Release notes list the `feat` and `fix` subjects, so write them for users. One change per commit, with its tests.

## Rules

- **Security wins over compatibility.** A Tampermonkey compat feature comes in only if it costs no security and little code. See [docs/DECISIONS.md](docs/DECISIONS.md) before changing how scripts, the host or the extension reach each other.
- **Browser first, repo last** for userscripts that live in the repo (`examples/`): change the running copy (`da cat <id>`, edit, `da write <id> <file>`; lib files sit next to it as `lib/<path>`), test it in a real tab, then copy it into the repo.
- **Ops a browser cannot do fail with a clear error**, never a fake result.
- **Every buffer has a limit**; nothing reads unbounded data from a page or the network.
- **The skill and the CLI move together:** a new or renamed `da` command updates `skills/doanything/SKILL.md` (a test checks that every command it mentions exists).

Plans and what comes next: [docs/ROADMAP.md](docs/ROADMAP.md).

## Releasing

Maintainers: bump `extension/package.json`, then push the tag `v<version>`; `.github/workflows/release.yml` tests, builds, signs the Firefox XPI, compiles the `da` binaries and publishes the release (repo secrets `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` from addons.mozilla.org). `pnpm firefox:sign` signs locally.
