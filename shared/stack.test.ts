import test from 'node:test';
import assert from 'node:assert/strict';
import { formatStack, topFrame } from './stack.ts';

const fr = (functionName: string, lineNumber: number) => ({ functionName, url: 'https://a.com/a.js', lineNumber, columnNumber: 0 });
const stack = { callFrames: [fr('a', 0), fr('', 1)], parent: { description: 'Promise.then', callFrames: [fr('b', 5)] } };

test('formats frames with 1-based positions and async parents', () => {
  assert.deepEqual(formatStack(stack), ['a https://a.com/a.js:1:1', '(anonymous) https://a.com/a.js:2:1', '-- Promise.then --', 'b https://a.com/a.js:6:1']);
});

test('max counts frames only', () => {
  assert.deepEqual(formatStack(stack, 2), ['a https://a.com/a.js:1:1', '(anonymous) https://a.com/a.js:2:1']);
  assert.deepEqual(formatStack(undefined), []);
});

test('topFrame prefers stack, falls back to parser url', () => {
  assert.equal(topFrame({ type: 'script', stack }), 'a https://a.com/a.js:1:1');
  assert.equal(topFrame({ type: 'parser', url: 'https://a.com/', lineNumber: 3 }), 'https://a.com/:4');
  assert.equal(topFrame({ type: 'other' }), undefined);
});
