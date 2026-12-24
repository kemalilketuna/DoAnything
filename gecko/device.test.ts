import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDriver } from './driver.ts';
import { fakeRdp } from './fakerdp.ts';
import { createGecko, RemoteOff } from './session.ts';

// The parent process as the emulation sees it: one tab, its <browser>, its browsing context and the observer service.
function setup({ bothFails = false, rdm = false, open }: { bothFails?: boolean; rdm?: boolean; open?: () => never } = {}) {
  const context = (inRDMPane = false) => ({ id: 4, browserId: 9, parent: null, inRDMPane, touchEventsOverride: 'none', overrideDPPX: 0, customUserAgent: '', customPlatform: '', fullZoom: 1, evicted: 0,
    sessionHistory: { evictAllDocumentViewers() { bc.evicted++; } } });
  let bc = context(rdm);
  const observers = new Set<any>();
  const target = () => { const on = new Map<string, () => void>(); return { on, addEventListener: (t: string, f: () => void) => on.set(t, f), removeEventListener: (t: string) => on.delete(t) }; };
  const css = new Map<string, string>();
  const progress = new Set<any>();
  const browser: any = {
    ...target(), browserId: 9, get browsingContext() { return bc; },
    addProgressListener: (l: any) => progress.add(l), removeProgressListener: (l: any) => progress.delete(l),
    style: { setProperty: (k: string, v: string) => css.set(k, v) },
    getAttribute: () => null, removeAttribute: () => css.clear(),
    getBoundingClientRect: () => ({ width: parseFloat(css.get('width') ?? '1200'), height: Math.min(700, parseFloat(css.get('height') ?? '700')) }),
  };
  const tab: any = { ...target(), linkedBrowser: browser, ownerDocument: { defaultView: { navigator: { userAgent: 'Mozilla/5.0 (X11; rv:162.0) Gecko/20100101 Firefox/162.0' } } } };
  browser.ownerGlobal = { gBrowser: { getTabForBrowser: () => tab } };
  tab.ownerGlobal = { SessionStore: { getCustomTabValue: () => '"n1"', deleteCustomTabValue() {} } };
  const f = fakeRdp([{ actor: 't1', url: 'http://a/', browsingContextID: 4, page: {} }], {
    BrowsingContext: { get: () => ({ embedderElement: browser }), getCurrentTopByBrowserId: () => bc },
    ChromeUtils: { generateQI: () => () => {} }, Ci: { nsIWebProgress: { NOTIFY_LOCATION: 64 } },
    Services: { obs: { addObserver: (o: any) => observers.add(o), removeObserver: (o: any) => observers.delete(o) } },
  });
  const asked: string[] = [];
  const d = createDriver({ app: 'zen', gecko: createGecko(async () => (open ? open() : f.rdp)), askExtension: async (r): Promise<any> => {
    if (r.op === 'locate') return { tabId: 3, url: 'http://a/', active: true, windowId: 1, nonce: 'n1' };
    if (r.op !== 'device') throw new Error(`unexpected ${r.op}`);
    asked.push(`${r.mode} ${r.tab}`);
    if (r.mode === 'both' && bothFails) throw new Error('refuses framing');
    return r.mode;
  } });
  return {
    asked, css, observers, progress, tab, browser, bc: () => bc,
    device: (mode: any) => d.handle({ id: 1, op: 'device', tab: 'a', mode }),
    navigate: (other = {}) => { bc = { ...context(), ...other }; for (const o of observers) o.observe(bc); },
    shutdown: () => d.shutdown(),
  };
}

test('phone: size capped to the tab, touch and a mobile user agent; a navigation keeps it; off undoes all of it', async () => {
  const s = setup();
  assert.equal(await s.device('phone'), 'phone 390x700');
  const check = () => {
    const b = s.bc();
    assert.deepEqual([b.inRDMPane, b.touchEventsOverride, b.overrideDPPX, b.customPlatform], [true, 'enabled', 3, 'Linux armv81']);
    assert.equal(b.customUserAgent, 'Mozilla/5.0 (Android 15; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0');
  };
  check();
  s.navigate();
  check();
  s.navigate({ browserId: 10 }); // another tab's context
  assert.equal(s.bc().inRDMPane, false);
  s.navigate();
  s.bc().fullZoom = 1.5;
  s.browser.on.get('FullZoomChange')();
  assert.equal(s.css.get('width'), '585px');
  assert.equal(await s.device('off'), 'off');
  const b = s.bc();
  assert.deepEqual([b.inRDMPane, b.touchEventsOverride, b.overrideDPPX, b.customUserAgent, b.customPlatform, b.evicted], [false, 'none', 0, '', '', 1]);
  assert.deepEqual([s.css.size, s.observers.size, s.browser.on.size, s.tab.on.size], [0, 0, 0, 0]);
  assert.equal(await s.device('off'), 'off');
  await s.shutdown();
});

test('both: the phone identity without its size; it goes with the page, not with a hash change', async () => {
  const s = setup();
  assert.equal(await s.device('phone'), 'phone 390x700');
  assert.equal(await s.device('both'), 'both');
  const look = () => { const b = s.bc(); return [b.touchEventsOverride, b.overrideDPPX, /Android.*Mobile/.test(b.customUserAgent), b.customPlatform, s.css.size]; };
  assert.deepEqual(look(), ['enabled', 0, true, 'Linux armv81', 0]);
  const [l] = s.progress;
  l.onLocationChange({ isTopLevel: false }, null, null, 0); // a frame
  l.onLocationChange({ isTopLevel: true }, null, null, 1); // same document
  assert.equal(look()[0], 'enabled');
  l.onLocationChange({ isTopLevel: true }, null, null, 0);
  assert.deepEqual(look(), ['none', 0, false, '', 0]);
  assert.deepEqual([s.progress.size, s.observers.size], [0, 0]);
  await s.shutdown();
});

test('one mode at a time; a failed both puts the emulation back', async () => {
  const s = setup({ bothFails: true });
  await Promise.all([s.device('phone'), s.device('tablet')]);
  assert.equal(s.observers.size, 1);
  assert.match(s.bc().customUserAgent, /Tablet/);
  await assert.rejects(s.device('both'), /refuses framing/);
  assert.match(s.bc().customUserAgent, /Tablet/);
  assert.deepEqual(s.asked, ['off 3', 'off 3', 'both 3']);
  s.tab.on.get('TabClose')();
  assert.equal(s.observers.size, 0);
  await assert.rejects(s.device('watch'), /device mode must be one of/);
  await s.shutdown();
});

test("the user's own Responsive Design Mode is left alone", async () => {
  const s = setup({ rdm: true });
  await assert.rejects(s.device('phone'), /Responsive Design Mode is open/);
  await s.device('off');
  assert.equal(s.bc().inRDMPane, true);
  await s.shutdown();
});

test('without remote control off still works, the rest says what is missing; a failed check is never skipped', async () => {
  const s = setup({ open: () => { throw new RemoteOff('run da start'); } });
  assert.equal(await s.device('off'), 'off');
  for (const m of ['phone', 'both']) await assert.rejects(s.device(m), /run da start/);
  assert.deepEqual(s.asked, ['off a']);
  const bad = setup({ open: () => { throw new Error('held by another program'); } });
  await assert.rejects(bad.device('off'), /held by another program/);
});
