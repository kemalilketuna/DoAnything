// The site's content script cannot read chrome.storage (local is closed to content scripts, see trustStorage):
// it talks to the background over a port, and only for the theme.
import { SITE_URL } from '../../shared/constants.ts';
import { ICON_THEME_KEY, THEME_KEY } from './icon.ts';

export const SITE_THEME_PORT = 'site-theme';

// Content scripts can use storage.local by default, and gmSecret, script code and GM values live there.
// Firefox may lack setAccessLevel: skip silently there.
export function trustStorage(area: { setAccessLevel?: (o: { accessLevel: "TRUSTED_CONTEXTS" }) => Promise<void> } = chrome.storage.local) {
  try {
    void area.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch(() => {});
  } catch {}
}

export const isSitePort = (p: { name: string; sender?: { id?: string; url?: string } }, id = chrome.runtime.id) =>
  p.name === SITE_THEME_PORT && p.sender?.id === id && !!p.sender.url && new URL(p.sender.url).origin === new URL(SITE_URL).origin;

const side = (v: unknown) => (v === 'light' || v === 'dark' ? v : undefined);

export function initSiteTheme() {
  const ports = new Set<chrome.runtime.Port>();
  chrome.runtime.onConnect.addListener((port) => {
    if (!isSitePort(port)) return;
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    void chrome.storage.local.get(THEME_KEY).then((r) => port.postMessage({ theme: side(r[THEME_KEY]) ?? null }), () => {});
    port.onMessage.addListener((m: { theme?: unknown; icon?: unknown }) => {
      const theme = side(m?.theme);
      if (theme) void chrome.storage.local.set({ [THEME_KEY]: theme, [ICON_THEME_KEY]: m.icon === 'light' ? 'light' : 'dark' });
    });
  });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && THEME_KEY in c) for (const p of ports) p.postMessage({ theme: side(c[THEME_KEY].newValue) ?? null });
  });
}
