// The page side of both downloaders: the Download button, the dialog and the part picker. It fetches nothing but YouTube's
// storyboard images; the media comes from the script's media file (sabr.js or visionos.js), which defines:
//   load(short, id)                 -> the player response: title, length, formats, storyboard spec
//   usable(format)                  -> true if that file can fetch this format
//   preview(vp, pr, format, len, d) -> a function show(t) that puts the frame at t seconds into the <video> vp (via previewer())
//   run(pr, formats, from, to, sig)  -> fetches from..to, reports progress in `job`, returns per format its parts for mux()
// The flow: mount() -> ensure() puts the button next to Share -> a click calls open() -> open() builds the dialog -> Download
// calls download(), which calls run() and saves the file.
// While run() works, `job` holds its progress and paint() draws it on the button's ring and in the Downloading dialog.
// `signal` comes from DoAnything: it aborts when the script is updated, turned off or removed, and everything here stops with it.
// The look is in style.css, which DoAnything adds to the page as a <style> (and takes off with `signal`).
// NS, ICON, CLOSE: the SVG data of the button's icon and the close button.
const NS = 'http://www.w3.org/2000/svg';
const ICON = 'M12 2a1 1 0 00-1 1v11.586l-4.293-4.293a1 1 0 10-1.414 1.414L12 18.414l6.707-6.707a1 1 0 10-1.414-1.414L13 14.586V3a1 1 0 00-1-1Zm7 18H5a1 1 0 000 2h14a1 1 0 000-2Z';
const CLOSE = 'm12.71 12 8.15 8.15-.71.71L12 12.71l-8.15 8.15-.71-.71L11.29 12 3.15 3.85l.71-.71L12 11.29l8.15-8.15.71.71L12.71 12z';
let wrap, dlg, job, opening; // wrap: our button; dlg: the open dialog; job: { ctl, pct, title, got, total }; opening: open() is loading

// ---------- small helpers ----------
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (d) => {
  const s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
  Object.entries({ viewBox: '0 0 24 24', width: 24, height: 24, fill: 'currentColor', 'aria-hidden': 'true' }).forEach(([k, v]) => s.setAttribute(k, v));
  p.setAttribute('d', d);
  s.append(p);
  return s;
};
const mb = (n) => `${Math.max(1, Math.round(n / 1048576))} MB`;
const toast = (msg) => { const t = el('div', 'da-toast', msg); document.body.append(t); setTimeout(() => t.remove(), 5000); };
const clock = (s) => {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
console.assert(clock(3723) === '1:02:03' && clock(75) === '1:15' && clock(0) === '0:00', 'youtube: clock');
// ms milliseconds, or until sig aborts. The abort listener goes when the time is up: sabr.js's ready() sleeps on the script's own signal.
const sleep = (ms, sig) => new Promise((ok, no) => {
  if (sig?.aborted) return no(sig.reason);
  const stop = () => { clearTimeout(t); no(sig.reason); }, t = setTimeout(() => { sig?.removeEventListener('abort', stop); ok(); }, ms);
  sig?.addEventListener('abort', stop, { once: true });
});
// The next `type` event of x, or its error; whichever comes, both listeners go.
const once = (x, type) => new Promise((ok, no) => {
  const c = new AbortController(), o = { once: true, signal: c.signal };
  x.addEventListener(type, (e) => { c.abort(); ok(e); }, o);
  x.addEventListener('error', (e) => { c.abort(); no(e); }, o);
});

// ---------- the button ----------
// The button is a copy of YouTube's own Share button, so it gets YouTube's size, shape and theme for free; only the icon,
// the label and the click are ours. The ring drawn around it shows a running download (stroke-dasharray: percent of 100).
function build(share, short) {
  const w = el('div', short ? 'da-dl short' : 'da-dl');
  w.dataset.kind = short ? 'short' : 'watch';
  const node = (short ? share.closest('button-view-model') : share).cloneNode(true); // Shorts: the button plus its label below
  const b = short ? node.querySelector('button') : node;
  const label = short && node.querySelector('[class*="WithLabelLabel"]');
  if (label) label.textContent = 'Download';
  b.setAttribute('aria-label', 'Download');
  b.title = 'Download';
  node.querySelectorAll('yt-touch-feedback-shape, yt-light-shape').forEach((x) => x.remove()); // custom elements; would re-render empty
  const slot = b.querySelector('[class*="ButtonShapeNextIcon"]') || b; // Share's own svg may not be drawn yet, so draw ours
  slot.replaceChildren(svg(ICON));
  b.addEventListener('click', (e) => { e.stopPropagation(); open(); }, { signal });
  const ring = document.createElementNS(NS, 'svg');
  ring.setAttribute('class', 'da-ring');
  ring.setAttribute('viewBox', '0 0 44 44');
  const c = document.createElementNS(NS, 'circle');
  Object.entries({ cx: 22, cy: 22, r: 20.5, pathLength: 100, 'stroke-dasharray': '0 100' }).forEach(([k, v]) => c.setAttribute(k, v));
  ring.append(c);
  w.append(node, ring);
  return w;
}

// Draws the current download (job) on the button's ring and, if it is open, in the Downloading dialog. Called on every progress step.
function paint() {
  if (wrap) {
    wrap.classList.toggle('busy', !!job);
    wrap.querySelector('circle').setAttribute('stroke-dasharray', `${job ? Math.max(2, job.pct) : 0} 100`);
    wrap.querySelector('button').title = job ? `Downloading ${job.pct}% · ${job.title}` : 'Download';
  }
  if (dlg?.dataset.view === 'busy') {
    if (!job) return dlg.close();
    dlg.querySelector('.bar i').style.transform = `scaleX(${job.pct / 100})`;
    dlg.querySelector('.note').textContent = job.got ? `${job.pct}%, ${mb(job.got)} of ${job.exact ? '' : '~'}${mb(job.total)}` : 'Starting…'; // mb() never says 0
  }
}

const isShort = () => location.pathname.startsWith('/shorts/');
const videoId = (short) => (short ? location.pathname.split('/')[2] : new URLSearchParams(location.search).get('v'));
// A live stream (or one not started yet) has no end to fetch up to, so the button is hidden while one is on the page. Not
// during a download: then the button shows its progress. The player's response can still be the previous video's for a
// moment; the next DOM change calls this again.
function gate(short) {
  const d = document.querySelector(short ? '#shorts-player' : '#movie_player')?.getPlayerResponse?.()?.videoDetails;
  wrap.classList.toggle('live', !job && d?.videoId === videoId(short) && !!(d.isLive || d.isUpcoming));
}
// Adds the button if it is missing. A MutationObserver calls this on every DOM change, so it returns at once while the button
// is in place. YouTube is a single-page app: going to another video, or between /watch and /shorts, swaps the action bar
// without a page load, so the button has to be put back whenever it is gone.
function ensure() {
  const short = isShort();
  if (!short && location.pathname !== '/watch') return;
  if (wrap?.isConnected && wrap.dataset.kind === (short ? 'short' : 'watch')) return gate(short);
  const bar = document.querySelector(short ? 'reel-action-bar-view-model' : 'ytd-watch-metadata #top-level-buttons-computed');
  if (!bar) return;
  const btns = [...bar.querySelectorAll(short ? 'button-view-model button' : 'yt-button-view-model button')];
  const share = btns.find((b) => /share|paylaş/i.test(b.getAttribute('aria-label') || '')) || btns.at(-1);
  if (!share) return;
  wrap?.remove(); // the other page's button (watch and Shorts pages both stay in the DOM)
  wrap = build(share, short);
  share.closest(short ? 'button-view-model' : 'yt-button-view-model').after(wrap);
  paint();
  gate(short);
}

// Storyboard sprite sheets: what the scrubber shows on hover. spec is "baseUrl|W#H#count#cols#rows#intervalMs#name#sigh|...",
// one level per |, sharper levels last. Used for the film strip along the part picker and the large frame above it.
// A sheet is one JPEG holding a grid of small frames (cols x rows, each W x H px): frame k is on sheet floor(k / per), in cell
// k % per. To show one frame, an element gets the sheet as its background, scaled and shifted so only that cell is visible.
const board = (spec) => {
  const [base, ...lv] = spec.split('|');
  return lv.map((x, L) => {
    const [W, H, count, cols, rows, ms, name, sigh] = x.split('#');
    return { W: +W, H: +H, count: +count, cols: +cols, per: cols * rows, ms: +ms, url: (n) => `${base.replace('$L', L).replace('$N', name.replace('$M', n))}&sigh=${sigh}` };
  });
};
// k: which frame (one every intervalMs, or spread evenly over the video when the level has no interval); i: its cell on its sheet
const frame = (e, lv, t, len, w) => { // draw the frame at t seconds into e, w px wide
  const k = Math.min(lv.count - 1, Math.floor(lv.ms ? (t * 1000) / lv.ms : (t / len) * lv.count)), i = k % lv.per;
  e.style.backgroundImage = `url("${lv.url(Math.floor(k / lv.per))}")`;
  e.style.backgroundSize = `${lv.cols * w}px auto`; // auto: the last sheet can have fewer rows
  e.style.backgroundPosition = `${-(i % lv.cols) * w}px ${(-Math.floor(i / lv.cols) * w * lv.H) / lv.W}px`;
};
// The film strip under the part picker: as many 40 px tall frames as fit in `width`, each showing the moment under its middle.
function strip(lvs, len, width) {
  const lv = lvs.find((x) => x.H >= 80) || lvs.at(-1); // 80px tall frames stay sharp at 2x
  const tw = (40 * lv.W) / lv.H, box = el('div', 'film');
  for (let j = 0; j * tw < width; j++) {
    const f = el('i');
    f.style.width = `${tw}px`;
    frame(f, lv, Math.min(len, (((j + 0.5) * tw) / width) * len), len, tw);
    box.append(f);
  }
  return box;
}

// ---------- the dialog ----------
// An empty <dialog> with a title, a subtitle and a close button; open() and showBusy() fill in the rest. view: 'form' or 'busy'.
function dialog(title, sub, view) {
  dlg?.remove();
  const d = (dlg = el('dialog', 'da-dlg'));
  d.dataset.view = view;
  d.setAttribute('aria-label', title);
  const x = el('button', 'icon x');
  x.setAttribute('aria-label', 'Close');
  x.append(svg(CLOSE));
  x.addEventListener('click', () => d.close());
  d.closedBy = 'any'; // the browser's light dismiss: closes only when pressed and released outside the box, not on its padding
  d.addEventListener('close', () => { d.remove(); if (dlg === d) dlg = null; }); // close is queued: a newer dialog may be up by then
  const head = el('div', 'head');
  head.append(el('h2', '', title), x);
  d.append(head, el('div', 'sub', sub));
  document.body.append(d);
  return d;
}

// What a click on the button shows while a download runs: the progress bar and Cancel.
function showBusy() {
  const d = dialog('Downloading', job.title, 'busy');
  const bar = el('div', 'bar'), foot = el('div', 'foot'), cancel = el('button', 'pill ghost', 'Cancel download');
  bar.append(el('i'));
  cancel.addEventListener('click', () => { job?.ctl.abort(); d.close(); });
  foot.append(el('div', 'note'), cancel);
  d.append(bar, foot);
  d.showModal();
  paint();
}

// The Download dialog. In order: load the player response, pick the formats, build the quality picker, the part picker
// (large frame + film strip + two handles) and the footer, then wire them up so update() redraws everything on each change.
async function open() {
  if (job) return showBusy();
  if (opening) return;
  const short = isShort();
  const id = videoId(short);
  let pr;
  opening = true;
  try { pr = await load(short, id); } catch (e) { return toast(`Download unavailable: ${e.message}`); } finally { opening = false; }
  // Video and audio are separate files on YouTube; one of each is downloaded and joined. Audio: itag 140 (AAC, 128 kbit/s),
  // not its DRC (loudness-levelled) copy and, on a dubbed video, the default track. Video: one per resolution.
  // a video this browser cannot decode is never offered (no AV1 here: Premium, 1440p and 4K just go)
  const fm = pr.streamingData.adaptiveFormats.filter(usable).filter((f) => !/^video/.test(f.mimeType) || !window.MediaSource || MediaSource.isTypeSupported(f.mimeType));
  const audio = fm.find((f) => f.itag === 140 && !f.isDrc && f.audioTrack?.audioIsDefault !== false) || fm.find((f) => /^audio\/mp4/.test(f.mimeType));
  if (!audio) return toast('Download unavailable: no MP4 audio for this video');
  const avc = (f) => /avc1/.test(f.mimeType);
  const best = new Map(); // qualityLabel -> format; H.264 first (plays everywhere), else AV1
  for (const f of fm.filter((f) => /^video\/mp4/.test(f.mimeType))) {
    const o = best.get(f.qualityLabel);
    if (!o || (avc(f) && !avc(o))) best.set(f.qualityLabel, f);
  }
  // H.264 first on a tie, so "1080p" (not Premium) stays the default
  const vids = [...best.values()].sort((a, b) => b.height - a.height || (b.fps || 0) - (a.fps || 0) || avc(b) - avc(a));
  const len = +pr.videoDetails.lengthSeconds, title = pr.videoDetails.title;
  const codec = (f) => ({ av01: 'AV1', vp09: 'VP9', hvc1: 'HEVC', hev1: 'HEVC' })[/codecs="(\w+)/.exec(f.mimeType)?.[1]] || 'other codec';
  const vc = vids.map((v) => ({ label: avc(v) ? v.qualityLabel : `${v.qualityLabel} · ${codec(v)}`, fmts: [v, audio] })), ac = { label: 'Audio only', fmts: [audio] };
  // vc: the video choices (each video + the audio), ac: audio only, def: the starting pick, the best at or under 1080p
  const def = vc.find((c) => c.fmts[0].height <= 1080) || vc[0];
  let pick = def || ac;

  const d = dialog('Download', title, 'form');
  // The resolution list can run long, so it is a select; Audio only is a toggle beside it. Whichever is in use is drawn filled.
  const quality = el('div', 'quality'), res = el('select', 'pick'), ab = el('button', 'chip', 'Audio only');
  res.setAttribute('aria-label', 'Video quality');
  vc.forEach((c, i) => { const o = el('option', '', c.label); o.value = i; o.selected = c === def; res.append(o); });
  res.hidden = !vc.length;
  const mode = (audioOnly) => {
    pick = audioOnly || !vc.length ? ac : vc[res.value];
    quality.toggleAttribute('data-audio', pick === ac);
    ab.setAttribute('aria-pressed', pick === ac);
    update();
  };
  res.addEventListener('change', () => mode(false));
  ab.addEventListener('click', () => mode(pick !== ac));
  quality.append(res, ab);
  // The part picker: two <input type=range> (the start and end handles) stacked over the film strip. CSS draws the blue
  // frame between them from --a and --b (start and end as 0..1 of the length), which update() sets.
  const video = document.querySelector(short ? '#shorts-player video' : '#movie_player video');
  const rng = el('div', 'range'), sel = el('div', 'sel');
  const knob = (label, value) => {
    const i = el('input');
    Object.assign(i, { type: 'range', min: 0, max: len, step: 1, value });
    i.setAttribute('aria-label', label);
    i.addEventListener('input', () => fix(i));
    i.addEventListener('change', () => show?.(+i.value, true)); // let go: the sharp frame for here, before any other
    i.addEventListener('focus', () => { active = i; update(); });
    return i;
  };
  const is = knob('Start', 0), ie = knob('End', len);
  // cw: the dialog's content width (style.css: min(720px, 100vw - 32px), minus 48 px padding): the film strip's width
  const sb = pr.storyboards?.playerStoryboardSpecRenderer?.spec, lvs = sb && board(sb), cw = Math.min(720, innerWidth - 32) - 48;
  const track = el('div', 'track'), shot = el('div', 'shot'), stamp = el('span');
  let active = is; // the handle the large frame follows
  if (lvs) track.append(strip(lvs, len, cw));
  // The large frame above the strip shows the moment under the handle moved last, always the real frame from preview(): a
  // storyboard image (big: the sharpest level) is a frame up to an interval earlier, so it only stands in until the first real
  // frame lands (at 0:00 they match) and when preview() is off. While a new frame loads, the last one stays, dimmed. ar: the video's width / height; h: the frame's
  // height (as wide as the dialog; the rest of it is ~300px, and it keeps 15% of the window free: Shorts are tall).
  // pv: the video preview() streams, sized to the frame in device pixels (720p on a 2x screen): the smallest at least 90 % as
  // tall, never under 480p, at most 1080p; of those the lowest frame rate and bitrate (one frame is shown, so 60 fps only
  // costs bytes). Only formats this browser's MediaSource plays.
  const pvs = fm.filter((f) => /^video\/mp4/.test(f.mimeType) && Math.min(f.width, f.height) <= 1080 && window.MediaSource?.isTypeSupported(f.mimeType))
    .sort((a, b) => a.height - b.height || (a.fps || 0) - (b.fps || 0) || a.bitrate - b.bitrate);
  const big = lvs?.at(-1), ar = pvs[0] ? pvs[0].width / pvs[0].height : big && big.W / big.H, vp = el('video');
  const h = ar && Math.min(cw / ar, Math.max(180, innerHeight * 0.85 - 300));
  const pv = pvs.find((f) => f.height >= Math.max(480, 0.9 * h * devicePixelRatio)) || pvs.at(-1);
  if (ar) {
    shot.style.width = `${h * ar}px`;
    shot.style.height = `${h}px`;
    shot.append(vp, stamp);
  }
  const show = pv ? preview(vp, pr, pv, len, d) : null;
  track.append(sel);
  rng.append(track, is, ie);
  // Now: puts a handle where the page's own player is
  const now = (i, what) => {
    const b = el('button', 'pill ghost', 'Now');
    b.setAttribute('aria-label', `Set ${what} to now`);
    b.title = 'Use the current playback time';
    b.addEventListener('click', () => { i.value = Math.round(video?.currentTime || 0); fix(i); });
    return b;
  };
  const ta = el('span', 't'), tb = el('span', 't'), span = el('span', 'len');
  const times = el('div', 'times'), note = el('div', 'note'), hint = el('div', 'hint'), go = el('button', 'pill main', 'Download'), foot = el('div', 'foot');
  times.append(ta, now(is, 'start'), span, now(ie, 'end'), tb);
  foot.append(quality, note, go);
  d.append(...(ar ? [shot] : []), rng, times, el('hr'), hint, foot);
  // a guess: the whole files' size times the part's share of the length (the bitrate is not even over a video)
  const est = (a, b) => (pick.fmts.reduce((s, f) => s + +f.contentLength, 0) * (b - a)) / len;

  // Keep start < end: the handle being moved pushes the other one along.
  const fix = (moved) => {
    active = moved;
    let a = +is.value, b = +ie.value;
    if (a >= b) moved === is ? ((b = Math.min(len, a + 1)), (a = b - 1)) : ((a = Math.max(0, b - 1)), (b = a + 1));
    is.value = a;
    ie.value = b;
    update();
  };
  // Redraws everything that depends on the handles or the quality: the blue frame, the large frame, the times and the size.
  function update() {
    const a = +is.value, b = +ie.value;
    rng.style.setProperty('--a', a / len);
    rng.style.setProperty('--b', b / len);
    is.style.zIndex = +(a > len / 2); // when the thumbs meet, the one with room to move sits on top
    is.setAttribute('aria-valuetext', clock(a));
    ie.setAttribute('aria-valuetext', clock(b));
    if (ar) {
      const t = active === is ? a : b;
      if (big) frame(shot, big, t, len, parseFloat(shot.style.width));
      if (show) {
        if (Math.abs(vp.currentTime - t) > 0.15) vp.classList.add('old'); // previewer() takes it off when the frame for t lands
        show(t);
      }
      stamp.textContent = `${active === is ? 'Start' : 'End'} ${clock(t)}`;
    }
    ta.textContent = clock(a);
    tb.textContent = clock(b);
    span.textContent = a === 0 && b === len ? 'Whole video' : `${clock(b - a)} selected`;
    note.textContent = a === 0 && b === len ? mb(est(a, b)) : `About ${mb(est(a, b))}`; // a whole video's size is known
    const odd = pick.fmts.length > 1 && !avc(pick.fmts[0]);
    hint.hidden = !odd;
    if (odd) hint.textContent = `${codec(pick.fmts[0])} plays here, but some older phones, TVs and players can't play it. Choose a resolution without ${codec(pick.fmts[0])}, or convert the file.`;
  }
  // Download: the file name is the title without characters file systems refuse, then the quality and the part, e.g.
  // "Title (1080p, 1.00-2.30).mp4". The dialog closes; the button's ring shows the progress.
  go.addEventListener('click', () => {
    const r = [+is.value, +ie.value];
    const whole = r[0] === 0 && r[1] === len;
    const tag = [pick.fmts.length > 1 ? pick.label : 'audio', !whole && `${clock(r[0])}-${clock(r[1])}`.replace(/:/g, '.')].filter(Boolean).join(', ');
    const name = `${title.replace(/[\\/:*?"<>|\s]+/g, ' ').trim()} (${tag}).${pick.fmts.length > 1 ? 'mp4' : 'm4a'}`;
    d.close();
    download(title, pr, pick.fmts, r[0], r[1], name, est(r[0], r[1]), whole);
  });
  mode(!def);
  d.showModal();
  (def ? res : ab).focus();
}

// ---------- the large frame's video ----------
// Both media files' preview() feed a MediaSource and only ever seek it; this is the part they share. During a fetch only the
// newest wanted time is kept, so a drag never queues requests up. step(x, sig) makes sure the media around x seconds is
// buffered and returns the time to seek to. The result is show(t, final), which update() calls, and a handle's change event
// with final set: the handle was let go there. A fetch still running for a place further off than a segment (~5 s) would
// only make that frame wait, so it is dropped (measured: release to sharp frame then takes one fetch, not up to two).
// During a drag nothing is dropped, so the requests stay one at a time.
function previewer(vp, d, ms, step) {
  const ctl = new AbortController(), sig = AbortSignal.any([signal, ctl.signal]);
  vp.muted = true;
  vp.src = URL.createObjectURL(ms);
  d.addEventListener('close', () => { ctl.abort(); URL.revokeObjectURL(vp.src); });
  let want = null, busy = false, dead = false, cur = null; // want: the newest time asked for; busy: a fetch is running (it picks `want` up when done); cur: its time and its own abort
  return async (t, final) => {
    want = t;
    if (final && cur && Math.abs(cur.x - t) > 5) cur.stop.abort();
    if (busy || dead) return;
    busy = true;
    try {
      while (want !== null) {
        const x = want, c = (cur = { x, stop: new AbortController() });
        want = null;
        let at;
        try { at = await step(x, AbortSignal.any([sig, c.stop.signal])); } catch (e) { if (sig.aborted || !c.stop.signal.aborted) throw e; continue; } finally { cur = null; }
        if (want !== null) continue; // a newer time came in meanwhile
        vp.currentTime = at;
        await Promise.race([once(vp, 'seeked'), new Promise((ok) => setTimeout(ok, 3000))]);
        if (want === null) vp.className = 'on';
      }
    } catch (e) {
      if (!sig.aborted) { dead = true; vp.className = ''; console.debug('[youtube] preview off:', e); } // the storyboard frame shows from now on
    } finally {
      busy = false;
    }
  };
}

// ---------- the download ----------
// What both media files share: `job` for paint(), Cancel, joining the files with mux() (mp4.js) and saving the result.
// size: the estimate, until run() knows better; exact: it is the files' own size (a whole video). Whatever ends the download aborts every request still running.
async function download(title, pr, fmts, from, to, filename, size, exact) {
  const ctl = new AbortController(), stop = () => ctl.abort();
  signal.addEventListener('abort', stop);
  job = { ctl, pct: 0, title, got: 0, total: size, exact };
  paint();
  try {
    const files = await run(pr, fmts, from, to, ctl.signal);
    const a = el('a');
    a.href = URL.createObjectURL(new Blob(mux(files, from, to), { type: files.length > 1 ? 'video/mp4' : 'audio/mp4' }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  } catch (e) {
    if (e.name !== 'AbortError') { console.error('[youtube]', e); toast(`Download failed: ${e.message}`); }
  } finally {
    ctl.abort(); // a failed request stops the others
    signal.removeEventListener('abort', stop);
    job = null;
    paint();
  }
}

// ---------- mount ----------
// Puts the button in and keeps it there; everything goes when `signal` aborts. At document-start (sabr.js's fetch hook needs
// it) the page's elements only exist after DOMContentLoaded.
function mount() {
  const mo = new MutationObserver(ensure); // returns at once while the right button is in place
  const start = () => { ensure(); mo.observe(document.querySelector('ytd-app') || document.body, { childList: true, subtree: true }); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true, signal });
  else start();
  document.addEventListener('yt-navigate-start', () => dlg?.dataset.view === 'form' && dlg.close(), { signal });
  signal.addEventListener('abort', () => { mo.disconnect(); wrap?.remove(); dlg?.remove(); });
}
