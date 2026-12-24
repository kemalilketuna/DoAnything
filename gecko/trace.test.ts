import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';
import { startRecording, stopRecording } from './recording.ts';
import { trace } from './trace.ts';

const URL = 'http://a/app.js';
const loc = { tabId: 1, desc: 't1', bcid: 1, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };

// A content process with a fake Debugger. A frame's eval runs in a real JS context (`page`), as the page's compartment would.
function setup() {
  const page = vm.createContext({ id: 42, token: 'S3CR3T' });
  const observers = new Set<any>(), listeners = new Set<any>();
  let dbg: any, connected = 0;
  class Debugger {
    static Object = class {};
    onNewScript: any; onEnterFrame: any; removed = 0; newest: any = null;
    constructor() { dbg = this; }
    addDebuggee() {}
    findScripts() { return scripts; }
    getNewestFrame() { return this.newest; }
    clearAllBreakpoints() { for (const s of scripts) s.bps = []; }
    removeAllDebuggees() { this.removed++; }
  }
  const script = (line: number, cols: number[]) => ({ url: URL, source: {}, bps: [] as any[], getChildScripts: () => [], getPossibleBreakpoints: (q: any) => cols.map((c, i) => ({ lineNumber: line, columnNumber: c, offset: i })).filter((p) => p.lineNumber >= q.minLine && p.lineNumber <= q.maxLine), getOffsetMetadata: (i: number) => ({ lineNumber: line, columnNumber: cols[i] }), setBreakpoint(offset: number, h: any) { this.bps.push([offset, h]); } });
  const scripts = [script(1, [5, 26, 40])];
  const frame = (names: Record<string, unknown> = {}) => ({
    script: scripts[0], offset: 1, callee: { displayName: 'sign' }, older: null,
    olderSavedFrame: { source: URL, line: 1, column: 9, functionDisplayName: 'go', asyncCause: 'setTimeout handler', parent: { source: 'resource://x.js', line: 1, column: 1 } },
    environment: { type: 'declarative', names: () => Object.keys(names), getVariable: (n: string) => names[n], calleeScript: {}, parent: { type: 'declarative', names: () => ['closure'], getVariable: () => 1 } },
    eval: (code: string) => { try { return { return: vm.runInContext(code, page) }; } catch (e) { return { throw: e }; } },
    evalWithBindings: (code: string, b: object) => ({ return: vm.runInNewContext(code, b) }),
  });
  class DebuggerNotificationObserver { addListener(l: any) { listeners.add(l); } removeListener(l: any) { listeners.delete(l); } connect() { connected++; } disconnect() { connected--; } }
  const w: any = { browsingContext: { id: 1 }, document: { querySelectorAll: () => [] } };
  const Services = { ww: { getWindowEnumerator: () => [w] }, obs: { addObserver: (o: any) => observers.add(o), removeObserver: (o: any) => observers.delete(o) } };
  const content: any = {
    Debugger, Services, Cu: { getGlobalForObject: () => ({ DebuggerNotificationObserver }) }, Ci: { nsIContentPolicy: { TYPE_XMLHTTPREQUEST: 11, TYPE_FETCH: 20 } },
    ChromeUtils: { importESModule: (u: string) => (/Timer/.test(u) ? { setTimeout: () => 1, clearTimeout: () => {} } : { addDebuggerToGlobal() {} }) },
  };
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 1, page: {} };
  const f = fakeRdp([tab], { BrowsingContext: { get: () => ({ currentWindowGlobal: { osPid: 7 } }) } }, { content });
  // the DevTools server's side of `da sources`: one script, announced when watched
  const { request, on } = f.rdp, resources = new Set<(p: any) => void>();
  f.rdp.on = (type, fn) => (type === 'resources-available-array' && resources.add(fn), on(type, fn));
  f.rdp.request = async (to, type, p, ms) => {
    if (type === 'getWatcher') return { from: to, actor: 'w1' };
    if (type === 'watchTargets') return { from: to };
    if (type !== 'watchResources') return request(to, type, p, ms);
    for (const fn of resources) fn({ from: 'target1', array: [['source', [{ actor: 'server1.conn1.watcher1.process9//source1', url: URL, introductionType: 'scriptElement' }]]] });
    return { from: to };
  };
  const g = createGecko(async () => f.rdp);
  const run = (on: any) => g.withTab(loc, (s) => ((s.watching = true), s.targets.set('target1', undefined), trace(g, s, { id: 1, op: 'trace', tab: 1, action: 'start', on })));
  const stop = (raw?: boolean) => g.withTab(loc, (s) => trace(g, s, { id: 1, op: 'trace', tab: 1, action: 'stop', raw }));
  return { g, run, stop, w, frame, scripts, observers, listeners, dbg: () => dbg, connected: () => connected };
}

test('--at: the first place at or after the given one, in every copy of the script; values are read in the frame', async () => {
  const x = setup();
  await assert.rejects(x.run({ at: 'app.js:9:1', exprs: ['id'] }), /^Error: no code at line 9, column 1 of the script/);
  await assert.rejects(x.run({ at: 'other.js:1:1', exprs: ['id'] }), /no script matches "other\.js"/);
  assert.equal(await x.run({ at: 'app.js:1:20', exprs: ['id', 'token', 'nope', "'$&'"] }), `trace started at ${URL}:1:26`);
  const [offset, bp] = x.scripts[0]!.bps[0]!;
  assert.equal(offset, 1);
  const copy = { ...x.scripts[0]!, source: {}, bps: [] as any[] }; // the same file in a frame opened later
  x.dbg().onNewScript(copy);
  assert.equal(copy.bps.length, 1);
  for (let i = 0; i < 120; i++) assert.equal(bp.hit(x.frame()), undefined);
  const out = await x.stop();
  assert.match(out, /^#1 .*\n {2}id = 42\n {2}token = <redacted 8 chars>\n {2}nope = \(threw ReferenceError: nope is not defined\)\n {2}'\$&' = "\$&"\n {2}at sign /);
  assert.match(out, /\(stopped recording at 100 records\)$/);
  await x.g.shutdown();
});

test('--xhr: the sender\'s own variables and chain; other requests and pages are left alone', async () => {
  const x = setup();
  assert.equal(await x.run({ xhr: '/api/' }), 'trace started');
  const send = (spec: string, type: number, frame: any) => { x.dbg().newest = frame; for (const o of x.observers) o.observe({ QueryInterface: () => ({ URI: { spec }, loadInfo: { externalContentPolicyType: type } }) }); };
  send('http://a/api/x?token=abc', 20, x.frame({ n: 7, token: 'S3CR3T', arguments: 1, later: undefined, gone: { optimizedOut: true } }));
  send('http://a/api/img', 3, x.frame()); // an image
  send('http://a/other', 20, x.frame());
  send('http://a/api/y', 20, null); // no page code on the stack
  assert.match(await x.stop(), new RegExp(`^#1 .* http://a/api/x\\?token=<redacted 3 chars>\\n  n = 7\\n  token = <redacted 8 chars>\\n  at sign ${URL}:1:26\\n  -- setTimeout handler --\\n  at go ${URL}:1:9$`));
  assert.equal(x.observers.size, 0);
  assert.equal(x.dbg().removed, 1);
  await x.g.shutdown();
});

test('--event: the first frame of the listener, once per listener', async () => {
  const x = setup();
  await x.run({ event: 'click' });
  assert.equal(x.connected(), 1);
  const notify = (phase: string, type = 'click') => { for (const l of x.listeners) l({ type: 'domEvent', phase, event: { type } }); };
  notify('pre', 'keydown');
  assert.equal(x.dbg().onEnterFrame, undefined);
  notify('pre');
  x.dbg().onEnterFrame(x.frame({ e: 1 }));
  assert.equal(x.dbg().onEnterFrame, undefined); // functions the listener calls are not records
  notify('post');
  assert.match(await x.stop(), /^#1 .* click\n {2}e = 1\n {2}at sign /);
  assert.deepEqual([x.listeners.size, x.connected()], [0, 0]);
  await x.g.shutdown();
});

test('the same start twice, a stop without start, and a navigated page are clear errors', async () => {
  const x = setup();
  await assert.rejects(x.stop(), /^Error: trace is not running: run "da trace start" first/);
  await x.run({ event: 'click' });
  await assert.rejects(x.run({ event: 'click' }), /^Error: trace is already running: run "da trace stop" first$/);
  await assert.rejects(x.g.withTab(loc, (s) => startRecording(x.g, s, 'coverage', 'return 1')), /trace is already running/);
  await assert.rejects(x.g.withTab(loc, (s) => stopRecording(x.g, s, 'coverage', '1')), /coverage is not running/);
  x.w.document = { querySelectorAll: () => [] };
  await assert.rejects(x.stop(), /^Error: the page navigated since trace started: its records are lost; run "da trace start" again$/);
  assert.equal(x.listeners.size, 0);
  await x.g.shutdown();
});
