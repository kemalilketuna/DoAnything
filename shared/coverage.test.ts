import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCoverage, HIT_CAP, type CoverageHit } from './coverage.ts';

const hit = (name: string, url: string, line: number, n: number): CoverageHit => ({ name, url, line, col: 7, n });

test('sorted by url then position, (anonymous) for an empty name', () => {
  const out = formatCoverage([hit('b', 'https://b.js', 1, 1), hit('', 'https://a.js', 30, 2), hit('onClick', 'https://a.js', 4, 3)]);
  assert.equal(out, 'onClick https://a.js:4:7 3\n(anonymous) https://a.js:30:7 2\nb https://b.js:1:7 1');
});

test('the cap prints as 20+', () => {
  assert.equal(HIT_CAP, 20);
  assert.equal(formatCoverage([hit('a', 'u', 1, 19), hit('b', 'u', 2, 20), hit('c', 'u', 3, 25)]), 'a u:1:7 19\nb u:2:7 20+\nc u:3:7 20+');
});

test('maxLines overflow', () => {
  const hits = [3, 1, 2].map((l) => hit('f', 'u', l, 1));
  assert.equal(formatCoverage(hits, { maxLines: 2 }), 'f u:1:7 1\nf u:2:7 1\n… 1 more');
});

test('notes come last, also after the overflow line and the empty message', () => {
  assert.equal(formatCoverage([hit('f', 'u', 1, 1), hit('g', 'u', 2, 1)], { maxLines: 1, notes: ['note'] }), 'f u:1:7 1\n… 1 more\nnote');
  assert.equal(formatCoverage([], { notes: ['note'] }), '(no functions ran)\nnote');
});

test('functions of one minified line are told apart and sorted by column', () => {
  assert.equal(formatCoverage([{ ...hit('b', 'u', 1, 1), col: 90 }, { ...hit('a', 'u', 1, 2), col: 8 }]), 'a u:1:8 2\nb u:1:90 1');
});

test('empty', () => {
  assert.equal(formatCoverage([]), '(no functions ran)');
});
