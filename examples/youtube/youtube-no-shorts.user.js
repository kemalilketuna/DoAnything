// ==UserScript==
// @name        YouTube without Shorts
// @description Hides Shorts shelves and Shorts videos on the home, watch, search and subscription pages, removes the Shorts menu entry, and opens any Shorts link as a normal video
// @match       https://www.youtube.com/*
// @run-at      document-start
// ==/UserScript==
const toWatch = () => {
  const m = location.pathname.match(/^\/shorts\/?([\w-]*)/);
  if (m) location.replace(m[1] ? `/watch?v=${m[1]}` : '/');
};
toWatch();
document.addEventListener('yt-navigate-finish', toWatch, { signal }); // SPA navigation into /shorts

const s = document.createElement('style');
s.textContent = `
ytd-reel-shelf-renderer,
ytd-rich-shelf-renderer[is-shorts],
ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
grid-shelf-view-model:has(ytm-shorts-lockup-view-model),
ytd-rich-item-renderer:has(a[href^="/shorts/"]),
ytd-video-renderer:has(a[href^="/shorts/"]),
ytd-grid-video-renderer:has(a[href^="/shorts/"]),
ytd-compact-video-renderer:has(a[href^="/shorts/"]),
yt-lockup-view-model:has(a[href^="/shorts/"]),
ytd-guide-entry-renderer:has(a[href^="/shorts"], a[title="Shorts"]),
ytd-mini-guide-entry-renderer:has(a[href^="/shorts"], a[title="Shorts"]),
yt-tab-shape[tab-title="Shorts"] { display: none !important; }`;
document.documentElement.append(s);
signal.addEventListener('abort', () => s.remove());
