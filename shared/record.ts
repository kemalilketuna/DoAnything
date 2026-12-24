import { redactText, type ConsoleEntry } from './consolelog.ts';
import { durationMs, isApi, type NetEntry } from './netlog.ts';
import { redactUrl } from './redact.ts';
import { formatStack, topFrame } from './stack.ts';

// `da record`: what a person did on a page, its requests and its console, in one list by time.
export const EVENTS_MAX = 500;
const TEXT_MAX = 300; // chars of a URL or message in the list; `da req` and `da console` have the whole
const STACK_SHOWN = 3;
const KINDS = ['page', 'loaded', 'address', 'click', 'right-click', 'middle-click', 'type', 'paste', 'key', 'choose', 'check', 'files', 'drop', 'submit', 'new tab'] as const;

export type PageEvent = {
  t: number; until?: number; // epoch ms; `until`: the last of several alike (typing)
  kind: (typeof KINDS)[number];
  target?: string; label?: string; detail?: string;
  url?: string; // of a page, address or new tab
  frame?: string; // URL of the frame it happened in, unless the top one
};
export type Recorded = { tabId: number; startedAt: number; url: string; events: PageEvent[]; dropped: number; notes: string[] };
export type Logs = { net: { entries(): NetEntry[] }; con: { entries(): ConsoleEntry[] } };

export const STARTED = (tabId: number) => `recording tab ${tabId}: act now (da click, type, key), or let the user do it, then "da record stop ${tabId}"`;

const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : undefined);

// An event as the page's content script sent it: a page can take over its renderer, so it is data to check.
export function validEvent(v: unknown, now = Date.now()): PageEvent | undefined {
  const e = v as Partial<PageEvent> | null;
  if (!e || typeof e !== 'object' || !KINDS.includes(e.kind!) || !Number.isFinite(e.t)) return undefined;
  const out: PageEvent = { t: Math.min(e.t!, now), kind: e.kind! };
  for (const [k, max] of [['target', 300], ['label', 60], ['detail', 60], ['url', 2000], ['frame', 2000]] as const) {
    const s = text(e[k], max);
    if (s) out[k] = s;
  }
  return out;
}

const JITTER_MS = 5; // the times of one page's events are rounded: the order they came in is the right one
const SAME_MS = 2000; // typing in one field with shorter breaks is one line
export function addEvent(r: Recorded, e: PageEvent): void {
  if (e.t < r.startedAt) return; // the page was there before the recording
  const last = r.events.at(-1);
  if (last && last.frame === e.frame && last.kind !== 'address' && last.kind !== 'new tab' && last.t > e.t && last.t - e.t < JITTER_MS) e.t = last.t;
  if (last && (e.kind === 'type' || e.kind === 'key') && last.kind === e.kind && last.target === e.target && last.detail === e.detail && last.frame === e.frame && e.t - (last.until ?? last.t) < SAME_MS) {
    last.until = e.t;
    return;
  }
  // The browser tells the new address of a page load a moment before the page itself does: one line, not two.
  const twin = r.events.findLastIndex((x) => x.kind === 'address' || x.kind === 'page');
  if (e.kind === 'page' && r.events[twin]?.kind === 'address' && r.events[twin].url === e.url) r.events.splice(twin, 1);
  if (e.kind === 'address' && (twin < 0 ? r.url : r.events[twin]!.url) === e.url) return;
  if (e.kind === 'page') e.t = Math.max(e.t, r.events.at(-1)?.t ?? 0); // counted back from the page's own clock: never before what led to it
  r.events.push(e);
  if (r.events.length > EVENTS_MAX) (r.events.shift(), r.dropped++);
}

const short = (s: string) => (s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}… (${s.length} chars)` : s);
const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);

// The content script leaves such attributes out already; it runs in the page's process, so it is not relied on.
const safeSelector = (s: string) => s.replace(/"((?:[^"\\]|\\.)*)"|#((?:[\w-]|\\.)+)/g, (all, attr?: string, id?: string) => {
  const v = (attr ?? id)!.replace(/\\(.)/g, '$1'), safe = redactText(v);
  return safe === v ? all : attr === undefined ? `#${safe}` : `"${safe}"`;
});

function eventLine(e: PageEvent, raw: boolean): string {
  return [
    e.kind, e.detail, e.target && (raw ? e.target : safeSelector(e.target)), e.label && JSON.stringify(redactText(e.label, raw)), e.url && short(redactUrl(e.url, raw)),
    e.until && e.until - e.t >= 100 ? `(for ${((e.until - e.t) / 1000).toFixed(1)} s)` : undefined,
    e.frame && `(in frame ${short(redactUrl(e.frame, raw))})`,
  ].filter(Boolean).join('  ');
}
// Messages and function names are the page's: what follows a line break is indented, so it cannot pass for a line of the list.
const inRow = (s: string) => s.replace(/\s*[\r\n\u2028\u2029]+/g, '\n             ');
const failed = (e: NetEntry) => !!e.error || (e.status ?? 0) >= 400;
function requestLine(e: NetEntry, raw: boolean): string {
  const from = topFrame(e.initiator, raw), ms = durationMs(e);
  return [`request`, `#${e.n}`, e.method, e.status ?? (e.error ? 'failed' : 'no answer yet'), ms !== undefined && `${ms} ms`, short(redactUrl(e.url, raw)), e.error, from && `← ${from}`].filter(Boolean).join('  ');
}
function consoleLines(e: ConsoleEntry, raw: boolean): string {
  const at = e.url ? `  (${redactUrl(e.url, raw)}:${e.line})` : '';
  return `console  ${e.level}  ${short(redactText(e.text, raw))}${at}${formatStack(e.stack, STACK_SHOWN, raw).map((l) => `\n${l}`).join('')}`;
}

// `stop` right after the action must not miss its answer: waits until what started lately has ended and nothing new has come for
// a moment. A socket, a stream or a long poll never ends, so the wait has an end too.
// The first wait is longer: a handler may send its request later (typing is often waited out), and in a background tab, where
// `da open` puts it, browsers run timers once a second.
const FIRST_MS = 1300, QUIET_MS = 500, SETTLE_MS = 5000;
export async function settle(r: Pick<Logs, 'net' | 'con'>, ms = SETTLE_MS, quiet = QUIET_MS, first = FIRST_MS): Promise<void> {
  const open = (e: NetEntry) => e.end === undefined && !e.error && e.type !== 'WebSocket' && e.type !== 'EventSource';
  const from = Date.now();
  for (; Date.now() < from + ms; await new Promise((ok) => setTimeout(ok, 50))) {
    const now = Date.now();
    if (now - from < first) continue;
    const age = (t?: number) => now - (t ?? 0);
    const net = r.net.entries().slice(-50);
    if (net.some((e) => open(e) && age((e.wallTime ?? 0) * 1000) < ms)) continue;
    if (net.some((e) => age(((e.wallTime ?? 0) + (e.end ? e.end - e.start : 0)) * 1000) < quiet) || age(r.con.entries().at(-1)?.t) < quiet) continue;
    return;
  }
}

export function formatRecord(r: Recorded, logs: Logs, now: number, raw = false): string {
  let t = r.startedAt;
  // an entry without a time of its own (a socket that never opened) stands after the one before it
  const net = logs.net.entries().map((e) => ({ e, t: (t = e.wallTime ? e.wallTime * 1000 : t) })).filter((x) => x.t >= r.startedAt);
  const con = logs.con.entries().filter((e) => (e.t ?? 0) >= r.startedAt);
  const shown = net.filter(({ e }) => isApi(e) || e.type === 'Document' || failed(e));
  const rows = [
    ...r.events.map((e) => ({ t: e.t, s: eventLine(e, raw) })),
    ...shown.map(({ e, t }) => ({ t, s: requestLine(e, raw) })),
    ...con.map((e) => ({ t: e.t!, s: consoleLines(e, raw) })),
  ].sort((a, b) => a.t - b.t); // stable: at the same moment, what the person did comes first
  const hidden = net.length - shown.length;
  return [
    `recorded ${((now - r.startedAt) / 1000).toFixed(1)} s from ${clock(r.startedAt)}  ${short(redactUrl(r.url, raw))}`,
    `${r.events.length} page events, ${shown.length} requests${hidden ? ` (and ${hidden} files such as images and scripts: "da net ${r.tabId} --all")` : ''}, ${con.length} console lines`,
    ...(r.dropped ? [`note: only the last ${EVENTS_MAX} page events were kept, ${r.dropped} older ones are missing`] : []),
    ...r.notes.map((n) => `note: ${n}`),
    '',
    ...(rows.length ? rows.map((x) => `+${((x.t - r.startedAt) / 1000).toFixed(2).padStart(6)}  ${inRow(x.s)}`) : ['(nothing happened between start and stop)']),
    ...(shown.length ? ['', `next: "da req ${r.tabId} <n>" shows a request in full, "da trace start ${r.tabId} --at <url:line:column> '<names>'" the values at a place after ←; "da unwatch ${r.tabId}" when done`] : []),
  ].join('\n');
}
