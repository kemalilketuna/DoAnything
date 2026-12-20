import test from 'node:test';
import assert from 'node:assert/strict';
import { createNetLog } from './netlog.ts';
import { buildHar } from './har.ts';

function sample() {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', {
    requestId: '1', timestamp: 10, wallTime: 1700000000, type: 'Fetch', initiator: { type: 'other' },
    request: { url: 'https://a.com/api?x=1&y=2', method: 'POST', headers: { Authorization: 'Bearer s', 'Content-Type': 'application/json' }, postData: '{"a":1}', hasPostData: true },
  });
  log.handle('Network.responseReceived', { requestId: '1', timestamp: 10.1, type: 'Fetch', response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json', Location: 'z' }, mimeType: 'application/json', protocol: 'h2', timing: { requestTime: 10, sendStart: 1, sendEnd: 2, receiveHeadersEnd: 80 } } });
  log.handle('Network.loadingFinished', { requestId: '1', timestamp: 10.2, encodedDataLength: 50 });
  log.handle('Network.requestWillBeSent', { requestId: '2', timestamp: 11, wallTime: 1700000001, type: 'XHR', request: { url: 'https://a.com/bad', method: 'GET', headers: {} } });
  log.handle('Network.loadingFailed', { requestId: '2', timestamp: 11.1, errorText: 'net::ERR_FAILED' });
  return log.entries();
}

test('valid HAR 1.2 shape with required fields', () => {
  const har = buildHar(sample(), { bodies: new Map([[1, { text: 'e30=', base64Encoded: true }]]) });
  assert.equal(har.log.version, '1.2');
  assert.ok(har.log.creator.name && har.log.creator.version);
  assert.equal(har.log.entries.length, 2);
  for (const e of har.log.entries) {
    assert.ok(!Number.isNaN(Date.parse(e.startedDateTime)));
    for (const k of ['method', 'url', 'httpVersion', 'cookies', 'headers', 'queryString', 'headersSize', 'bodySize']) assert.ok(k in e.request, k);
    for (const k of ['status', 'statusText', 'httpVersion', 'cookies', 'headers', 'content', 'redirectURL', 'headersSize', 'bodySize']) assert.ok(k in e.response, k);
    assert.ok('size' in e.response.content && 'mimeType' in e.response.content);
    for (const k of ['send', 'wait', 'receive']) assert.ok((e.timings as any)[k] >= 0, k);
    assert.equal(e.time, e.timings.send + e.timings.wait + e.timings.receive);
  }
  const [a, b] = har.log.entries;
  assert.deepEqual(a!.request.queryString, [{ name: 'x', value: '1' }, { name: 'y', value: '2' }]);
  assert.equal(a!.request.headers.find((h) => h.name === 'Authorization')!.value, '<redacted 8 chars>');
  assert.equal(a!.request.postData!.mimeType, 'application/json');
  assert.equal(a!.response.content.encoding, 'base64');
  assert.equal(a!.response.redirectURL, 'z');
  assert.equal(a!.timings.send, 1);
  assert.equal(a!.timings.wait, 78);
  assert.equal(b!.response.status, 0);
  JSON.parse(JSON.stringify(har));
});

test('raw keeps credentials', () => {
  assert.equal(buildHar(sample(), { raw: true }).log.entries[0]!.request.headers.find((h) => h.name === 'Authorization')!.value, 'Bearer s');
});

test('har redacts secret url params, query list and location; raw keeps them', () => {
  const log = createNetLog();
  log.handle('Network.requestWillBeSent', { requestId: '1', timestamp: 1, wallTime: 1, type: 'Fetch', request: { url: 'https://a.com/cb?code=abc&x=1', method: 'GET', headers: {} } });
  log.handle('Network.responseReceived', { requestId: '1', timestamp: 1.1, type: 'Fetch', response: { status: 302, statusText: '', headers: { Location: 'https://b.com/?access_token=zz' }, mimeType: '' } });
  const r = buildHar(log.entries()).log.entries[0]!;
  assert.equal(r.request.url, 'https://a.com/cb?code=<redacted 3 chars>&x=1');
  assert.deepEqual(r.request.queryString, [{ name: 'code', value: '<redacted 3 chars>' }, { name: 'x', value: '1' }]);
  assert.equal(r.response.redirectURL, 'https://b.com/?access_token=<redacted 2 chars>');
  assert.equal(r.response.headers.find((h) => h.name === 'Location')!.value, 'https://b.com/?access_token=<redacted 2 chars>');
  const w = buildHar(log.entries(), { raw: true }).log.entries[0]!;
  assert.equal(w.request.url, 'https://a.com/cb?code=abc&x=1');
  assert.equal(w.response.redirectURL, 'https://b.com/?access_token=zz');
});

test('buildHar masks secret keys in bodies unless raw', () => {
  const e = { n: 1, method: 'POST', url: 'https://a/x', postData: '{"password":"hunter2"}', reqHeaders: {}, resHeaders: {} } as never;
  const bodies = new Map([[1, { text: '{"refresh_token":"rrr"}' }]]) as never;
  assert.doesNotMatch(JSON.stringify(buildHar([e], { bodies })), /hunter2|rrr/);
  assert.match(JSON.stringify(buildHar([e], { bodies, raw: true })), /hunter2.*rrr/);
});
