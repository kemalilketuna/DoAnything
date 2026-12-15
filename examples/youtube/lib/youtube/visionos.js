// The media through the VISIONOS client: the player API's plain googlevideo URLs, fetched by byte range.
// load() asks YouTube's player API for the video as the Apple Vision Pro app, which still gets plain file URLs and needs no
// PO token. Each format is one fragmented MP4 file: the init segment (codec setup, bytes 0..initRange.end), the sidx index
// (indexRange: which byte range holds which seconds), then the media segments. run() reads the index, fetches only the
// segments covering from..to (10 MB pieces, 4 at a time) and returns them for mux() (mp4.js). preview() does the same for the
// one segment under the part picker's handle.

// shortcut: YouTube keeps changing which clients need a PO token; VISIONOS needs none as of 2026-12.
// When downloads start 403-ing after ~1 minute, take a token-free client from yt-dlp's INNERTUBE_CLIENTS.
const CLIENT = { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471' };
const CHUNK = 10 << 20;

// SABR's formats have no url; these must have one, and the init and index ranges
const usable = (f) => f.url && f.indexRange && f.initRange;

// The large frame, sharp: a ~480p picture-only stream fed through MediaSource (as YouTube's own players do) and only ever seeked.
// Just the segment under the handle is fetched, in one request: get() follows googlevideo's redirect once, then asks that node
// directly. Fetched segments stay buffered, so going back is instant. During a fetch only the newest wanted time is kept,
// so a drag never queues requests up.
function preview(vp, pr, f, len, d) { // pr: unused here, sabr.js needs it
  const ms = new MediaSource(), opened = once(ms, 'sourceopen'), have = new Set(); // have: segments already appended
  let sb, segs, ready;
  const grab = async ({ off, size }, sig) => { // in up to 4 parallel pieces: googlevideo serves each request at a slow, steady rate
    const n = Math.min(4, Math.ceil(size / 65536)), step = Math.ceil(size / n), buf = new Uint8Array(size);
    await Promise.all(Array.from({ length: n }, async (_, k) => buf.set(await get(f, off + k * step, Math.min(off + (k + 1) * step, off + size) - 1, sig), k * step)));
    return buf;
  };
  return previewer(vp, d, ms, async (x, sig) => {
    ready ??= opened.then(async () => {
      const head = await get(f, 0, +f.indexRange.end, sig);
      segs = segments(head, +f.indexRange.start);
      ms.duration = len;
      sb = ms.addSourceBuffer(f.mimeType);
      sb.appendBuffer(head.subarray(0, +f.initRange.end + 1));
      await once(sb, 'updateend');
    }).catch((e) => { ready = null; throw e; }); // dropped (sig is this step's own) or failed: the next step starts over
    await ready;
    // the segment holding x, or the last one
    let i = segs.findIndex((s) => s.end > x);
    if (i < 0) i = segs.length - 1;
    const s = segs[i], last = i === segs.length - 1;
    const js = (x > s.end - 0.5 && !last ? [i, i + 1] : [i]).filter((j) => !have.has(j)); // a seek only lands with a little data after the target
    for (const [k, buf] of (await Promise.all(js.map((j) => grab(segs[j], sig)))).entries()) { // both at once, appended in order
      sb.appendBuffer(buf);
      await once(sb, 'updateend');
      have.add(js[k]);
    }
    return Math.min(Math.max(x, s.t + 0.1), last ? s.end - 0.5 : Infinity); // its first frame may start a hair late
  });
}

// The video as the VISIONOS client sees it: its formats carry plain googlevideo URLs.
async function load(short, videoId) {
  const visitorData = window.ytcfg?.get('VISITOR_DATA');
  const r = await fetch('/youtubei/v1/player?prettyPrint=false', {
    method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ videoId, contentCheckOk: true, racyCheckOk: true, context: { client: { ...CLIENT, hl: 'en', gl: 'US', visitorData } } }),
  });
  const j = await r.json();
  if (!j.streamingData) throw new Error(j.playabilityStatus?.reason || j.playabilityStatus?.status || `HTTP ${r.status}`);
  return j;
}

// Bytes a..b of a format. alr=yes makes a node that lacks the file answer with the next node's URL as text instead of a 302:
// the browser sends a followed cross-site 302 with Origin: null, which googlevideo refuses (CORS).
// A passing failure is asked again twice, 0.5 s then 1 s later: a network error, a connection that drops mid-answer (both
// TypeError), HTTP 5xx or 429, or fewer bytes than asked. Others (403: the URL expired or was refused) fail at once.
async function get(f, a, b, sig) {
  for (let hop = 0, fail = 0; hop < 5;) {
    const u = new URL(f.url);
    u.searchParams.set('range', `${a}-${b}`);
    u.searchParams.set('alr', 'yes');
    try {
      const r = await fetch(u, { signal: sig });
      if (!r.ok) { r.body?.cancel().catch(() => {}); throw Object.assign(new Error(`HTTP ${r.status}`), { again: r.status >= 500 || r.status === 429 }); }
      if (/^text\/plain/.test(r.headers.get('content-type') || '')) {
        const next = (await r.text()).trim();
        if (!/^https:\/\/[\w.-]+\.googlevideo\.com\//.test(next)) throw new Error('unexpected redirect');
        f.url = next; // later chunks go straight to that node
        hop++;
        continue;
      }
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length !== b - a + 1) throw Object.assign(new Error('short read'), { again: true });
      return buf;
    } catch (e) {
      if (sig?.aborted || !(e.again || e.name === 'TypeError') || ++fail > 2) throw e;
      await sleep(500 * fail, sig);
    }
  }
  throw new Error('too many redirects');
}

async function run(pr, fmts, from, to, sig) { // pr: unused here, sabr.js needs it
  const j = job; // this download's: once it ends, `job` may be the next one's
  // The index (sidx) maps time to byte ranges, so only the segments covering from..to are fetched.
  const plans = await Promise.all(fmts.map(async (f) => {
    const head = await get(f, 0, +f.indexRange.end, sig);
    const segs = segments(head, +f.indexRange.start).filter((s) => s.end > from && s.t < to);
    if (!segs.length) throw new Error('nothing in that range');
    return { f, init: head.subarray(0, +f.initRange.end + 1), a: segs[0].off, e: segs.at(-1).off + segs.at(-1).size };
  }));
  j.total = plans.reduce((s, p) => s + p.e - p.a, 0);
  j.exact = true; // from the files' own index
  const bufs = plans.map((p) => { // shortcut: whole part in memory, fine up to ~2 GB per stream
    const buf = new Uint8Array(p.init.length + p.e - p.a);
    buf.set(p.init);
    return buf;
  });
  const todo = plans.flatMap((p, i) => Array.from({ length: Math.ceil((p.e - p.a) / CHUNK) }, (_, n) => [i, p.a + n * CHUNK]));
  // A few chunks at once: one googlevideo connection is often slow, several add up
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let w; (w = todo.shift());) {
      const [i, o] = w, p = plans[i];
      const c = await get(p.f, o, Math.min(o + CHUNK, p.e) - 1, sig);
      bufs[i].set(c, p.init.length + o - p.a);
      j.got += c.length;
      j.pct = Math.floor((j.got / j.total) * 100);
      paint();
    }
  }));
  return bufs.map((b) => [b]); // each one whole file: its init, then its fragments
}
