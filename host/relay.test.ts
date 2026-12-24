import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from './relay.ts';

function setup({ isChromium = true, driver = undefined as any, timeoutMs = 1000 } = {}) {
  const sent: any[] = [];
  const replies: [string, any][] = [];
  const relay = createRelay<string>({
    send: (m) => sent.push(m),
    reply: (s, m) => replies.push([s, m]),
    timeoutMs,
    isChromium,
    driver: async () => driver,
  });
  return { relay, sent, replies };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('a request is forwarded with a host id and settled with the cli id', () => {
  const { relay, sent, replies } = setup();
  relay.request('a', { id: 'cli1', op: 'tabs' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op, 'tabs');
  relay.onReply(sent[0].id, { ok: true, result: 5 });
  assert.deepEqual(replies, [['a', { ok: true, result: 5, id: 'cli1' }]]);
  relay.onReply(sent[0].id, { ok: true }); // already settled
  assert.equal(replies.length, 1);
});

test('no answer: timeout error text', async () => {
  const { relay, replies } = setup({ timeoutMs: 10 });
  relay.request('a', { id: 1, op: 'tabs' });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(replies, [['a', { ok: false, error: 'timeout: the extension did not answer', id: 1 }]]);
});

test('pending is dropped when its socket closes', async () => {
  const { relay, sent, replies } = setup({ timeoutMs: 10 });
  relay.request('a', { id: 1, op: 'tabs' });
  relay.request('b', { id: 2, op: 'tabs' });
  relay.drop('a');
  relay.onReply(sent[0].id, { ok: true });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(replies.map(([s]) => s), ['b']);
});

test('close clears timers without replying', async () => {
  const { relay, replies } = setup({ timeoutMs: 10 });
  relay.request('a', { id: 1, op: 'tabs' });
  relay.close();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(replies.length, 0);
});

test('ask settles apart from cli ids, with its own errors', async () => {
  const { relay, sent, replies } = setup({ timeoutMs: 10 });
  relay.request('a', { id: 'c', op: 'tabs' });
  const p = relay.ask({ op: 'locate', tab: 3 });
  const askId = sent[1].id;
  assert.notEqual(askId, sent[0].id);
  relay.onReply(askId, { ok: true, result: { x: 1 } as any });
  assert.deepEqual(await p, { x: 1 });
  assert.equal(replies.length, 0);
  const q = relay.ask({ op: 'locate', tab: 4 });
  relay.onReply(sent[2].id, { ok: false });
  await assert.rejects(q, /the extension failed/);
  await assert.rejects(relay.ask({ op: 'locate', tab: 5 }), /timeout: the extension did not answer/);
});

test('gecko: devtools ops go to the driver, others to the extension', async () => {
  const handled: any[] = [];
  const driver = { handle: async (r: any) => (handled.push(r), r.fail ? Promise.reject(new Error('boom')) : undefined) };
  const { relay, sent, replies } = setup({ isChromium: false, driver });
  relay.request('a', { id: 1, op: 'tabs' });
  assert.equal(sent.length, 1);
  relay.request('a', { id: 2, op: 'click' });
  relay.request('a', { id: 3, op: 'click', fail: true });
  relay.request('b', { id: 4, op: 'device' });
  await tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(handled.map((h) => h.id), [2, 3, 4]);
  const byId = (x: [string, any], y: [string, any]) => x[1].id - y[1].id; // answers come in any order
  assert.deepEqual(replies.sort(byId), [['a', { ok: true, result: null, id: 2 }], ['a', { ok: false, error: 'boom', id: 3 }], ['b', { ok: true, result: null, id: 4 }]]);
});

test('chromium: devtools ops still go to the extension', () => {
  const { relay, sent } = setup();
  relay.request('a', { id: 1, op: 'click' });
  assert.equal(sent.length, 1);
});
