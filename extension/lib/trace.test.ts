import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import type { CdpSession } from './cdp.ts';
import { parseStack, trace } from './trace.ts';

const URL = 'http://a/app.js';
// A page for the debugger: one script; `evaluate` runs in a real JS context, as a breakpoint condition would.
function setup(on: Record<string, (p: any) => unknown> = {}) {
  const page = vm.createContext({ id: 42 });
  const calls: [string, any][] = [];
  const listeners = new Set<(m: string, p: any) => void>();
  const s = {
    tabId: 1, watching: false, listeners,
    listen(fn: any) { listeners.add(fn); return () => void listeners.delete(fn); },
    async send(method: string, p: any = {}) {
      calls.push([method, p]);
      if (on[method]) return on[method]!(p);
      if (method === 'Debugger.enable') for (const fn of [...listeners]) fn('Debugger.scriptParsed', { scriptId: '3', url: URL, startLine: 0, startColumn: 0, endLine: 0, length: 9, executionContextId: 1, executionContextAuxData: { isDefault: true } });
      if (method === 'Debugger.setBreakpointByUrl') return { locations: [{ lineNumber: 0, columnNumber: 27 }] };
      if (method === 'Runtime.evaluate') return { result: { value: vm.runInContext(p.expression, page) } };
      return {};
    },
  } as unknown as CdpSession;
  const emit = async (m: string, p: any) => { for (const fn of [...listeners]) fn(m, p); await new Promise((r) => setTimeout(r, 5)); };
  return { s, page, calls, emit, listeners, sent: (m: string) => calls.filter((c) => c[0] === m) };
}
const start = (s: CdpSession, on: any) => trace(s, { id: 1, op: 'trace', tab: 1, action: 'start', on });
const stop = (s: CdpSession, raw?: boolean) => trace(s, { id: 1, op: 'trace', tab: 1, action: 'stop', raw });

test('--at: the condition stores the values and never pauses; stop reads them and leaves nothing in the page', async () => {
  const { s, page, calls, sent, listeners } = setup();
  assert.equal(await start(s, { at: 'app.js:1:20', exprs: ['id', 'nope'] }), `trace started at ${URL}:1:28`);
  const bp = sent('Debugger.setBreakpointByUrl')[0]![1];
  assert.deepEqual([bp.url, bp.lineNumber, bp.columnNumber], [URL, 0, 19]);
  for (let i = 0; i < 120; i++) assert.equal(vm.runInContext(bp.condition, page), false);
  const out = await stop(s);
  assert.match(out, /^#1 .*\n {2}id = 42\n {2}nope = \(threw ReferenceError: nope is not defined\)\n/);
  assert.match(out, /#100 [^#]*\(stopped recording at 100 records\)$/);
  assert.equal(vm.runInContext(`Object.keys(globalThis).some((k) => k.startsWith('__da'))`, page), false);
  assert.equal(calls.at(-1)![0], 'Debugger.disable');
  assert.equal(listeners.size, 0);
  assert.equal(s.rec, undefined);
});

test('no code at the place: an error, and the Debugger is off again', async () => {
  const { s, calls, listeners } = setup({ 'Debugger.setBreakpointByUrl': () => ({ locations: [] }) });
  await assert.rejects(start(s, { at: 'app.js:9:1', exprs: ['1'] }), /^Error: no code at app\.js:9:1/);
  await assert.rejects(start(s, { at: 'other.js:1:1', exprs: ['1'] }), /no script matches "other\.js"/);
  assert.equal(calls.at(-1)![0], 'Debugger.disable');
  assert.equal(listeners.size, 0);
  await assert.rejects(stop(s), /^Error: trace is not running: run "da trace start" first$/);
});

const paused = { reason: 'XHR', data: { url: 'http://a/api/x' }, callFrames: [{ callFrameId: 'c', functionName: 'send', location: { scriptId: '3', lineNumber: 0, columnNumber: 4 }, scopeChain: [{ type: 'local', object: { objectId: 'l' } }, { type: 'closure', object: { objectId: 'no' } }] }], asyncStackTrace: { description: 'setTimeout', callFrames: [{ functionName: 'go', url: URL, lineNumber: 0, columnNumber: 8 }] } };

test('--xhr: reads the locals while paused, always resumes, and takes its breakpoint off', async () => {
  const { s, emit, sent } = setup({
    'Runtime.getProperties': (p) => (assert.equal(p.objectId, 'l'), { result: [{ name: 'id' }, { name: 'not a name' }] }),
    'Debugger.evaluateOnCallFrame': (p) => (assert.equal(p.callFrameId, 'c'), assert.doesNotMatch(p.expression, /not a name/), { result: { value: [['id', '42']] } }),
  });
  await start(s, { xhr: '/api/' });
  assert.deepEqual(sent('DOMDebugger.setXHRBreakpoint')[0]![1], { url: '/api/' });
  await emit('Debugger.paused', paused);
  await emit('Debugger.paused', { reason: 'other', callFrames: [] }); // a `debugger;` of the page
  assert.equal(sent('Debugger.resume').length, 2);
  assert.match(await stop(s), new RegExp(`^#1 .* http://a/api/x\\n  id = 42\\n  at send ${URL}:1:5\\n  -- setTimeout --\\n  at go ${URL}:1:9$`));
  assert.ok(sent('DOMDebugger.removeXHRBreakpoint').length);
});

test('--event: a failing read still resumes the page', async () => {
  const { s, emit, sent } = setup({ 'Runtime.getProperties': () => { throw new Error('boom'); } });
  await start(s, { event: 'click' });
  assert.deepEqual(sent('DOMDebugger.setEventListenerBreakpoint')[0]![1], { eventName: 'click' });
  await emit('Debugger.paused', { ...paused, reason: 'EventListener', data: { eventName: 'listener:click' } });
  assert.equal(sent('Debugger.resume').length, 1);
  assert.match(await stop(s), /^\(no records/);
});

test('one recording per tab', async () => {
  const { s } = setup();
  await start(s, { event: 'click' });
  await assert.rejects(start(s, { event: 'click' }), /^Error: trace is already running: run "da trace stop" first$/);
  await stop(s);
});

test('V8 stacks: the condition itself is dropped, names are the functions\' own', () => {
  const st = parseStack('Error\n    at eval (eval at sign (http://a/a.js:1:1), <anonymous>:1:80)\n    at sign (http://a/a.js:1:28)\n    at HTMLButtonElement.go [as onclick] (http://a:80/a.js:2:86)\n    at async Promise.all (index 0)\n    at new Foo (http://a/a.js:3:1)\n    at http://a/a.js:4:5');
  assert.deepEqual(st.callFrames.map((f) => [f.functionName, f.url, f.lineNumber, f.columnNumber]), [['sign', 'http://a/a.js', 0, 27], ['go', 'http://a:80/a.js', 1, 85], ['Foo', 'http://a/a.js', 2, 0], ['', 'http://a/a.js', 3, 4]]);
  assert.deepEqual(parseStack(undefined).callFrames, []);
});
