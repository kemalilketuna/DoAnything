// `da device`: the sizes, the user agent of the emulated modes, and the page code of `both`.
export const DEVICE_MODES = ['phone', 'tablet', 'both', 'off'] as const;
export type DeviceMode = (typeof DEVICE_MODES)[number];
export type Emulated = 'phone' | 'tablet';
export type Held = Emulated | 'both'; // what the browser is told until off; for `both` the phone's identity only, no size

// CSS px, portrait: a current iPhone and an iPad mini.
export const DEVICES = {
  phone: { width: 390, height: 844, scale: 3 },
  tablet: { width: 768, height: 1024, scale: 2 },
} as const;

type Brand = { brand: string; version: string };

// Emulation.setUserAgentOverride params. Android Chrome, as the engine is Chromium (an iPhone or iPad user agent would
// promise a WebKit that is not there, and Safari sends no client hints). The brands and versions are this browser's own.
export function userAgentOverride(mode: Held, ua: string, brands: Brand[], fullVersionList: Brand[]) {
  const mobile = mode !== 'tablet'; // Android tablets send no "Mobile"
  const major = /Chrome\/(\d+)/.exec(ua)?.[1] ?? '0';
  return {
    userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${mobile ? 'Mobile ' : ''}Safari/537.36`,
    platform: 'Linux armv81',
    userAgentMetadata: { brands, fullVersionList, platform: 'Android', platformVersion: '10.0.0', architecture: '', model: '', mobile },
  };
}

// Firefox for Android's, with this browser's own version. Runs in the browser too (gecko/device.ts sends its source): self-contained.
export function geckoUserAgent(mode: Held, ua: string): string {
  const v = /rv:([\d.]+)/.exec(ua)?.[1] ?? '0';
  return `Mozilla/5.0 (Android 15; ${mode === 'tablet' ? 'Tablet' : 'Mobile'}; rv:${v}) Gecko/${v} Firefox/${v}`;
}

const OVERLAY = 'da-device-both';

// Removes the overlay, if there is one, and puts <html>'s own inline overflow back.
const REMOVE = `const remove = () => {
  const o = document.getElementById('${OVERLAY}');
  if (!o) return;
  const h = document.documentElement;
  h.style.setProperty('overflow', o.dataset.overflow ?? '', o.dataset.priority ?? '');
  if (!o.dataset.styled && !h.getAttribute('style')) h.removeAttribute('style');
  o.remove();
};`;

export const BOTH_OFF = `(() => { ${REMOVE} remove(); })()`;

// Phone and tablet side by side as two same-URL iframes over the page. Resolves to '' when both show the page,
// otherwise to why not, with the page left as it was. Run in the top frame only, so it cannot nest.
// The sandbox has no allow-top-navigation: a frame-busting script cannot take the tab away on load.
// shortcut: a site that only hides itself in a frame is caught by display/visibility of html and body; other tricks show as blank frames.
export const bothOn = (timeoutMs: number) => `(async () => {
  ${REMOVE}
  remove();
  const h = document.documentElement;
  const el = (tag, css, text) => { const e = document.createElement(tag); e.style.cssText = css; if (text) e.textContent = text; return e; };
  const host = el('div', 'all:initial;position:fixed;inset:0;z-index:2147483647;opacity:0;pointer-events:none');
  host.id = '${OVERLAY}';
  host.dataset.overflow = h.style.getPropertyValue('overflow');
  host.dataset.priority = h.style.getPropertyPriority('overflow');
  if (h.hasAttribute('style')) host.dataset.styled = '1';
  const box = el('div', 'box-sizing:border-box;width:100%;height:100%;overflow:auto;display:flex;gap:40px;justify-content:safe center;padding:16px;background:#ddd;font:14px sans-serif;color:#222');
  const frames = [['Phone', ${DEVICES.phone.width}], ['Tablet', ${DEVICES.tablet.width}]].map(([name, width]) => {
    const column = el('div', 'display:flex;flex-direction:column;gap:8px;flex:none;height:100%');
    const f = el('iframe', 'flex:1;border:0;border-radius:12px;background:#fff;width:' + width + 'px');
    f.title = name;
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-top-navigation-by-user-activation');
    f.src = location.href;
    column.append(el('div', '', name + ' · ' + width + 'px'), f);
    box.append(column);
    return f;
  });
  host.attachShadow({ mode: 'open' }).append(box);
  const loaded = frames.map((f) => new Promise((ok) => f.addEventListener('load', ok, { once: true })));
  h.append(host);
  h.style.setProperty('overflow', 'hidden', 'important');
  await Promise.race([Promise.all(loaded), new Promise((ok) => setTimeout(ok, ${timeoutMs}))]);
  const shows = (f) => {
    const d = f.contentDocument; // null for a refused frame (the browser's error page is another origin)
    if (!d || !d.body || d.URL === 'about:blank') return false;
    return [d.documentElement, d.body].every((e) => { const s = f.contentWindow.getComputedStyle(e); return s.display !== 'none' && s.visibility !== 'hidden'; });
  };
  if (!host.isConnected) return 'the page removed the frames';
  if (!frames.every(shows)) { remove(); return 'the page does not show in a frame (it refuses framing, or did not load in time)'; }
  host.style.opacity = '1';
  host.style.pointerEvents = 'auto';
  return '';
})()`;
