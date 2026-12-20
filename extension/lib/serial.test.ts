import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coalesce, makeSerial } from './serial.ts';

const tick = () => new Promise((r) => setTimeout(r, 5));

test('serial runs jobs one at a time, in order, and survives a failure', async () => {
  const run = makeSerial();
  const log: string[] = [];
  const a = run(async () => (log.push('a1'), await tick(), log.push('a2')));
  const b = run(async () => (log.push('b'), Promise.reject(new Error('boom'))));
  const c = run(async () => log.push('c'));
  await a;
  await assert.rejects(b, /boom/);
  await c;
  assert.deepEqual(log, ['a1', 'a2', 'b', 'c']);
});

test('coalesce: calls during a run share one more run that starts after them', async () => {
  let runs = 0;
  let active = 0;
  let maxActive = 0;
  const seen: number[] = [];
  let state = 0;
  const apply = coalesce(async () => {
    runs++;
    active++;
    maxActive = Math.max(maxActive, active);
    seen.push(state);
    await tick();
    active--;
  });
  const first = apply();
  state = 1;
  const p2 = apply();
  state = 2;
  const p3 = apply();
  await Promise.all([first, p2, p3]);
  assert.equal(runs, 2);
  assert.equal(maxActive, 1);
  assert.deepEqual(seen, [0, 2]); // the second run saw the latest state
  await apply();
  assert.equal(runs, 3);
});

test('coalesce: a failed run rejects its callers but the next call still runs', async () => {
  let n = 0;
  const apply = coalesce(async () => {
    if (n++ === 0) throw new Error('first');
  });
  await assert.rejects(apply(), /first/);
  await apply();
  assert.equal(n, 2);
});
