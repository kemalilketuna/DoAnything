import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { ERR, RAN, unwrapEval, wrapEval } from './evalcode.ts';

const run = (code: string, ctx = vm.createContext({})) => vm.runInContext(wrapEval(code), ctx);

test('completion values are kept', () => {
  assert.equal(run('1+1'), 2);
  assert.equal(run('null'), null);
  assert.equal(run('let a = 1'), undefined);
  assert.equal(run('1 // comment'), 1);
});

test('let does not persist between evals', () => {
  const ctx = vm.createContext({});
  assert.equal(run('let q=1; q', ctx), 1);
  assert.equal(run('let q=1; q', ctx), 1);
});

test('a throw becomes the ERR object, then an Error with the text', () => {
  const r = run("throw new Error('x')") as Record<string, string>;
  assert.match(r[ERR]!, /Error: x/);
  assert.throws(() => unwrapEval(r), /Error: x/);
  assert.equal(unwrapEval(null), null);
});

test('a parse error never runs, so the RAN flag stays unset', () => {
  const ctx = vm.createContext({});
  assert.throws(() => run('let q=1; let q=2', ctx), { name: 'SyntaxError' });
  assert.equal((ctx as Record<string, unknown>)[RAN], undefined);
  run('1', ctx);
  assert.equal((ctx as Record<string, unknown>)[RAN], 1);
});
