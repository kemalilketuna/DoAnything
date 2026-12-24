import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fakeRdp, fakeSessionStore, type FakeTab } from './fakerdp.ts';
import { createGecko, targetError } from './session.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ask = (tabId: number, nonce: string, url = 'http://a/') => async () => ({ tabId, url, active: true, windowId: 1, nonce });
const LOC = Symbol.for('doanything.locate');
const bcids = new Map<string, number>();
// the page pre-defines the old symbol non-writable, non-configurable and throwing: locate must not depend on it
const hostile = () => { const page: Record<string, unknown> = {}; Object.defineProperty(page, LOC, { get() { throw new Error('page owns this'); }, set() { throw new Error('nope'); }, configurable: false }); return page; };
const T = (actor: string, url = 'http://a/'): FakeTab => ({ actor, url, browsingContextID: bcids.get(actor) ?? (bcids.set(actor, bcids.size + 1), bcids.size), page: hostile() });

// `values`: actor -> the value the extension left in that tab's session state
function setup(tabs: FakeTab[], values: Record<string, string | undefined> = {}) {
  const store = fakeSessionStore(new Map(tabs.map((t) => [t.browsingContextID, values[t.actor]])));
  const f = fakeRdp(tabs, store as any);
  let opened = 0;
  const g = createGecko(async () => (opened++, f.rdp));
  return { g, f, tabs, store, valueOf: (t: FakeTab) => store.get(t.browsingContextID), opened: () => opened, evals: () => f.calls.filter((c) => c[1] === 'evaluateJSAsync') };
}

afterEach(() => void delete process.env.DOANYTHING_GECKO_IDLE_MS);

test('locate: the one tab holding the nonce, even when the page owns the old symbol; the value is deleted there and nowhere else', async () => {
  const [a, b, c] = [T('a'), T('b'), T('c')];
  const s = setup([a, b, c], { b: 'n1', c: 'other' });
  const l = await s.g.locate(5, ask(5, 'n1'));
  assert.deepEqual([l.desc, l.bcid, l.tabId], ['b', b.browsingContextID, 5]);
  assert.deepEqual([s.valueOf(a), s.valueOf(b), s.valueOf(c)], [undefined, undefined, 'other']);
  await s.g.shutdown();
});

test('locate: a huge value is cut to 256 chars in the browser and never matches', async () => {
  const s = setup([T('a')], { a: 'x'.repeat(50_000) });
  await assert.rejects(s.g.locate(5, ask(5, 'n')), /could not match tab 5/);
  assert.equal(s.f.calls.some((c) => c[1] === 'substring'), false);
  await s.g.shutdown();
});

test('locate: when chrome cannot find the tab, the reason (chrome text only) is in the error', async () => {
  const a = T('a'), s = setup([a], { a: 'n' });
  s.store.drop(a.browsingContextID);
  await assert.rejects(s.g.locate(5, ask(5, 'n')), /could not match tab 5.*no browser tab for context \d+/);
  await s.g.shutdown();
});

test('locate: 0 and 2 matches fail with the reload hint', async () => {
  for (const [tabs, v] of [[[T('a')], { a: 'x' }], [[T('a'), T('b')], { a: 'n', b: 'n' }]] as const) {
    const s = setup([...tabs], v);
    await assert.rejects(s.g.locate(5, ask(5, 'n')), /could not match tab 5 to a browser tab; reload the tab and retry/);
    await s.g.shutdown();
  }
});

test('locate: only tabs with the extension’s URL are asked; the hash is ignored', async () => {
  const s = setup([T('evil', 'http://evil/'), T('real', 'http://a/#frag')], { evil: 'n', real: 'n' });
  assert.equal((await s.g.locate(5, ask(5, 'n', 'http://a/'))).desc, 'real');
  assert.equal(s.f.calls.filter((c) => c[1] === 'getTarget' && c[0] === 'evil').length, 0);
  await s.g.shutdown();
  const only = setup([T('evil', 'http://evil/')], { evil: 'n' });
  await assert.rejects(only.g.locate(5, ask(5, 'n')), /could not match tab 5/);
  await only.g.shutdown();
});

test('locate: zombie tabs and tabs with no browser tab never match; the cache skips the scan; a gone tab rescans', async () => {
  const sys = T('sys'), a = T('a'), z = { ...T('z'), isZombieTab: true };
  const s = setup([a, z, sys], { a: 'n1', z: 'n1', sys: 'n1' });
  s.store.drop(sys.browsingContextID); // chrome finds no tab for it
  assert.equal((await s.g.locate(5, ask(5, 'n1'))).desc, 'a');
  s.store.set(a.browsingContextID, 'n2'); // the extension stored a new nonce in the same tab
  const before = s.evals().length;
  assert.equal((await s.g.locate(5, ask(5, 'n2'))).desc, 'a');
  assert.equal(s.evals().length - before, 2); // the cached tab only: check + clear
  assert.equal(s.g.cache.get(5), 'a');
  const b = T('b');
  s.tabs.splice(0, 1, b); // the tab went away (new descriptor)
  s.store.set(b.browsingContextID, 'n3');
  assert.equal((await s.g.locate(5, ask(5, 'n3'))).desc, 'b');
  assert.equal(s.g.cache.get(5), 'b');
  await s.g.shutdown();
});

test('withTab keeps state per tab; a re-located tab replaces it; idle detach drops it and closes the connection', async () => {
  process.env.DOANYTHING_GECKO_IDLE_MS = '40';
  const s = setup([T('a')], { a: 'n' });
  const l = await s.g.locate(5, ask(5, 'n'));
  await s.g.withTab(l, async () => {});
  assert.equal(s.g.tabs.size, 1);
  await sleep(150);
  assert.equal(s.g.tabs.size, 0);
  await sleep(100);
  assert.equal(s.f.closed(), 1); // no tab state left: the connection ends
  assert.equal(s.opened(), 1);
  s.store.set(s.tabs[0]!.browsingContextID, 'm');
  await s.g.locate(5, ask(5, 'm')); // reconnects lazily
  assert.equal(s.opened(), 2);
  await s.g.shutdown();
});

test('shutdown ends the connection once', async () => {
  const s = setup([T('a')], { a: 'n' });
  await s.g.locate(5, ask(5, 'n'));
  await s.g.shutdown();
  await s.g.shutdown();
  assert.equal(s.f.closed(), 1);
});

test('a dead connection surfaces as is (not as a missing tab) and the next op reconnects', async () => {
  let n = 0;
  const f = fakeRdp([T('a')], fakeSessionStore(new Map([[1, 'n']])) as any);
  const dead = { ...f.rdp, request: async () => { throw new Error('RDP frame too large: 99 bytes (RDP connection closed)'); } };
  const g = createGecko(async () => (n++ ? f.rdp : dead));
  await assert.rejects(g.locate(5, ask(5, 'n')), /frame too large/);
  assert.equal((await g.locate(5, ask(5, 'n'))).desc, 'a');
  assert.equal(n, 2);
  await g.shutdown();
});

test('evaluate gets a fresh target every time (a navigation can switch process)', async () => {
  const s = setup([T('a')], { a: 'n' });
  const l = await s.g.locate(5, ask(5, 'n'));
  await s.g.withTab(l, async (t) => { await s.g.evaluate(t, '1'); await s.g.evaluate(t, '2'); });
  assert.equal(s.f.calls.filter((c) => c[1] === 'getTarget').length, 1 /* scan */ + 1 /* clear */ + 2);
  await s.g.shutdown();
});

test('targetError on a TCP port (Windows): a browser started by hand (no recorded bin) is still checked by its .exe name', () => {
  const held = (cmd: string) => () => `p9\nc${cmd}\nu${process.getuid?.() ?? 0}\nn127.0.0.1:6000\n`;
  assert.equal(targetError(6000, 'zen', undefined, held('zen.exe')), undefined);
  assert.match(targetError(6000, 'zen', undefined, held('evil.exe')) ?? '', /held by "evil.exe".*not Zen/);
  assert.match(targetError(6000, 'zen', undefined, () => '') ?? '', /cannot tell which process/);
});

test('targetError on a TCP port: with a bin the listener check still runs', () => {
  let asked = 0;
  const e = targetError(6000, 'zen', '/x/zen', () => { asked++; return ''; });
  assert.equal(asked, 1);
  assert.ok(e); // empty listener table: nothing holds the port
});

test('locate: an extension from v0.3.4 (nonce in the page, no session value) still matches, and its page symbol is deleted', async () => {
  const a: FakeTab = { actor: 'a', url: 'http://a/', browsingContextID: 90, page: { [LOC]: 'old' } };
  const s = setup([a, T('b')]);
  const l = await s.g.locate(5, ask(5, 'old'));
  assert.equal(l.desc, 'a');
  assert.equal((s.f.ctxOf(a) as any)[LOC], undefined);
  await s.g.shutdown();
});

test('a tab whose navigation replaced its browsing context is used by the new one', async () => {
  const g = createGecko(async () => { throw new Error('not needed'); });
  const at = (bcid: number) => g.withTab({ tabId: 1, url: 'http://a/', active: true, windowId: 1, nonce: '', desc: 't1', bcid }, async (s) => s.bcid);
  assert.deepEqual([await at(4), await at(5)], [4, 5]);
  await g.shutdown();
});
