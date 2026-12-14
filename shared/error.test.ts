import assert from 'node:assert/strict';
import test from 'node:test';
import { isBug } from './error.ts';

test('isBug: only TypeError, ReferenceError and RangeError are bugs', () => {
  for (const e of [new TypeError('x'), new ReferenceError('x'), new RangeError('x')]) assert.equal(isBug(e), true);
  for (const e of [new Error('x'), new SyntaxError('x'), 'x', undefined]) assert.equal(isBug(e), false);
});
