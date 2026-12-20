import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_FRAME } from '../shared/framing.ts';
import { connectRdp, createRdp, RdpRefused, type Transport } from './rdp.ts';

const enc = (o: object) => { const b = JSON.stringify(o); return Buffer.from(`${Buffer.byteLength(b)}:${b}`); };

const fake = async () => {
  const sent: any[] = [];
  let closed = 0;
  const t: Transport = {
    write: (b) => { const s = b.toString(); sent.push(JSON.parse(s.slice(s.indexOf(':') + 1))); },
    close: () => { closed++; },
  };
  const { ready } = createRdp(t);
  const push = (o: object) => t.ondata!(enc(o));
  push({ from: 'root', applicationType: 'browser' });
  return { t, sent, push, rdp: await ready, closed: () => closed };
};

test('exposes the root hello', async () => {
  assert.equal((await fake()).rdp.hello.applicationType, 'browser');
});

test('frames split across chunks and several in one chunk', async () => {
  const { t, rdp, push } = await fake();
  const got: string[] = [];
  rdp.on('e', (p) => got.push(p.n));
  const all = Buffer.concat([enc({ type: 'e', from: 'a', n: 'é1' }), enc({ type: 'e', from: 'a', n: '2' })]);
  for (let i = 0; i < all.length; i += 3) t.ondata!(all.subarray(i, i + 3)); // also splits inside the multibyte char
  assert.deepEqual(got, ['é1', '2']);
  t.ondata!(Buffer.concat([enc({ type: 'e', n: '3' }), enc({ type: 'e', n: '4' })]));
  assert.deepEqual(got, ['é1', '2', '3', '4']);
  push({});
});

test('a large frame in many small chunks is parsed once, when complete', async () => {
  const { t, rdp } = await fake();
  const got: number[] = [];
  rdp.on('e', (p) => got.push(p.n.length));
  const all = enc({ type: 'e', from: 'a', n: 'x'.repeat(200_000) });
  for (let i = 0; i < all.length; i += 7) t.ondata!(all.subarray(i, i + 7));
  assert.deepEqual(got, [200_000]);
});

test('one outstanding request per actor, replies in order; other actors run in parallel', async () => {
  const { rdp, sent, push } = await fake();
  const a1 = rdp.request('a', 'x'), a2 = rdp.request('a', 'y', { k: 1 }), b1 = rdp.request('b', 'z');
  assert.deepEqual(sent, [{ to: 'a', type: 'x' }, { to: 'b', type: 'z' }]);
  push({ from: 'a', r: 1 });
  assert.deepEqual(sent[2], { to: 'a', type: 'y', k: 1 });
  push({ from: 'b', r: 3 });
  push({ from: 'a', r: 2 });
  assert.deepEqual([(await a1).r, (await a2).r, (await b1).r], [1, 2, 3]);
});

test('error reply rejects with "<error>: <message>" and the queue moves on', async () => {
  const { rdp, push } = await fake();
  const p = rdp.request('a', 'x'), q = rdp.request('a', 'y');
  push({ from: 'a', error: 'noSuchActor', message: 'gone' });
  await assert.rejects(p, { message: 'noSuchActor: gone' });
  push({ from: 'a', ok: 1 });
  assert.equal((await q).ok, 1);
});

test('events (with a type) are not replies, even while a request is pending; unsubscribe works', async () => {
  const { rdp, push } = await fake();
  const got: any[] = [];
  const off = rdp.on('evaluationResult', (p) => got.push(p));
  const p = rdp.request('c', 'evaluateJSAsync', { text: '1' });
  push({ from: 'c', type: 'evaluationResult', resultID: 'r' });
  push({ from: 'c', resultID: 'r' });
  assert.equal((await p).resultID, 'r');
  assert.equal(got.length, 1);
  off();
  push({ from: 'c', type: 'evaluationResult' });
  assert.equal(got.length, 1);
});

test('oneway sends without waiting or queueing', async () => {
  const { rdp, sent } = await fake();
  rdp.request('w', 'watch').catch(() => {});
  rdp.oneway('w', 'unwatchResources', { resourceTypes: ['x'] });
  assert.deepEqual(sent.map((m) => m.type), ['watch', 'unwatchResources']);
});

test('timeout rejects; a late reply is not given to the next request', async () => {
  const { rdp, push } = await fake();
  const slow = rdp.request('a', 'slow', {}, 10);
  const next = rdp.request('a', 'next');
  await assert.rejects(slow, { message: 'RDP slow timed out' });
  push({ from: 'a', late: 1 });
  push({ from: 'a', next: 1 });
  assert.equal((await next).next, 1);
});

test('a queued request that times out is dropped without desyncing', async () => {
  const { rdp, push } = await fake();
  const first = rdp.request('a', 'one');
  await assert.rejects(rdp.request('a', 'two', {}, 5), { message: 'RDP two timed out' });
  const third = rdp.request('a', 'three');
  push({ from: 'a', n: 1 });
  push({ from: 'a', n: 3 });
  assert.equal((await first).n, 1);
  assert.equal((await third).n, 3);
});

test('close rejects pending and later requests, and is idempotent', async () => {
  const { rdp, closed } = await fake();
  const p = rdp.request('a', 'x'), q = rdp.request('a', 'y');
  rdp.close();
  rdp.close();
  await assert.rejects(p, { message: 'RDP connection closed' });
  await assert.rejects(q, { message: 'RDP connection closed' });
  await assert.rejects(rdp.request('a', 'z'), { message: 'RDP connection closed' });
  assert.equal(closed(), 1);
});

test('transport close rejects pending', async () => {
  const { rdp, t } = await fake();
  const p = rdp.request('a', 'x');
  t.onclose!();
  await assert.rejects(p, { message: 'RDP connection closed' });
});

test('oversize frame closes the connection', async () => {
  const { rdp, t, closed } = await fake();
  const p = rdp.request('a', 'x');
  t.ondata!(Buffer.from(`${MAX_FRAME + 1}:`));
  await assert.rejects(p, /frame too large.*connection closed/i); // the session resets on this text
  assert.equal(closed(), 1);
  await assert.rejects(rdp.request('a', 'y'), /connection closed/);
});

test('malformed frames close the connection', async () => {
  for (const bad of ['abc:{}', '123456789012345', '5:{nope', '2:[]']) {
    const { rdp, t } = await fake();
    const p = rdp.request('a', 'x');
    t.ondata!(Buffer.from(bad));
    await assert.rejects(p, /malformed|closed/, bad);
  }
});

test('connectRdp: refused and missing socket are RdpRefused', async () => {
  await assert.rejects(connectRdp('/nonexistent/rdp.sock'), RdpRefused);
});
