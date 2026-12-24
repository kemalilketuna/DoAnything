import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { formatTrace, parsePoint, readCode, splitExprs, TRACE_MAX, validHit, type TraceHit } from './trace.ts';

const on = { at: 'a.js:1:2', exprs: ['x'] };
const read = (exprs: string[], ctx: object = {}, locals = false) => JSON.parse(JSON.stringify(vm.runInNewContext(readCode(exprs, locals), ctx))) as [string, string][];
const one = (value: string, raw?: boolean, name = 'x') => formatTrace(on, [{ t: 5, values: [[name, value]] }], 5, { raw }).split('\n')[1];

test('a place: script, line, column; the script may hold colons', () => {
  assert.deepEqual(parsePoint('http://a.com:80/x.js?v=1:12:345'), { query: 'http://a.com:80/x.js?v=1', line: 12, col: 345 });
  for (const bad of ['app.js', 'app.js:3', 'app.js:0:1', 'app.js:1:0', ':1:2']) assert.throws(() => parsePoint(bad), /--at must look like/);
});

test('expressions split at top-level commas only', () => {
  assert.deepEqual(splitExprs('userId, f(a, b), { c, d: [1, 2] }, "x, y", `a\\`,b`'), ['userId', 'f(a, b)', '{ c, d: [1, 2] }', '"x, y"', '`a\\`,b`']);
  assert.throws(() => splitExprs(' , '), /give an expression/);
  assert.throws(() => splitExprs('a,'.repeat(11)), /at most 10/);
});

test('values are read as text; one that throws does not lose the others', () => {
  const ctx = vm.createContext({});
  vm.runInContext('var o = { a: 1, s: "q\\"q", n: null, u: undefined, f: function go() {}, l: [1, [2]], d: new Date(0), m: new Map([["k", 1]]), z: new Set([1]), b: new Uint8Array(3) }; o.self = o; class P { constructor() { this.v = 1n } } var p = new P(), v = 3, e = 4;', ctx);
  assert.deepEqual(read(['o', 'p', 'nope', 'v', 'e'], ctx), [
    ['o', '{"a": 1, "s": "q\\"q", "n": null, "u": undefined, "f": ƒ go, "l": [1, [2]], "d": Thu Jan 01 1970 00:00:00 GMT+0000 (Coordinated Universal Time), "m": Map {"k": 1}, "z": Set [1], "b": Uint8Array [0, 0, 0], "self": (circular)}'.replace(/Thu .*?\)/, String(new Date(0)))],
    ['p', 'P {"v": 1n}'],
    ['nope', '(threw ReferenceError: nope is not defined)'],
    ['v', '3'], ['e', '4'],
  ]);
});

test('a getter of the page is never called; locals without a value are left out', () => {
  const ctx = vm.createContext({});
  vm.runInContext('var ran = 0, o = { get g() { ran++; return 1 } }, later;', ctx);
  assert.equal(read(['o'], ctx)[0]![1], '{"g": (getter)}');
  assert.equal(vm.runInContext('ran', ctx), 0);
  assert.deepEqual(read(['later', 'ran', 'missing'], ctx, true).map((x) => x[0]), ['ran']);
});

test('huge and deep values stay small and well-formed', () => {
  const ctx = vm.createContext({});
  vm.runInContext('var big = { a: Array.from({ length: 1e5 }, () => "x".repeat(1e4)) }, deep = {}; for (let i = 0, d = deep; i < 1e3; i++) d = d.d = {};', ctx);
  const [big, deep] = read(['big', 'deep'], ctx);
  assert.ok(big![1].length < 20_000, String(big![1].length));
  assert.match(big![1], /… 99980 more/);
  assert.equal(deep![1], '{"d": {"d": {"d": {"d": Object {…}}}}}');
});

test('secrets are masked by the expression, by key and in JSON inside a string; --raw shows them', () => {
  assert.equal(one('"abc"', false, 'payload.token'), '  payload.token = <redacted 5 chars>');
  assert.equal(one('["abc"]', false, 'token'), '  token = <redacted 7 chars>');
  assert.equal(one('undefined', false, 'token'), '  token = undefined');
  assert.equal(one('{"id": 1, "token": "abc"}', false, 'session'), '  session = {"id": 1, "token": "<redacted 5 chars>"}');
  const body = JSON.stringify(JSON.stringify({ token: 'abc', password: 'hunter2', n: 1 }));
  assert.doesNotMatch(one(body)!, /abc|hunter2/);
  assert.match(one(body)!, /\\"n\\":1/);
  assert.match(one(body, true)!, /hunter2/);
  assert.doesNotMatch(one('"https://a.com/?token=abc"')!, /abc/);
});

test('a secret cut short by the size limit is still masked', () => {
  const [[, v]] = read(['o'], { o: { body: JSON.stringify({ token: 'S3CR3T'.repeat(200) }), token: 'S3CR3T'.repeat(200) } }) as [[string, string]];
  assert.match(v, /S3CR3T/);
  assert.doesNotMatch(one(v)!, /S3CR3T/);
});

test('hits: order, time, chain with async parents, at most 5 frames', () => {
  const f = (functionName: string) => ({ functionName, url: 'https://a.com/a.js', lineNumber: 0, columnNumber: 9 });
  const hit = validHit({ t: 130, what: 'https://a.com/api?token=abc', values: [['id', '1']], stack: { callFrames: [f('a'), f('')], parent: { description: 'setTimeout', callFrames: [f('b'), f('c'), f('d'), f('e')] } } })!;
  assert.equal(formatTrace({ xhr: 'api' }, [hit, { t: 110, values: [] }], 100), [
    '#1  +10 ms', '#2  +30 ms  https://a.com/api?token=<redacted 3 chars>', '  id = 1',
    '  at a https://a.com/a.js:1:10', '  at (anonymous) https://a.com/a.js:1:10', '  -- setTimeout --', '  at b https://a.com/a.js:1:10', '  at c https://a.com/a.js:1:10', '  at d https://a.com/a.js:1:10',
  ].join('\n'));
});

test('no records says why; a full trace says it stopped', () => {
  assert.match(formatTrace(on, [], 0), /did not run/);
  assert.match(formatTrace({ xhr: '/api' }, [], 0), /"\/api" in its URL/);
  assert.match(formatTrace({ event: 'click' }, [], 0, { notes: ['n'] }), /ran for "click".*\nn$/);
  const hits: TraceHit[] = Array.from({ length: TRACE_MAX + 5 }, (_, t) => ({ t, values: [] }));
  assert.match(formatTrace(on, hits, 0), new RegExp(`#${TRACE_MAX} .*\\n\\(stopped recording at ${TRACE_MAX} records\\)$`));
});

test('a hit is page data: junk is refused or cut', () => {
  for (const bad of [null, 1, {}, { values: 'x' }]) assert.equal(validHit(bad), undefined);
  const h = validHit({ t: 'x', values: [['a', 5], ['b', 'y'.repeat(1e6)], 3], stack: { callFrames: [null, { url: 7, lineNumber: -1 }] } })!;
  assert.equal(h.t, 0);
  assert.equal(h.values.length, 1);
  assert.equal(h.values[0]![1].length, 20_000);
  assert.deepEqual(h.stack!.callFrames[1], { functionName: '', url: '', lineNumber: 0, columnNumber: 0 });
});
