# Agent notes

For coding agents working on this repo. People: [CONTRIBUTING.md](CONTRIBUTING.md) has the same rules in full.

- Setup `pnpm install`. Before you call a change done: `pnpm typecheck && pnpm test && pnpm build` (plus `pnpm typecheck:server && pnpm test:server` for `server/`).
- Node runs `.ts` directly; no build for host, CLI, shared, gecko or scripts. Releases compile host + CLI into one `da` binary with Bun (`host/compile.ts`): find files on disk through `root` in `host/layout.ts`, not `import.meta.dirname`.
- Commits: conventional, scoped `extension|host|shared|gecko|server` (others where they fit). One change per commit, with its tests.
- **Commit only your own paths:** `git add <paths>`, never `git add -A` or `git commit -a`. Several agent sessions may work in one checkout; leave changes you did not make alone.
- Security wins over compatibility ([docs/DECISIONS.md](docs/DECISIONS.md)). Unsupported ops fail with a clear error, never a fake result. Every buffer has a limit.
- Userscripts in `examples/`: browser first, repo last. Change and test the live copy, then copy it into the repo.
- A new or renamed `da` command updates `skills/doanything/SKILL.md`; `host/skill.test.ts` fails otherwise.
- `pnpm e2e:firefox` briefly writes the real Gecko host manifest; do not run it while the user's Zen or Firefox relies on DoAnything unless asked. Never kill processes by name; stop only the pids you started.
