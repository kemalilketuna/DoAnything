import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Rdp, RdpPacket } from './rdp.ts';
import { createGecko } from './session.ts';
import { handleCapture } from './capture.ts';
import { handleWatch } from './watch.ts';
import type { CaptureEvent } from '../shared/capture.ts';

// A DevTools server that speaks the watcher/netEvent packets recorded in rdp-notes.md (b).
function fake(opts: { big?: number } = {}) {
  const calls: [string, string, any][] = [];
  const subs: { type: string; fn: (p: RdpPacket) => void }[] = [];
  const emit = (p: RdpPacket) => subs.filter((s) => s.type === p.type).forEach((s) => s.fn(p));
  const big = opts.big ?? 0;
  const rdp: Rdp = {
    hello: {},
    async request(to, type, params: any = {}) {
      calls.push([to, type, params]);
      switch (type) {
        case 'getWatcher': return { from: to, actor: 'w1' };
        case 'watchTargets': setImmediate(() => emit({ from: 'w1', type: 'target-available-form', target: { actor: 'x.process9//windowGlobalTarget2', consoleActor: 'c' } })); return { from: to };
        case 'watchResources':
          setImmediate(() => {
            emit({ from: 'w1', type: 'resources-available-array', array: [
              ['network-event', [{ actor: 'ne1', resourceId: 1, method: 'POST', url: 'http://h/echo', cause: { type: 'fetch' }, timeStamp: 1000, startedDateTime: '2026-12-19T21:41:48.479Z' }]],
            ] });
            emit({ from: 'x.process9//windowGlobalTarget2', type: 'resources-available-array', array: [['console-message', [{ arguments: ['hi'], level: 'log', filename: 'http://h/', lineNumber: 3 }]]] });
            emit({ from: 'x.process9//windowGlobalTarget2', type: 'resources-available-array', array: [['error-message', [{ pageError: { errorMessage: 'Error: x', error: true, hasException: true } }]]] });
            emit({ from: 'w1', type: 'resources-updated-array', array: [['network-event', [{ resourceId: 1, resourceUpdates: { status: '200', mimeType: 'application/json', requestPostDataAvailable: true, totalTime: 3, responseEndAvailable: true } }]]] });
          });
          return { from: to };
        case 'reloadDescriptor': return { from: to };
        case 'getRequestHeaders': return { from: to, headers: [{ name: 'content-type', value: 'application/json' }, { name: 'authorization', value: 'Bearer abc' }] };
        case 'getResponseHeaders': return { from: to, headers: [{ name: 'x-lab', value: 'hello' }] };
        case 'getRequestPostData': return { from: to, postData: { size: 7, text: '{"a":1}' } };
        case 'getResponseContent': return { from: to, content: { mimeType: 'application/json', text: big ? { type: 'longString', actor: 'ls1', length: big, initial: 'x' } : '{"ok":true}' } };
        case 'substring': return { from: to, substring: 'x'.repeat(params.end - params.start) };
      }
      throw new Error(`fake: ${type}`);
    },
    oneway(to, type, params) { calls.push([to, type, params]); },
    on(type, fn) { const s = { type, fn }; subs.push(s); return () => void subs.splice(subs.indexOf(s), 1); },
    close() {},
  };
  return { rdp, calls, emit, types: () => calls.map((c) => c[1]), subs };
}
const loc = { tabId: 7, desc: 'tab1', bcid: 1, url: 'http://h/', active: true, windowId: 1, nonce: 'n' } as any;
const run = (g: ReturnType<typeof createGecko>, op: string, extra = {}) => handleWatch(g, { id: 1, op, tab: 7, ...extra } as any, loc);
// Wait for the condition, not a fixed time: the fake's events arrive on setImmediate, which a loaded machine can delay.
async function until(cond: () => unknown) {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'timed out waiting for the condition');
}
const logged = (g: ReturnType<typeof createGecko>) => until(() => g.tabs.get(7)?.net.entries().some((e) => e.status !== undefined));

test('watch: watcher of the tab, targets then resources, the thread is never attached; reload via the descriptor', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  assert.deepEqual(await run(g, 'watch', { reload: true }), { tabId: 7, watching: true });
  assert.deepEqual(f.types().filter((t) => t !== 'getProcess'), ['getWatcher', 'watchTargets', 'watchResources', 'reloadDescriptor']); // getProcess: which document it shows
  assert.deepEqual(f.calls[2]![2].resourceTypes, ['network-event', 'network-event-stacktrace', 'console-message', 'error-message']);
  assert.equal(f.calls.some((c) => /thread/i.test(c[0] + c[1])), false);
  await run(g, 'watch'); // already watching: nothing more is sent
  assert.equal(f.types().filter((t) => t === 'getWatcher').length, 1);
  await logged(g);
  assert.match(await run(g, 'net', { all: true }) as string, /^1 {2}POST {2}200 {2}Fetch {2}3 {2}-? ?.*http:\/\/h\/echo$/);
  assert.equal(await run(g, 'console'), 'log  hi  (http://h/:3)\nerror  Uncaught Error: x');
  await g.shutdown();
});

test('watch: events of other actors are ignored; unwatch is oneway and drops the state', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  f.emit({ from: 'x.process10//windowGlobalTarget2', type: 'resources-available-array', array: [['console-message', [{ arguments: ['no'], level: 'log' }]]] });
  await logged(g);
  assert.equal(((await run(g, 'console')) as string).includes('no'), false);
  assert.deepEqual(await run(g, 'unwatch'), { tabId: 7, watching: false });
  await until(() => f.calls.some((c) => c[1] === 'unwatchResources'));
  assert.deepEqual(f.calls.filter((c) => c[1] === 'unwatchResources').map((c) => c[0]), ['w1']);
  assert.equal(f.subs.length, 0);
  await assert.rejects(run(g, 'net'), /tab 7 is not watched: run "da watch 7" first/);
  await assert.rejects(run(g, 'console'), /not watched/);
  await g.shutdown();
});

test('the code that sent a request: the first frame in net, the whole chain with async parents in req', async () => {
  const f = fake();
  const orig = f.rdp.request;
  const frame = (functionName: string, columnNumber: number, asyncCause: string | null = null) => ({ filename: 'http://h/a.js', lineNumber: 1, columnNumber, functionName, asyncCause });
  let gone = false;
  f.rdp.request = async (to, type, p: any, ms) => {
    if (type !== 'getStackTrace') return orig(to, type, p, ms);
    assert.deepEqual([to, p], ['nc1', { resourceId: 1 }]);
    if (gone) throw new Error('noSuchActor: gone');
    return { from: to, stacktrace: [frame('later', 169), frame('go', 146, 'setTimeout handler')] };
  };
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  const target = 'x.process9//windowGlobalTarget2';
  f.emit({ from: 'w1', type: 'target-available-form', target: { actor: target, networkContentActor: 'nc1' } });
  f.emit({ from: target, type: 'resources-available-array', array: [['network-event-stacktrace', [{ resourceId: 1, stacktraceAvailable: true, lastFrame: frame('later', 169) }]]] });
  assert.match(await run(g, 'net', { all: true }) as string, /← later http:\/\/h\/a\.js:1:169$/);
  assert.match(await run(g, 'req', { n: 1 }) as string, /initiator:\n {2}later http:\/\/h\/a\.js:1:169\n {2}-- setTimeout handler --\n {2}go http:\/\/h\/a\.js:1:146$/);
  gone = true;
  assert.match(await run(g, 'req', { n: 1 }) as string, /later http:/); // the page is gone: what is known stays
  await g.shutdown();
});

test('watch: a flood of frame targets drops the new ones, never the top-level target', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  for (let i = 0; i < 250; i++) f.emit({ from: 'w1', type: 'target-available-form', target: { actor: `frame${i}`, consoleActor: 'c' } });
  const first = 'x.process9//windowGlobalTarget2';
  f.emit({ from: first, type: 'resources-available-array', array: [['console-message', [{ arguments: ['late'], level: 'log', filename: 'http://h/', lineNumber: 4 }]]] });
  f.emit({ from: 'frame249', type: 'resources-available-array', array: [['console-message', [{ arguments: ['dropped'], level: 'log', filename: 'http://h/', lineNumber: 5 }]]] });
  const out = await run(g, 'console') as string;
  assert.match(out, /late/);
  assert.doesNotMatch(out, /dropped/);
  await g.shutdown();
});

test('watch: the tab closing detaches', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  f.emit({ from: 'tab1', type: 'descriptor-destroyed' });
  await until(() => g.tabs.size === 0);
  assert.equal(g.tabs.size, 0);
  await g.shutdown();
});

test('watch: a failing watchResources detaches and surfaces the error', async () => {
  const f = fake();
  const orig = f.rdp.request;
  f.rdp.request = async (to, type, p, ms) => { if (type === 'watchResources') throw new Error('boom'); return orig(to, type, p, ms); };
  const g = createGecko(async () => f.rdp);
  await assert.rejects(run(g, 'watch'), /boom/);
  assert.equal(g.tabs.size, 0);
  await g.shutdown();
});

test('req: headers, request body and response body are fetched on demand; secrets stay redacted unless --raw', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  const out = await run(g, 'req', { n: 1 }) as string;
  assert.match(out, /^POST http:\/\/h\/echo\n/);
  assert.match(out, /request headers:\n {2}content-type: application\/json\n {2}authorization: .*redacted/);
  assert.doesNotMatch(out, /Bearer abc/);
  assert.match(out, /post data:\n\{\n {2}"a": 1\n\}/);
  assert.match(out, /response headers:\n {2}x-lab: hello/);
  assert.match(out, /response body:\n\{\n {2}"ok": true/);
  assert.match(await run(g, 'req', { n: 1, raw: true }) as string, /Bearer abc/);
  await assert.rejects(run(g, 'req', { n: 9 }), /no request #9 in the log/);
  await g.shutdown();
});

test('req: a body over the limit says so instead of filling memory', async () => {
  const f = fake({ big: 20_000_000 });
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  assert.match(await run(g, 'req', { n: 1 }) as string, /response body:\n\(body unavailable: result is too large \(20000000 chars, limit 16000000\)\)/);
  assert.equal(f.calls.some((c) => c[1] === 'substring'), false);
  await g.shutdown();
});

test('req: a released netEvent actor reads as no longer available', async () => {
  const f = fake();
  const orig = f.rdp.request;
  f.rdp.request = async (to, type, p, ms) => { if (to === 'ne1') throw new Error('noSuchActor: gone'); return orig(to, type, p, ms); };
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  assert.match(await run(g, 'req', { n: 1 }) as string, /response body:\n\(body no longer available\)/);
  await g.shutdown();
});

test('har: valid HAR with headers, request body and a response body read in bounded pieces', async () => {
  const f = fake({ big: 3_000_000 });
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  const har: any = await run(g, 'har', {});
  JSON.stringify(har);
  const e = har.log.entries[0];
  assert.deepEqual([e.request.method, e.request.postData.text, e.response.status, e.response.headers], ['POST', '{"a":1}', 200, [{ name: 'x-lab', value: 'hello' }]]);
  assert.equal(e.response.content.text.length, 100_000); // clipped like Chrome's HAR bodies
  assert.ok(f.calls.filter((c) => c[1] === 'substring').every((c) => c[2].end - c[2].start <= 4 * 1024 * 1024 && c[2].end <= 100_001));
  await g.shutdown();
});

test('redirects are linked by Location, also with concurrent requests in between; req skips the body of the hop', async () => {
  const f = fake();
  const orig = f.rdp.request;
  f.rdp.request = async (to, type, p, ms) => {
    if (type === 'watchResources') {
      setImmediate(() => {
        const ev = (actor: string, id: number, url: string) => ({ actor, resourceId: id, method: 'GET', url, cause: { type: 'fetch' }, timeStamp: id });
        f.emit({ from: 'w1', type: 'resources-available-array', array: [['network-event', [ev('r1', 1, 'http://h/redir'), ev('o1', 2, 'http://h/other'), ev('t1', 3, 'http://h/echo?via=redir')]]] });
        f.emit({ from: 'w1', type: 'resources-updated-array', array: [['network-event', [{ resourceId: 1, resourceUpdates: { status: '302', isRedirect: true } }, { resourceId: 3, resourceUpdates: { status: '200' } }]]] });
      });
      return { from: to };
    }
    if (to === 'r1' && type === 'getResponseHeaders') return { from: to, headers: [{ name: 'Location', value: '/echo?via=redir' }] };
    return orig(to, type, p, ms);
  };
  const g = createGecko(async () => f.rdp);
  await run(g, 'watch');
  await logged(g);
  const out = await run(g, 'req', { n: 1 }) as string;
  assert.match(out, /response body:\n\(body no longer available\)/);
  assert.deepEqual(g.tabs.get(7)!.net.entries().map((e) => e.redirectTo), [3, undefined, undefined]);
  await g.shutdown();
});

test('capture: every resource, then headers and bodies; unwatch does not cut it off; stop ends the watch it began', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  const got: CaptureEvent[] = [];
  const cap = (action: string, key?: string) => handleCapture(g, { id: 1, op: 'capture', tab: 7, action, key } as any, loc, (_, e) => void got.push(e));
  assert.deepEqual(await cap('start', 'k1'), { tabId: 7, url: 'http://h/' });
  await assert.rejects(cap('start', 'k2'), /already being captured/);
  await cap('stop', 'k2'); // the key of another capture: nothing happens
  await until(() => got.some((e) => e.method === 'capture.responseBody'));
  await run(g, 'unwatch');
  await cap('stop');
  const of = (m: string) => got.find((e) => e.method === m)?.params as any;
  assert.deepEqual(got.map((e) => e.method).sort(), ['capture.headers', 'capture.requestBody', 'capture.responseBody', 'capture.stopped', 'console-message.available', 'error-message.available', 'network-event.available', 'network-event.updated']);
  assert.deepEqual(of('capture.headers'), { requestId: 'ne1', requestHeaders: { 'content-type': 'application/json', authorization: 'Bearer abc' }, responseHeaders: { 'x-lab': 'hello' } });
  assert.deepEqual([of('capture.requestBody').body, of('capture.responseBody').body, of('capture.stopped')], ['{"a":1}', '{"ok":true}', { unread: 0 }]);
  assert.equal(g.tabs.size, 0);
  await run(g, 'watch');
  await cap('start', 'k3');
  await cap('stop');
  assert.equal(g.tabs.get(7)?.watching, true); // it was there before
  await cap('start', 'k4');
  await g.shutdown();
  assert.match((got.at(-1)!.params as any).reason, /connection to the browser was lost/);
});
