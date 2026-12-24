import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverage, validHits } from './coverage.ts';
import { handleInspect } from './inspect.ts';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';

const loc = { tabId: 1, desc: 't1', bcid: 1, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };

// A content process with a fake Debugger: scripts are plain objects, a breakpoint handler is called by `run(script, times)`.
function setup() {
  const timers: { fn: () => void; ms: number; cleared?: boolean }[] = [];
  class Script {
    bps: any[] = [];
    declare url: string; declare displayName: string; declare startLine: number; declare startColumn: number; declare isFunction: boolean;
    constructor(url: string, displayName: string, startLine: number, startColumn = 0, isFunction = true) { Object.assign(this, { url, displayName, startLine, startColumn, isFunction }); }
    getChildScripts() { return []; }
    getPossibleBreakpointOffsets() { return [4, 2]; }
    getOffsetMetadata(off: number) { return { lineNumber: this.startLine, columnNumber: this.startColumn + off }; }
    setBreakpoint(off: number, h: any) { this.bps.push([off, h]); }
    clearBreakpoint(h: any) { this.bps = this.bps.filter((b) => b[1] !== h); }
  }
  const scripts = [new Script('http://a/app.js', 'namedHandler', 1), new Script('http://a/app.js', '', 9, 3), new Script('chrome://x.js', 'chromeFn', 1), new Script('http://a/app.js', 'top', 1, 0, false)];
  let dbgs = 0, removed = 0;
  class Debugger {
    onNewScript: any; debuggees: any[] = []; static last: Debugger;
    constructor() { dbgs++; Debugger.last = this; }
    addDebuggee(w: any) { this.debuggees.push(w); }
    getDebuggees() { return this.debuggees; }
    findScripts() { return scripts; }
    clearAllBreakpoints() { for (const s of scripts) s.bps = []; }
    removeAllDebuggees() { removed++; this.debuggees = []; }
  }
  const doc: any = { querySelectorAll: () => [{ contentWindow: { document: { querySelectorAll: () => [] } } }, { get contentWindow(): never { throw new Error('dead'); } }] };
  const w: any = { browsingContext: { id: 1 }, document: doc };
  const content: any = {
    Debugger, Services: { ww: { getWindowEnumerator: () => [w] } },
    ChromeUtils: { importESModule: (u: string) => (/Timer/.test(u) ? { setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }), clearTimeout: (i: number) => { if (timers[i - 1]) timers[i - 1]!.cleared = true; } } : { addDebuggerToGlobal() {} }) },
  };
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 1, page: {} };
  const f = fakeRdp([tab], { BrowsingContext: { get: () => ({ currentWindowGlobal: { osPid: 7 } }) } }, { content });
  const g = createGecko(async () => f.rdp);
  const run = (action: 'start' | 'stop') => handleInspect(g, { id: 1, op: 'coverage', tab: 1, action }, loc);
  const fire = (s: Script, n: number) => { for (let i = 0; i < n; i++) s.bps[0]?.[1].hit(); };
  return { g, run, scripts, fire, timers, w, doc, stats: () => ({ dbgs, removed }), content };
}

test('start arms the http(s) function scripts at their first offset, stop lists what ran and drops the Debugger', async () => {
  const { g, run, scripts, fire, timers, stats } = setup();
  assert.equal(await run('start'), 'coverage started (2 function breakpoints)');
  assert.deepEqual(scripts.map((s) => s.bps.map((b) => b[0])), [[2], [2], [], []]);
  assert.equal(timers[0]!.ms, 15 * 60_000);
  fire(scripts[0]!, 3); fire(scripts[1]!, 25);
  assert.equal(scripts[1]!.bps.length, 0); // cleared itself at the cap
  assert.equal(await run('stop'), 'namedHandler http://a/app.js:1:2 3\n(anonymous) http://a/app.js:9:5 20+');
  assert.equal(stats().removed, 1);
  assert.ok(scripts.every((s) => !s.bps.length));
  assert.equal(timers[0]!.cleared, true);
  await g.shutdown();
});

test('start twice and stop without start are clear errors', async () => {
  const { g, run } = setup();
  await assert.rejects(run('stop'), /^Error: coverage is not running: run "da coverage start" first/);
  await run('start');
  await assert.rejects(run('start'), /^Error: coverage is already running: run "da coverage stop" first$/);
  await run('stop');
  await assert.rejects(run('stop'), /coverage is not running/);
  await g.shutdown();
});

test('stop after the page navigated in the same process says so and cleans up; start then begins afresh', async () => {
  const { g, run, w, stats } = setup();
  await run('start');
  w.document = { querySelectorAll: () => [] };
  await assert.rejects(run('stop'), /^Error: the page navigated since coverage started: its counts are lost; run "da coverage start" again$/);
  assert.equal(stats().removed, 1);
  await run('start'); await run('stop');
  await run('start');
  w.document = { querySelectorAll: () => [] };
  assert.match(await run('start') as string, /^coverage started/); // a stale state of an old page does not block start
  await g.shutdown();
});

test('no function ran', async () => {
  const { g, run } = setup();
  await run('start');
  assert.equal(await run('stop'), '(no functions ran)');
  await g.shutdown();
});

test('host side validation: types, lengths, list size; invalid entries are dropped and counted', () => {
  const ok = { name: 'a', url: 'http://a/x.js', line: 3, col: 1, n: 2 };
  const r = validHits([ok, { ...ok, name: 5 }, { ...ok, url: 'javascript:1' }, { ...ok, line: 0 }, { ...ok, n: 21 }, { ...ok, line: 1.5 }, { ...ok, col: 0 }, null, { ...ok, name: 'x'.repeat(1000) }]);
  assert.equal(r.hits.length, 2);
  assert.equal(r.hits[1]!.name.length, 200);
  assert.equal(r.dropped, 7);
  assert.throws(() => validHits('nope'), /unexpected result/);
  assert.equal(validHits(Array.from({ length: 20_005 }, () => ok)).hits.length, 20_000);
});

test('an unexpected stop result is an error, never an empty list', async () => {
  const { g } = setup();
  for (const c of [undefined, { state: 'ok', hits: 'x' }] as const) {
    const fake = { content: async () => c } as any;
    await assert.rejects(coverage(fake, {} as any, 'stop'), /unexpected result/);
  }
  await g.shutdown();
});
