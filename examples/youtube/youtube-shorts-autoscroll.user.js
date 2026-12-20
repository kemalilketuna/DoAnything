// ==UserScript==
// @name        YouTube Shorts auto scroll
// @description Moves to the next Short when the current one finishes instead of replaying it
// @match       https://www.youtube.com/*
// ==/UserScript==
// Shorts play with loop=true, so `ended` never fires: a jump from the end back to the start means it finished.
let last = 0;
document.addEventListener('timeupdate', (e) => {
  const v = e.target;
  if (!location.pathname.startsWith('/shorts/') || !(v instanceof HTMLVideoElement) || !v.closest('ytd-shorts')) return;
  const t = v.currentTime;
  if (t < 1 && last > v.duration - 1.5) document.querySelector('#navigation-button-down button')?.click();
  last = t;
}, { capture: true, signal });
document.addEventListener('yt-navigate-finish', () => { last = 0; }, { signal });
