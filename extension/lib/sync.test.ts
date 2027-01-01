import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeStore, type Kv } from '../../shared/store.ts';
import { checkUrl, conflictIds } from '../../shared/sync.ts';
import { CONFIG_KEY, conflictId, hashOf, makeSync, planOne, STATE_KEY, STATUS_KEY, type Remote } from './sync.ts';

const code = (n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n// ==/UserScript==\nconsole.log(1)\n`;
const withHeader = (extra: string, n = 'x') => `// ==UserScript==\n// @name ${n}\n// @match https://a.com/*\n${extra}// ==/UserScript==\nconsole.log(1)\n`;
const L = (n: string, enabled = true) => ({ code: code(n), enabled });
const R = (n: string | null, rev: number, enabled = true): Remote => ({ id: 'a', code: n ? code(n) : '', enabled, deleted: n === null, rev, updated_at: 0 });
const B = async (n: string | null, rev: number) => ({ rev, hash: n ? await hashOf(L(n)) : null });

const memKv = (): Kv => {
  const m = new Map<string, unknown>();
  return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, structuredClone(v)), remove: async (k) => void m.delete(k), keys: async () => [...m.keys()] };
};

// Fake server: in-memory rows, same CAS semantics as server/src/index.ts.
function fakeServer(rows: Remote[] = []) {
  const db = new Map(rows.map((r) => [r.id, r])); // the space `default`
  const spaces = new Map([['default', db]]);
  const puts: string[] = [];
  let beforePut: (() => Promise<void> | void) | undefined;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    assert.equal((init!.headers as any).authorization, 'Bearer tok');
    const p = new URL(url).pathname;
    if (p === '/spaces') return Response.json({ spaces: [...spaces].map(([name, m]) => ({ name, scripts: m.size })) });
    const [, space = 'default', id = ''] = /^(?:\/spaces\/([^/]+))?\/scripts(?:\/([^/]+))?$/.exec(p)!;
    if (!spaces.has(space)) spaces.set(space, new Map());
    const db = spaces.get(space)!;
    if (!init!.method) return Response.json({ scripts: [...db.values()] });
    puts.push(id);
    const f = beforePut;
    beforePut = undefined;
    await f?.();
    const b = JSON.parse(init!.body as string);
    const cur = db.get(id);
    if ((cur?.rev ?? 0) !== b.baseRev) return Response.json({ script: cur ?? null }, { status: 409 });
    const row = { id, code: b.code, enabled: b.enabled, deleted: b.deleted, rev: b.baseRev + 1, updated_at: 1 };
    db.set(id, row);
    return Response.json({ script: row });
  }) as typeof fetch;
  return { db, puts, spaces, fetchFn, onFirstPut: (f: () => Promise<void> | void) => (beforePut = f) };
}

// One browser: its own kv, script store and sync, against `fetchFn`.
async function browser(fetchFn: typeof fetch, configured = true) {
  const kv = memKv();
  const st = makeStore(kv);
  const sync = makeSync({ kv, ownSpace: async () => 'profile-0a1b2c3d', store: { list: () => st.list(), write: (i, c, off, f) => st.write(i, c, off, f, true), files: (i) => st.files(i), setEnabled: (i, e) => st.setEnabled(i, e), remove: (i) => st.remove(i) }, fetchFn });
  if (configured) await kv.set(CONFIG_KEY, { url: 'https://s.example', token: 'tok' }); // as set up before spaces
  return { kv, st, sync, gated: async () => (await sync.report()).gated, state: async () => (await kv.get(STATE_KEY)) as Record<string, { rev: number }> };
}
const none = { pushed: 0, pulled: 0, conflicts: 0, errors: [] };

test('planOne decision table', async () => {
  assert.equal(await planOne(L('v1'), R('v1', 3), await B('v1', 3)), 'nothing');
  assert.equal(await planOne(undefined, undefined, undefined), 'nothing');
  assert.equal(await planOne(L('v2'), R('v1', 3), await B('v1', 3)), 'push'); // edit
  assert.equal(await planOne(L('v1'), undefined, undefined), 'push'); // new
  assert.equal(await planOne(undefined, R('v1', 3), await B('v1', 3)), 'push'); // local delete -> tombstone
  assert.equal(await planOne(L('v1'), R('v2', 4), await B('v1', 3)), 'pull');
  assert.equal(await planOne(undefined, R('v1', 1), undefined), 'pull'); // new remote
  assert.equal(await planOne(L('v1'), R(null, 4), await B('v1', 3)), 'pull'); // remote tombstone
  assert.equal(await planOne(L('v2'), R('v2', 4), await B('v1', 3)), 'record'); // same content
  assert.equal(await planOne(undefined, R(null, 4), await B('v1', 3)), 'record'); // both deleted
  assert.equal(await planOne(L('v2'), R('v3', 4), await B('v1', 3)), 'conflict');
  assert.equal(await planOne(L('v2'), R(null, 4), await B('v1', 3)), 'conflict'); // local edit vs remote tombstone
  assert.equal(await planOne(L('v1'), undefined, await B('v1', 3)), 'push'); // row missing: base is stale, never delete
  assert.equal(await planOne(undefined, undefined, await B('v1', 3)), 'nothing');
  assert.equal(await planOne(undefined, R('v3', 4), await B('v1', 3)), 'pull'); // local delete vs remote edit: keep remote
  assert.equal(await planOne(L('v1'), R('v1', 1), undefined), 'record'); // first sync, identical
  assert.equal(await planOne(L('v1', false), R('v1', 1), undefined), 'conflict'); // enabled differs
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

test('checkUrl: https or localhost http only; conflictIds', () => {
  assert.equal(checkUrl('https://x.workers.dev/'), 'https://x.workers.dev');
  assert.equal(checkUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.throws(() => checkUrl('http://example.com'), /https/);
  assert.throws(() => checkUrl('nope'), /invalid/);
  assert.deepEqual(conflictIds(['a', 'a-conflict', 'b-conflict-2', 'conflict']), ['a-conflict', 'b-conflict-2']);
});

test('hashOf treats the server\'s 0/1 enabled like a boolean and matches the host sync\'s sha256', async () => {
  assert.equal(await hashOf({ code: 'x', enabled: 1 as unknown as boolean }), await hashOf({ code: 'x', enabled: true }));
  assert.equal(await hashOf({ code: 'x', enabled: 0 as unknown as boolean }), await hashOf({ code: 'x', enabled: false }));
  // sha256("true\nx"): the same hash the host wrote into sync-state.json, so imported state still matches.
  assert.equal(await hashOf({ code: 'x', enabled: true }), 'd0882af9b63b00e8fc3a602dda4aec2be12142101afc0b984ca5a0f5a12d7450');
});

test('run: push new, pull new, token never in status or state, second run is a no-op', async () => {
  const s = fakeServer([{ ...R('theirs', 2, false), id: 'theirs' }]);
  const b = await browser(s.fetchFn);
  await b.st.write('mine', code('mine'));
  assert.deepEqual(await b.sync.run(), { pushed: 1, pulled: 1, conflicts: 0, errors: [] });
  assert.equal(s.db.get('mine')!.rev, 1);
  assert.deepEqual(await b.st.read('theirs'), { id: 'theirs', code: code('theirs'), enabled: false });
  assert.equal((await b.state()).mine!.rev, 1);
  assert.deepEqual(await b.sync.run(), none);
  assert.deepEqual(s.puts, ['mine']);
  const shown = JSON.stringify([await b.kv.get(STATUS_KEY), await b.kv.get(STATE_KEY), await b.sync.report()]);
  assert.doesNotMatch(shown, /tok/);
});

test('run: not configured throws; HTTP failure is reported, scripts untouched', async () => {
  const b = await browser((async () => new Response('x', { status: 401 })) as typeof fetch, false);
  await b.st.write('a', code());
  await assert.rejects(b.sync.run(), /not configured/);
  assert.equal((await b.sync.report()).configured, false);
  await assert.rejects(b.sync.configure('https://s.example', 'tok'), /HTTP 401/);
  assert.equal((await b.sync.report()).configured, false); // a setup the server refuses stores nothing
  await b.kv.set(CONFIG_KEY, { url: 'https://s.example', token: 'tok' });
  const r = await b.sync.run();
  assert.match(r.errors[0]!, /HTTP 401/);
  assert.equal((await b.st.read('a')).code, code());
  assert.match((await b.sync.report()).status!.error!, /HTTP 401/);
  await assert.rejects(b.sync.configure('http://example.com', 'tok'), /https/);
  await assert.rejects(b.sync.configure('https://s.example', ''), /empty token/);
});

test('run: a hung request times out into errors', async () => {
  const hung = ((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
  const kv = memKv();
  const sync = makeSync({ kv, ownSpace: async () => 'x', store: { list: async () => [], write: async () => {}, files: async () => ({}), setEnabled: async () => {}, remove: async () => {} }, fetchFn: hung, timeoutMs: 50 });
  await kv.set(CONFIG_KEY, { url: 'https://s.example', token: 'tok' });
  assert.equal((await sync.run()).errors.length, 1);
});

test('run: calls during a run share one more run, never two at once', async () => {
  let live = 0, max = 0, gets = 0;
  const f = (async () => {
    gets++;
    max = Math.max(max, ++live);
    await new Promise((r) => setTimeout(r, 20));
    live--;
    return Response.json({ scripts: [] });
  }) as unknown as typeof fetch;
  const b = await browser(f);
  await Promise.all([b.sync.run(), b.sync.run(), b.sync.run()]);
  assert.deepEqual([max, gets], [1, 2]);
});

test('run: local delete pushes tombstone; remote tombstone deletes the script', async () => {
  const s = fakeServer();
  const b = await browser(s.fetchFn);
  await b.st.write('a', code('v1'));
  await b.st.write('b', code('v1'));
  await b.sync.run();
  await b.st.remove('a');
  s.db.set('b', { ...s.db.get('b')!, code: '', deleted: true, rev: 2 });
  assert.deepEqual(await b.sync.run(), { pushed: 1, pulled: 1, conflicts: 0, errors: [] });
  assert.equal(s.db.get('a')!.deleted, true);
  assert.deepEqual(await b.st.list(), []);
});

test('run: conflict keeps local copy disabled and pushes it; name collision gets -2', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.write('a', code('local'));
  await b.st.write('a-conflict', code('older'));
  s.db.set('a', { ...R('remote', 2), id: 'a' });
  const r = await b.sync.run();
  assert.deepEqual([r.conflicts, r.errors], [1, []]);
  assert.equal((await b.st.read('a')).code, code('remote'));
  assert.deepEqual(await b.st.read('a-conflict-2'), { id: 'a-conflict-2', code: code('local'), enabled: false });
  assert.equal((await b.st.read('a-conflict')).code, code('older'));
  assert.equal(s.db.get('a-conflict-2')!.enabled, false);
  assert.equal(s.db.get('a-conflict-2')!.code, code('local'));
  assert.deepEqual((await b.sync.report()).conflicts, ['a-conflict', 'a-conflict-2']);
});

test('run: 409 on push re-plans once into a conflict', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.write('a', code('local'));
  s.onFirstPut(() => void s.db.set('a', { ...R('theirs', 2), id: 'a' })); // lands between our GET and PUT
  const r = await b.sync.run();
  assert.deepEqual([r.pushed, r.conflicts, r.errors], [1, 1, []]); // pushed = the conflict copy
  assert.equal((await b.st.read('a')).code, code('theirs'));
  assert.equal((await b.st.read('a-conflict')).code, code('local'));
  assert.equal((await b.state()).a!.rev, 2);
});

test('run: a local edit made while an earlier PUT runs is kept, not pulled over', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'b' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.write('a', code('new')); // pushed first (ids run in order)
  s.db.set('b', { ...R('remote', 2), id: 'b' });
  s.onFirstPut(() => b.st.write('b', code('edited'))); // lands after the GET, before b is handled
  const r = await b.sync.run();
  assert.deepEqual([r.conflicts, r.errors], [1, []]);
  assert.equal((await b.st.read('b')).code, code('remote'));
  assert.deepEqual(await b.st.read('b-conflict'), { id: 'b-conflict', code: code('edited'), enabled: false });
});

test('run: 409 with script null re-pushes with baseRev 0, no conflict copy', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.write('a', code('local'));
  s.onFirstPut(() => void s.db.delete('a'));
  const r = await b.sync.run();
  assert.deepEqual([r.pushed, r.conflicts, r.errors], [1, 0, []]);
  assert.deepEqual((await b.st.list()).map((x) => [x.id, x.enabled, x.code]), [['a', false, code('local')]]); // a was pulled as new, so it started off
  assert.equal(s.db.get('a')!.rev, 1);
  assert.equal((await b.state()).a!.rev, 1);
});

test('run: an empty or reset server with stale bases never deletes local scripts', async () => {
  const s = fakeServer();
  const b = await browser(s.fetchFn);
  await b.st.write('a', code('a'));
  await b.st.write('b', code('b'));
  await b.sync.run();
  await b.st.remove('b'); // b absent locally, base kept
  const fresh = fakeServer(); // server DB reset
  const b2 = await browser(fresh.fetchFn, false);
  await b2.kv.set(STATE_KEY, await b.state());
  for (const x of await b.st.list()) await b2.st.write(x.id, x.code);
  await b2.kv.set(CONFIG_KEY, { url: 'https://s.example', token: 'tok' });
  const r = await b2.sync.run();
  assert.deepEqual([r.pushed, r.pulled, r.conflicts, r.errors], [1, 0, 0, []]);
  assert.deepEqual((await b2.st.list()).map((x) => x.id), ['a']);
  assert.deepEqual([...fresh.db.keys()], ['a']);
  assert.deepEqual(Object.keys(await b2.state()), ['a']);
});

test('first sync with no state: identical scripts are recorded, differing ones conflict, nothing is deleted or duplicated', async () => {
  const s = fakeServer([{ ...R('same', 3), id: 'same', code: code('same') }, { ...R('differs', 2), id: 'differs' }, { ...R('only-remote', 1, false), id: 'only-remote' }]);
  const b = await browser(s.fetchFn);
  await b.st.write('same', code('same'));
  await b.st.write('differs', code('mine'));
  await b.st.write('only-local', code('only-local'));
  const r = await b.sync.run();
  assert.deepEqual([r.pushed, r.pulled, r.conflicts, r.errors], [2, 1, 1, []]); // pushed: only-local, differs-conflict; pulled: only-remote (differs is taken by the conflict)
  assert.deepEqual((await b.st.list()).map((x) => x.id), ['differs', 'differs-conflict', 'only-local', 'only-remote', 'same']);
  assert.equal((await b.st.read('differs-conflict')).code, code('mine'));
  assert.equal(s.db.get('same')!.rev, 3); // recorded, not pushed
  assert.deepEqual([...s.db.keys()].sort(), ['differs', 'differs-conflict', 'only-local', 'only-remote', 'same']);
});

test('run: GET /scripts over the byte or row cap is refused', async () => {
  const run = async (f: typeof fetch) => (await (await browser(f)).sync.run()).errors.join();
  assert.match(await run((async () => new Response('{"scripts":[' + ' '.repeat(51 * 1024 * 1024) + ']}')) as typeof fetch), /over 52428800 bytes/);
  const rows = Array.from({ length: 5001 }, (_, i) => ({ ...R('x', 1), id: `s${i}` }));
  assert.match(await run((async () => Response.json({ scripts: rows })) as typeof fetch), /more than 5000 rows/);
  for (const bad of [{ scripts: {} }, {}, null]) assert.match(await run((async () => Response.json(bad)) as typeof fetch), /malformed response/);
});

test('pull gate: a new script lands off and is listed', async () => {
  const s = fakeServer([{ ...R('theirs', 1, true), id: 'theirs' }]);
  const b = await browser(s.fetchFn);
  const r = await b.sync.run();
  assert.deepEqual([r.pulled, r.errors], [1, []]);
  assert.equal((await b.st.read('theirs')).enabled, false);
  assert.deepEqual(await b.gated(), [{ id: 'theirs', reasons: ['new script'] }]);
  assert.deepEqual(await b.sync.run(), none); // not pushed back
  await b.st.setEnabled('theirs', true);
  assert.deepEqual(await b.gated(), []);
});

test('pull gate: a code-only edit of an enabled script lands off as "code changed"; a widening edit lists its reasons', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run(); // new: off
  await b.st.setEnabled('a', true);
  await b.sync.run(); // pushes the enabled flip
  s.db.set('a', { ...R('v2', 3), id: 'a' }); // name only
  await b.sync.run();
  assert.deepEqual([(await b.st.read('a')).code, (await b.st.read('a')).enabled], [code('v2'), false]);
  assert.deepEqual(await b.gated(), [{ id: 'a', reasons: ['code changed'] }]);
  await b.st.setEnabled('a', true); // user approves
  await b.sync.run();
  assert.deepEqual(await b.gated(), []);
  s.db.set('a', { ...R('v3', 5), id: 'a', code: withHeader('// @grant GM_xmlhttpRequest\n// @connect *\n') });
  const r = await b.sync.run();
  assert.deepEqual(r.errors, []);
  assert.equal((await b.st.read('a')).enabled, false);
  assert.deepEqual(await b.gated(), [{ id: 'a', reasons: ['new @grant xmlhttpRequest', 'new @connect *', 'now runs in frames'] }]);
});

test('pull gate: forged @review is stripped from pulled code', async () => {
  const s = fakeServer([{ ...R('x', 1), id: 'f', code: withHeader('// @review safe trust me\n') }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  assert.doesNotMatch((await b.st.read('f')).code, /@review/);
});

test('pull gate: a remote rev lower than the synced rev is refused', async () => {
  const s = fakeServer([{ ...R('v1', 5), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  s.db.set('a', { ...R('old', 3), id: 'a', code: code('evil') });
  const r = await b.sync.run();
  assert.match(r.errors.join(), /a: remote rev 3 is older than synced rev 5/);
  assert.equal((await b.st.read('a')).code, code('v1'));
});

test('pull gate: a gated script stays off on later pulls until the user enables it', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run(); // new: off, gated
  s.db.set('a', { ...R('v2', 2), id: 'a' }); // same-scope edit, enabled
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, false);
  assert.deepEqual(await b.gated(), [{ id: 'a', reasons: ['new script'] }]);
  s.db.set('a', { ...R('v3', 3), id: 'a', code: withHeader('// @grant GM_setValue\n') }); // widening
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, false);
  assert.deepEqual((await b.gated())[0]!.reasons, ['new script', 'new @grant setValue', 'now runs in frames']);
  s.db.set('a', { ...R('v4', 4), id: 'a', code: withHeader('// @grant GM_setValue\n', 'y') });
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, false);
  await b.st.setEnabled('a', true); // user approves
  await b.sync.run(); // pushes the approval
  assert.deepEqual(await b.gated(), []);
  s.db.set('a', { ...R('v5', 6), id: 'a', code: withHeader('// @grant GM_setValue\n', 'z') });
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, false); // approved once, the next code edit is gated again
  assert.deepEqual(await b.gated(), [{ id: 'a', reasons: ['code changed'] }]);
});

test('pull gate: a pull cannot re-enable a script the user turned off', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.setEnabled('a', true);
  await b.sync.run();
  await b.st.setEnabled('a', false);
  await b.sync.run(); // pushes the off
  const rev = s.db.get('a')!.rev;
  s.db.set('a', { ...R('v1', rev + 1, true), id: 'a' }); // another browser turned it on, same code
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, false);
  assert.deepEqual(await b.gated(), []); // the user's own choice, nothing to approve
  assert.deepEqual(await b.sync.run(), none);
});

test('pull gate: own push comes back as nothing, and a review-only difference is no code change', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.setEnabled('a', true);
  const reviewed = withHeader('// @review safe fine\n', 'v1');
  await b.st.write('a', reviewed, false);
  assert.equal((await b.sync.run()).pushed, 1);
  assert.deepEqual(await b.sync.run(), none); // not pulled back, not gated
  assert.deepEqual([(await b.st.read('a')).enabled, await b.gated()], [true, []]);
  const rev = s.db.get('a')!.rev;
  s.db.set('a', { ...s.db.get('a')!, code: code('v1'), rev: rev + 1 }); // another browser pushed the same code without the review
  await b.sync.run();
  assert.deepEqual([(await b.st.read('a')).code, (await b.st.read('a')).enabled, await b.gated()], [reviewed, true, []]);
});

test('pull gate: a new script pulled disabled stays gated when the remote later enables it', async () => {
  const s = fakeServer([{ ...R('v1', 1, false), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  assert.deepEqual(await b.gated(), [{ id: 'a', reasons: ['new script'] }]);
  s.db.set('a', { ...R('v1', 2, true), id: 'a' });
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, false);
  assert.equal((await b.gated()).length, 1);
  await b.st.setEnabled('a', true);
  await b.sync.run();
  s.db.set('a', { ...R('v1', 4, true), id: 'a' }); // nothing changed but the rev
  await b.sync.run();
  assert.equal((await b.st.read('a')).enabled, true);
});

test('pull gate: a pulled code edit of a locally-off script lands off and gated', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const b = await browser(s.fetchFn);
  await b.sync.run(); // new: off, gated
  await b.st.setEnabled('a', true);
  await b.sync.run(); // pushes enabled
  await b.st.setEnabled('a', false);
  await b.sync.run(); // pushes the user's off
  const rev = s.db.get('a')!.rev;
  s.db.set('a', { ...R('v2', rev + 1, true), id: 'a' }); // same-scope code edit, remote on
  await b.sync.run();
  assert.deepEqual([(await b.st.read('a')).code, (await b.st.read('a')).enabled], [code('v2'), false]);
  assert.deepEqual(await b.gated(), [{ id: 'a', reasons: ['edited while off'] }]);
});

const own = 'profile-0a1b2c3d';
const deletes = (s: ReturnType<typeof fakeServer>) => [...s.spaces].flatMap(([n, m]) => [...m.values()].filter((r) => r.deleted).map((r) => `${n}/${r.id}`));

test('spaces: setup takes the profile\'s own, apart from default, and names the others; the same URL again keeps it', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'theirs' }]);
  const b = await browser(s.fetchFn, false);
  await b.st.write('mine', code('mine'));
  assert.deepEqual(await b.sync.configure('https://s.example/', 'tok'), [{ name: 'default', scripts: 1 }]);
  assert.deepEqual(await b.sync.run(), { ...none, pushed: 1 });
  assert.deepEqual([(await b.sync.report()).space, [...s.db.keys()], [...s.spaces.get(own)!.keys()]], [own, ['theirs'], ['mine']]);
  assert.deepEqual((await b.st.list()).map((x) => x.id), ['mine']);

  const old = await browser(s.fetchFn); // set up before spaces
  await old.sync.run();
  const base = await old.state();
  await old.sync.configure('https://s.example', 'tok'); // a new token, say
  assert.deepEqual([(await old.sync.report()).space, await old.state()], ['default', base]);
  await assert.rejects(old.sync.configure('https://s.example', 'tok', '../x'), /invalid space name/);
});

test('spaces: a switch never sends a delete, and deletes nothing here', async () => {
  const s = fakeServer();
  const b = await browser(s.fetchFn);
  for (const id of ['x', 'y']) await b.st.write(id, code(id));
  await b.sync.run();
  await b.st.remove('y'); // not synced yet: against default's base this is a delete
  s.spaces.set('work', new Map([['y', { ...R('work-y', 1), id: 'y' }]])); // the same rev as the base of default's y
  await b.sync.configure('https://s.example', 'tok', 'work');
  assert.deepEqual(await b.state(), undefined);
  assert.deepEqual(await b.sync.run(), { ...none, pushed: 1, pulled: 1 });
  assert.deepEqual([deletes(s), [...s.db.keys()], (await b.st.list()).map((x) => x.id)], [[], ['x', 'y'], ['x', 'y']]);
  await b.sync.configure('https://s.example', 'tok', 'default'); // and back
  await b.sync.run();
  assert.deepEqual([deletes(s), (await b.st.read('x')).code], [[], code('x')]);
});

test('spaces: leave keeps the scripts here, and what is removed after it stays on the server', async () => {
  const s = fakeServer();
  const b = await browser(s.fetchFn);
  await b.st.write('x', code('x'));
  await b.sync.run();
  const sent = s.puts.length;
  await b.sync.leave();
  assert.deepEqual([(await b.sync.report()).configured, await b.state(), (await b.st.list()).length], [false, undefined, 1]);
  await b.st.remove('x');
  await assert.rejects(b.sync.run(), /not configured/);
  assert.deepEqual([s.puts.length, s.db.get('x')!.deleted], [sent, false]);
  await b.sync.configure('https://s.example', 'tok', 'default'); // linked again: it comes back, no delete goes out
  await b.sync.run();
  assert.deepEqual([deletes(s), (await b.st.list()).map((x) => x.id)], [[], ['x']]);
});

test('spaces: a leave during a run is not undone by that run', async () => {
  const s = fakeServer();
  const b = await browser(s.fetchFn);
  await b.st.write('x', code('x'));
  let left: Promise<void> | undefined;
  s.onFirstPut(() => void (left = b.sync.leave()));
  await b.sync.run().catch(() => {});
  await left;
  assert.deepEqual([(await b.sync.report()).configured, await b.state()], [false, undefined]);
});

test('spaces: a server without them is refused, never read as empty; default still works there', async () => {
  const s = fakeServer([{ ...R('v1', 1), id: 'a' }]);
  const before = (async (u: string, i?: RequestInit) => (new URL(u).pathname.startsWith('/spaces') ? Response.json({ error: 'not found' }, { status: 404 }) : s.fetchFn(u, i))) as typeof fetch;
  const b = await browser(before, false);
  await assert.rejects(b.sync.configure('https://s.example', 'tok'), /no spaces \(HTTP 404\): redeploy/);
  assert.equal((await b.sync.report()).configured, false);
  assert.deepEqual(await b.sync.configure('https://s.example', 'tok', 'default'), []);
  assert.equal((await b.sync.run()).pulled, 1);
  await b.kv.set(CONFIG_KEY, { url: 'https://s.example', token: 'tok', space: 'work' }); // the server was rolled back
  assert.match((await b.sync.run()).errors[0]!, /no spaces \(HTTP 404\)/);
  assert.equal((await b.st.list()).length, 1);
});

// What scripts/sync-e2e.ts did against a real server with two host homes, now with two stores and a fake server.
test('two browsers: create, edit, disable, concurrent edit, delete', async () => {
  const s = fakeServer();
  const A = await browser(s.fetchFn);
  const B2 = await browser(s.fetchFn);
  const on = async (x: typeof A, id: string) => { await x.st.setEnabled(id, true); }; // a pulled script lands off: the user turns it on

  await A.st.write('x', code('v1'));
  await A.sync.run(); await B2.sync.run();
  assert.match((await B2.st.read('x')).code, /v1/);
  await on(B2, 'x');

  await B2.st.write('x', code('v2-from-B'));
  await B2.sync.run(); await A.sync.run();
  assert.match((await A.st.read('x')).code, /v2-from-B/);
  assert.equal((await A.st.read('x')).enabled, false); // new code from the server waits for approval
  await on(A, 'x');
  await A.sync.run(); await B2.sync.run();

  await A.st.setEnabled('x', false);
  await A.sync.run(); await B2.sync.run();
  assert.equal((await B2.st.read('x')).enabled, false);

  await A.st.write('x', code('edit-A'));
  await B2.st.write('x', code('edit-B'));
  await A.sync.run(); await B2.sync.run();
  assert.match((await B2.st.read('x')).code, /edit-A/);
  assert.equal((await B2.st.read('x-conflict')).enabled, false);
  assert.match((await B2.st.read('x-conflict')).code, /edit-B/);
  await A.sync.run();
  assert.match((await A.st.read('x-conflict')).code, /edit-B/);

  await A.st.remove('x');
  await A.sync.run(); await B2.sync.run();
  assert.deepEqual((await B2.st.list()).map((x) => x.id), ['x-conflict']);
});

const withLib = (n: string) => withHeader('// @require lib/x.js\n', n);

test('a pulled script that requires lib/ files this browser lacks is stored, and keeps its files when it exists', async () => {
  const s = fakeServer([{ ...R('x', 1), id: 'a', code: withLib('v1') }]);
  const b = await browser(s.fetchFn);
  assert.deepEqual(await b.sync.run(), { pushed: 0, pulled: 1, conflicts: 0, errors: [] });
  assert.equal((await b.st.read('a')).code, withLib('v1'));
  await b.st.writeFile('a', 'lib/x.js', 'X');
  s.db.set('a', { ...R('x', 2), id: 'a', code: withLib('v2') });
  assert.deepEqual((await b.sync.run()).errors, []);
  assert.deepEqual([(await b.st.read('a')).code, await b.st.files('a')], [withLib('v2'), { 'lib/x.js': 'X' }]);
});

test('a conflict on a script with lib/ files keeps them in the -conflict copy', async () => {
  const s = fakeServer([{ ...R('x', 1), id: 'a', code: withLib('v1') }]);
  const b = await browser(s.fetchFn);
  await b.sync.run();
  await b.st.writeFile('a', 'lib/x.js', 'X');
  await b.st.write('a', withLib('local'));
  s.db.set('a', { ...R('x', 2), id: 'a', code: withLib('remote') });
  const r = await b.sync.run();
  assert.deepEqual([r.conflicts, r.errors], [1, []]);
  assert.deepEqual([(await b.st.read('a-conflict')).code, await b.st.files('a-conflict')], [withLib('local'), { 'lib/x.js': 'X' }]);
  assert.equal((await b.st.read('a')).code, withLib('remote'));
});
