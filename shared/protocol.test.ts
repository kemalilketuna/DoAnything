import test from 'node:test';
import assert from 'node:assert/strict';
import { capResult, limitOpResult, EXTENSION_OPS, reloaded } from './protocol.ts';

test('op list has no duplicates and includes phase 1 + 2 ops', () => {
  assert.equal(new Set(EXTENSION_OPS).size, EXTENSION_OPS.length);
  for (const op of ['tabs', 'eval', 'shot', 'open', 'close', 'watch', 'unwatch', 'net', 'req', 'har', 'console', 'inspect', 'listeners', 'ax', 'sources', 'source', 'coverage', 'click', 'type', 'key', 'nav', 'wait']) assert.ok((EXTENSION_OPS as readonly string[]).includes(op), op);
});

test('capResult', () => {
  assert.deepEqual(capResult({ a: 1 }), { a: 1 });
  assert.equal(capResult(undefined), null);
  const r = capResult('x'.repeat(50), 10) as string;
  assert.match(r, /truncated: result was 52 chars, cap 10/);
  assert.ok(r.startsWith('"xxxxxxxxx'));
});

test('limitOpResult errors instead of truncating', () => {
  assert.deepEqual(limitOpResult({ a: 1 }, 100), { a: 1 });
  assert.equal(limitOpResult(undefined), undefined);
  assert.throws(() => limitOpResult('x'.repeat(200), 100), /result too large.*nothing was truncated/);
  assert.throws(() => limitOpResult('é'.repeat(60), 100), /result too large/); // 120 bytes, 62 chars
  assert.deepEqual(limitOpResult('é'.repeat(40), 100), 'é'.repeat(40));
});

test('reloaded waits for another document, also over failing looks, and not for ever', async () => {
  const docs: (string | Error)[] = ['old', 'old', new Error('navigating'), 'new', 'never'];
  let asked = 0, reloads = 0;
  const doc = async () => { const d = docs[asked++]!; if (d instanceof Error) throw d; return d; };
  await reloaded(doc, async () => void reloads++);
  assert.deepEqual([asked, reloads], [4, 1]);
  await reloaded(async () => 'old', async () => void reloads++, 120); // a page that never comes
  await reloaded(() => { throw new Error('no such tab'); }, async () => void reloads++);
  assert.equal(reloads, 3);
  await assert.rejects(reloaded(async () => 'old', async () => { throw new Error('refused'); }), /refused/);
});
