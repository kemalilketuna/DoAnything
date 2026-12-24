import { EVAL_RESULT_CAP, REQUEST_TIMEOUT_MS } from './protocol.ts';
import { redactUrl } from './redact.ts';

export const PAGE_INFO = `(async () => {
  const keys = (st) => { try { return Object.keys(st); } catch { return null; } };
  const res = {};
  for (const e of performance.getEntriesByType('resource')) res[e.initiatorType || 'other'] = (res[e.initiatorType || 'other'] || 0) + 1;
  let sw = [];
  try { sw = (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope); } catch {}
  let mcp = null;
  try {
    const mc = navigator.modelContext;
    if (mc) {
      const t = typeof mc.listTools === 'function' ? await mc.listTools() : mc.tools;
      mcp = Array.from(t || []).map((x) => (x && x.name) || String(x));
    }
  } catch {}
  return { url: location.href, title: document.title, local: keys(localStorage), session: keys(sessionStorage), res, sw, mcp };
})()`;

export function frameUrls(t: any): string[] {
  return [t.frame.url, ...(t.childFrames ?? []).flatMap(frameUrls)];
}
export const keyList = (name: string, k: string[] | null) => `${name}: ${k === null ? '(blocked)' : `${k.length}${k.length ? ` ${k.slice(0, 100).join(', ')}${k.length > 100 ? ', …' : ''}` : ''}`}`;

export type Script = { id: string; url: string; length?: number; endLine: number; sourceMapURL?: string };
export const MAX_SOURCE = 16 * 1024 * 1024;
export const cap = (s: string) => (s.length > EVAL_RESULT_CAP ? `${s.slice(0, EVAL_RESULT_CAP)}\n… truncated` : s);
export const sourceLine = (sc: Script) => `${sc.id}  ${sc.url || '(inline)'}  ${sc.length ?? (sc.url ? '?' : `${sc.endLine + 1} lines`)}${sc.sourceMapURL ? `  map ${sc.sourceMapURL}` : ''}`;

export function grepSource(src: string, re: RegExp): string {
  const lines = src.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length && out.length < 50; i++) {
    const l = lines[i]!;
    if (l.length <= 400) {
      if (re.test(l)) out.push(`${i + 1}: ${l}`);
    } else {
      // minified: a window around each hit, not the whole line
      for (const m of l.matchAll(new RegExp(re.source, re.flags.replace('g', '') + 'g'))) {
        out.push(`${i + 1}:${m.index! + 1}: ${l.slice(Math.max(0, m.index! - 150), m.index! + m[0].length + 150)}`);
        if (out.length >= 50) break;
      }
    }
  }
  return out.join('\n') || '(no matches)';
}

export function pickScript<T extends Script>(all: T[], query: string): T {
  const hits = all.filter((x) => x.id === query);
  // a URL as `da net` prints it (secret params masked) names its script too; a whole URL beats a longer one that contains it
  if (!hits.length) hits.push(...all.filter((x) => x.url && (x.url === query || redactUrl(x.url) === query)));
  if (!hits.length) hits.push(...all.filter((x) => x.url.includes(query)));
  if (!hits.length) throw new Error(`no script matches "${query}" (run "da sources")`);
  if (hits.length > 1 && !hits.every((h) => h.url === hits[0]!.url)) throw new Error(`"${query}" is ambiguous:\n${hits.slice(0, 20).map(sourceLine).join('\n')}`);
  return hits[0]!;
}

// `da source` output for a script's text: --grep matches, or the --lines a:b window (default 1:200).
export function readSource(src: string, grep?: string, range?: string): string {
  const cut = src.length > MAX_SOURCE;
  if (cut) src = src.slice(0, MAX_SOURCE); // a page-made script can be huge: bound before split/regex
  const note = cut ? `\n... source truncated at ${MAX_SOURCE / 1048576} MB` : '';
  if (grep) return cap(grepSource(src, new RegExp(grep))) + note;
  const m = range ? /^(\d+):(\d+)$/.exec(range) : null;
  if (range && !m) throw new Error('--lines must look like a:b');
  const [a, b] = m ? [Number(m[1]), Number(m[2])] : [1, 200];
  return cap(src.split('\n').slice(Math.max(0, a - 1), b).map((l, i) => `${a + i}: ${l}`).join('\n')) + note;
}

type PageInfo = { url: string; title: string; local: string[] | null; session: string[] | null; res: Record<string, number>; sw: string[]; mcp: string[] | null };

export function inspectReport(info: PageInfo, frames: number, scripts: number, cookies: { name: string; domain: string; httpOnly?: boolean }[]): string {
  const out = [
    `url: ${info.url}`,
    `title: ${info.title}`,
    `frames: ${frames}`,
    `scripts: ${scripts}`,
    keyList('localStorage', info.local),
    keyList('sessionStorage', info.session),
    `cookies: ${cookies.length}`,
    ...cookies.slice(0, 100).map((c) => `  ${c.name}  ${c.domain}${c.httpOnly ? '  httpOnly' : ''}`),
    `serviceWorkers: ${info.sw.length ? info.sw.join(', ') : 0}`,
    `resources: ${Object.entries(info.res).map(([k, v]) => `${k} ${v}`).join(', ') || 0}`,
  ];
  if (info.mcp) out.push(`webmcp tools: ${info.mcp.length ? info.mcp.join(', ') : 0}`);
  return out.join('\n');
}

export const NAV_TIMEOUT_MS = REQUEST_TIMEOUT_MS - 2500;
export const NAV_TIMEOUT_ERROR = 'timeout: the page did not finish loading';
const WAIT_DEFAULT_MS = 5000;
export const waitLimit = (ms?: number) => Math.min(Math.max(Number(ms) || WAIT_DEFAULT_MS, 1), NAV_TIMEOUT_MS);

// Is the tab opened for `url` there yet? Zen/Firefox can report the blank page a new tab starts on as complete first.
export const opened = (t: { status?: string; url?: string }, url: string) => t.status === 'complete' && (t.url !== 'about:blank' || url === 'about:blank');

export function checkNavUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`invalid URL: ${url}`);
  }
  if (url !== 'about:blank' && u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) URLs and about:blank are allowed');
}

// Returns '' when the point hits the element (or a descendant, through shadow roots too), else a description of what covers it.
export const HIT = `function(x,y){const e=document.elementFromPoint(x,y);if(!e)return 'nothing (point is outside the viewport)';
for(let n=e;n;n=n.parentNode||n.host)if(n===this)return '';
return e.nodeName.toLowerCase()+(e.id?'#'+e.id:'')+(typeof e.className==='string'&&e.className?'.'+e.className.trim().split(/\\s+/).join('.'):'')}`;

// The click errors and result, worded once for both drivers.
export const noMatch = (selector: string) => `no element matches ${selector}`;
export const noBox = (selector: string) => `${selector} has no box (hidden, display:none or detached)`;
export const covered = (selector: string, x: number, y: number, by: string) => `${selector} is covered at (${Math.round(x)},${Math.round(y)}) by ${by}`;
export const clickedAt = (selector: string, x: number, y: number) => `clicked ${selector} at (${Math.round(x)},${Math.round(y)})`;

export function waitExpression(selector: string, ms: number): string {
  const sel = JSON.stringify(selector);
  return `new Promise((resolve, reject) => {
    const t0 = performance.now();
    let obs, timer;
    const done = (found) => { clearTimeout(timer); obs && obs.disconnect(); resolve({ found, ms: Math.round(performance.now() - t0) }); };
    try {
      if (document.querySelector(${sel})) return done(true);
      obs = new MutationObserver(() => { try { if (document.querySelector(${sel})) done(true); } catch (e) { obs.disconnect(); clearTimeout(timer); reject(e); } });
      obs.observe(document, { childList: true, subtree: true, attributes: true });
      timer = setTimeout(() => done(false), ${ms});
    } catch (e) { reject(e); }
  })`;
}

// A tab string is a host, optionally with a path prefix (no scheme, query or fragment). The host must be the tab's
// host or a parent domain of it, so `bank.com` never matches `evil.example/?x=bank.com` or `bank.com.evil.example`.
export function tabMatches(url: string | undefined, query: string): boolean {
  let u: URL;
  try { u = new URL(url ?? ''); } catch { return false; }
  const q = query.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').toLowerCase();
  const i = q.indexOf('/');
  const qh = i < 0 ? q : q.slice(0, i);
  const m = /^(.*?)(?::(\d+))?$/.exec(qh)!;
  const h = u.hostname.toLowerCase(), qn = m[1], path = u.pathname.toLowerCase(), pre = i < 0 ? '/' : q.slice(i);
  if (!qn || !(h === qn || h.endsWith('.' + qn)) || (m[2] && m[2] !== (u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '')))) return false;
  return path.startsWith(pre) && (pre.endsWith('/') || path.length === pre.length || path[pre.length] === '/');
}

// One `da listeners` line, worded once for both drivers: <node>  <type> [flags]  <url>:<line>:<col>  <handler preview>.
export const LISTENER_PREVIEW = 300;
export const listenerLine = (node: string, type: string, flags: string[], where: string, handler: string) =>
  `${node}  ${type}${flags.length ? ` [${flags.join(',')}]` : ''}  ${where}  ${handler.slice(0, LISTENER_PREVIEW).replace(/\s+/g, ' ')}`;
