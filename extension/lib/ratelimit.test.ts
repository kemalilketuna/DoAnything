import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowEvent } from './ratelimit.ts';

test('allows max per window, then refuses, then recovers', () => {
  const t: number[] = [];
  assert.deepEqual([0, 1, 2, 3].map((n) => allowEvent(t, n)), [true, true, true, false]);
  assert.equal(allowEvent(t, 60_000), true);
});
