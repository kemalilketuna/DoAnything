import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko, targetError } from './session.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ask = (tabId: number, nonce: string, url = 'http://a/') => async () => ({ tabId, url, active: true, windowId: 1, nonce });
const LOC = Symbol.for('doanything.locate');
const T = (actor: string, nonce?: string, url = 'http://a/', bcid = 1): FakeTab => ({ actor, url, browsingContextID: bcid, page: { [LOC]: nonce } });
const nonceOf = (f: ReturnType<typeof fakeRdp>, t: FakeTab) => (f.ctxOf(t) as any)[LOC];

function setup(tabs: FakeTab[]) {
  const f = fakeRdp(tabs);
  let opened = 0;
  const g = createGecko(async () => (opened++, f.rdp));
  return { g, f, tabs, opened: () => opened, evals: () => f.calls.filter((c) => c[1] === 'evaluateJSAsync') };
}

afterEach(() => void delete process.env.DOANYTHING_GECKO_IDLE_MS);

test('locate: the one tab holding the nonce; it is deleted there and nowhere else', async () => {
  const [a, b, c] = [T('a'), T('b', 'n1'), T('c', 'other')];
  const s = setup([a, b, c]);
  const l = await s.g.locate(5, ask(5, 'n1'));
  assert.deepEqual([l.desc, l.bcid, l.tabId], ['b', 1, 5]);
  assert.deepEqual([nonceOf(s.f, a), nonceOf(s.f, b), nonceOf(s.f, c)], [undefined, undefined, 'other']);
  await s.g.shutdown();
});

test('locate: a huge page-controlled value is not read, only compared by length', async () => {
  const s = setup([T('a', 'x'.repeat(50_000))]);
  await assert.rejects(s.g.locate(5, ask(5, 'n')), /could not match tab 5/);
  assert.equal(s.f.calls.some((c) => c[1] === 'substring'), false);
  await s.g.shutdown();
});

test('locate: 0 and 2 matches fail with the reload hint', async () => {
  for (const tabs of [[T('a', 'x')], [T('a', 'n'), T('b', 'n')]]) {
    const s = setup(tabs);
    await assert.rejects(s.g.locate(5, ask(5, 'n')), /could not match tab 5 to a browser tab; reload the tab and retry/);
    await s.g.shutdown();
  }
});

test('locate: only tabs with the extension’s URL are asked; echoing the nonce from another URL never matches; the hash is ignored', async () => {
  const s = setup([T('evil', 'n', 'http://evil/'), T('real', 'n', 'http://a/#frag')]);
  assert.equal((await s.g.locate(5, ask(5, 'n', 'http://a/'))).desc, 'real');
  assert.equal(s.f.calls.filter((c) => c[1] === 'getTarget' && c[0] === 'evil').length, 0);
  await s.g.shutdown();
  const only = setup([T('evil', 'n', 'http://evil/')]);
  await assert.rejects(only.g.locate(5, ask(5, 'n')), /could not match tab 5/);
  await only.g.shutdown();
});

test('locate: zombie tabs and tabs scripts cannot reach never match; the cache skips the scan; a gone tab rescans', async () => {
  const sys = T('sys', 'n1');
  const a = T('a', 'n1'), z = { ...T('z', 'n1'), isZombieTab: true };
  const s = setup([a, z, sys]);
  // reading the nonce in `sys` throws, like a page scripts cannot reach
  Object.defineProperty(sys.page, LOC, { get() { throw new Error('System access is required'); } });
  assert.equal((await s.g.locate(5, ask(5, 'n1'))).desc, 'a');
  (s.f.ctxOf(a) as any)[LOC] = 'n2'; // the extension set a new nonce in the same tab
  const before = s.evals().length;
  assert.equal((await s.g.locate(5, ask(5, 'n2'))).desc, 'a');
  assert.equal(s.evals().length - before, 2); // the cached tab only: check + clear
  assert.equal(s.g.cache.get(5), 'a');
  s.tabs.splice(0, 1, T('b', 'n3')); // the tab went away (new descriptor)
  assert.equal((await s.g.locate(5, ask(5, 'n3'))).desc, 'b');
  assert.equal(s.g.cache.get(5), 'b');
  await s.g.shutdown();
});

test('withTab keeps state per tab; a re-located tab replaces it; idle detach drops it and closes the connection', async () => {
  process.env.DOANYTHING_GECKO_IDLE_MS = '40';
  const s = setup([T('a', 'n')]);
  const l = await s.g.locate(5, ask(5, 'n'));
  await s.g.withTab(l, async () => {});
  assert.equal(s.g.tabs.size, 1);
  await sleep(150);
  assert.equal(s.g.tabs.size, 0);
  await sleep(100);
  assert.equal(s.f.closed(), 1); // no tab state left: the connection ends
  assert.equal(s.opened(), 1);
  (s.tabs[0]!.page as any)[LOC] = 'm';
  await s.g.locate(5, ask(5, 'm')); // reconnects lazily
  assert.equal(s.opened(), 2);
  await s.g.shutdown();
});

test('shutdown ends the connection once', async () => {
  const s = setup([T('a', 'n')]);
  await s.g.locate(5, ask(5, 'n'));
  await s.g.shutdown();
  await s.g.shutdown();
  assert.equal(s.f.closed(), 1);
});

test('a dead connection surfaces as is (not as a missing tab) and the next op reconnects', async () => {
  let n = 0;
  const f = fakeRdp([T('a', 'n')]);
  const dead = { ...f.rdp, request: async () => { throw new Error('RDP frame too large: 99 bytes (RDP connection closed)'); } };
  const g = createGecko(async () => (n++ ? f.rdp : dead));
  await assert.rejects(g.locate(5, ask(5, 'n')), /frame too large/);
  assert.equal((await g.locate(5, ask(5, 'n'))).desc, 'a');
  assert.equal(n, 2);
  await g.shutdown();
});

test('evaluate gets a fresh target every time (a navigation can switch process)', async () => {
  const s = setup([T('a', 'n')]);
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
