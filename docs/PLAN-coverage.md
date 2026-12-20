# Coverage on Chrome and Zen/Firefox

Goal: `da coverage start|stop <tab>` answers "which functions ran between start and stop" the same way in both
browsers: every function of every http(s) script, including scripts the page loads after `start` (lazy chunks, where
the code behind a click usually lives), with exact counts up to a cap. The command and SKILL.md's advice ("start right
before the action, stop right after") stay; the output stays `name url:line count`, at most 200 lines.

## What the spikes found (2026-12-21; Chrome for Testing 159, Zen 1.27.1b)

Test page: `tiny()` called 2M times (hot loop), 1500 distinct functions called once each ("wide"), a click that loads
`/lazy.js` (one function runs at load, one 100 ms later from a timer). Baseline: hot 2 ms, wide 0–1 ms.

**Chrome** (`chrome.debugger` from an extension service worker, the real path):
- `Profiler.enable` → `'Profiler.enable' wasn't found`: no Profiler domain for extensions (confirmed again). Tracing
  exists but only samples, so it misses short handlers.
- **Today's code is broken:** `getPossibleBreakpoints({restrictToFunctionStart:true})` does not return function starts;
  it returns every breakable statement, and at most 1000 per call. So today's breakpoints sit on the first ~1000
  statements of each script: on a real bundle only its first lines are seen, one function shows up many times, and
  scripts loaded after `start` are not seen at all.
- Pausing at every hit (today) costs ~0.25 ms per pause: hot 48 ms, wide 254 ms.
- **Chosen:** acorn finds every function's body start; one breakpoint there each, with a **condition that counts and
  returns false** until the cap (the way DevTools logpoints work: V8 evaluates it in the page, no pause, no round trip);
  the cap hit pauses once and the breakpoint is removed. `Debugger.setInstrumentationBreakpoint('beforeScriptExecution')`
  pauses before every new script runs, so it is armed before its first line. Result: 1506/1506 functions with the
  right names and counts, lazy and timer functions included; 1508 breakpoints set in 89 ms; hot 19 ms, wide 31 ms.
- Hazard seen: stopping the event listener before `Debugger.disable` leaves a cap pause unresumed and freezes the page.

**Zen/Firefox** (SpiderMonkey `Debugger` from chrome code in the tab's content process, the `g.content` channel
`click`/`key` already use; module `moz-src:///devtools/platform/jsdebugger.sys.mjs`, older Firefox
`resource://gre/modules/jsdebugger.sys.mjs`; a global set there survives between evaluations):
- `onEnterFrame` counter: exact, but hot 971 ms.
- `collectCoverageInfo`: cheap, but counts are wrong (Ion inlining: 4021 instead of 2M).
- **Chosen:** a breakpoint at each function script's first offset with an **in-process handler** (no pause, no RDP)
  that counts and clears itself at the cap; `onNewScript` arms scripts the page loads later before they run.
  Result: 1506 breakpoints in 2 ms; hot 28 ms, wide 2 ms; lazy and timer functions counted.

Both browsers now work the same way: function-start breakpoints counted inside the browser, removed at 20 hits, new
scripts armed before they run.

## Steps (one subagent each, one commit or more per step, each commit one concern with its tests)

### 1. shared: one coverage result for both drivers
- `shared/coverage.ts`: `type CoverageHit = { name: string; url: string; line: number; n: number }` (line 1-based),
  `HIT_CAP = 20`, `formatCoverage(hits, { maxLines?, notes? })`: lines `name url:line n`, `(anonymous)` for an empty
  name, `20+` when n ≥ cap, sorted by url then line, `… N more` past maxLines (200), then one line per note, and
  `(no functions ran)` when there are no hits. Drop the offset/line trick and the whole-script-wrapper skip.
- `extension/lib/inspect.ts` builds `CoverageHit[]` instead (behaviour otherwise unchanged in this step).
- Tests: `shared/coverage.test.ts` rewritten for the new shape.

### 2. extension: function starts with acorn
- `acorn` becomes a dependency of `@doanything/extension` (already in the lockfile as 8.19.2, through other packages).
- `extension/lib/functions.ts`: `functionStarts(source, max)` → `{ starts: { line, column, name }[], truncated, error? }`:
  0-based line and UTF-16 column of the body start (just inside `{`, or the expression of a concise arrow); name from
  the function's id, else its binding (variable, property/method/class member key, assignment target's last part),
  else `''`. Parse as a script (`ecmaVersion: 'latest'`, hashbang allowed), then as a module, else return the error.
  Walk iteratively (minified code nests deep). Stop at `max`.
- Tests (`extension/lib/functions.test.ts`): declarations, expressions, arrows (block and concise), object and class
  methods, getters/setters, nested functions, module syntax, CRLF and non-ASCII lines, a parse error, `max`.

### 3. extension: coverage with counting breakpoints
- Rewrite `coverage()` in `extension/lib/inspect.ts` as chosen above. Arm the scripts already parsed at `start`, and each
  new one at its `instrumentation` pause, then resume. Only http(s) script URLs. Limits: skip scripts over 5 MB of
  source, at most 20 000 breakpoints in total, `setBreakpoint` sent in batches; what was skipped becomes a note in the
  output ("not covered: …"), never silently dropped.
- Counters live in the page's main world under one random global name per run (each frame has its own global, so
  `stop` reads every main-world context of the tab; counts from page-made values are validated: our keys only,
  non-negative integers). Names come from acorn, not from the page.
- `stop`: read the counters while the listener still resumes pauses, then `Debugger.disable`, then remove the listener
  and the counter globals. The existing rule stays: `inspect`/`sources`/`listeners` refuse while coverage holds the
  Debugger.
- e2e (`scripts/e2e.ts` check 18, extended): the click loads a script; `stop` lists `namedHandler`, the lazy
  script's load-time function and its timer function; a function near the end of a script with more than 2000
  statements is listed; a hot function shows `20+`; a same-origin iframe's function is listed.

### 4. gecko: coverage on Zen/Firefox
- `gecko/coverage.ts` (wired in `gecko/driver.ts`/`gecko/inspect.ts`, the "not available" error removed): `start` runs
  chrome code in the tab's content process (`g.content`) that creates one `Debugger` for the tab (state kept in that
  process's global, keyed by the browsing context id), adds the top window and its same-process frames, arms every
  function script of http(s) URLs (`isFunction`, first offset from `getPossibleBreakpointOffsets`), and `onNewScript`
  for later scripts. Same limits as Chrome (cap 20, 20 000 breakpoints) and a chrome-side timer that removes the
  Debugger after 15 min (`WATCH_MS`) if `stop` never comes. Only constants and `finite` numbers go into the chrome
  code text.
- `stop` returns the hits and removes the Debugger. If the page navigated (the window is no longer a debuggee, or the
  state is not in the tab's current process) it says so clearly instead of printing an empty list.
- Host side validates the returned hits (types, string lengths, list length) and formats with `formatCoverage`.
- Tests: unit tests in `gecko/` (fake RDP) for routing, validation and the navigated/not-running errors;
  `scripts/e2e-firefox.ts` check 8 becomes "coverage start → click → stop lists namedHandler" (written, **not run**,
  see the shared rules). Real check instead: a scratchpad harness that starts one test Zen (temp profile, own socket,
  no native manifest, like the spike `ffspike.ts`) and runs the new start/stop code against the spike page.

### 5. docs
- `docs/DECISIONS.md`: line 30 no longer lists `coverage`; one bullet per browser on how coverage is measured
  (Chrome: acorn + counting conditional breakpoints, the page can see a random global while coverage runs; Gecko:
  in-process Debugger breakpoints in the content process).
- `skills/doanything/SKILL.md` (the Zen/Firefox "not available" note, and the slowdown note at step 4),
  `docs/ROADMAP.md` (drop the coverage item), site `zen-firefox.md`, `troubleshooting.md`.
- Delete this plan file (finished plans are dropped, as in a26208b).

## Shared rules (every step)

- Read `AGENTS.md` first. Before a commit: `pnpm typecheck && pnpm test && pnpm build`.
- Commits: conventional, scoped (`shared`, `extension`, `gecko`, `docs`), one concern each, tests in the same commit.
  `git add <your paths>` only, never `-A`/`-a`; never amend, never push. Other sessions may work in this checkout:
  leave changes you did not make alone.
- **Never kill processes by name** (`pkill`, `killall`, pgrep-based). Kill only pids you started, after checking their
  command line. Test browsers: one at a time, temp profile, free port (never 9333–9346), killed in a `finally`.
- **Do not run `pnpm e2e:firefox`**: the user's Zen is running and uses DoAnything; that script swaps the real native
  manifest. Never touch the user's Chrome or Zen, `~/.doanything`, or the real native-messaging manifests.
  `pnpm e2e` (Chrome for Testing, temp home and profile) is fine.
- Security wins: chrome-privileged code is built from text, so only constants and `finite()` numbers go into it;
  page-made values are validated; every buffer and list has a limit; what cannot be done fails with a clear error,
  never a fake or silently partial result.
- Code style: follow the surrounding code; one-line comments that say why; `shortcut: <limit>, <when to upgrade>` for a
  known limit. No options, abstractions or features beyond the step.
- Scratch files: `/private/tmp/claude-501/s/957510630741/scratchpad/` (the spikes are there: `page.ts`, `ffspike.ts`,
  `crspike.ts`, `ext/sw.js`).
