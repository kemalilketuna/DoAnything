import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { createCaptureStore, redactCapture } from './capture.ts';
import { createCapture } from '../shared/capture.ts';
import { createNetLog } from '../shared/netlog.ts';
import { createConsoleLog } from '../shared/consolelog.ts';

const roots: string[] = [];
const directory = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'da-capture-')); roots.push(root); return path.join(root, 'run'); };
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test('durable events survive network/console ring eviction, stop and reopening the files', async () => {
  const store = createCaptureStore(), dir = directory();
  const m = store.start(dir, 'zen', 5);
  const capture = createCapture(m.captureID, async (id, e) => store.append(id, e));
  const net = createNetLog(3), con = createConsoleLog(3);
  capture.push('capture.scope', { engine: 'test' });
  for (let i = 0; i < 1100; i++) {
    const params = { requestId: String(i), request: { method: 'GET', url: `https://example.test/${i}` }, timestamp: i };
    net.handle('Network.requestWillBeSent', params);
    capture.push('Network.requestWillBeSent', params);
    con.handle('Runtime.consoleAPICalled', { args: [{ type: 'string', value: `message-${i}` }] });
    capture.push('Runtime.consoleAPICalled', { args: [{ type: 'string', value: `message-${i}` }] });
  }
  const ack = await capture.finish();
  const receipt = store.finish(m.captureID, ack.lastSequence);
  assert.equal(net.entries().length, 3); assert.equal(con.entries().length, 3);
  assert.equal(receipt.status, 'complete');
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.length, 2202);
  assert.deepEqual(events.map((e) => e.sequence), Array.from({ length: 2202 }, (_, i) => i + 1));
  assert.equal(events[1].params.request.url, 'https://example.test/0');
  assert.ok(events.every((e) => e.observedAt && e.persistedAt));
  store.shutdown();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).status, 'complete');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, 'events.jsonl')).mode & 0o777, 0o600);
  }
});

test('sequence gaps, missing terminal ACK, disk cap and source issues cannot become complete', async () => {
  for (const kind of ['gap', 'no-ack', 'no-terminal', 'disk-cap', 'issue', 'shutdown']) {
    const store = createCaptureStore(), dir = directory(), m = store.start(dir, 'zen', 5, kind === 'disk-cap' ? 1024 : undefined);
    const e = (sequence: number, method = 'capture.scope', params: unknown = {}) => ({ sequence, method, params, observedAt: new Date().toISOString() });
    if (kind === 'gap') assert.throws(() => store.append(m.captureID, e(2)), /sequence gap/);
    else if (kind === 'disk-cap') assert.throws(() => store.append(m.captureID, e(1, 'test', 'x'.repeat(2000))), /limit/);
    else if (kind === 'issue') store.append(m.captureID, e(1, 'capture.issue', { reason: 'body unavailable' }));
    else store.append(m.captureID, e(1));
    if (kind === 'shutdown') store.shutdown();
    else store.finish(m.captureID, kind === 'no-ack' ? undefined : store.forTab(5)!.lastSequence);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).status, 'incomplete', kind);
  }
});

test('credentials are removed before persistence, structured text bodies remain usable', async () => {
  const store = createCaptureStore(), dir = directory(), m = store.start(dir, 'chrome', 7);
  const capture = createCapture(m.captureID, async (id, e) => store.append(id, e));
  capture.push('Network.requestWillBeSent', {
    request: { url: 'https://example.test/?apikey=secret-query', headers: { Cookie: 'secret-cookie', Authorization: 'secret-auth', Accept: 'application/json' }, postData: '{"token":"secret-body","value":42}' },
    associatedCookies: [{ cookie: { value: 'secret-associated' } }],
  });
  capture.push('capture.body', { mimeType: 'application/json', body: Buffer.from('{"access_token":"secret-base64","ok":true}').toString('base64'), base64Encoded: true });
  capture.push('network.beforeRequestSent', { request: { headers: [{ name: 'Cookie', value: { type: 'string', value: 'secret-bidi' } }] } });
  const ack = await capture.finish(); store.finish(m.captureID, ack.lastSequence);
  const text = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.ok(!text.includes('secret-'));
  const body = JSON.parse(text.split('\n')[1]!).params;
  assert.ok(!Buffer.from(body.body, 'base64').toString().includes('secret-base64'));
  assert.equal(JSON.parse(JSON.parse(text.split('\n')[0]!).params.request.postData).value, 42);
  assert.deepEqual(redactCapture({ headers: { Accept: 'text/plain' } }), { headers: { Accept: 'text/plain' } });
  assert.equal((redactCapture({ body: '{  "value": 42 }' }) as { body: string }).body, '{  "value": 42 }');
  assert.equal((redactCapture({ base64Encoded: true, body: 'e30=', mimeType: 'application/json', headers: { Cookie: 'secret' } }) as { headers: { Cookie: string } }).headers.Cookie.includes('secret'), false);
});

test('an archive cannot overwrite an existing directory or accept an event after stop', () => {
  const store = createCaptureStore(), dir = directory(), m = store.start(dir, 'zen', 5);
  assert.throws(() => store.start(dir, 'zen', 6), /EEXIST/);
  store.finish(m.captureID);
  assert.throws(() => store.append(m.captureID, { sequence: 1, observedAt: '', method: 'x', params: {} }), /closed/);
});
