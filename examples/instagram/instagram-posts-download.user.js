// ==UserScript==
// @name        Instagram posts download
// @description Downloads the newest N posts of an Instagram profile (photos, videos, carousels) as one zip, with a JSON record of each post
// @match       https://www.instagram.com/*
// @run-at      document-start
// @world       main
// @require     lib/youtube/mp4.js
// ==/UserScript==
// Works like the page: it reads the profile grid responses Instagram loads, asks for the next pages with a copy of the page's
// own "more posts" request (only the cursor changes), and fetches the media the page shows. Talks to instagram.com and its CDN only.
// shortcut: needs the page's first grid request (Polaris* friendly names, X-FB-* headers); when Instagram renames them, look
// again at the profile's /api/graphql requests (da watch + da net --grep graphql).
const KEY = 'xdt_api__v1__feed__user_timeline_graphql_connection';
const RESERVED = new Set(['explore', 'reels', 'direct', 'accounts', 'stories', 'p', 'reel', 'tv', 'about', 'legal']);
const objectURL = URL.createObjectURL.bind(URL); // the native one: Instagram replaces it with its own wrapper later
const clock = (s) => `${s.toFixed(1)}s`; // mp4.js names times in its errors with it
const profile = () => {
  const m = location.pathname.match(/^\/([\w.]+)\/?(?:reels\/|tagged\/)?$/);
  return m && !RESERVED.has(m[1]) ? m[1] : null;
};

// 1. Tap the grid requests: which profile (variables.username), which page (variables.after) and what came back.
// pages: after-cursor (null = first page) -> { end, more }; tpl: the page's own next-page request, replayed with another cursor.
let store = { profile: null, posts: new Map(), pages: new Map() };
let tpl = null;
const reqs = new WeakMap();
const take = (xhr, text) => {
  const q = reqs.get(xhr);
  if (!q?.body || !text?.includes(KEY)) return;
  const form = new URLSearchParams(q.body);
  if (!/^PolarisProfilePosts/.test(form.get('fb_api_req_friendly_name') ?? '')) return; // not hover cards and the like
  let vars, c;
  try { vars = JSON.parse(form.get('variables')); c = JSON.parse(text).data?.[KEY]; } catch { return; }
  if (!c || !vars?.username) return;
  if (vars.username !== store.profile) store = { profile: vars.username, posts: new Map(), pages: new Map() };
  for (const e of c.edges) store.posts.set(e.node.code, e.node);
  store.pages.set(vars.after ?? null, { end: c.page_info?.end_cursor, more: !!c.page_info?.has_next_page });
  if (vars.after) tpl = q;
};
const X = XMLHttpRequest.prototype, [ox, os, oh] = [X.open, X.send, X.setRequestHeader];
X.open = function (m, u, ...r) {
  if (/\/api\/graphql/.test(String(u))) {
    reqs.set(this, { method: m, url: String(u), headers: [] });
    this.addEventListener('load', () => take(this, this.responseType === '' || this.responseType === 'text' ? this.responseText : ''));
  }
  return ox.call(this, m, u, ...r);
};
X.setRequestHeader = function (k, v) { reqs.get(this)?.headers.push([k, v]); return oh.call(this, k, v); };
X.send = function (body) { const q = reqs.get(this); if (q && typeof body === 'string') q.body = body; return os.call(this, body); };

// The next page after `after`, asked the way the page asks for it.
const fetchPage = async (who, after) => {
  if (!tpl) { // the page has not asked for a second page yet: let it, by scrolling to the end of the grid once
    scrollTo(0, document.documentElement.scrollHeight);
    for (let i = 0; i < 30 && !tpl; i++) await sleep(500);
    scrollTo(0, 0);
    if (!tpl) throw new Error('Instagram did not load more posts; reload the profile and try again');
    if (store.pages.has(after)) return;
  }
  const form = new URLSearchParams(tpl.body);
  form.set('variables', JSON.stringify({ ...JSON.parse(form.get('variables')), after, username: who }));
  await new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open(tpl.method, tpl.url);
    for (const [k, v] of tpl.headers) x.setRequestHeader(k, v);
    x.withCredentials = true;
    x.onload = () => (x.status === 200 ? res() : rej(new Error(`more posts: HTTP ${x.status}`)));
    x.onerror = () => rej(new Error('more posts: network error'));
    x.send(form.toString());
  });
  if (!store.pages.has(after)) throw new Error('Instagram answered without posts; reload the profile and try again');
};

// 2. Store-only zip: photos and videos are compressed already.
// shortcut: no zip64, so one zip stays under 4 GB and 65535 files; split into parts if that is ever too small.
const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = (b) => { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
console.assert(crc32(new TextEncoder().encode('123456789')) === 0xcbf43926, 'instagram-posts-download: crc32');
const makeZip = () => {
  const parts = [], central = [];
  let offset = 0, count = 0;
  const rec = (sig, n) => { const v = new DataView(new ArrayBuffer(n)); v.setUint32(0, sig, true); return v; };
  return {
    get size() { return offset; },
    async add(name, blob, when) {
      const nm = new TextEncoder().encode(name), size = blob.size;
      if (offset + 30 + nm.length + size > 0xffffffff || count >= 0xffff) throw new Error('zip full (4 GB / 65535 files): pick fewer posts');
      const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
      const d = new Date(when);
      const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
      const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
      const l = rec(0x04034b50, 30), c = rec(0x02014b50, 46);
      for (const [v, o] of [[l, 4], [c, 6]]) { // same fields, central record starts 2 bytes later (version made by)
        v.setUint16(o, 20, true); v.setUint16(o + 2, 0x0800, true); v.setUint16(o + 6, time, true); v.setUint16(o + 8, date, true);
        v.setUint32(o + 10, crc, true); v.setUint32(o + 14, size, true); v.setUint32(o + 18, size, true); v.setUint16(o + 22, nm.length, true);
      }
      c.setUint16(4, 20, true);
      c.setUint32(42, offset, true);
      parts.push(l, nm, blob);
      central.push(c, nm);
      offset += 30 + nm.length + size;
      count++;
    },
    blob() {
      const e = rec(0x06054b50, 22);
      e.setUint16(8, count, true); e.setUint16(10, count, true);
      e.setUint32(12, central.reduce((s, x) => s + x.byteLength, 0), true); e.setUint32(16, offset, true);
      return new Blob([...parts, ...central, e], { type: 'application/zip' });
    },
  };
};

// 3. Media: photos at full size; videos at the best DASH quality (video and audio come apart: mp4.js joins them),
// else the progressive MP4 the post lists (sound included, at most 720p).
const get = async (url) => {
  const r = await fetch(url); // the CDN answers the page directly; from an extension it redirects
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.blob();
};
const best = (list) => list?.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
const dash = (manifest) => {
  if (!manifest) return null;
  const d = new DOMParser().parseFromString(manifest, 'application/xml');
  const top = (type, key) => [...d.querySelectorAll(`AdaptationSet[contentType="${type}"] Representation`)]
    .map((r) => ({ url: r.querySelector('BaseURL')?.textContent, w: +r.getAttribute('width'), h: +r.getAttribute('height'), bw: +r.getAttribute('bandwidth'), codec: r.getAttribute('codecs') }))
    .filter((r) => r.url).sort((a, b) => key(b) - key(a))[0];
  const video = top('video', (r) => r.w * r.h * 1e9 + r.bw);
  return video && { video, audio: top('audio', (r) => r.bw) };
};
async function video(m) {
  const prog = best(m.video_versions), d = dash(m.video_dash_manifest);
  if (d && (!prog || d.video.w * d.video.h > prog.width * prog.height)) {
    try {
      const tracks = [d.video, d.audio].filter(Boolean);
      const bufs = await Promise.all(tracks.map(async (t) => [new Uint8Array(await (await get(t.url)).arrayBuffer())]));
      return { blob: new Blob(mux(bufs, 0, Infinity), { type: 'video/mp4' }), width: d.video.w, height: d.video.h, codec: d.video.codec, audio: !!d.audio, source: d.video.url };
    } catch (e) {
      console.warn('instagram-posts-download: DASH failed, using the progressive MP4', e);
    }
  }
  if (!prog) throw new Error('no video URL');
  return { blob: await get(prog.url), width: prog.width, height: prog.height, codec: 'progressive', audio: m.has_audio ?? null, source: prog.url };
}

// 4. A floating card at the top right of profile pages, in Instagram's own colors (its CSS variables follow light and dark mode).
const css = document.createElement('style');
css.textContent = `
#da-ig-dl { position: fixed; top: 16px; right: 16px; z-index: 99999; display: none; flex-wrap: wrap; gap: 8px; width: 340px; padding: 12px;
  box-sizing: border-box; border-radius: 16px; font-family: inherit; color: rgb(var(--ig-primary-text, 0, 0, 0));
  background: rgb(var(--ig-elevated-background, 255, 255, 255)); box-shadow: 0 4px 24px rgb(0 0 0 / .35);
  border: 1px solid rgb(var(--ig-elevated-separator, 219, 219, 219)); animation: da-ig-in .2s ease-out; }
#da-ig-dl.on { display: flex; }
@keyframes da-ig-in { from { opacity: 0; transform: translateY(-8px); } }
#da-ig-dl label { display: flex; align-items: center; gap: 6px; height: 36px; padding: 0 12px; border-radius: 10px; font-weight: 600; font-size: 14px;
  background: rgb(var(--ig-colors-button-secondary-background, 239, 243, 245)); }
#da-ig-dl input { width: 48px; height: 26px; padding: 0 4px; box-sizing: border-box; border: 1px solid rgb(var(--ig-elevated-separator, 219, 219, 219));
  border-radius: 6px; background: rgb(var(--ig-primary-background, 255, 255, 255)); color: inherit; font: inherit; text-align: center; -moz-appearance: textfield; }
#da-ig-dl input::-webkit-inner-spin-button { display: none; }
#da-ig-dl button { flex: 1; white-space: nowrap; height: 36px; padding: 0 12px; border: 0; border-radius: 10px; cursor: pointer; font-family: inherit; font-weight: 600; font-size: 14px;
  background: rgb(var(--ig-colors-button-primary-background, 74, 93, 249)); color: rgb(var(--ig-colors-button-primary-text, 255, 255, 255)); }
#da-ig-dl button:hover { background: rgb(var(--ig-colors-button-primary-background--hover, 65, 80, 247)); }
#da-ig-dl button.stop { background: rgb(var(--ig-colors-button-secondary-background, 239, 243, 245)); color: inherit; }
#da-ig-dl button.stop:hover { background: rgb(var(--ig-colors-button-secondary-background--hover, 219, 223, 228)); }
#da-ig-dl :focus-visible { outline: 2px solid rgb(var(--ig-colors-button-primary-background, 74, 93, 249)); outline-offset: 2px; }
#da-ig-dl output { flex-basis: 100%; font-size: 12px; line-height: 16px; color: rgb(var(--ig-secondary-text, 115, 115, 115)); }
#da-ig-dl output:empty { display: none; }`;
document.documentElement.append(css);
const box = document.createElement('div');
box.id = 'da-ig-dl';
box.innerHTML = '<label>Last <input type="number" min="1" max="2000" value="50" aria-label="Number of posts"> posts</label><button type="button">Download as zip</button><output aria-live="polite"></output>';
const [input, btn, status] = [box.querySelector('input'), box.querySelector('button'), box.querySelector('output')];
input.addEventListener('keydown', (e) => e.key === 'Enter' && btn.click(), { signal });
const show = () => box.classList.toggle('on', !!profile());
const mount = () => { document.body.append(box); show(); };
document.body ? mount() : addEventListener('DOMContentLoaded', mount, { once: true, signal });
window.navigation?.addEventListener('navigatesuccess', show, { signal });
addEventListener('popstate', show, { signal });
let stop = false;
signal.addEventListener('abort', () => { stop = true; Object.assign(X, { open: ox, send: os, setRequestHeader: oh }); box.remove(); css.remove(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pinned = (p) => !!p.timeline_pinned_user_ids?.length;
const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;

async function run(n, who) {
  // Walk the pages from the first, cursor by cursor; pages the page already loaded are not asked for again.
  // Pinned posts sit on top out of date order, so count the others.
  if (store.profile !== who || !store.pages.has(null)) throw new Error('reload the profile first (its first posts were loaded before the script)');
  let after = null;
  while (!stop && [...store.posts.values()].filter((p) => !pinned(p)).length < n) {
    const page = store.pages.get(after);
    if (!page) throw new Error('the profile changed while loading; try again');
    if (!page.more) break;
    after = page.end;
    if (!store.pages.has(after)) {
      status.textContent = `loading ${store.posts.size} posts…`;
      await fetchPage(who, after);
      await sleep(1000); // about the pace of someone scrolling
    }
  }
  const posts = [...store.posts.values()].sort((a, b) => b.taken_at - a.taken_at).slice(0, n);
  const zip = makeZip();
  const record = [];
  let files = 0, failed = 0;
  for (const [i, p] of posts.entries()) {
    if (stop) break;
    const items = p.carousel_media?.length ? p.carousel_media : [p];
    const media = [];
    for (const [j, m] of items.entries()) {
      if (stop) break;
      const isVideo = !!(m.video_versions?.length || m.video_dash_manifest);
      const img = best(m.image_versions2?.candidates);
      const ext = isVideo ? 'mp4' : (img && new URL(img.url).pathname.match(/\.(jpe?g|png|webp|heic)$/i)?.[1]) || 'jpg';
      const file = `${day(p.taken_at)}_${p.code}_${String(j + 1).padStart(2, '0')}.${ext}`;
      const item = { index: j + 1, type: isVideo ? 'video' : 'photo', file, alt: m.accessibility_caption ?? null };
      status.textContent = `${i + 1}/${posts.length} posts · ${files} files · ${mb(zip.size)}`;
      try {
        let blob;
        if (isVideo) {
          const v = await video(m);
          blob = v.blob;
          Object.assign(item, { width: v.width, height: v.height, codec: v.codec, audio: v.audio, source: v.source });
        } else {
          if (!img) throw new Error('no photo URL');
          blob = await get(img.url);
          Object.assign(item, { width: img.width, height: img.height, source: img.url });
        }
        await zip.add(`${who}/${file}`, blob, p.taken_at * 1000);
        files++;
      } catch (e) {
        if (/zip full/.test(e.message)) throw e;
        item.error = e.message;
        failed++;
      }
      media.push(item);
    }
    record.push({
      code: p.code, url: `https://www.instagram.com/p/${p.code}/`, taken_at: new Date(p.taken_at * 1000).toISOString(),
      type: p.carousel_media?.length ? 'carousel' : p.video_versions?.length ? 'video' : 'photo', pinned: pinned(p),
      owner: p.user?.username, coauthors: (p.coauthor_producers ?? []).map((u) => u.username),
      caption: p.caption?.text ?? '', likes: p.like_count ?? null, comments: p.comment_count ?? null,
      location: p.location?.name ?? null, tagged: (p.usertags?.in ?? []).map((t) => t.user?.username), media,
    });
  }
  const json = JSON.stringify({ profile: who, saved_at: new Date().toISOString(), posts: record }, null, 2);
  await zip.add(`${who}/posts.json`, new Blob([json], { type: 'application/json' }), Date.now());
  const a = document.createElement('a');
  a.href = objectURL(zip.blob());
  a.download = `${who}_${record.length}_posts.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  status.textContent = `${record.length} posts · ${files} files · ${mb(zip.size)}${failed ? ` · ${failed} failed` : ''}${stop ? ' · stopped' : ''}`;
}

btn.addEventListener('click', async () => {
  if (btn.classList.contains('stop')) return void (stop = true);
  const n = Math.max(1, Math.min(2000, parseInt(input.value, 10) || 0));
  const who = profile();
  if (!who) return;
  stop = false;
  btn.textContent = 'Stop';
  btn.classList.add('stop');
  try { await run(n, who); } catch (e) { status.textContent = 'Error: ' + e.message; } finally { btn.textContent = 'Download as zip'; btn.classList.remove('stop'); }
}, { signal });
