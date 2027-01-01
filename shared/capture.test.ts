import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCapture, type CaptureEvent } from './capture.ts';
import { OP_RESULT_MAX } from './protocol.ts';

const start = (drainMs?: number) => {
  const got: CaptureEvent[] = [];
  return { got, cap: createCapture('k', (_, e) => void got.push(e), drainMs), names: () => got.map((e) => e.method) };
};

test('finish waits for the bodies being read; numbers have no gap; nothing comes after the end', async () => {
  const { cap, got, names } = start();
  let body!: (b: object) => void;
  cap.push('Network.loadingFinished', { requestId: '1' });
  cap.read('1', 'responseBody', () => new Promise((r) => (body = r)));
  const done = cap.finish();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(names(), ['Network.loadingFinished']);
  body({ body: 'x' });
  await done;
  cap.push('late', {});
  cap.end('again');
  assert.deepEqual(names(), ['Network.loadingFinished', 'capture.responseBody', 'capture.stopped']);
  assert.deepEqual(got.map((e) => e.sequence), [1, 2, 3]);
  assert.deepEqual(got.at(-1)!.params, { unread: 0 });
});

test('what cannot be had is said: a body that fails, one that never comes, an event over the size limit', async () => {
  const { cap, got, names } = start(5);
  cap.read('1', 'responseBody', async () => { throw new Error('evicted'); });
  cap.read('2', 'responseBody', () => new Promise(() => {}));
  cap.push('Runtime.consoleAPICalled', 'x'.repeat(OP_RESULT_MAX + 1));
  await cap.finish();
  assert.deepEqual(names().sort(), ['capture.lost', 'capture.missing', 'capture.stopped']);
  assert.deepEqual(got.find((e) => e.method === 'capture.missing')!.params, { requestId: '1', part: 'responseBody', reason: 'evicted' });
  assert.deepEqual(got.at(-1)!.params, { unread: 1 });
});

test('a cut-off ends at once with its reason', () => {
  const { cap, got } = start();
  cap.read('1', 'responseBody', () => new Promise(() => {}));
  cap.end('the tab was closed');
  assert.deepEqual(got.map((e) => [e.method, e.params]), [['capture.stopped', { reason: 'the tab was closed', unread: 1 }]]);
});
