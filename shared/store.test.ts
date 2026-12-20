import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importId, makeStore, MAX_FILE, type Kv } from './store.ts';

const code = (n = 'x', extra = '') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n${extra}// ==/UserScript==\nconsole.log(1)\n`;
const mem = (): Kv & { m: Map<string, unknown> } => {
  const m = new Map<string, unknown>();
  return { m, get: async (k) => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), remove: async (k) => void m.delete(k), keys: async () => [...m.keys()] };
};
const fresh = () => {
  const kv = mem();
  return { kv, s: makeStore(kv) };
};

test('write/list/read; other keys are ignored', async () => {
  const { kv, s } = fresh();
  kv.m.set('gmSecret', 'x');
  assert.deepEqual(await s.list(), []);
  await s.write('a-1', code());
  assert.deepEqual(await s.list(), [{ id: 'a-1', code: code(), enabled: true }]);
  assert.equal((await s.read('a-1')).code, code());
  await assert.rejects(s.read('nope'), /no such script/);
});

test('setEnabled and write keeps state', async () => {
  const { s } = fresh();
  await s.write('a', code());
  await s.setEnabled('a', false);
  assert.equal((await s.list())[0]!.enabled, false);
  await s.write('a', code('y'));
  assert.deepEqual((await s.list()).map((x) => [x.enabled, x.code]), [[false, code('y')]]);
  await s.setEnabled('a', true);
  assert.equal((await s.read('a')).enabled, true);
  await assert.rejects(s.setEnabled('nope', true), /no such script/);
});

test('remove drops the record (files and versions too); twice is fine', async () => {
  const { kv, s } = fresh();
  await s.write('a', code());
  await s.newVersion('a', code('b'));
  await s.remove('a');
  await s.remove('a');
  assert.deepEqual([...kv.m.keys()], []);
  assert.equal(await s.versions('a'), null);
});

test('invalid id and header rejected, nothing lands', async () => {
  const { kv, s } = fresh();
  for (const id of ['', '../x', 'A', '_x', 'a.b']) await assert.rejects(s.write(id, code()), /invalid script id/);
  await assert.rejects(s.write('a', 'console.log(1)'), /invalid script header/);
  await assert.rejects(s.write('a', '// ==UserScript==\n// @name n\n// ==/UserScript==\n'), /invalid script header/);
  assert.equal(kv.m.size, 0);
});

test('startOff: a new script lands disabled, an existing one keeps its state', async () => {
  const { s } = fresh();
  await s.write('n', code(), true);
  assert.equal((await s.read('n')).enabled, false);
  await s.write('e', code());
  await s.write('e', code('y'), true);
  assert.equal((await s.read('e')).enabled, true);
});

test('versions: opt-in, edits go to the active one, switching restores it', async () => {
  const { s } = fresh();
  await s.write('a', code('v1'));
  assert.equal(await s.versions('a'), null);
  assert.equal((await s.list())[0]!.versions, undefined);
  await assert.rejects(s.newVersion('a', 'no header'), /invalid script header/);
  assert.equal(await s.versions('a'), null); // a refused version leaves no record behind
  assert.equal(await s.newVersion('a', code('v2'), 'hides shorts', 'Claude'), 2);
  assert.equal((await s.read('a')).code, code('v2'));
  assert.deepEqual((await s.versions('a'))!.list.map((v) => [v.n, v.note, v.by]), [[1, undefined, undefined], [2, 'hides shorts', 'Claude']]);
  assert.equal('code' in (await s.versions('a'))!.list[0]!, false);
  await s.write('a', code('v2 edited'));
  await s.useVersion('a', 1);
  assert.equal((await s.read('a')).code, code('v1'));
  assert.equal((await s.list())[0]!.versions!.active, 1);
  await s.useVersion('a', 2);
  assert.equal((await s.read('a')).code, code('v2 edited'));
  await assert.rejects(s.useVersion('a', 9), /no version 9/);
  await assert.rejects(s.useVersion('b', 1), /no version 1/);
  await assert.rejects(s.useVersion('../x', 1), /no version 1|invalid script id/);
});

test('code over MAX_FILE is refused by write and newVersion', async () => {
  const { s } = fresh();
  const big = code() + 'x'.repeat(MAX_FILE);
  await assert.rejects(s.write('a-1', big), /over/);
  await s.write('a-1', code());
  await assert.rejects(s.newVersion('a-1', big), /over/);
  assert.equal(await s.versions('a-1'), null);
});

test('writeFile: lib/ names only, size cap, script must exist', async () => {
  const { s } = fresh();
  await assert.rejects(s.writeFile('a', 'lib/x.js', 'x'), /no such script/);
  await s.write('a', code());
  await s.writeFile('a', 'lib/ui/a.js', 'one');
  await s.writeFile('a', 'lib/ui/a.js', 'two');
  assert.deepEqual(await s.files('a'), { 'lib/ui/a.js': 'two' });
  assert.deepEqual(await s.files('zz'), {});
  assert.equal(await s.readFile('a', 'lib/ui/a.js'), 'two');
  for (const n of ['lib/../x.js', 'scripts/x.js', 'lib', 'lib/', 'https://a.com/x.js']) await assert.rejects(s.writeFile('a', n, 'x'), /not a lib\/ path/);
  await assert.rejects(s.writeFile('a', 'lib/big.js', 'x'.repeat(MAX_FILE + 1)), /over/);
  await assert.rejects(s.readFile('a', 'lib/none.js'), /no file/);
});

test('@require lib/x must name a file the script carries', async () => {
  const { s } = fresh();
  const c = code('r', '// @require lib/u.js\n// @require https://a.com/x.js\n');
  await assert.rejects(s.write('a', c), /@require lib\/u\.js/);
  await assert.rejects(s.write('a', c, false, { 'lib/other.js': '1' }), /@require lib\/u\.js/);
  await assert.rejects(s.write('a', c, false, { '../x': '1' }), /not a lib\/ path/);
  assert.deepEqual(await s.list(), []);
  await s.write('a', c, false, { 'lib/u.js': '1' });
  await s.write('a', c); // no files given: the stored ones stay
  assert.equal(await s.readFile('a', 'lib/u.js'), '1');
  await s.write('a', code('plain'), false, {}); // files replaced
  await assert.rejects(s.readFile('a', 'lib/u.js'), /no file/);
  // a version whose code needs a file the script does not have is refused
  await assert.rejects(s.newVersion('a', c), /@require lib\/u\.js/);
  assert.equal(await s.versions('a'), null);
});

test('putRecord stores a whole record at once, checked; a missing lib file does not lose the script', async () => {
  const { s, kv } = fresh();
  const v = { active: 2, list: [{ n: 1, at: 'a', code: code('one') }, { n: 2, at: 'b', note: 'n', by: 'me', code: code('two') }] };
  await s.putRecord('a', { code: code('two'), enabled: false, files: { 'lib/u.js': '1' }, versions: v });
  assert.deepEqual(kv.m.get('script:a'), { code: code('two'), enabled: false, files: { 'lib/u.js': '1' }, versions: v });
  assert.deepEqual((await s.versions('a'))!.list.map((x) => x.n), [1, 2]);
  await s.putRecord('b', { code: code('r', '// @require lib/gone.js\n'), enabled: true, files: {} }); // listed, shows its own error later
  assert.equal((await s.read('b')).enabled, true);
  await assert.rejects(s.putRecord('../x', { code: code(), enabled: true }), /invalid script id/);
  await assert.rejects(s.putRecord('c', { code: 'nope', enabled: true }), /invalid script header/);
  await assert.rejects(s.putRecord('c', { code: code(), enabled: true, files: { 'x.js': '1' } }), /not a lib\/ path/);
  await assert.rejects(s.putRecord('c', { code: code(), enabled: true, versions: { active: 3, list: v.list } }), /active version/);
  await assert.rejects(s.putRecord('c', { code: code(), enabled: true, versions: { active: 1, list: [{ n: 1, at: 'a', code: 'bad' }] } }), /invalid script header/);
  assert.deepEqual((await s.list()).map((x) => x.id), ['a', 'b']); // nothing half-written
});

test('importId: -imported, then a number, always a valid id', () => {
  assert.equal(importId('a', new Set(['a'])), 'a-imported');
  assert.equal(importId('a', new Set(['a', 'a-imported'])), 'a-imported-2');
  assert.equal(importId('a', new Set(['a', 'a-imported', 'a-imported-2'])), 'a-imported-3');
  assert.equal(importId('x'.repeat(60), new Set()), null); // over 64 characters
});
