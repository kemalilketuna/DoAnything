import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, createFrameDecoder, createLineDecoder, MAX_FRAME } from './framing.ts';

const collect = () => {
  const got: unknown[] = [];
  return { got, d: createFrameDecoder((m) => got.push(m)) };
};

test('round-trips unicode', () => {
  const { got, d } = collect();
  const msg = { s: 'héllo 日本語 🚀' };
  d.push(encodeFrame(msg));
  assert.deepEqual(got, [msg]);
});

test('length prefix is 4-byte little-endian', () => {
  const f = encodeFrame('a'); // "a" with quotes = 3 bytes
  assert.deepEqual([...f.subarray(0, 4)], [3, 0, 0, 0]);
});

test('every split point, byte by byte', () => {
  const { got, d } = collect();
  const f = encodeFrame({ a: '日本' });
  for (const b of f) d.push(Uint8Array.of(b));
  assert.deepEqual(got, [{ a: '日本' }]);
  for (let i = 1; i < f.length; i++) {
    const c = collect();
    c.d.push(f.subarray(0, i));
    c.d.push(f.subarray(i));
    assert.deepEqual(c.got, [{ a: '日本' }]);
  }
});

test('many frames in one chunk plus a partial tail', () => {
  const { got, d } = collect();
  const frames = Array.from({ length: 500 }, (_, i) => encodeFrame({ i }));
  const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let o = 0;
  for (const f of frames) (all.set(f, o), (o += f.length));
  const extra = encodeFrame({ i: 500 });
  const chunk = new Uint8Array(all.length + 2);
  chunk.set(all);
  chunk.set(extra.subarray(0, 2), all.length);
  d.push(chunk);
  assert.equal(got.length, 500);
  d.push(extra.subarray(2));
  assert.equal(got.length, 501);
  assert.deepEqual(got[500], { i: 500 });
});

test('rejects oversize frames', () => {
  const { d } = collect();
  const h = new Uint8Array(4);
  new DataView(h.buffer).setUint32(0, MAX_FRAME + 1, true);
  assert.throws(() => d.push(h), /too large/);
});

test('large frame in 64 KB chunks', () => {
  const { got, d } = collect();
  const msg = { data: 'x'.repeat(5 * 1024 * 1024) };
  const f = encodeFrame(msg);
  for (let i = 0; i < f.length; i += 65536) d.push(f.subarray(i, i + 65536));
  assert.equal(got.length, 1);
  assert.equal((got[0] as typeof msg).data.length, msg.data.length);
});

test('line decoder joins split chunks and stops when asked', () => {
  const got: string[] = [];
  const d = createLineDecoder((l) => (got.push(l), l === 'stop'));
  d.push('{"a":');
  d.push('1}\n{"b"');
  d.push(':2}\nstop\nafter\n');
  assert.deepEqual(got, ['{"a":1}', '{"b":2}', 'stop']);
});

test('line decoder rejects an unfinished line over its limit', () => {
  const got: string[] = [];
  const d = createLineDecoder((l) => void got.push(l), 8);
  d.push('12345678\n'); // a finished line of any length is fine
  assert.throws(() => d.push('123456789'), /line too long: over 8 chars/);
  assert.deepEqual(got, ['12345678']);
});
