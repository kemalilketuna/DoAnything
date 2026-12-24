import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatConsoleEntry } from '../shared/consolelog.ts';
import { buildHar } from '../shared/har.ts';
import { durationMs, formatDetail, isApi, netLines } from '../shared/netlog.ts';
import { createRdpConsole } from './console.ts';
import { createRdpNetLog, headerRecord, toStack } from './netlog.ts';

// Resources as the DevTools server sends them (packets recorded against Zen 1.26b, rdp-notes.md section b).
const doc = { actor: 'c.netEvent26', resourceId: 23622320131, resourceType: 'network-event', browsingContextID: 23, cause: { loadingDocumentUri: null, type: 'document' }, isXHR: false, method: 'GET', startedDateTime: '2026-12-19T21:41:48.479Z', timeStamp: 1797716508479, timings: {}, url: 'http://127.0.0.1:8801/' };
const post = { ...doc, actor: 'c.netEvent34', resourceId: 34, cause: { loadingDocumentUri: 'http://127.0.0.1:8801/', type: 'fetch' }, isXHR: true, method: 'POST', timeStamp: 1797716508500, url: 'http://127.0.0.1:8801/echo?via=fetch' };
const upd = (resourceId: number, resourceUpdates: object) => ({ resourceId, resourceUpdates, browsingContextID: 23, innerWindowId: 1 });
const RESPONSE = { httpVersion: 'HTTP/1.1', status: '200', statusText: 'OK', mimeType: 'application/json', isRedirect: false, responseHeadersAvailable: true };

function postLog() {
  const l = createRdpNetLog();
  l.handle('available', doc);
  l.handle('available', post);
  l.handle('updated', upd(23622320131, { ...RESPONSE, mimeType: 'text/html; charset=utf-8' }));
  l.handle('updated', upd(23622320131, { totalTime: 5, contentSize: 2270, transferredSize: 2467 }));
  l.handle('updated', upd(34, RESPONSE));
  l.handle('updated', upd(34, { requestPostDataAvailable: true }));
  l.handle('updated', upd(34, { totalTime: 2, contentSize: 68, transferredSize: 269 }));
  l.handle('updated', upd(34, { blockedReason: 0, truncated: false, responseContentCompleteAvailable: true, responseEndAvailable: true }));
  return l;
}

test('network events: type, status, size, duration; only the API entries are listed by default', () => {
  const l = postLog();
  const [a, b] = l.entries();
  assert.deepEqual([a!.type, b!.type, b!.method, b!.status, b!.statusText, b!.mimeType, b!.size, b!.hasPostData, b!.requestId], ['Document', 'Fetch', 'POST', 200, 'OK', 'application/json', 269, true, 'c.netEvent34']);
  assert.equal(durationMs(b!), 2);
  assert.equal(netLines(l.entries()), '2  POST  200  Fetch  2  269  http://127.0.0.1:8801/echo?via=fetch');
  assert.match(netLines(l.entries(), { all: true }), /^1 {2}GET {2}200 {2}Document {2}5 {2}2467 {2}http:\/\/127\.0\.0\.1:8801\/\n2/);
  assert.equal(isApi(b!), true);
});

test('detail and HAR show the request body once it is attached', () => {
  const l = postLog();
  const e = l.get(2)!;
  e.reqHeaders = headerRecord([{ name: 'content-type', value: 'application/json' }]);
  e.postData = '{"hello":"world","n":1}';
  assert.match(formatDetail(e, { body: '{"ok":true}' }), /^POST http:\/\/127\.0\.0\.1:8801\/echo\?via=fetch\n.*status: 200 OK[^]*post data:\n\{\n {2}"hello": "world"[^]*response body:/);
  const har: any = buildHar(l.entries(), { bodies: new Map([[2, { text: '{"ok":true}' }]]) });
  assert.equal(har.log.entries[1].request.postData.text, '{"hello":"world","n":1}');
  assert.equal(har.log.entries[1].response.content.text, '{"ok":true}');
  assert.equal(har.log.entries[0].startedDateTime, '2026-12-19T21:41:48.479Z');
});

test('failed request (real DNS failure packets): ERR row with the Gecko error name', () => {
  const l = createRdpNetLog();
  l.handle('available', post);
  l.handle('updated', upd(34, { totalTime: 27, eventTimingsAvailable: true, contentSize: 0, transferredSize: 0, mimeType: '' }));
  l.handle('updated', upd(34, { extension: {}, blockedReason: 'NS_ERROR_UNKNOWN_HOST', truncated: false, responseEndAvailable: true }));
  assert.match(formatDetail(l.get(1)!), /status: NS_ERROR_UNKNOWN_HOST/);
});

test('blocked by content policy: ERR row with the reason', () => {
  const l = createRdpNetLog();
  l.handle('available', post);
  l.handle('updated', upd(34, { blockedReason: 2001 }));
  assert.match(netLines(l.entries()), /^1  POST  ERR  Fetch  \d+  -  http:\/\/127\.0\.0\.1:8801\/echo\?via=fetch$/);
  assert.match(formatDetail(l.get(1)!), /status: blocked \(reason 2001\)/);
});

test('the log is bounded and drops the evicted entry from the lookup; clear empties it', () => {
  const l = createRdpNetLog(2);
  for (const i of [1, 2, 3]) l.handle('available', { ...post, actor: `a${i}`, resourceId: i });
  assert.deepEqual(l.entries().map((e) => e.n), [2, 3]);
  l.handle('updated', upd(1, { status: '500' })); // evicted: ignored
  assert.equal(l.get(1), undefined);
  l.clear();
  assert.equal(l.entries().length, 0);
});

test('untrusted input: junk resources and updates are dropped', () => {
  const l = createRdpNetLog();
  for (const p of [null, {}, { actor: 5 }, { actor: 'x' }]) l.handle('available', p);
  l.handle('updated', null);
  l.handle('updated', { resourceId: 'zz', resourceUpdates: 5 });
  l.handle('nothing', {});
  assert.equal(l.entries().length, 0);
  l.handle('available', { ...post, method: 5, url: null });
  l.handle('updated', upd(34, { status: 'x', totalTime: 'y', transferredSize: {} }));
  assert.equal(l.get(1)!.status, undefined);
});

test('headerRecord joins repeats and skips bad entries', () => {
  assert.deepEqual(headerRecord(undefined), {});
  assert.deepEqual(headerRecord([{ name: 'a', value: '1' }, { name: 'a', value: '2' }, { nope: 1 }]), { a: '1, 2' });
});

const obj = (cls: string, preview: object) => ({ type: 'object', actor: 'o', class: cls, preview });
const num = (value: number) => ({ configurable: true, enumerable: true, writable: true, value });

test('console-message and error-message resources (real shapes): level, Uncaught prefix, location', () => {
  const c = createRdpConsole();
  c.handle('console-message', { arguments: ['hello from inline', obj('Object', { kind: 'Object', ownProperties: { a: num(1) }, ownPropertiesLength: 1 })], lineNumber: 26, columnNumber: 9, filename: 'http://127.0.0.1:8801/', level: 'log', sourceId: 's' });
  c.handle('console-message', { arguments: ['boom console.error'], lineNumber: 27, filename: 'http://127.0.0.1:8801/', level: 'error', stacktrace: [] });
  c.handle('console-message', { arguments: ['worker log'], lineNumber: 2, filename: 'http://127.0.0.1:8801/worker.js', level: 'log', sourceId: null });
  c.handle('console-message', { arguments: ['w'], level: 'warn' });
  c.handle('error-message', { pageError: { errorMessage: 'Error: uncaught lab error', sourceName: 'http://127.0.0.1:8801/', lineNumber: 28, error: true, warning: false, hasException: true } });
  c.handle('error-message', { pageError: { errorMessage: 'Unknown property', sourceName: 'http://a/s.css', lineNumber: 3, error: false, warning: true } });
  c.handle('error-message', {});
  c.handle('document-event', { name: 'dom-loading' });
  assert.deepEqual(c.entries().map((e) => formatConsoleEntry(e)), [
    'log  hello from inline {a: 1}  (http://127.0.0.1:8801/:26)',
    'error  boom console.error  (http://127.0.0.1:8801/:27)',
    'log  worker log  (http://127.0.0.1:8801/worker.js:2)',
    'warn  w',
    'error  Uncaught Error: uncaught lab error  (http://127.0.0.1:8801/:28)',
    'warn  Unknown property  (http://a/s.css:3)',
  ]);
});

test('console values format like the Chrome preview', () => {
  const c = createRdpConsole();
  const log = (...arguments_: unknown[]) => c.handle('console-message', { arguments: arguments_, level: 'log' });
  log(obj('Array', { kind: 'ArrayLike', length: 2, items: [1, 'x'] }), { type: 'undefined' }, { type: 'null' }, 7, true, { type: 'NaN' }, obj('Function', {}));
  log(obj('Object', { kind: 'Object', ownProperties: Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`k${i}`, num(i)])), ownPropertiesLength: 6 }));
  log(obj('Map', { kind: 'MapLike', size: 1 }), obj('Error', { kind: 'Error', name: 'TypeError', message: 'bad' }));
  log({ type: 'longString', length: 50000, initial: 'abc' }, 'x');
  log(obj('Array', { kind: 'ArrayLike', length: 1, items: [obj('Object', {}), 'y'.repeat(150)] }));
  const t = c.entries().map((e) => e.text);
  assert.equal(t[0], 'Array(2) [1, "x"] undefined null 7 true NaN ƒ');
  assert.equal(t[1], '{k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, …}');
  assert.equal(t[2], 'Map TypeError: bad');
  assert.equal(t[3], 'abc x');
  assert.equal(t[4], `Array(1) [Object, "${'y'.repeat(100)}…"]`);
});

test('console is bounded', () => {
  const c = createRdpConsole(2);
  for (const i of [1, 2, 3]) c.handle('console-message', { arguments: [i], level: 'log' });
  assert.deepEqual(c.entries().map((e) => e.text), ['2', '3']);
});

test('a request stack may come before or after its request; stacks without a request are bounded', () => {
  const lastFrame = { filename: 'http://a/a.js', lineNumber: 2, columnNumber: 9, functionName: 'send', asyncCause: null };
  const stack = (resourceId: number) => ({ resourceId, stacktraceAvailable: true, lastFrame, actor: 'nc' });
  const l = createRdpNetLog(3);
  l.handle('stack', stack(34));
  l.handle('available', post);
  assert.match(netLines(l.entries()), /← send http:\/\/a\/a\.js:2:9$/);
  assert.deepEqual(l.get(1)!.stackRef, { actor: 'nc', id: 34 });
  l.handle('available', { ...post, resourceId: 35 });
  l.handle('stack', { ...stack(35), stacktraceAvailable: false, lastFrame: undefined });
  assert.equal(l.get(2)!.initiator, undefined);
  l.handle('stack', stack(35));
  assert.equal(l.get(2)!.initiator!.stack!.callFrames[0]!.columnNumber, 8);
  for (let i = 100; i < 110; i++) l.handle('stack', stack(i));
  l.handle('available', { ...post, resourceId: 100 }); // evicted
  assert.equal(l.get(3)!.initiator, undefined);
});

test('toStack: browser frames are left out, junk is ignored', () => {
  assert.equal(toStack(undefined), undefined);
  assert.equal(toStack([null, 3, { filename: 'resource://devtools/x.js', lineNumber: 1 }]), undefined);
  assert.deepEqual(toStack([{ filename: 'http://a/a.js', functionName: null }]), { callFrames: [{ functionName: '', url: 'http://a/a.js', lineNumber: 0, columnNumber: 0 }] });
});

test('console.error and uncaught errors keep their chain, console.log does not', () => {
  const stacktrace = [{ filename: 'http://a/a.js', lineNumber: 1, columnNumber: 7, functionName: 'f' }];
  const c = createRdpConsole();
  c.handle('console-message', { arguments: ['bad'], level: 'error', stacktrace });
  c.handle('console-message', { arguments: ['ok'], level: 'log', stacktrace });
  c.handle('error-message', { pageError: { errorMessage: 'Error: x', error: true, hasException: true, stacktrace } });
  assert.deepEqual(c.entries().map((e) => formatConsoleEntry(e)), ['error  bad\n    f http://a/a.js:1:7', 'log  ok', 'error  Uncaught Error: x\n    f http://a/a.js:1:7']);
});
