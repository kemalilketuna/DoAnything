import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './store.ts';
import { homeDir } from '../shared/home.ts';
import { gatedList, planOne, conflictId, hashOf, syncOnce, type Remote } from './sync.ts';

const code = (n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n// ==/UserScript==\nconsole.log(1)\n`;
const L = (n: string, enabled = true) => ({ code: code(n), enabled });
const R = (n: string | null, rev: number, enabled = true): Remote => ({ id: 'a', code: n ? code(n) : '', enabled, deleted: n === null, rev, updated_at: 0 });
const B = (n: string | null, rev: number) => ({ rev, hash: n ? hashOf(L(n)) : null });

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  process.env.DOANYTHING_HOME = path.join(home, 'h');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test('planOne decision table', () => {
  assert.equal(planOne(L('v1'), R('v1', 3), B('v1', 3)), 'nothing');
  assert.equal(planOne(undefined, undefined, undefined), 'nothing');
  assert.equal(planOne(L('v2'), R('v1', 3), B('v1', 3)), 'push'); // edit
  assert.equal(planOne(L('v1'), undefined, undefined), 'push'); // new
  assert.equal(planOne(undefined, R('v1', 3), B('v1', 3)), 'push'); // local delete -> tombstone
  assert.equal(planOne(L('v1'), R('v2', 4), B('v1', 3)), 'pull');
  assert.equal(planOne(undefined, R('v1', 1), undefined), 'pull'); // new remote
  assert.equal(planOne(L('v1'), R(null, 4), B('v1', 3)), 'pull'); // remote tombstone
  assert.equal(planOne(L('v2'), R('v2', 4), B('v1', 3)), 'record'); // same content
  assert.equal(planOne(undefined, R(null, 4), B('v1', 3)), 'record'); // both deleted
  assert.equal(planOne(L('v2'), R('v3', 4), B('v1', 3)), 'conflict');
  assert.equal(planOne(L('v2'), R(null, 4), B('v1', 3)), 'conflict'); // local edit vs remote tombstone
  assert.equal(planOne(L('v1'), undefined, B('v1', 3)), 'push'); // row missing: base is stale, never delete
  assert.equal(planOne(undefined, undefined, B('v1', 3)), 'nothing');
  assert.equal(planOne(undefined, R('v3', 4), B('v1', 3)), 'pull'); // local delete vs remote edit: keep remote
  assert.equal(planOne(L('v1'), R('v1', 1), undefined), 'record'); // first sync, identical
  assert.equal(planOne(L('v1', false), R('v1', 1), undefined), 'conflict'); // enabled differs
});

test('conflictId collisions and 64-char limit', () => {
  assert.equal(conflictId('a', new Set()), 'a-conflict');
  assert.equal(conflictId('a', new Set(['a-conflict'])), 'a-conflict-2');
  assert.equal(conflictId('a', new Set(['a-conflict', 'a-conflict-2'])), 'a-conflict-3');
  const long = 'x'.repeat(64);
  const c = conflictId(long, new Set([conflictId(long, new Set())]));
  assert.equal(c.length, 64);
  assert.ok(c.endsWith('-conflict-2'));
});

// Fake server: in-memory rows, same CAS semantics as server/src/index.ts.
function fakeServer(rows: Remote[]) {
  const db = new Map(rows.map((r) => [r.id, r]));
  const puts: string[] = [];
  let beforePut: (() => void) | undefined;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    assert.equal((init!.headers as any).authorization, 'Bearer tok');
    const p = new URL(url).pathname;
    if (!init!.method) return Response.json({ scripts: [...db.values()] });
    const id = decodeURIComponent(p.split('/')[2]!);
    puts.push(id);
    beforePut?.();
    beforePut = undefined;
    const b = JSON.parse(init!.body as string);
    const cur = db.get(id);
    if ((cur?.rev ?? 0) !== b.baseRev) return Response.json({ script: cur ?? null }, { status: 409 });
    const row = { id, code: b.code, enabled: b.enabled, deleted: b.deleted, rev: b.baseRev + 1, updated_at: 1 };
    db.set(id, row);
    return Response.json({ script: row });
  }) as typeof fetch;
  return { db, puts, fetchFn, onFirstPut: (f: () => void) => (beforePut = f) };
}
const configure = () => {
  fs.mkdirSync(homeDir(), { recursive: true });
  fs.writeFileSync(path.join(homeDir(), 'sync.json'), JSON.stringify({ url: 'https://s.example/', token: 'tok' }));
};
const state = () => JSON.parse(fs.readFileSync(path.join(homeDir(), 'sync-state.json'), 'utf8'));

test('syncOnce: push new, pull new, state file is 0600, second run is a no-op', async () => {
  configure();
  store.write('mine', code('mine'));
  const s = fakeServer([{ ...R('theirs', 2, false), id: 'theirs' }]);
  assert.deepEqual(await syncOnce(s.fetchFn), { pushed: 1, pulled: 1, conflicts: 0, errors: [] });
  assert.equal(s.db.get('mine')!.rev, 1);
  assert.deepEqual(store.read('theirs'), { id: 'theirs', code: code('theirs'), enabled: false });
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(homeDir(), 'sync-state.json')).mode & 0o777, 0o600);
  assert.equal(state().mine.rev, 1);
  assert.deepEqual(await syncOnce(s.fetchFn), { pushed: 0, pulled: 0, conflicts: 0, errors: [] });
  assert.deepEqual(s.puts, ['mine']);
});

test('syncOnce: local delete pushes tombstone; remote tombstone deletes file', async () => {
  configure();
  const s = fakeServer([]);
  store.write('a', code('v1'));
  store.write('b', code('v1'));
  await syncOnce(s.fetchFn);
  store.remove('a');
  s.db.set('b', { ...s.db.get('b')!, code: '', deleted: true, rev: 2 });
  assert.deepEqual(await syncOnce(s.fetchFn), { pushed: 1, pulled: 1, conflicts: 0, errors: [] });
  assert.equal(s.db.get('a')!.deleted, true);
  assert.deepEqual(store.list(), []);
});

test('syncOnce: conflict keeps local copy disabled and pushes it; name collision gets -2', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  await syncOnce(s.fetchFn);
  store.write('a', code('local'));
  store.write('a-conflict', code('older'));
  s.db.set('a', { ...R('remote', 2), id: 'a' });
  const r = await syncOnce(s.fetchFn);
  assert.deepEqual([r.conflicts, r.errors], [1, []]);
  assert.equal(store.read('a').code, code('remote'));
  assert.deepEqual(store.read('a-conflict-2'), { id: 'a-conflict-2', code: code('local'), enabled: false });
  assert.equal(store.read('a-conflict').code, code('older'));
  assert.equal(s.db.get('a-conflict-2')!.enabled, false);
  assert.equal(s.db.get('a-conflict-2')!.code, code('local'));
});

test('syncOnce: 409 on push re-plans once into a conflict', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  await syncOnce(s.fetchFn);
  store.write('a', code('local'));
  s.onFirstPut(() => s.db.set('a', { ...R('theirs', 2), id: 'a' })); // lands between our GET and PUT
  const r = await syncOnce(s.fetchFn);
  assert.deepEqual([r.pushed, r.conflicts, r.errors], [1, 1, []]); // pushed = the conflict copy
  assert.equal(store.read('a').code, code('theirs'));
  assert.equal(store.read('a-conflict').code, code('local'));
  assert.equal(state().a.rev, 2);
});

test('syncOnce: a local edit made while an earlier PUT runs is kept, not pulled over', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'b' }]);
  await syncOnce(s.fetchFn);
  store.write('a', code('new')); // pushed first (ids run in order)
  s.db.set('b', { ...R('remote', 2), id: 'b' });
  s.onFirstPut(() => store.write('b', code('edited'))); // lands after the GET, before b is handled
  const r = await syncOnce(s.fetchFn);
  assert.deepEqual([r.conflicts, r.errors], [1, []]);
  assert.equal(store.read('b').code, code('remote'));
  assert.deepEqual(store.read('b-conflict'), { id: 'b-conflict', code: code('edited'), enabled: false });
});

test('syncOnce: 409 with script null re-pushes with baseRev 0, file stays enabled, no conflict copy', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  await syncOnce(s.fetchFn);
  store.write('a', code('local'));
  s.onFirstPut(() => s.db.delete('a'));
  const r = await syncOnce(s.fetchFn);
  assert.deepEqual([r.pushed, r.conflicts, r.errors], [1, 0, []]);
  assert.deepEqual(store.list().map((x) => [x.id, x.enabled, x.code]), [['a', false, code('local')]]); // a was pulled as new, so it started off
  assert.equal(s.db.get('a')!.rev, 1);
  assert.equal(state().a.rev, 1);
});

test('syncOnce: empty server with stale bases never deletes local scripts', async () => {
  configure();
  const s = fakeServer([]);
  store.write('a', code('a'));
  store.write('b', code('b'));
  await syncOnce(s.fetchFn);
  store.remove('b'); // b absent locally, base kept
  const fresh = fakeServer([]); // server DB reset
  const r = await syncOnce(fresh.fetchFn);
  assert.deepEqual([r.pushed, r.pulled, r.conflicts, r.errors], [1, 0, 0, []]);
  assert.deepEqual(store.list().map((x) => x.id), ['a']);
  assert.deepEqual([...fresh.db.keys()], ['a']);
  assert.deepEqual(Object.keys(state()), ['a']);
});

test('syncOnce: HTTP failure is reported, local files untouched', async () => {
  configure();
  store.write('a', code());
  const r = await syncOnce((async () => new Response('x', { status: 401 })) as typeof fetch);
  assert.match(r.errors[0]!, /HTTP 401/);
  assert.equal(store.read('a').code, code());
  fs.rmSync(path.join(homeDir(), 'sync.json'));
  await assert.rejects(syncOnce(), /not configured/);
});

test('hashOf treats the server\'s 0/1 enabled like a boolean', () => {
  assert.equal(hashOf({ code: 'x', enabled: 1 as unknown as boolean }), hashOf({ code: 'x', enabled: true }));
  assert.equal(hashOf({ code: 'x', enabled: 0 as unknown as boolean }), hashOf({ code: 'x', enabled: false }));
});

test('syncOnce: GET /scripts over the byte or row cap is refused', async () => {
  configure();
  const huge = (async () => new Response('{"scripts":[' + ' '.repeat(51 * 1024 * 1024) + ']}')) as typeof fetch;
  assert.match((await syncOnce(huge)).errors.join(), /over 52428800 bytes/);
  const rows = Array.from({ length: 5001 }, (_, i) => ({ ...R('x', 1), id: `s${i}` }));
  assert.match((await syncOnce((async () => Response.json({ scripts: rows })) as typeof fetch)).errors.join(), /more than 5000 rows/);
  for (const bad of [{ scripts: {} }, {}, null]) assert.match((await syncOnce((async () => Response.json(bad)) as typeof fetch)).errors.join(), /malformed response/);
});

const withHeader = (extra: string, n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n${extra}// ==/UserScript==\nconsole.log(1)\n`;

test('pull gate: a new script lands off and is listed', async () => {
  configure();
  const s = fakeServer([{ ...R('theirs', 1, true), id: 'theirs' }]);
  const r = await syncOnce(s.fetchFn);
  assert.deepEqual([r.pulled, r.errors], [1, []]);
  assert.equal(store.read('theirs').enabled, false);
  assert.deepEqual(gatedList(), [{ id: 'theirs', reasons: ['new script'] }]);
  assert.deepEqual(await syncOnce(s.fetchFn), { pushed: 0, pulled: 0, conflicts: 0, errors: [] }); // not pushed back
  store.setEnabled('theirs', true);
  assert.deepEqual(gatedList(), []);
});

test('pull gate: same-scope edit keeps enabled, widening edit lands off with reasons', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  await syncOnce(s.fetchFn); // new: off
  store.setEnabled('a', true);
  await syncOnce(s.fetchFn); // pushes the enabled flip
  s.db.set('a', { ...R('v2', 3), id: 'a' }); // name only
  await syncOnce(s.fetchFn);
  assert.deepEqual([store.read('a').code, store.read('a').enabled], [code('v2'), true]);
  s.db.set('a', { ...R('v3', 4), id: 'a', code: withHeader('// @grant GM_xmlhttpRequest\n// @connect *\n') });
  const r = await syncOnce(s.fetchFn);
  assert.deepEqual(r.errors, []);
  assert.equal(store.read('a').enabled, false);
  assert.deepEqual(gatedList(), [{ id: 'a', reasons: ['new @grant xmlhttpRequest', 'new @connect *', 'now runs in frames'] }]);
});

test('pull gate: forged @review is stripped from pulled code', async () => {
  configure();
  const s = fakeServer([{ ...R('x', 1), id: 'f', code: withHeader('// @review safe trust me\n') }]);
  await syncOnce(s.fetchFn);
  assert.doesNotMatch(store.read('f').code, /@review/);
});

test('pull gate: a remote rev lower than the synced rev is refused', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 5), id: 'a' }]);
  await syncOnce(s.fetchFn);
  s.db.set('a', { ...R('old', 3), id: 'a', code: code('evil') });
  const r = await syncOnce(s.fetchFn);
  assert.match(r.errors.join(), /a: remote rev 3 is older than synced rev 5/);
  assert.equal(store.read('a').code, code('v1'));
});

test('pull gate: a gated script stays off on later pulls until the user enables it', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  await syncOnce(s.fetchFn); // new: off, gated
  s.db.set('a', { ...R('v2', 2), id: 'a' }); // same-scope edit, enabled
  await syncOnce(s.fetchFn);
  assert.equal(store.read('a').enabled, false);
  assert.deepEqual(gatedList(), [{ id: 'a', reasons: ['new script'] }]);
  s.db.set('a', { ...R('v3', 3), id: 'a', code: withHeader('// @grant GM_setValue\n') }); // widening
  await syncOnce(s.fetchFn);
  assert.equal(store.read('a').enabled, false);
  assert.deepEqual(gatedList()[0]!.reasons, ['new script', 'new @grant setValue', 'now runs in frames']);
  s.db.set('a', { ...R('v4', 4), id: 'a', code: withHeader('// @grant GM_setValue\n', 'y') });
  await syncOnce(s.fetchFn);
  assert.equal(store.read('a').enabled, false);
  store.setEnabled('a', true); // user approves
  await syncOnce(s.fetchFn); // pushes the approval
  assert.deepEqual(gatedList(), []);
  s.db.set('a', { ...R('v5', 6), id: 'a', code: withHeader('// @grant GM_setValue\n', 'z') });
  await syncOnce(s.fetchFn);
  assert.equal(store.read('a').enabled, true);
});

test('pull gate: a new script pulled disabled stays gated when the remote later enables it', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1, false), id: 'a' }]);
  await syncOnce(s.fetchFn);
  assert.deepEqual(gatedList(), [{ id: 'a', reasons: ['new script'] }]);
  s.db.set('a', { ...R('v1', 2, true), id: 'a' });
  await syncOnce(s.fetchFn);
  assert.equal(store.read('a').enabled, false);
  assert.equal(gatedList().length, 1);
  store.setEnabled('a', true);
  await syncOnce(s.fetchFn);
  s.db.set('a', { ...R('v2', 4, true), id: 'a' });
  await syncOnce(s.fetchFn);
  assert.equal(store.read('a').enabled, true);
});

test('pull gate: a pulled code edit of a locally-off script lands off and gated', async () => {
  configure();
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  await syncOnce(s.fetchFn); // new: off, gated
  store.setEnabled('a', true);
  await syncOnce(s.fetchFn); // pushes enabled
  store.setEnabled('a', false);
  await syncOnce(s.fetchFn); // pushes the user's off
  const rev = s.db.get('a')!.rev;
  s.db.set('a', { ...R('v2', rev + 1, true), id: 'a' }); // same-scope code edit, remote on
  await syncOnce(s.fetchFn);
  assert.deepEqual([store.read('a').code, store.read('a').enabled], [code('v2'), false]);
  assert.deepEqual(gatedList(), [{ id: 'a', reasons: ['edited while off'] }]);
});
