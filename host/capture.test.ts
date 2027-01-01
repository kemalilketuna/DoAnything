import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createCapture } from '../shared/capture.ts';
import { createCaptures, redactEvent } from './capture.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'da-capture-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const dir = () => path.join(root, `run${++n}`);
const manifest = (d: string) => JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8'));
const events = (d: string) => fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const ev = (sequence: number, method = 'x', params: unknown = {}) => ({ sequence, observedAt: '', method, params });
function begin(max?: number) {
  const c = createCaptures('chrome', max), d = dir(), key = c.start(d);
  c.started(key, { tabId: 5, url: 'https://a.com/?token=abc' });
  return { c, d, key };
}

test('more events than the ring buffers hold are all on disk, in order, in files only the user can read', async () => {
  const { c, d, key } = begin();
  assert.equal(manifest(d).status, 'recording');
  const cap = createCapture(key, c.append);
  for (let i = 0; i < 3000; i++) cap.push('Network.requestWillBeSent', { requestId: String(i) });
  cap.read('7', 'responseBody', async () => { throw new Error('evicted'); });
  await cap.finish();
  assert.deepEqual(events(d).map((e) => e.sequence), Array.from({ length: 3002 }, (_, i) => i + 1));
  const m = manifest(d);
  assert.deepEqual([m.status, m.events, m.missing, m.issues, m.tabId, m.url], ['complete', 3002, 1, [], 5, 'https://a.com/?token=<redacted 3 chars>']);
  assert.equal(m.bytes, fs.statSync(path.join(d, 'events.jsonl')).size);
  assert.equal(c.of(5)!.status, 'complete');
  if (process.platform !== 'win32') assert.deepEqual([d, path.join(d, 'events.jsonl'), path.join(d, 'manifest.json')].map((f) => fs.statSync(f).mode & 0o777), [0o700, 0o600, 0o600]);
});

test('a gap, a full disk quota, a lost event, a cut-off and a host that stops are incomplete, and say why', () => {
  const cases: [RegExp, (c: ReturnType<typeof createCaptures>, key: string) => void][] = [
    [/events 2 to 2 were lost/, (c, k) => { assert.equal(c.append(k, ev(1)), true); assert.equal(c.append(k, ev(3)), false); assert.equal(c.append(k, ev(4)), true); }],
    [/limit of 1000 bytes/, (c, k) => assert.equal(c.append(k, ev(1, 'x', 'y'.repeat(2000))), false)],
    [/Runtime\.x: too large/, (c, k) => { c.append(k, ev(1, 'capture.lost', { method: 'Runtime.x', reason: 'too large' })); c.append(k, ev(2, 'capture.stopped')); }],
    [/the tab was closed/, (c, k) => c.append(k, ev(1, 'capture.stopped', { reason: 'the tab was closed', unread: 2 }))],
    [/the connection to the browser ended/, (c) => c.shutdown()],
  ];
  for (const [why, run] of cases) {
    const { c, d, key } = begin(1000);
    run(c, key);
    const m = manifest(d);
    assert.equal(m.status, 'incomplete', String(why));
    assert.match(m.issues[0], why);
    assert.ok(m.endedAt);
  }
});

test('an existing folder is never written to; a start that failed leaves none behind', () => {
  const { c, d } = begin();
  assert.throws(() => c.start(d), /EEXIST/);
  assert.throws(() => c.start('run'), /absolute/);
  const again = dir();
  c.failed(c.start(again), 'no such tab');
  assert.equal(fs.existsSync(again), false);
  c.shutdown();
});

test('no secret reaches the disk, wherever the protocol puts it', () => {
  const S = 'S3CR3T';
  const b64 = (s: string) => Buffer.from(s, 'latin1').toString('base64');
  const out = redactEvent({
    request: { url: `https://a.com/access-token/${S}/x?apikey=${S}`, urlFragment: `#state=${S}&a=1`, headers: { Cookie: S, Authorization: S, Accept: 'application/json' }, postData: `{"token":"${S}","value":42}`, postDataEntries: [{ bytes: b64(S) }] },
    associatedCookies: [{ cookie: { value: S } }], headersText: `Set-Cookie: ${S}`,
    response: { headers: { 'set-cookie': S, location: `/cb?code=${S}` } },
    args: [{ type: 'string', value: `sent password=${S} Bearer ${S}${S}${S}` }, { preview: { properties: [{ name: 'token', value: S }, { name: 'n', value: '1' }] } }, { ownProperties: { secret: { value: S } } }],
  });
  assert.doesNotMatch(JSON.stringify(out), /S3CR3T/);
  const o = out as any;
  assert.equal(o.request.headers.Accept, 'application/json');
  assert.match(o.request.postData, /"value":42/);
  assert.equal(o.args[1].preview.properties[1].value, '1');
  const body = (mimeType: string, s: string) => Buffer.from((redactEvent({ base64Encoded: true, mimeType, body: b64(s) }) as any).body, 'base64').toString('latin1');
  assert.equal(body('application/json', `{"access_token":"${S}","ad":"\xfe"}`), '{"access_token":"<redacted 8 chars>","ad":"\xfe"}');
  for (const type of ['application/octet-stream', 'undefined', 'image/svg+xml', 'audio/mpegurl']) assert.doesNotMatch(body(type, `{"token":"${S}"}`), /S3CR3T/, type);
  const frame = redactEvent({ response: { opcode: 2, payloadData: b64(`\x00\xff{"token":"${S}"}`) } }) as any;
  assert.equal(Buffer.from(frame.response.payloadData, 'base64').toString('latin1'), '\x00\xff{"token":"<redacted 8 chars>"}');
  assert.equal(body('image/png', `\x89 key=${S}`), `\x89 key=${S}`); // a picture stays as it is
});
