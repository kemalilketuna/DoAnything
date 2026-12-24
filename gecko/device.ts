import { DEVICE_MODES, DEVICES, geckoUserAgent, type DeviceMode, type Held } from '../shared/device.ts';
import { finite } from './eval.ts';
import { RemoteOff, tabOf, type Ask, type Gecko, type Located, type Tab } from './session.ts';

// `da device phone|tablet`: what Responsive Design Mode does, without its toolbar. Chrome code in the parent process sizes
// the tab's <browser> and sets the overrides on its browsing context. No Remote Agent, so navigator.webdriver stays false.
// `both` gets the phone's identity (user agent, platform, touch) without its size: the extension's frames have the widths.
// The state is on the <browser> element, not here: it outlives this host and the DevTools connection, and goes with the tab.
const KEY = 'doanythingDevice';

const on = (bcid: number, mode: Held) => {
  const both = mode === 'both', { width, height, scale } = DEVICES[both ? 'phone' : mode];
  return `(() => {
  const tab = ${tabOf(bcid)}, b = tab.linkedBrowser, win = tab.ownerDocument.defaultView;
  const old = b.${KEY};
  if (!old && b.browsingContext.inRDMPane) throw new Error('Responsive Design Mode is open on this tab; close it first');
  const id = b.browserId, style = old ? old.style : b.getAttribute('style');
  const ua = (${geckoUserAgent.toString()})('${mode}', win.navigator.userAgent);
  const set = (bc) => {
    bc.inRDMPane = true;
    bc.touchEventsOverride = 'enabled';
    if (!${both}) bc.overrideDPPX = ${scale};
    bc.customUserAgent = ua;
    bc.customPlatform = 'Linux armv81';
    bc.setRDMPaneMaxTouchPoints?.(5);
    if (!${both}) bc.setOrientationOverride?.('portrait-primary', 0);
  };
  // The page's zoom counts: the width is in its CSS px. max-height: the whole screen of the device stays in view.
  const size = () => {
    if (${both}) return;
    const z = b.browsingContext?.fullZoom || 1;
    for (const [k, v] of Object.entries({ position: 'absolute', inset: '0', width: ${width} * z + 'px', height: ${height} * z + 'px', 'min-width': '0', 'max-width': 'none', 'max-height': '100%', margin: '0 auto', flex: 'none' })) b.style.setProperty(k, v, 'important');
  };
  // A navigation can replace the browsing context, and most overrides stay behind on the old one.
  const seen = { observe(bc) { if (bc.browserId === id && !bc.parent) set(bc); } };
  // The frames of both go with the page, and the identity with them. 1: LOCATION_CHANGE_SAME_DOCUMENT
  const left = ${both} && { QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
    onLocationChange(p, r, l, flags) { if (p.isTopLevel && !(flags & 1)) off(); } };
  // switching: the next mode sets the overrides itself (Gecko loses an orientation that is reset and set at once)
  const off = (switching) => {
    Services.obs.removeObserver(seen, 'browsing-context-attached');
    b.removeEventListener('FullZoomChange', size);
    tab.removeEventListener('TabClose', off);
    if (left) try { b.removeProgressListener(left); } catch {} // throws when the tab is gone
    if (style === null) b.removeAttribute('style'); else b.setAttribute('style', style);
    delete b.${KEY};
    const bc = BrowsingContext.getCurrentTopByBrowserId(id); // a tab moved to another window has its context there
    if (!bc || switching === true) return; // as a listener it gets an event
    bc.setRDMPaneMaxTouchPoints?.(0);
    bc.resetOrientationOverride?.();
    bc.touchEventsOverride = 'none';
    bc.overrideDPPX = 0;
    bc.customUserAgent = '';
    bc.customPlatform = '';
    bc.inRDMPane = false;
    // pages kept for back/forward hold their own overridden context
    const sh = bc.sessionHistory;
    (sh?.evictAllDocumentViewers ?? sh?.evictAllContentViewers)?.call(sh);
  };
  old?.off(true);
  Services.obs.addObserver(seen, 'browsing-context-attached');
  b.addEventListener('FullZoomChange', size);
  tab.addEventListener('TabClose', off);
  if (left) b.addProgressListener(left, Ci.nsIWebProgress.NOTIFY_LOCATION);
  b.${KEY} = { mode: '${mode}', style, off, left }; // the listener is held weakly by the browser
  try { set(b.browsingContext); size(); } catch (e) { off(); throw e; }
  const r = b.getBoundingClientRect(), z = b.browsingContext.fullZoom || 1;
  return { width: Math.round(r.width / z), height: Math.round(r.height / z) };
})()`;
};

async function emulate(g: Gecko, s: Tab, mode: Held): Promise<string> {
  const { width, height } = await g.chrome(on(s.bcid, mode)) as { width: number; height: number };
  return mode === 'both' ? mode : `${mode} ${finite(width)}x${finite(height)}`;
}

// Ends the emulation; resolves to the mode that was on.
async function endEmulation(g: Gecko, s: Tab): Promise<Held | undefined> {
  return await g.chrome(`(() => { const d = ${tabOf(s.bcid)}.linkedBrowser.${KEY}; d?.off(); return d?.mode; })()`) as Held | undefined;
}

// One mode at a time, as on Chrome: each switch ends the others first. The extension has the frames of `both`.
export async function handleDevice(g: Gecko, req: { tab: number | string; mode: DeviceMode }, ask: Ask): Promise<string> {
  const { mode } = req;
  if (!DEVICE_MODES.includes(mode)) throw new Error(`device mode must be one of: ${DEVICE_MODES.join(', ')}`);
  const frames = (tab: number | string, m: 'both' | 'off') => ask<string>({ op: 'device', tab, mode: m });
  let loc: Located;
  try {
    loc = await g.locate(req.tab, (tab) => ask({ op: 'locate', tab }));
  } catch (e) {
    // a browser without remote control has no tab emulated, but may have the frames of an older version
    if (e instanceof RemoteOff && mode === 'off') return frames(req.tab, mode);
    throw e;
  }
  return g.withTab(loc, async (s) => {
    if (mode === 'phone' || mode === 'tablet') {
      await frames(loc.tabId, 'off');
      return emulate(g, s, mode);
    }
    const was = await endEmulation(g, s);
    if (mode === 'off') return frames(loc.tabId, mode);
    await emulate(g, s, mode); // before the frames: they must load as a phone's
    try {
      return await frames(loc.tabId, mode);
    } catch (e) {
      await endEmulation(g, s);
      if (was && was !== 'both') await emulate(g, s, was);
      throw e;
    }
  });
}
