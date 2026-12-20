import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowEvent } from './ratelimit.ts';

test('allows max per window, then refuses, then recovers', () => {
  const t: number[] = [];
  assert.deepEqual([0, 1, 2, 3].map((n) => allowEvent(t, n)), [true, true, true, false]);
  assert.equal(allowEvent(t, 60_000), true);
});

test('allowKeyed: per key, refuses past max, drops expired keys', async () => {
  const { allowKeyed } = await import('./ratelimit.ts');
  const m = new Map<string, number[]>();
  for (let i = 0; i < 2; i++) assert.equal(allowKeyed(m, 'a', 0, 2), true);
  assert.equal(allowKeyed(m, 'a', 1, 2), false);
  assert.equal(allowKeyed(m, 'b', 1, 2), true);
  assert.equal(allowKeyed(m, 'b', 70_000, 2), true);
  assert.deepEqual([...m.keys()], ['b']);
});
