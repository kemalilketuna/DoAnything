import { test } from 'node:test';
import assert from 'node:assert/strict';
import { functionStarts } from './functions.ts';

const at = (src: string) => functionStarts(src, 100).starts.map((s) => `${s.name}@${s.line}:${s.column}`);
// the character a start points at, so tests read as source
const chars = (src: string) => {
  const lines = src.split(/\r\n|\n|\r|\u2028|\u2029/);
  return functionStarts(src, 100).starts.map((s) => lines[s.line]!.slice(s.column, s.column + 1));
};

test('declarations, expressions and arrows are named and start inside the braces', () => {
  const src = 'function a(){x}\nconst b = function(){y};\nlet c = () => {z};\nvar d = async () => 1;\nfunction* g(){}';
  assert.deepEqual(at(src), ['a@0:13', 'b@1:21', 'c@2:15', 'd@3:20', 'g@4:14']);
  assert.deepEqual(chars(src), ['x', 'y', 'z', '1', '}']);
});

test('function expression names beat bindings; anonymous stays empty', () => {
  assert.deepEqual(at('const a = function inner(){};(function(){})();[1].map(() => 2)').map((s) => s.split('@')[0]), ['inner', '', '']);
});

test('object and class members, getters and setters, assignments', () => {
  const src = 'const o = { m(){}, get g(){return 1}, set g(v){}, "q r": function(){}, [k]: () => 1, a: () => {} };\n' +
    'class C { m(){} static s(){} #p(){} f = () => 1; get x(){return 1} constructor(){} }\n' +
    'o.p.q = function(){}; x = () => 1;';
  assert.deepEqual(at(src).map((s) => s.split('@')[0]), ['m', 'g', 'g', 'q r', '', 'a', 'm', 's', '#p', 'f', 'x', 'constructor', 'q', 'x']);
});

test('nested functions come in source order', () => {
  const src = 'function a(){ const b = () => { function c(){} }; return function(){}; }';
  assert.deepEqual(at(src).map((s) => s.split('@')[0]), ['a', 'b', 'c', '']);
});

test('module syntax falls back to module parsing', () => {
  const r = functionStarts('import x from "y";\nexport default function f(){}\nexport const g = () => {};', 100);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.starts.map((s) => s.name), ['f', 'g']);
});

test('hashbang is allowed', () => {
  assert.deepEqual(at('#!/usr/bin/env node\nfunction a(){}'), ['a@1:13']);
});

test('CRLF, CR and non-ASCII: lines and UTF-16 columns', () => {
  const src = 'var s = "😀é";\r\nfunction a(){z}\r\rvar t = "😀"; function b(){w}\u2028function c(){v}';
  assert.deepEqual(chars(src), ['z', 'w', 'v']);
  const [a, b, c] = functionStarts(src, 100).starts;
  assert.deepEqual([a!.line, b!.line, c!.line], [1, 3, 4]);
  assert.equal(b!.column, 'var t = "😀"; function b(){'.length);
});

test('a parse error is returned, not thrown', () => {
  const r = functionStarts('function (', 100);
  assert.deepEqual(r.starts, []);
  assert.match(r.error!, /Unexpected/);
});

test('max truncates; exactly max is not truncated', () => {
  const src = 'function a(){}function b(){}function c(){}';
  assert.deepEqual(functionStarts(src, 2), { starts: functionStarts(src, 2).starts, truncated: true });
  assert.equal(functionStarts(src, 2).starts.length, 2);
  assert.equal(functionStarts(src, 3).truncated, false);
});

test('deep nesting does not overflow our walk', () => {
  const src = '(function(){'.repeat(100) + '})'.repeat(100);
  assert.equal(functionStarts(src, 10000).starts.length, 100);
});
