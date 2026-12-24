import test from 'node:test';
import assert from 'node:assert/strict';
import { URL_MAX, createNetLog, formatDetail, formatLine, isApi, netJson, netLines, summarize } from './netlog.ts';

const req = (requestId: string, url: string, o: any = {}) => ({
  requestId, loaderId: 'L', documentURL: 'https://a.com/', timestamp: o.ts ?? 100, wallTime: 1700000000, type: o.type ?? 'XHR',
  initiator: o.initiator ?? { type: 'script', stack: { callFrames: [{ functionName: 'load', url: 'https://a.com/app.js', lineNumber: 9, columnNumber: 4 }] } },
  request: { url, method: o.method ?? 'GET', headers: o.headers ?? { Accept: '*/*' }, ...(o.postData ? { hasPostData: true, postData: o.postData } : {}) },
  ...(o.redirectResponse ? { redirectResponse: o.redirectResponse } : {}),
});
const res = (requestId: string, status = 200, mimeType = 'application/json', type = 'XHR') => ({
  requestId, timestamp: 100.05, type,
  response: { url: 'x', status, statusText: 'OK', headers: { 'Content-Type': mimeType, 'Set-Cookie': 'a=1' }, mimeType, protocol: 'h2' },
});

test('builds an entry from requestWillBeSent/responseReceived/loadingFinished', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', req('1', 'https://a.com/api/x?id=1', { method: 'POST', postData: '{"a":1}' }));
  log.handle('Network.requestWillBeSentExtraInfo', { requestId: '1', headers: { Authorization: 'Bearer zzz' } });
  log.handle('Network.responseReceived', res('1'));
  log.handle('Network.loadingFinished', { requestId: '1', timestamp: 100.25, encodedDataLength: 321 });
  const e = log.get(1)!;
  assert.equal(e.status, 200);
  assert.equal(e.reqHeaders.Authorization, 'Bearer zzz');
  assert.equal(netLines(log.entries()), '1  POST  200  XHR  250  321  https://a.com/api/x?id=1  ← load https://a.com/app.js:10:5');
  assert.deepEqual(JSON.parse(netJson(log.entries())), [summarize(e)]);
  const d = formatDetail(e, { body: '{"ok":true}' });
  assert.match(d, /Authorization: <redacted 10 chars>/);
  assert.match(d, /"ok": true/);
  assert.match(d, /load https:\/\/a\.com\/app\.js:10:5/);
  assert.match(formatDetail(e, { raw: true }), /Bearer zzz/);
});

test('redirect chain yields one entry per hop', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', req('r', 'http://a.com/old'));
  log.handle('Network.requestWillBeSent', req('r', 'https://a.com/new', { ts: 100.1, redirectResponse: { status: 301, statusText: 'Moved', headers: { Location: 'https://a.com/new' }, mimeType: '' } }));
  log.handle('Network.responseReceived', res('r'));
  const [a, b] = log.entries();
  assert.equal(a!.status, 301);
  assert.equal(a!.redirectTo, b!.n);
  assert.equal(b!.status, 200);
  assert.notEqual(a!.n, b!.n);
});

test('failed request', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', req('f', 'https://a.com/x'));
  log.handle('Network.loadingFailed', { requestId: 'f', timestamp: 100.1, errorText: 'net::ERR_BLOCKED_BY_CLIENT', canceled: false, blockedReason: 'inspector' });
  const e = log.get(1)!;
  assert.equal(e.error, 'net::ERR_BLOCKED_BY_CLIENT (inspector)');
  assert.match(formatLine(summarize(e)), /^1  GET  ERR  XHR  100  -  https:\/\/a\.com\/x/);
});

test('ring evicts oldest and drops its id mapping; n stays stable', () => {
  const log = createNetLog(3);
  for (let i = 1; i <= 5; i++) log.handle('Network.requestWillBeSent', req(`id${i}`, `https://a.com/${i}`));
  assert.deepEqual(log.entries().map((e) => e.n), [3, 4, 5]);
  log.handle('Network.loadingFinished', { requestId: 'id1', timestamp: 101, encodedDataLength: 1 }); // evicted: ignored
  assert.equal(log.get(1), undefined);
  assert.equal(log.entries().length, 3);
});

test('isApi filter and grep', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', req('a', 'https://a.com/api', { type: 'Fetch' }));
  log.handle('Network.requestWillBeSent', req('b', 'https://a.com/app.js', { type: 'Script' }));
  log.handle('Network.requestWillBeSent', req('c', 'https://a.com/o', { type: 'Other' }));
  log.handle('Network.responseReceived', res('c', 200, 'application/json', 'Other'));
  log.handle('Network.requestWillBeSent', req('d', 'https://a.com/o2', { type: 'Other' }));
  log.handle('Network.responseReceived', res('d', 200, 'text/html', 'Other'));
  const es = log.entries();
  assert.deepEqual(es.map(isApi), [true, false, true, false]);
  assert.equal(netLines(es, { all: true }).split('\n').length, 4);
  assert.equal(netLines(es, { all: true, grep: 'APP\\.js' }).split('\n').length, 1);
  assert.equal(netLines(es, { grep: 'zzz' }), '');
});

test('websocket: entry, frames ring, payload truncation', () => {
  const log = createNetLog(1000, 3);
  log.handle('Network.webSocketCreated', { requestId: 'w', url: 'wss://a.com/ws' });
  log.handle('Network.webSocketHandshakeResponseReceived', { requestId: 'w', timestamp: 1, response: { status: 101, statusText: 'Switching', headers: {} } });
  const f = (payloadData: string) => ({ requestId: 'w', timestamp: 2, response: { opcode: 1, mask: false, payloadData } });
  log.handle('Network.webSocketFrameSent', f('hi'));
  log.handle('Network.webSocketFrameReceived', f('x'.repeat(5000)));
  log.handle('Network.webSocketFrameReceived', f('b'));
  log.handle('Network.webSocketFrameReceived', f('c'));
  const fr = log.frames(1);
  assert.equal(fr.length, 3);
  assert.equal(fr[0]!.payload.length, 4096);
  assert.equal(fr[0]!.truncated, true);
  assert.equal(log.get(1)!.status, 101);
  assert.ok(isApi(log.get(1)!));
  assert.match(formatDetail(log.get(1)!, { frames: fr }), /websocket frames:/);
});

test('net lines, json and req redact secret url params unless raw', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', { requestId: '1', timestamp: 1, type: 'XHR', request: { url: 'https://a.com/api?token=abcd&id=1', method: 'GET', headers: {} }, initiator: { type: 'other' } });
  const es = log.entries();
  assert.match(netLines(es), /api\?token=<redacted 4 chars>&id=1/);
  assert.match(netJson(es), /token=<redacted 4 chars>/);
  assert.match(netLines(es, { raw: true }), /token=abcd/);
  assert.match(netJson(es, { raw: true }), /token=abcd/);
  assert.match(formatDetail(es[0]!), /^GET https:\/\/a\.com\/api\?token=<redacted 4 chars>/);
  assert.match(formatDetail(es[0]!, { raw: true }), /^GET .*token=abcd/);
});

test('grep matches the redacted url unless raw; initiator frames redacted', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', req('g', 'https://a.com/api?token=sekret', { initiator: { type: 'script', stack: { callFrames: [{ functionName: 'f', url: 'https://a.com/s.js?sig=hush', lineNumber: 0, columnNumber: 0 }] } } }));
  const es = log.entries();
  assert.equal(netLines(es, { grep: 'sekret' }), '');
  assert.match(netLines(es, { grep: 'sekret', raw: true }), /sekret/);
  assert.doesNotMatch(netLines(es), /hush/);
  assert.doesNotMatch(formatDetail(es[0]!), /hush|sekret/);
  assert.match(formatDetail(es[0]!, { raw: true }), /hush/);
});

test('formatDetail masks secret keys in bodies and WS frames unless raw', async () => {
  const { formatDetail } = await import('./netlog.ts');
  const e = { n: 1, method: 'POST', url: 'https://a/x', postData: 'user=bob&password=hunter2' } as never;
  const frames = [{ n: 1, dir: 'sent', t: 0, opcode: 1, payload: '{"token":"abc123"}' }] as never;
  const o = { body: '{"access_token":"zzz","ok":true}', frames };
  const t = formatDetail(e, o);
  assert.doesNotMatch(t, /hunter2|abc123|zzz/);
  assert.match(t, /user=bob/);
  assert.match(formatDetail(e, { ...o, raw: true }), /hunter2[\s\S]*zzz[\s\S]*abc123/);
});

test('stored URL is capped and marked', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', req('1', 'https://a.com/?q=' + 'x'.repeat(100_000)));
  const u = log.entries()[0].url;
  assert.ok(u.length < URL_MAX + 40);
  assert.match(u, /… \(100\d+ chars\)$/);
});
