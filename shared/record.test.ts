import test from 'node:test';
import assert from 'node:assert/strict';
import { addEvent, EVENTS_MAX, formatRecord, settle, validEvent, type Logs, type PageEvent, type Recorded } from './record.ts';

const rec = (): Recorded => ({ tabId: 5, startedAt: 1000, url: 'https://a.com/', events: [], dropped: 0, notes: [] });
const add = (r: Recorded, ...es: (Partial<PageEvent> & { t: number; kind: PageEvent['kind'] })[]) => { for (const e of es) addEvent(r, { ...e }); return r.events; };
const logs = (net: any[] = [], con: any[] = []): Logs => ({ net: { entries: () => net }, con: { entries: () => con } });
const rows = (r: Recorded, l = logs(), raw = false) => formatRecord(r, l, 3000, raw).split('\n\nnext: ')[0]!.split('\n').slice(3);

test('an event from the page is data: junk is refused, text cut and put on one line', () => {
  for (const bad of [null, 1, {}, { kind: 'x', t: 1 }, { kind: 'click' }, { kind: 'click', t: Infinity }]) assert.equal(validEvent(bad), undefined);
  assert.deepEqual(validEvent({ kind: 'click', t: 9e15, label: ` a\n+  0.00  click  ${'b'.repeat(100)}`, target: 5, evil: 1 }, 50), { t: 50, kind: 'click', label: `a + 0.00 click ${'b'.repeat(45)}` });
});

test('typing in one field is one line until a break; another field, key or frame is a new one', () => {
  const r = rec();
  add(r, { t: 1000, kind: 'type', target: 'a' }, { t: 1500, kind: 'type', target: 'a' }, { t: 3000, kind: 'type', target: 'a' }, { t: 6000, kind: 'type', target: 'a' }, { t: 6001, kind: 'type', target: 'b' }, { t: 6002, kind: 'type', target: 'b', frame: 'f' });
  assert.deepEqual(r.events.map((e) => [e.t, e.until]), [[1000, 3000], [6000, undefined], [6001, undefined], [6002, undefined]]);
  assert.equal(add(rec(), { t: 1000, kind: 'click', target: 'a' }, { t: 1001, kind: 'click', target: 'a' }).length, 2);
});

test('a page load is one line whichever of the browser and the page tells it first; the page open at start is none', () => {
  const kinds = (es: PageEvent[]) => es.map((e) => `${e.kind} ${e.url}`);
  assert.deepEqual(kinds(add(rec(), { t: 2000, kind: 'address', url: '/b' }, { t: 1990, kind: 'page', url: '/b' })), ['page /b']);
  assert.deepEqual(kinds(add(rec(), { t: 1990, kind: 'page', url: '/b' }, { t: 2000, kind: 'address', url: '/b' })), ['page /b']);
  assert.deepEqual(kinds(add(rec(), { t: 2000, kind: 'address', url: '/b' }, { t: 2001, kind: 'address', url: '/c' }, { t: 2002, kind: 'address', url: '/b' })), ['address /b', 'address /c', 'address /b']);
  assert.deepEqual(add(rec(), { t: 900, kind: 'page', url: '/' }, { t: 1100, kind: 'address', url: 'https://a.com/' }), []);
  assert.equal(add(rec(), { t: 2000, kind: 'submit' }, { t: 1995, kind: 'page', url: '/b' })[1]!.t, 2000); // not before what led to it
});

test('stop waits for the answer of a request that is still running, not for a socket or an old one', async () => {
  const s = Date.now() / 1000, took = async (list: any[], ms = 600) => { const t = Date.now(); await settle(logs(list), ms, 60, 60); return Date.now() - t; };
  const running = net(1, s, { end: undefined });
  setTimeout(() => Object.assign(running, { end: 1.2 }), 200);
  const waited = await took([running]);
  assert.ok(waited >= 200 && waited < 500, String(waited));
  assert.ok(await took([net(1, s - 60, { end: undefined }), net(2, s, { end: undefined, type: 'WebSocket' })]) < 300);
  assert.ok(await took([]) >= 60); // a request the click sends a moment later
  assert.ok(await took([net(1, s, { end: undefined })], 300) < 500); // one that never ends
});

test('events of one page keep the order they came in when their rounded times disagree', () => {
  const at = (...es: Parameters<typeof add>[1][]) => add(rec(), ...es).map((e) => e.t);
  assert.deepEqual(at({ t: 2001, kind: 'click' }, { t: 2000, kind: 'submit' }), [2001, 2001]);
  assert.deepEqual(at({ t: 2001, kind: 'click' }, { t: 2000, kind: 'click', frame: 'f' }), [2001, 2000]);
  assert.deepEqual(at({ t: 2001, kind: 'address', url: '/b' }, { t: 2000, kind: 'click' }), [2001, 2000]); // the click led to it
});

test('only the last events are kept, and the list says how many are missing', () => {
  const r = rec();
  for (let i = 0; i < EVENTS_MAX + 3; i++) add(r, { t: 1000 + i, kind: 'click', target: String(i) });
  assert.deepEqual([r.events.length, r.events[0]!.target], [EVENTS_MAX, '3']);
  assert.match(formatRecord(r, logs(), 3000), /note: only the last 500 page events were kept, 3 older ones are missing/);
});

const net = (n: number, wallTime: number | undefined, o: object = {}) => ({ n, requestId: String(n), method: 'GET', url: `https://a.com/${n}`, type: 'Fetch', reqHeaders: {}, start: 1, end: 1.12, status: 200, wallTime, ...o });

test('one list by time: what was done, API calls, documents and failures; older entries and other files are left out', () => {
  const r = rec();
  add(r, { t: 1500, kind: 'click', target: '#b', label: 'Buy' }, { t: 1600, kind: 'type', target: '#q' }, { t: 1900, kind: 'type', target: '#q' }, { t: 2500, kind: 'click', target: '#c', frame: 'https://b.com/?token=abc' });
  const l = logs([net(1, 0.9), net(2, 1.5), net(3, 1.4, { type: 'Script' }), net(4, 1.3, { type: 'Image', status: 404 }), net(5, 1.2, { type: 'Document' }), net(6, 1.7, { status: undefined, end: undefined }), net(7, 1.8, { type: 'Script', status: undefined, error: 'net::ERR_FAILED' })],
    [{ t: 500, level: 'log', text: 'old' }, { level: 'log', text: 'no time' }, { t: 1650, level: 'error', text: 'x', url: 'https://a.com/a.js', line: 3 }]);
  assert.deepEqual(rows(r, l), [
    '+  0.20  request  #5  GET  200  120 ms  https://a.com/5',
    '+  0.30  request  #4  GET  404  120 ms  https://a.com/4',
    '+  0.50  click  #b  "Buy"',
    '+  0.50  request  #2  GET  200  120 ms  https://a.com/2',
    '+  0.60  type  #q  (for 0.3 s)',
    '+  0.65  console  error  x  (https://a.com/a.js:3)',
    '+  0.70  request  #6  GET  no answer yet  https://a.com/6',
    '+  0.80  request  #7  GET  failed  120 ms  https://a.com/7  net::ERR_FAILED',
    '+  1.50  click  #c  (in frame https://b.com/?token=<redacted 3 chars>)',
  ]);
  assert.match(formatRecord(r, l, 3000), /^recorded 2\.0 s from \d\d:\d\d:\d\d {2}https:\/\/a\.com\/\n3 page events, 5 requests \(and 1 files .*"da net 5 --all"\), 1 console lines\n/);
  assert.deepEqual(rows(rec()), ['(nothing happened between start and stop)']);
});

test('a message or function name of the page cannot add a line that looks like one of the list', () => {
  const r = rec(), forged = 'x\n+  9.99  click  #pay\r+  9.99  click\u2028+  9.99  click';
  const l = logs([], [{ t: 1500, level: 'error', text: forged, stack: { callFrames: [{ functionName: forged, url: 'https://a.com/a.js', lineNumber: 0, columnNumber: 0 }] } }]);
  const out = rows(r, l).join('\n').split(/[\r\n\u2028\u2029]/);
  assert.equal(out.length, 8);
  assert.deepEqual(out.filter((x) => x.startsWith('+')), ['+  0.50  console  error  x']);
});

test('a secret in a selector is masked, an ordinary selector is not changed', () => {
  const r = rec();
  add(r, { t: 1500, kind: 'click', target: 'a[aria-label="token\\=S3CR3T"] > b#token\\=S3CR3T' }, { t: 1600, kind: 'type', target: 'form#login > input[name="password"]' });
  assert.equal(rows(r)[0], '+  0.50  click  a[aria-label="token=<redacted 6 chars>"] > b#token=<redacted 6 chars>');
  assert.equal(rows(r)[1], '+  0.60  type  form#login > input[name="password"]');
});

test('secrets are masked in URLs, labels and messages, --raw shows them; long ones are cut after masking', () => {
  const r = rec();
  add(r, { t: 1500, kind: 'page', url: 'https://a.com/?token=S3CR3T' }, { t: 1600, kind: 'click', label: 'https://a.com/?token=S3CR3T' });
  const l = logs([net(1, 1.7, { url: `https://a.com/?q=${'x'.repeat(290)}&token=S3CR3T` })], [{ t: 1800, level: 'log', text: `password=S3CR3T ${'y'.repeat(400)}` }]);
  const out = rows(r, l).join('\n');
  assert.doesNotMatch(out, /S3C/);
  assert.match(out, /… \(\d+ chars\)/);
  assert.equal(rows(r, l, true).join('\n').match(/S3CR3T/g)!.length, 3); // the URL of the request is cut before its token
});
