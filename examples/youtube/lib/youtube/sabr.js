// ---------- data: SABR, YouTube's own streaming protocol ----------
// How YouTube's web player gets video: it does not download files from URLs. It POSTs a small binary message to one streaming
// URL ("I am at 1:23, I hold these ranges, send formats X and Y"), and the answer is a stream of UMP parts: media headers,
// media bytes, and instructions (wait this long, use this URL from now on, send this cookie next time). Then it asks again.
// This file does what that player does:
//   1. hook()      copies the streaming URL from the page player's own first request. The URL in the player response gets
//                  a 403: the player rewrites its `n` parameter first, with code that is not ours to run.
//   2. sabr()      asks round after round (each request built by body(), each answer read by umpStream()) until from..to is held.
//   3. run()       splits a long part into up to 4 windows fetched side by side, joins them, mux()es them (mp4.js), saves.
//      preview()   the same for the one segment under the part picker's handle.
// The request is protobuf and the answer is framed in UMP; both are hand-rolled here, with only the fields SABR needs.
// Field numbers follow the .proto files of the googlevideo package (github.com/LuanRT/googlevideo).
//
// Protobuf in short: a message is a row of fields, each a key (field number * 8 + wire type) and a value. Wire type 0 is a
// varint number, 2 is a length and that many bytes (a string or a nested message). A varint holds 7 bits per byte, low bits
// first, with the top bit set on every byte but the last.
// vi: a number as varint bytes; cat: joins byte arrays; F.v / F.b / F.s: one field holding a number, bytes or a string.
const vi = (n) => { const o = []; while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
const cat = (...a) => { const r = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of a) { r.set(x, o); o += x.length; } return r; };
const F = {
  v: (f, n) => Uint8Array.from([...vi(f * 8), ...vi(n)]),
  b: (f, b) => cat(Uint8Array.from([...vi(f * 8 + 2), ...vi(b.length)]), b),
  s: (f, s) => F.b(f, new TextEncoder().encode(s)),
};
// A format's id as SABR wants it: 1 itag (the format's number, e.g. 137 = 1080p H.264), 2 its lastModified, 3 its xtags if any
const fmtId = (f) => cat(F.v(1, f.itag), F.v(2, +f.lastModified), ...(f.xtags ? [F.s(3, f.xtags)] : []));
function pb(u) { // -> { field: [value...] }; varint -> Number, everything else -> Uint8Array
  const m = {};
  let i = 0;
  const rv = () => { let r = 0, s = 1; for (;;) { const c = u[i++]; if (c === undefined) throw new Error('bad protobuf'); r += (c & 127) * s; s *= 128; if (c < 128) return r; } };
  while (i < u.length) {
    const k = rv(), f = Math.floor(k / 8), w = k & 7;
    let v;
    if (w === 0) v = rv(); else if (w === 2) { const n = rv(); v = u.subarray(i, (i += n)); } else if (w === 5) v = u.subarray(i, (i += 4)); else if (w === 1) v = u.subarray(i, (i += 8)); else throw new Error('bad protobuf');
    (m[f] ||= []).push(v);
  }
  return m;
}
// Packed repeated numbers: varints back to back inside one bytes field
const pbPacked = (u) => { const r = []; for (let i = 0, v = 0, s = 1; i < u.length; i++) { v += (u[i] & 127) * s; s *= 128; if (u[i] < 128) { r.push(v); v = 0; s = 1; } } return r; };
const ints = (xs = []) => xs.flatMap((x) => (typeof x === 'number' ? [x] : pbPacked(x))); // repeated int32: packed or not
console.assert(pb(cat(F.v(1, 300), F.s(2, 'hi')))[1][0] === 300 && pb(F.s(2, 'hi'))[2][0].length === 2, 'youtube-sabr: pb');

// UMP varint at u[i] -> [value, index after it], or null past the end. It is 1..5 bytes, its length is the number of leading 1 bits of the first byte.
const uv = (u, i) => {
  const c = u[i], n = c < 128 ? 1 : c < 192 ? 2 : c < 224 ? 3 : c < 240 ? 4 : 5;
  if (c === undefined || i + n > u.length) return null;
  const b = u.subarray(i, i + n);
  const v = n === 1 ? b[0] : n === 2 ? (b[0] & 63) | (b[1] << 6) : n === 3 ? (b[0] & 31) | (b[1] << 5) | (b[2] << 13)
    : n === 4 ? (b[0] & 15) | (b[1] << 4) | (b[2] << 12) | (b[3] << 20) : (b[1] | (b[2] << 8) | (b[3] << 16) | (b[4] << 24)) >>> 0;
  return [v, i + n];
};
console.assert(uv(Uint8Array.of(5), 0)[0] === 5 && uv(Uint8Array.of(0x88, 3, 9), 0).join() === '200,2' && !uv(Uint8Array.of(0x88), 0), 'youtube-sabr: uv');
// UMP, the answer's framing: parts back to back, each a type, a size and that many bytes. The types sabr() reads:
// 20 media header, 21 media bytes, 22 media end, 35 next request policy, 43 redirect, 44 error, 45 seek, 46 reload,
// 57 / 59 context update / context sending policy, 58 stream protection status.
function* ump(u) { // UMP parts: varint type, varint size, payload
  for (let i = 0; ;) {
    const t = uv(u, i), n = t && uv(u, t[1]);
    if (!n || n[1] + n[0] > u.length) return;
    i = n[1] + n[0];
    yield [t[0], u.subarray(n[1], i)];
  }
}
// The network hands bytes over in chunks that can end in the middle of a part, so the unread tail waits for the next chunk.
async function* umpStream(body) { // ump() over a response as it arrives; leaving the loop early cancels the download
  const rd = body.getReader();
  let q = [], have = 0, need = 1;
  try {
    for (;;) {
      const { done, value } = await rd.read();
      if (done) return;
      q.push(value);
      if ((have += value.length) < need) continue;
      const u = cat(...q);
      let end = 0;
      for (const x of ump(u)) { end = x[1].byteOffset + x[1].length - u.byteOffset; yield x; }
      const left = u.subarray(end), t = uv(left, 0), n = t && uv(left, t[1]);
      q = [left];
      have = left.length;
      need = n ? n[1] + n[0] : have + 1; // bytes the part at the front needs before it can be read
    }
  } finally { rd.cancel().catch(() => {}); }
}
(async () => { // one byte per chunk
  const m = cat(Uint8Array.of(1, 2, 7, 8), Uint8Array.of(3, 1, 9)), got = [];
  for await (const [t, p] of umpStream(new Response(new ReadableStream({ start(c) { for (let i = 0; i < m.length; i++) c.enqueue(m.subarray(i, i + 1)); c.close(); } })).body)) got.push(`${t}:${p.join()}`);
  console.assert(got.join(' ') === '1:7,8 3:9', 'youtube-sabr: umpStream');
})();
// b64u: base64url to bytes; rnd: a random id like the player's cpn (client playback nonce); key: bytes as a string, for Map keys
// (sleep is in ui.js)
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[x & 63]).join('');
const key = (u) => String.fromCharCode(...u);

// Capture: the player's own SABR requests (hover previews on other pages send them too), keyed by the video's ustreamer config
// (body field 5), which the player response carries as well. Bounded, newest last.
// window.fetch is replaced by hook(): every request goes through unchanged, but from a SABR POST (its URL has sabr=1) it copies
// the URL (without the per-request cpn, cver, rn and alr) and the PO token in the body. `mine` marks our own requests, skipped.
const caps = new Map(), mine = new WeakSet(), nativeFetch = window.fetch;
const bare = (url) => { ['cpn', 'cver', 'rn', 'alr'].forEach((k) => url.searchParams.delete(k)); return url; }; // the per-request parameters, which sabr() sets
const hook = function (input, init) { // fetch(Request) or fetch(url, { method, body })
  try {
    const rq = input instanceof Request, href = rq ? input.url : String(input);
    // read the body only for SABR posts; a stream body can be read only once, so it stays the page's
    const src = /^post$/i.test(init?.method || (rq ? input.method : '')) && href.includes('sabr=1') && !mine.has(input)
      && (init && 'body' in init ? init.body : rq ? input.clone() : null);
    if (src && !(src instanceof ReadableStream)) {
      const url = bare(new URL(href, location.href));
      (src instanceof Request ? src : new Response(src)).arrayBuffer().then((buf) => {
        const m = pb(new Uint8Array(buf)), k = m[5] && key(m[5][0]);
        if (!k) return;
        caps.delete(k);
        caps.set(k, { url: url.href, po: m[19] && pb(m[19][0])[2]?.[0] });
        if (caps.size > 8) caps.delete(caps.keys().next().value);
      }).catch(() => {});
    }
  } catch { /* the page's own request must never fail because of us */ }
  return nativeFetch.apply(this, arguments);
};
window.fetch = hook;
signal.addEventListener('abort', () => { if (window.fetch === hook) window.fetch = nativeFetch; });

// The ustreamer config: an opaque per-video blob in the player response, sent with every request (field 5)
const ustOf = (pr) => b64u(pr.playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig.videoPlaybackUstreamerConfig);
// A captured URL stops working at its `expire` (unix seconds); an old one is passed over, so ready() makes the player send a fresh one.
const live = (c) => { const x = c && +new URL(c.url).searchParams.get('expire'); return c && (!x || x * 1000 > Date.now() + 60000) ? c : undefined; };
console.assert(!live({ url: 'https://x/?expire=1' }) && live({ url: `https://x/?expire=${Date.now() / 1000 + 3600}` }) && live({ url: 'https://x/' }), 'youtube-sabr: live');
const capOf = (pr) => live(caps.get(key(ustOf(pr))));

// The page's player response of the video being watched (its formats carry no url).
function player(short, id) {
  const p = document.querySelector(short ? '#shorts-player' : '#movie_player'), pr = p?.getPlayerResponse?.();
  if (!pr?.streamingData?.adaptiveFormats || pr.videoDetails?.videoId !== id) throw new Error('the player is still loading, try again in a moment');
  return [p, pr];
}

// Wait for the player's own SABR request for this video; if it has not made one, make it start.
async function ready(p, pr) {
  const until = async (ms) => { for (let t = 0; t < ms && !capOf(pr); t += 250) await sleep(250, signal); return !!capOf(pr); };
  if (await until(1500)) return;
  // a short muted play: autoplay rules always allow it, nothing is heard, and the play head goes back to where it was
  const st = p.getPlayerState?.(), t0 = p.getCurrentTime?.(), muted = p.isMuted?.();
  let ok;
  try {
    p.mute?.();
    p.playVideo?.();
    ok = await until(6000);
  } finally {
    if (st !== 1) { p.pauseVideo?.(); if (t0 >= 0) p.seekTo?.(t0, true); }
    if (muted === false) p.unMute?.();
  }
  if (!ok) throw new Error('the player has not requested the video yet, press play once and try again');
}

const usable = (f) => f.lastModified && /^(video|audio)\/mp4/.test(f.mimeType); // SABR formats carry no url
async function load(short, id) {
  const [p, pr] = player(short, id);
  await ready(p, pr);
  return pr;
}

// The large frame, sharp: a ~480p picture-only stream fed through MediaSource (as YouTube's own players do) and only ever seeked.
// Just the segment under the handle is fetched, through SABR (the segments come as ready-made fragments, so they are appended as
// they are). Fetched segments stay buffered, so going back is instant. During a fetch only the newest wanted time is kept,
// so a drag never queues requests up.
function preview(vp, pr, f, len, d) {
  const ms = new MediaSource(), opened = once(ms, 'sourceopen'), have = new Map(); // have: segments already appended
  let sb;
  const at = (t) => [...have.values()].find((s) => s.startMs <= t && t < s.startMs + s.durMs);
  const miss = (t) => t < len * 1000 - 1000 && !at(t);
  return previewer(vp, d, ms, async (x, sig) => {
    await opened;
    const y = Math.max(0, Math.min(x, len - 1.5)); // the last second (lengthSeconds is rounded up) is looked up in the segment before it
    if (miss(y * 1000) || miss(y * 1000 + 500)) { // a seek only lands with a little data after the target
      const got = (await sabr({ pr, fmts: [f], from: y, to: y + 0.5, sig })).get(f.itag);
      if (!sb) {
        ms.duration = len;
        sb = ms.addSourceBuffer(f.mimeType);
        sb.appendBuffer(got.init);
        await once(sb, 'updateend');
      }
      for (const s of got.segs) {
        if (have.has(s.n)) continue;
        sb.appendBuffer(s.data);
        await once(sb, 'updateend');
        have.set(s.n, { startMs: s.startMs, durMs: s.durMs }); // the bytes live in the SourceBuffer now
      }
    }
    const s = at(y * 1000), last = !s || s.startMs + s.durMs >= len * 1000 - 1000;
    return s ? Math.min(Math.max(x, s.startMs / 1000 + 0.1), last ? (s.startMs + s.durMs) / 1000 - 0.5 : Infinity) : x; // its first frame may start a hair late
  });
}

// One request (VideoPlaybackAbrRequest): 1 the player's state, 3 the ranges already held, 5 the ustreamer config,
// 16 / 17 the audio / video formats wanted, 19 the streamer context.
// The state (ClientAbrState): 21 sticky resolution and 18 / 19 viewport width / height (the size we want), 28 the play head
// in ms, 40 enabled track types (1 = audio only); 29 time since the last seek, 34 visibility, 36 elapsed wall time: fixed.
// The context: 1 client info (language, client 1 = WEB, its version, the OS), 2 the PO token, 3 the playback cookie from
// the last answer, 5 the context updates the server wants echoed, 6 the types of the ones held but not sent.
// A held range (field 3): 1 format id, 2 start ms, 3 duration ms, 4 / 5 first / last segment number, 6 the same as a time range.
function body(c) {
  const abr = cat(F.v(21, c.height), F.v(28, c.timeMs), F.v(34, 2), F.v(29, 0), F.v(36, 0), F.v(40, c.audioOnly ? 1 : 0), F.v(18, c.width), F.v(19, c.height));
  const ci = cat(F.s(1, c.hl), F.v(16, 1), F.s(17, c.client), F.s(18, 'Macintosh'), F.s(19, '10_15_7'));
  const sc = cat(F.b(1, ci), ...(c.po ? [F.b(2, c.po)] : []), ...(c.cookie ? [F.b(3, c.cookie)] : []),
    ...c.sent.map((x) => F.b(5, cat(F.v(1, x.type), F.b(2, x.value)))), ...c.unsent.map((t) => F.v(6, t)));
  return cat(F.b(1, abr), ...c.buffered.map((r) => F.b(3, r)), F.b(5, c.ustreamer), ...c.fmts.map((f) => F.b(/^video/.test(f.mimeType) ? 17 : 16, fmtId(f))), F.b(19, sc));
}

const PROT = 'YouTube would not give out this video without a proof-of-origin token';
// Download from..to seconds of fmts (a video and/or an audio format) -> Map itag -> { init, segs: [{ n, startMs, durMs, data }] }.
// Like a player that drains its buffer: the play head sits at the end of what is held, and the held ranges are reported back.
async function sabr({ pr, fmts, from, to, sig, tick, lead }) {
  const cap = capOf(pr);
  if (!cap) throw new Error('the player has not requested this video yet');
  const ci = window.ytcfg.get('INNERTUBE_CONTEXT').client, ust = ustOf(pr), vid = fmts.find((f) => /^video/.test(f.mimeType));
  const fromMs = Math.round(from * 1000), toMs = Math.round(to * 1000), cpn = rnd(16);
  const out = new Map(fmts.map((f) => [f.itag, { init: null, segs: [] }]));
  const ctx = new Map(), active = new Set(); // SABR_CONTEXT_UPDATE values, and which of them the server wants echoed
  // end: where a format's segments stop running on without a hole. The play head goes there, so a segment the server skipped
  // is asked for again, and a part counts as done only once it is whole.
  const end = (f) => { const r = spans(out.get(f.itag).segs)[0]?.at(-1); return r ? r.startMs + r.durMs : 0; };
  let url = new URL(cap.url), cookie = null, rn = 1, head = fromMs, seek = null, stall = 0, bytes = 0, fail = 0;
  // Each round: report the held ranges (buffered) and the play head (head), read the answer, keep the new segments, and stop
  // once every format reaches `to`. fresh: segments this round brought; stall: rounds in a row that brought none.
  for (;;) {
    const buffered = fmts.flatMap((f) => spans(out.get(f.itag).segs).map((s) => { // one held range per run without a hole
      const st = s[0].startMs, du = s.at(-1).startMs + s.at(-1).durMs - st;
      return cat(F.b(1, fmtId(f)), F.v(2, st), F.v(3, du), F.v(4, s[0].n), F.v(5, s.at(-1).n), F.b(6, cat(F.v(1, st), F.v(2, du), F.v(3, 1000))));
    }));
    const sent = [], unsent = [];
    for (const [t, x] of ctx) (active.has(t) ? sent : unsent).push(x);
    const u = new URL(url);
    u.searchParams.set('cpn', cpn);
    u.searchParams.set('cver', ci.clientVersion);
    u.searchParams.set('rn', rn++);
    u.searchParams.set('alr', 'yes');
    const req = new Request(u, { method: 'POST', credentials: 'include', cache: 'no-store', signal: sig,
      body: body({ ustreamer: ust, fmts, timeMs: head - (buffered.length ? 1 : 0), buffered, cookie, po: cap.po, sent, unsent, audioOnly: !vid,
        client: ci.clientVersion, hl: ci.hl || 'en', width: vid?.width || 256, height: vid?.height || 144 }) });
    mine.add(req);
    let r;
    try { r = await window.fetch(req); } catch (e) { if (sig?.aborted || ++fail > 2) throw e; await sleep(500 * fail, sig); continue; } // a network blip: ask again
    if (r.status >= 500 && ++fail <= 2) { r.body?.cancel(); await sleep(500 * fail, sig); continue; }
    if (!r.ok) throw new Error(r.status === 403 ? 'YouTube refused the request (403), reload the page and try again' : `YouTube answered HTTP ${r.status}`);
    const hd = new Map();
    let fresh = 0, backoff = 0, prot = 0, redirected = false, sought = false;
    try {
      for await (const [t, p] of umpStream(r.body)) {
        if (t === 20) { // MEDIA_HEADER; protobuf leaves out a header id of 0
          const m = pb(p), fid = m[13] ? pb(m[13][0]) : {};
          hd.set(m[1]?.[0] ?? 0, { itag: m[3]?.[0] ?? fid[1]?.[0], init: !!m[8]?.[0], n: m[9]?.[0] ?? 0, startMs: m[11]?.[0] ?? 0, durMs: m[12]?.[0] ?? 0, chunks: [] });
        } else if (t === 21) { const [id, i] = uv(p, 0) || []; hd.get(id)?.chunks.push(p.subarray(i)); } // MEDIA: header id (UMP varint) + data
        else if (t === 22) { // MEDIA_END
          const h = hd.get(uv(p, 0)?.[0]), o = h && out.get(h.itag);
          if (!o) continue;
          const data = cat(...h.chunks);
          // bytes: what the file keeps, for the progress; the server's run on past `to` and repeats are not counted, and only the
          // lead window counts the init and a segment that starts before `from` (the window before has it already)
          if (h.init) { if (!o.init) { fresh++; if (lead) bytes += data.length; } o.init = data; } else if (!o.segs.some((s) => s.n === h.n)) { o.segs.push({ n: h.n, startMs: h.startMs, durMs: h.durMs, data }); o.segs.sort((a, b) => a.n - b.n); fresh++; if (h.startMs < toMs && (lead || h.startMs >= fromMs)) bytes += data.length; }
          if (fmts.every((f) => out.get(f.itag).init && end(f) >= toMs)) break; // the rest of the answer is not needed
        } else if (t === 35) { const m = pb(p); if (m[7]) cookie = m[7][0]; backoff = m[4]?.[0] || 0; } // NEXT_REQUEST_POLICY
        else if (t === 43) { const m = pb(p); if (m[1]) { url = bare(new URL(new TextDecoder().decode(m[1][0]))); redirected = true; } } // SABR_REDIRECT
        else if (t === 44) { const m = pb(p); throw new Error(`YouTube refused the download (${m[1] ? new TextDecoder().decode(m[1][0]) : 'error'} ${m[2]?.[0] ?? ''})`); }
        else if (t === 46) throw new Error('YouTube asked for a fresh player response, reload the page and try again');
        else if (t === 45) { const m = pb(p); if (m[3]?.[0] === 10) { seek = Math.floor(((m[1]?.[0] || 0) * 1000) / (m[2]?.[0] || 1000)); sought = true; } } // SABR_SEEK to head
        else if (t === 57) { // SABR_CONTEXT_UPDATE: type, scope, value, send by default, write policy (2 = keep the existing one)
          const m = pb(p), type = m[1]?.[0], value = m[3]?.[0];
          if (type === undefined || !value?.length || (m[5]?.[0] === 2 && ctx.has(type))) continue;
          ctx.set(type, { type, value });
          if (m[4]?.[0]) active.add(type);
        } else if (t === 59) { // SABR_CONTEXT_SENDING_POLICY: start, stop, discard
          const m = pb(p);
          ints(m[1]).forEach((x) => active.add(x));
          ints(m[2]).forEach((x) => active.delete(x));
          ints(m[3]).forEach((x) => ctx.delete(x));
        } else if (t === 58) prot = pb(p)[1]?.[0] || 0; // STREAM_PROTECTION: 1 ok, 2 pending, 3 rejected
      }
    } catch (e) { if (sig?.aborted || e.name !== 'TypeError' || ++fail > 2) throw e; } // the connection dropped mid-answer: what arrived is kept, the next request asks for the rest
    if (prot === 3) throw new Error(cap.po ? `${PROT}, and refused the page's own` : `${PROT}, which this page did not give`);
    // the next play head: where the server said to seek, else the end of the format that is furthest behind
    head = sought ? seek : Math.max(fromMs, Math.min(...fmts.map(end)));
    const have = fmts.every((f) => out.get(f.itag).init);
    tick?.(Math.min(1, ...fmts.map((f) => Math.max(0, end(f) - fromMs) / Math.max(1, toMs - fromMs))), bytes);
    if (have && fmts.every((f) => end(f) >= toMs)) return out;
    if (fresh || sought || redirected) stall = 0;
    else {
      if (have && fmts.every((f) => end(f) >= toMs - 1500)) return out; // lengthSeconds is rounded up: the stream ended a little earlier
      if (++stall < 3) { await sleep(Math.min(backoff || 500, 5000), sig); continue; }
      throw new Error(prot > 1 ? `${PROT}` : `YouTube stopped sending data at ${clock(Math.min(...fmts.map(end)) / 1000)}`);
    }
    if (backoff || stall) await sleep(Math.min(backoff || 500, 5000), sig);
  }
}

// Segments sorted by number -> runs of consecutive numbers: [[1, 2], [4]] for 1, 2, 4
const spans = (segs) => segs.reduce((r, x) => (r.at(-1)?.at(-1).n + 1 === x.n ? r.at(-1).push(x) : r.push([x]), r), []);
console.assert(spans([{ n: 1 }, { n: 2 }, { n: 4 }]).map((r) => r.length).join() === '2,1', 'youtube-sabr: spans');
// One format's segments from several windows, in order and each once (a window's last answer runs on into the next window).
const joined = (os) => [...new Map(os.flatMap((o) => o.segs).map((s) => [s.n, s])).values()].sort((a, b) => a.n - b.n);
console.assert(joined([{ segs: [{ n: 1 }, { n: 2 }] }, { segs: [{ n: 3 }, { n: 2 }] }]).map((s) => s.n).join() === '1,2,3', 'youtube-sabr: joined');

async function run(pr, fmts, from, to, sig) {
  const j = job, size = j.total; // this download's: once it ends, `job` may be the next one's; size: the estimate, or the exact size of a whole video
  // SABR is one round trip after another, so a long part goes as up to 4 sessions side by side, one per window of at least 60 s.
  // Windows meet with at most one segment fetched twice: each stops reading as soon as it has reached its end.
  const n = Math.min(4, Math.ceil((to - from) / 60)), w = (to - from) / n, fr = Array(n).fill(0), by = Array(n).fill(0);
  const got = await Promise.all(fr.map((_, k) => sabr({ pr, fmts, from: from + k * w, to: k === n - 1 ? to : from + (k + 1) * w, sig, lead: k === 0,
    tick: (frac, bytes) => {
      fr[k] = frac;
      by[k] = bytes;
      // One set of numbers for the note and the ring. total: the size expected; for a part the estimate at first and more and
      // more what the bytes so far say (got / the share of the part done), got itself at the end; for a whole video it stays
      // the files' own size. The percent is got of total and never goes back. f: the share of the part done.
      const f = fr.reduce((s, x) => s + x) / n;
      j.got = by.reduce((s, x) => s + x);
      if (!j.exact) j.total = j.got + (1 - f) * (j.got + (1 - f) * size);
      j.pct = Math.min(100, Math.max(j.pct, Math.floor((j.got / j.total) * 100)));
      paint();
    } })));
  return fmts.map((f) => { const os = got.map((g) => g.get(f.itag)); return [os[0].init, ...joined(os).map((s) => s.data)]; });
}
