import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeStore } from '../../shared/store.ts';
import type { Kv } from '../../shared/store.ts';
import type { ImportReply } from '../../shared/protocol.ts';
import { importFromHost, importSync } from './import.ts';
import { CONFIG_KEY, STATE_KEY } from './sync.ts';

const code = (n: string) => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n// ==/UserScript==\n`;
const mem = (): Kv => {
  const m = new Map<string, unknown>();
  return { get: async (k) => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), remove: async (k) => void m.delete(k), keys: async () => [...m.keys()] };
};
const host = (scripts: ImportReply[]) => async (m: any) => (m.scriptId === undefined ? scripts.map((s) => s.id) : scripts.find((s) => s.id === m.scriptId));
const run = (s: ReturnType<typeof makeStore>, scripts: ImportReply[]) => importFromHost(host(scripts), s, (fn) => fn());

test('import: records come in whole; a clash keeps the store script and renames the disk one', async () => {
  const s = makeStore(mem());
  await s.write('a', code('mine'));
  const versions = { active: 2, list: [{ n: 1, at: 't', code: code('d1') }, { n: 2, at: 't', code: code('d2') }] };
  const p = await run(s, [
    { id: 'a', code: code('disk'), enabled: false, files: {} },
    { id: 'b', code: code('d2'), enabled: false, files: { 'lib/x.js': 'X' }, versions, warnings: ['lib/y.js left out: gone'] },
    { id: 'bad', code: 'nope', enabled: true, files: {} },
    { id: 'big', skipped: 'too large' },
  ]);
  assert.deepEqual((await s.list()).map((x) => [x.id, x.enabled]), [['a', true], ['a-imported', false], ['b', false]]);
  assert.equal((await s.read('a')).code, code('mine'));
  assert.deepEqual(await s.files('b'), { 'lib/x.js': 'X' });
  assert.equal((await s.versions('b'))!.active, 2);
  assert.equal(p.length, 3);
  assert.match(p.join('\n'), /b: lib\/y\.js left out[^]*bad: skipped, invalid script header[^]*big: skipped, too large/);
});

test('import: a rerun skips what already came in, and a failing host throws', async () => {
  const s = makeStore(mem());
  const disk: ImportReply[] = [{ id: 'a', code: code('x'), enabled: true, files: {} }];
  await run(s, disk);
  await run(s, disk);
  assert.deepEqual((await s.list()).map((x) => x.id), ['a']);
  await assert.rejects(importFromHost(async () => { throw new Error('host disconnected'); }, s, (fn) => fn()), /host disconnected/);
});

test('importSync: config and the revisions of scripts that came in; a revision of a missing script is dropped, a tombstone kept', async () => {
  const kv = mem();
  const s = makeStore(kv);
  await s.write('a', code('a'));
  const reply = { url: 'https://s.example/x/', token: 'tok', state: { a: { rev: 3, hash: 'h' }, gone: { rev: 2, hash: 'h2' }, dead: { rev: 4, hash: null }, junk: 'x' } };
  await importSync(async () => reply, kv, s);
  assert.deepEqual(await kv.get(CONFIG_KEY), { url: 'https://s.example/x', token: 'tok' });
  assert.deepEqual(await kv.get(STATE_KEY), { a: { rev: 3, hash: 'h' }, dead: { rev: 4, hash: null } });
});

test('importSync: nothing to import, or a config already there, changes nothing; a bad url throws', async () => {
  const kv = mem();
  const s = makeStore(kv);
  await importSync(async () => null, kv, s);
  assert.equal(await kv.get(CONFIG_KEY), undefined);
  await kv.set(CONFIG_KEY, { url: 'https://mine.example', token: 'mine' });
  await importSync(async () => { throw new Error('must not ask'); }, kv, s);
  assert.equal(((await kv.get(CONFIG_KEY)) as any).token, 'mine');
  const kv2 = mem();
  await assert.rejects(importSync(async () => ({ url: 'http://example.com', token: 't', state: {} }), kv2, makeStore(kv2)), /https/);
  assert.equal(await kv2.get(CONFIG_KEY), undefined);
});
