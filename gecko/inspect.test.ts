import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleInspect } from './inspect.ts';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';

const loc = { tabId: 1, desc: 't1', bcid: 7, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };
const cookie = (name: string, host: string, uc = 0, httpOnly = false) => ({ name, host, value: `SECRET-${name}`, isHttpOnly: httpOnly, originAttributes: { userContextId: uc } });

function setup(chrome: Record<string, unknown> = {}, page: Record<string, unknown> = {}) {
  const tab: FakeTab = {
    actor: 't1', url: 'http://a/', browsingContextID: 7,
    page: {
      setTimeout, URL,
      location: { href: 'http://a/' },
      document: { title: 'T', scripts: [{ src: '' }, { src: 'http://a/x.js' }], querySelectorAll: () => [{ src: 'http://sub.b.com/f' }, { src: 'about:blank' }] },
      localStorage: { k1: '1', k2: '2' }, sessionStorage: {},
      navigator: { serviceWorker: { getRegistrations: async () => [] } },
      performance: { getEntriesByType: () => [{ initiatorType: 'script', name: 'http://a/x.js' }, { initiatorType: 'script', name: 'http://cdn/dyn.js' }, { initiatorType: 'img', name: 'http://a/i.png' }] },
      ...page,
    },
  };
  const f = fakeRdp([tab], chrome);
  const g = createGecko(async () => f.rdp);
  return { g, f, run: (req: any) => handleInspect(g, { id: 1, tab: 1, ...req }, loc) };
}

test('inspect: the Chrome report; cookies of the tab’s container for the frame hosts; names and flags only, never values', async () => {
  const asked: number[] = [];
  const { g, run } = setup({
    BrowsingContext: { get: (id: number) => (asked.push(id), { originAttributes: { userContextId: 3 }, getAllBrowsingContextsInSubtree: () => ['http://a/', 'http://sub.b.com/f', 'about:blank'].map((spec) => ({ currentWindowGlobal: { documentURI: { spec } } })) }) },
    Services: { cookies: { cookies: [
      cookie('sid', '.b.com', 3, true), cookie('x', 'other.com', 3), cookie('mine', 'a', 3), cookie('wrongContainer', '.b.com', 0),
    ] } },
  }, { location: { href: 'http://a/' }, document: { title: 'T', scripts: [{ src: '' }, { src: 'http://a/x.js' }], querySelectorAll: () => [{ src: 'http://evil.com/' }] } });
  const out = await run({ op: 'inspect' }) as string;
  assert.equal(out, [
    'url: http://a/', 'title: T', 'frames: 3', 'scripts: 3', 'localStorage: 2 k1, k2', 'sessionStorage: 0',
    'cookies: 2', '  sid  .b.com  httpOnly', '  mine  a', 'serviceWorkers: 0', 'resources: script 2, img 1',
  ].join('\n'));
  assert.deepEqual(asked, [7, 7]); // an iframe src the page claims (evil.com) is not a host
  assert.ok(!out.includes('SECRET'));
  await g.shutdown();
});

test('shot: a PNG data url of what the tab is scrolled to, drawn by the parent process at its pixel ratio', async () => {
  const drawn: unknown[] = [];
  const { g, run } = setup({
    DOMRect: class { r: number[]; constructor(...r: number[]) { this.r = r; } },
    BrowsingContext: { get: () => ({ currentWindowGlobal: { drawSnapshot: async (r: any, s: number, bg: string) => (drawn.push([...r.r, s, bg]), { width: 200, height: 100, close() {} }) } }) },
    Services: { appShell: { hiddenDOMWindow: { document: { createElementNS: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: (t: string) => `data:${t};base64,QUJD` }) } } } },
  }, { scrollX: 5, scrollY: 900, innerWidth: 100, innerHeight: 50, devicePixelRatio: 2 });
  assert.equal(await run({ op: 'shot' }), 'data:image/png;base64,QUJD');
  assert.deepEqual(drawn, [[5, 900, 100, 50, 2, 'rgb(255,255,255)']]);
  await g.shutdown();
});

test('shot: no area, an oversized page, or a tab without a page are clear errors', async () => {
  await assert.rejects(setup({}, { scrollX: 0, scrollY: 0, innerWidth: 0, innerHeight: 0, devicePixelRatio: 1 }).run({ op: 'shot' }), /no visible area/);
  for (const dpr of [0, -1]) await assert.rejects(setup({}, { scrollX: 0, scrollY: 0, innerWidth: 10, innerHeight: 10, devicePixelRatio: dpr }).run({ op: 'shot' }), /invalid pixel ratio/);
  await assert.rejects(setup({}, { scrollX: 0, scrollY: 0, innerWidth: 20000, innerHeight: 20000, devicePixelRatio: 1 }).run({ op: 'shot' }), /too large to capture/);
  const none = setup({ DOMRect: class {}, BrowsingContext: { get: () => ({ currentWindowGlobal: null }) } }, { scrollX: 0, scrollY: 0, innerWidth: 10, innerHeight: 10, devicePixelRatio: 1 });
  await assert.rejects(none.run({ op: 'shot' }), /the tab has no page to capture/);
});

test('shot: a page that returns source text for its size is refused; the text never reaches the chrome console', async () => {
  const evil = '1}); Services.prefs.clearUserPref("x"); ({';
  const { g, f, run } = setup({}, { scrollX: 0, scrollY: 0, innerWidth: evil, innerHeight: 10, devicePixelRatio: 1 });
  await assert.rejects(run({ op: 'shot' }), /^Error: the page returned an invalid number$/);
  assert.equal(f.calls.some((c) => c[0] === 'con:chrome' && c[1] === 'evaluateJSAsync'), false);
  await g.shutdown();
});
