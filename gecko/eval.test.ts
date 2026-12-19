import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evalIn, evalString } from './eval.ts';
import { fakeRdp, type FakeTab } from './fakerdp.ts';

const tab = (page: Record<string, unknown> = { setTimeout }): FakeTab => ({ actor: 't1', url: 'http://a/', browsingContextID: 1, page });
const setup = (page?: Record<string, unknown>) => {
  const t = tab(page);
  const f = fakeRdp([t]);
  return { ...f, t, ev: (js: string, ms?: number) => evalIn(f.rdp, 'con:t1', js, ms) };
};

test('values come back as da eval prints them: strings, numbers, booleans, null, objects, arrays, undefined', async () => {
  const { ev } = setup();
  assert.equal(await ev('"hi"'), 'hi');
  assert.equal(await ev('1 + 1'), 2);
  assert.equal(await ev('1 > 2'), false);
  assert.equal(await ev('null'), null);
  assert.deepEqual(await ev('({ a: 1, b: [1, "x"], c: { d: null } })'), { a: 1, b: [1, 'x'], c: { d: null } });
  assert.deepEqual(await ev('[1, 2, 3].map((x) => x * 2)'), [2, 4, 6]);
  assert.equal(await ev('undefined'), undefined);
  assert.equal(await ev('void 0'), undefined);
});

test('promises are awaited; a rejection and a thrown error are Errors with the browser text', async () => {
  const { ev } = setup();
  assert.deepEqual(await ev('new Promise((r) => setTimeout(() => r({ ok: 1 }), 20))'), { ok: 1 });
  await assert.rejects(ev('Promise.reject(new TypeError("nope"))'), { message: 'TypeError: nope' });
  await assert.rejects(ev('(() => { throw new RangeError("deep"); })()'), { message: 'RangeError: deep' });
  await assert.rejects(ev('missing.thing'), /ReferenceError: missing is not defined/);
  await assert.rejects(ev('1 +'), /SyntaxError/);
  await assert.rejects(ev('({ self: null, big: 1n })'), /BigInt/); // not JSON-able: an error, not a fake result
});

// the slots of finished evaluations in the page; the one counting them is the single live one
const SLOTS = 'Object.getOwnPropertySymbols(globalThis).filter((s) => String(s).includes("doanything.eval")).length';

test('a result that never comes times out clearly and leaves no slot in the page', async () => {
  const { ev } = setup();
  await assert.rejects(ev('new Promise(() => {})', 150), /evaluation timed out after 150 ms/);
  await assert.rejects(ev('Promise.reject(1)'), /1/);
  assert.equal(await ev(SLOTS), 1);
});

test('long results are read back in pieces; the slot is deleted after every run', async () => {
  const { ev, rdp, calls } = setup();
  const big = await ev('"x".repeat(25000)') as string;
  assert.equal(big.length, 25000);
  assert.ok(calls.some((c) => c[1] === 'substring'));
  assert.equal(await evalString(rdp, 'con:t1', '"y".repeat(20000)'), 'y'.repeat(20000));
  assert.equal(await evalString(rdp, 'con:t1', '5'), undefined);
  assert.equal(await ev(SLOTS), 1);
});
