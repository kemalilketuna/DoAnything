// The site and the extension show one theme: this carries the choice between the site's localStorage and the background
import { SITE_URL } from '../../shared/constants.ts';
import { SITE_THEME_PORT } from '../lib/sitetheme.ts';

const KEY = 'starlight-theme'; // site/src/components/ThemeToggle.astro

export default defineContentScript({
  matches: [`${SITE_URL}/*`],
  runAt: 'document_start',
  main() {
    const choice = () => {
      const v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : undefined;
    };
    const show = (v: unknown) => {
      if (v !== 'light' && v !== 'dark') v = undefined;
      if (v === choice()) return;
      if (v) localStorage.setItem(KEY, v as string);
      else localStorage.removeItem(KEY);
      // The site's toggle repaints on this event (it is otherwise only sent by other tabs).
      dispatchEvent(new StorageEvent('storage', { key: KEY }));
    };
    // The service worker may be suspended, which closes the port: reconnect lazily (a toggle click, focus, or the tab
    // becoming visible), at most once per 3 s. An updated extension invalidates this context: stop quietly.
    let port: chrome.runtime.Port | undefined;
    let last = 0;
    let dead = false;
    // The extension's choice wins; with none yet, the site's becomes it.
    const connect = () => {
      if (dead || port || Date.now() - last < 3000) return;
      last = Date.now();
      try {
        const p = (port = chrome.runtime.connect({ name: SITE_THEME_PORT }));
        p.onMessage.addListener((m: { theme: unknown }) => (m.theme ? show(m.theme) : save()));
        p.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          port = undefined;
        });
      } catch {
        dead = true;
      }
    };
    const save = () => {
      connect();
      const v = choice();
      try {
        if (v) port?.postMessage({ theme: v, icon: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark' });
      } catch {
        port = undefined;
      }
    };
    connect();
    addEventListener('da-theme', save); // the site's toggle was clicked
    addEventListener('focus', connect);
    document.addEventListener('visibilitychange', () => !document.hidden && connect());
  },
});
