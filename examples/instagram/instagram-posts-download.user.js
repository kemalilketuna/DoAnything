// ==UserScript==
// @name        Instagram posts and stories download
// @description Downloads the newest N posts of an Instagram profile, the post on screen, or the story being watched, as one zip with a JSON record of each post or story
// @match       https://www.instagram.com/*
// @run-at      document-start
// @world       main
// @require     lib/youtube/mp4.js
// ==/UserScript==
// Works like the page: it reads the profile grid responses Instagram loads, asks for the next pages with a copy of the page's
// own "more posts" request (only the cursor changes), and fetches the media the page shows. Talks to instagram.com and its CDN only.
// shortcut: needs the page's first grid request (Polaris* friendly names, X-FB-* headers); when Instagram renames them, look
// again at the profile's /api/graphql requests (da watch + da net --grep graphql).
const KEY = 'xdt_api__v1__feed__user_timeline_graphql_connection', REELS = 'xdt_api__v1__feed__reels_media', CONN = `${REELS}__connection`;
const POST = 'xdt_api__v1__media__shortcode__web_info', CLIPS = 'xdt_api__v1__clips__home__connection_v2';
const RESERVED = new Set(['explore', 'reels', 'direct', 'accounts', 'stories', 'p', 'reel', 'tv', 'about', 'legal']);
const objectURL = URL.createObjectURL.bind(URL); // the native one: Instagram replaces it with its own wrapper later
const clock = (s) => `${s.toFixed(1)}s`; // mp4.js names times in its errors with it
const profile = () => {
  const m = location.pathname.match(/^\/([\w.]+)\/?(?:reels\/|tagged\/)?$/);
  return m && !RESERVED.has(m[1]) ? m[1] : null;
};
// The story being watched: /stories/<user>/[<item>/] or /stories/highlights/<id>/[<item>/].
const storyPage = () => {
  const h = location.pathname.match(/^\/stories\/highlights\/(\d+)(?:\/(\d+))?/);
  if (h) return { key: `highlight:${h[1]}`, name: `highlight_${h[1]}`, item: h[2] };
  const u = location.pathname.match(/^\/stories\/([\w.]+)(?:\/(\d+))?/);
  return u ? { user: u[1], name: u[1], item: u[2] } : null;
};
// The post on screen, on its own page or over the grid: /p/<code>/, /<user>/p/<code>/, /reel/<code>/ or /reels/<code>/ (where /reel/ leads).
const postCode = () => location.pathname.match(/^\/(?:[\w.]+\/)?(?:p|reels?)\/(?!audio\/)([\w-]+)/)?.[1] ?? null;
// Story reels by id (a user's pk, or highlight:<id>), from the page's requests and from the JSON a direct load embeds.
// A direct load sends them as reels_media; opening one from the story tray, as the edges of reels_media__connection.
// Posts opened on their own (shortcode web_info, by code) come the same two ways; reels in the /reels/ viewer, as the edges of clips__home.
const reels = new Map(), opened = new Map();
const keepReels = (list) => { for (const r of list ?? []) if (r?.id && r.items) reels.set(r.id, r); };
const keepData = (d) => { dig(d, REELS).forEach((x) => keepReels(x?.reels_media)); dig(d, CONN).forEach((x) => keepReels(x?.edges?.map((e) => e?.node)));
  dig(d, POST).forEach((x) => keepPosts(x?.items)); dig(d, CLIPS).forEach((x) => keepPosts(x?.edges?.map((e) => e?.node?.media))); };
const keepPosts = (list) => { for (const p of list ?? []) if (p?.code) opened.set(p.code, p); };
const dig = (o, k, out = []) => { if (o && typeof o === 'object') { if (k in o) out.push(o[k]); for (const v of Object.values(o)) dig(v, k, out); } return out; };
const findReel = (sp) => sp.key ? reels.get(sp.key) : [...reels.values()].find((r) => r.user?.username === sp.user && !String(r.id).startsWith('highlight:'));
// A direct load embeds the reel or post in the page's JSON: read it once it is needed.
const scanPage = () => { for (const s of document.querySelectorAll('script[type="application/json"]'))
  if ([REELS, POST, CLIPS].some((k) => s.textContent.includes(k))) try { keepData(JSON.parse(s.textContent)); } catch {} };
const watchedReel = (sp) => findReel(sp) ?? (scanPage(), findReel(sp));
const findPost = (code) => opened.get(code) ?? store.posts.get(code) ?? (scanPage(), opened.get(code));

// 1. Tap the grid requests: which profile (variables.username), which page (variables.after) and what came back.
// pages: after-cursor (null = first page) -> { end, more }; tpl: the page's own next-page request, replayed with another cursor.
let store = { profile: null, posts: new Map(), pages: new Map() };
let tpl = null;
const reqs = new WeakMap();
const take = (xhr, text) => {
  const q = reqs.get(xhr);
  if ([REELS, POST, CLIPS].some((k) => text?.includes(k))) try { keepData(JSON.parse(text).data); show(); } catch {}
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

// One photo or video into the zip as <folder>/<base>.<ext>: its JSON record, with an error instead of failing the run.
async function saveMedia(zip, folder, base, m, when) {
  const isVideo = !!(m.video_versions?.length || m.video_dash_manifest);
  const img = best(m.image_versions2?.candidates);
  const ext = isVideo ? 'mp4' : (img && new URL(img.url).pathname.match(/\.(jpe?g|png|webp|heic)$/i)?.[1]) || 'jpg';
  const item = { type: isVideo ? 'video' : 'photo', file: `${base}.${ext}`, alt: m.accessibility_caption ?? null };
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
    await zip.add(`${folder}/${item.file}`, blob, when);
  } catch (e) {
    if (/zip full/.test(e.message)) throw e;
    item.error = e.message;
  }
  return item;
}
const saveBlob = (blob, name) => {
  const a = document.createElement('a');
  a.href = objectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
};
const saveZip = async (zip, folder, name, json) => {
  await zip.add(`${folder}/${name}.json`, new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' }), Date.now());
  saveBlob(zip.blob(), `${folder}_${name}.zip`);
};

// 4. A small floating card at the top right of profile and story pages, in Instagram's own colors (its CSS variables follow light and dark mode).
const css = document.createElement('style');
css.textContent = `
#da-ig-dl { position: fixed; top: 16px; right: 16px; z-index: 99999; display: none; flex-direction: column; gap: 8px; width: 188px; padding: 10px;
  box-sizing: border-box; border-radius: 14px; font-family: inherit; color: rgb(var(--ig-primary-text, 0, 0, 0));
  background: rgb(var(--ig-elevated-background, 255, 255, 255)); box-shadow: 0 4px 24px rgb(0 0 0 / .35);
  border: 1px solid rgb(var(--ig-elevated-separator, 219, 219, 219)); animation: da-ig-in .2s ease-out; }
#da-ig-dl.on { display: flex; }
@keyframes da-ig-in { from { opacity: 0; transform: translateY(-8px); } }
@keyframes da-ig-spin { to { transform: rotate(360deg); } }
#da-ig-dl label { display: flex; align-items: center; justify-content: center; gap: 6px; height: 34px; border-radius: 10px; font-weight: 600; font-size: 13px;
  background: rgb(var(--ig-colors-button-secondary-background, 239, 243, 245)); }
#da-ig-dl input { width: 46px; height: 24px; padding: 0 4px; box-sizing: border-box; border: 1px solid rgb(var(--ig-elevated-separator, 219, 219, 219));
  border-radius: 6px; background: rgb(var(--ig-primary-background, 255, 255, 255)); color: inherit; font: inherit; text-align: center; -moz-appearance: textfield; }
#da-ig-dl input::-webkit-inner-spin-button { display: none; }
#da-ig-dl button { display: flex; align-items: center; justify-content: center; gap: 6px; white-space: nowrap; height: 34px; padding: 0 14px; border: 0; border-radius: 10px;
  cursor: pointer; font-family: inherit; font-weight: 600; font-size: 13px;
  background: rgb(var(--ig-colors-button-primary-background, 74, 93, 249)); color: rgb(var(--ig-colors-button-primary-text, 255, 255, 255)); }
#da-ig-dl button::before { content: ''; width: 16px; height: 16px; background: currentColor; -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 4v11m-5-5 5 5 5-5M5 20h14'/%3E%3C/svg%3E") center / contain no-repeat; mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 4v11m-5-5 5 5 5-5M5 20h14'/%3E%3C/svg%3E") center / contain no-repeat; }
#da-ig-dl button.all { background: rgb(var(--ig-colors-button-secondary-background, 239, 243, 245)); color: inherit; }
#da-ig-dl button.all:hover { background: rgb(var(--ig-colors-button-secondary-background--hover, 219, 223, 228)); }
#da-ig-dl:not(.many) button.all { display: none; }
#da-ig-dl.busy button:not(.stop) { opacity: .4; pointer-events: none; }
#da-ig-dl button:hover { background: rgb(var(--ig-colors-button-primary-background--hover, 65, 80, 247)); }
#da-ig-dl button.stop { background: rgb(var(--ig-colors-button-secondary-background, 239, 243, 245)); color: inherit; }
#da-ig-dl button.stop::before { box-sizing: border-box; width: 14px; height: 14px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%;
  background: none; -webkit-mask: none; mask: none; animation: da-ig-spin .8s linear infinite; }
#da-ig-dl button.stop:hover { background: rgb(var(--ig-colors-button-secondary-background--hover, 219, 223, 228)); }
#da-ig-dl :focus-visible { outline: 2px solid rgb(var(--ig-colors-button-primary-background, 74, 93, 249)); outline-offset: 2px; }
#da-ig-dl output { contain: inline-size; font-variant-numeric: tabular-nums; font-size: 12px; line-height: 16px; text-align: center; color: rgb(var(--ig-secondary-text, 115, 115, 115)); }
#da-ig-dl output:empty { display: none; }
#da-ig-dl:not([data-kind=grid]) label { display: none; }`;
document.documentElement.append(css);
const box = document.createElement('div');
box.id = 'da-ig-dl';
box.innerHTML = '<label>Last <input type="number" min="1" max="2000" value="50" aria-label="Number of posts"> posts</label><button type="button">Download zip</button><button type="button" class="all">All stories</button><output aria-live="polite"></output>';
const [input, btn, all, status] = [box.querySelector('input'), box.querySelector('button'), box.querySelector('.all'), box.querySelector('output')];
input.addEventListener('keydown', (e) => e.key === 'Enter' && btn.click(), { signal });
// Posts on a profile; on a post, that one; on a story or a carousel, the one on screen or all of them (no number to pick).
const show = () => {
  const sp = storyPage(), code = postCode();
  box.classList.toggle('on', !!(profile() || sp || code));
  if (box.classList.contains('busy')) return;
  const kind = sp ? 'story' : code ? 'post' : 'grid';
  if (box.dataset.kind !== kind) status.textContent = ''; // the last result was for another kind of page
  box.dataset.kind = kind;
  const carousel = !sp && code && findPost(code)?.carousel_media?.length > 1;
  // A reel of one: This story already saves it all; a reel not loaded yet still offers All stories.
  box.classList.toggle('many', sp ? watchedReel(sp)?.items?.length !== 1 : !!carousel);
  btn.textContent = sp ? 'This story' : carousel ? 'This photo' : code ? 'This post' : 'Download zip';
  all.textContent = sp ? 'All stories' : 'All photos';
};
const mount = () => { document.body.append(box); show(); };
document.body ? mount() : addEventListener('DOMContentLoaded', mount, { once: true, signal });
window.navigation?.addEventListener('navigatesuccess', show, { signal });
addEventListener('popstate', show, { signal });
let stop = false;
signal.addEventListener('abort', () => { stop = true; Object.assign(X, { open: ox, send: os, setRequestHeader: oh }); box.remove(); css.remove(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pinned = (p) => !!p.timeline_pinned_user_ids?.length;
const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
const mb = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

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
    const post = await savePost(zip, who, p, (media) => {
      status.textContent = `${i + 1}/${posts.length} posts · ${files + media.length} files · ${mb(zip.size)}`;
    });
    for (const m of post.media) m.error ? failed++ : files++;
    record.push(post);
  }
  await saveZip(zip, who, 'posts', { profile: who, saved_at: new Date().toISOString(), posts: record });
  status.textContent = `${record.length} posts · ${files} files · ${mb(zip.size)}${failed ? ` · ${failed} failed` : ''}${stop ? ' · stopped' : ''}`;
}

// Every photo and video of one post into the zip as <folder>/<day>_<code>_<nn>.<ext>, and its JSON record; tick(media so far) before each.
async function savePost(zip, folder, p, tick) {
  const media = [];
  for (const [j, m] of (p.carousel_media?.length ? p.carousel_media : [p]).entries()) {
    if (stop) break;
    tick(media);
    media.push({ index: j + 1, ...(await saveMedia(zip, folder, `${day(p.taken_at)}_${p.code}_${String(j + 1).padStart(2, '0')}`, m, p.taken_at * 1000)) });
  }
  return {
    code: p.code, url: `https://www.instagram.com/p/${p.code}/`, taken_at: new Date(p.taken_at * 1000).toISOString(),
    type: p.carousel_media?.length ? 'carousel' : p.video_versions?.length ? 'video' : 'photo', pinned: pinned(p),
    owner: p.user?.username, coauthors: (p.coauthor_producers ?? []).map((u) => u.username),
    caption: p.caption?.text ?? '', likes: p.like_count ?? null, comments: p.comment_count ?? null,
    location: p.location?.name ?? null, tagged: (p.usertags?.in ?? []).map((t) => t.user?.username), media,
  };
}

// One photo or video saved as the file itself, <folder>_<base>.<ext>; returns its size.
async function saveAlone(folder, base, m, when) {
  let blob;
  const item = await saveMedia({ add: async (_, b) => void (blob = b) }, folder, base, m, when);
  if (item.error) throw new Error(item.error);
  saveBlob(blob, `${folder}_${item.file}`);
  return blob.size;
}

// The post on screen: a photo or video as the file itself; of a carousel, the item on screen (one) the same way, or all as a zip with <code>.json.
async function runPost(code, one) {
  const p = findPost(code);
  if (!p) throw new Error('post not loaded yet: reload the page, then try again');
  const who = p.user?.username ?? 'instagram', alone = async (base, m) => {
    status.textContent = `1 file · ${mb(await saveAlone(who, `${day(p.taken_at)}_${p.code}${base}`, m, p.taken_at * 1000))}`;
  };
  if (!p.carousel_media?.length) return alone('', p);
  if (one) { // Instagram keeps the item on screen in the URL, as ?img_index=<n> from 1, on the post page and over the grid
    const n = parseInt(new URLSearchParams(location.search).get('img_index'), 10) || 1;
    if (!p.carousel_media[n - 1]) throw new Error(`no item ${n} in this post`);
    return alone(`_${String(n).padStart(2, '0')}`, p.carousel_media[n - 1]);
  }
  const zip = makeZip();
  const post = await savePost(zip, who, p, (media) => { status.textContent = `${media.length + 1}/${p.carousel_media.length} files · ${mb(zip.size)}`; });
  await saveZip(zip, who, p.code, { saved_at: new Date().toISOString(), post });
  const failed = post.media.filter((m) => m.error).length;
  status.textContent = `${post.media.length} files · ${mb(zip.size)}${failed ? ` · ${failed} failed` : ''}${stop ? ' · stopped' : ''}`;
}

// The story on screen (one), or every item of the reel being watched, oldest first as Instagram plays them: one file alone, more as a zip.
async function runStories(sp, one) {
  const reel = watchedReel(sp);
  if (!reel?.items?.length) throw new Error('no story loaded yet: let it start playing, then try again');
  const base = (it) => `${new Date(it.taken_at * 1000).toISOString().slice(0, 19).replace(/:/g, '-')}_${it.pk}`;
  let items = reel.items;
  if (one) { // its id is in the URL once Instagram moves past the first story; before that, the progress bar at the top
    // has one segment per story, and only the playing one holds the moving fill.
    const bar = [...document.querySelectorAll('div')].find((d) => { const h = d.getBoundingClientRect().height;
      return h > 0 && h <= 4 && d.childElementCount === items.length && [...d.children].some((c) => c.firstElementChild); });
    const it = sp.item ? items.find((x) => x.pk === sp.item) : bar && items[[...bar.children].findIndex((c) => c.firstElementChild)];
    if (!it) throw new Error('could not tell which story is on screen: go to the next one and back, then try again');
    items = [it];
  }
  if (items.length === 1) // one photo or video: the file itself, no zip
    return void (status.textContent = `1 story · ${mb(await saveAlone(sp.name, base(items[0]), items[0], items[0].taken_at * 1000))}`);
  const zip = makeZip(), stories = [];
  let failed = 0;
  for (const [i, it] of items.entries()) {
    if (stop) break;
    status.textContent = `${i + 1}/${items.length} stories · ${mb(zip.size)}`;
    const item = await saveMedia(zip, sp.name, base(it), it, it.taken_at * 1000);
    if (item.error) failed++;
    stories.push({
      id: it.pk, taken_at: new Date(it.taken_at * 1000).toISOString(), expires_at: it.expiring_at ? new Date(it.expiring_at * 1000).toISOString() : null,
      owner: it.user?.username ?? reel.user?.username, caption: it.caption?.text ?? null, ...item,
      mentions: (it.reel_mentions ?? []).map((x) => x.user?.username).filter(Boolean),
      links: (it.story_link_stickers ?? []).map((x) => x.story_link?.url).filter(Boolean),
      locations: (it.story_locations ?? []).map((x) => x.location?.name).filter(Boolean),
      hashtags: (it.story_hashtags ?? []).map((x) => x.hashtag?.name).filter(Boolean),
      music: (it.story_music_stickers ?? []).map((x) => { const a = x.music_asset_info; return a && `${a.display_artist} - ${a.title}`; }).filter(Boolean),
    });
  }
  await saveZip(zip, sp.name, 'stories', { reel: sp.name, title: reel.title ?? null, saved_at: new Date().toISOString(), stories });
  status.textContent = `${stories.length} stories · ${mb(zip.size)}${failed ? ` · ${failed} failed` : ''}${stop ? ' · stopped' : ''}`;
}

// While one runs, it becomes Stop with a spinner and the other button is dimmed (same size, so the card keeps its height).
const go = (b, one) => b.addEventListener('click', async () => {
  if (b.classList.contains('stop')) return void (stop = true);
  if (box.classList.contains('busy')) return; // the dimmed one, reached by keyboard
  const n = Math.max(1, Math.min(2000, parseInt(input.value, 10) || 0));
  const who = profile(), sp = storyPage(), code = postCode();
  if (!who && !sp && !code) return;
  const label = b.textContent;
  stop = false;
  b.textContent = 'Stop';
  b.classList.add('stop');
  box.classList.add('busy');
  try { await (sp ? runStories(sp, one) : code ? runPost(code, one) : run(n, who)); } catch (e) { status.textContent = 'Error: ' + e.message; } finally {
    b.textContent = label; b.classList.remove('stop'); box.classList.remove('busy'); show();
  }
}, { signal });
go(btn, true);
go(all, false);
