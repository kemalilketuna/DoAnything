import { redactText } from './consolelog.ts';
import { isSensitiveParam, redactUrl } from './redact.ts';
import { formatStack, type CallFrame, type StackTrace } from './stack.ts';

// `da trace`: the values at a place in the page's code each time it runs, on both browsers.
export type TraceOn = { at: string; exprs: string[] } | { xhr: string } | { event: string };
// Everything in a hit comes from the page: validHit checks it before it is kept.
export type TraceHit = { t: number; what?: string; values: [name: string, text: string][]; stack?: StackTrace }; // t: epoch ms

export const TRACE_MAX = 100; // records of one trace; it stops recording there
export const TRACE_FRAMES = 5;
export const LOCALS_MAX = 30;
const EXPRS_MAX = 10;
const VALUE_MAX = 2000; // chars of one printed value
const TEXT_MAX = 20_000; // chars of one value as read from the page (cut only after the secrets are masked)

// `<script>:<line>:<column>`, as `da coverage` and `da net` print a place. The script may hold colons itself.
export function parsePoint(at: string): { query: string; line: number; col: number } {
  const m = /^(.+):(\d+):(\d+)$/.exec(at.trim());
  if (!m || Number(m[2]) < 1 || Number(m[3]) < 1) throw new Error('--at must look like <script>:<line>:<column>, e.g. app.js:1:2345 (copy it from "da coverage" or "da net")');
  return { query: m[1]!, line: Number(m[2]), col: Number(m[3]) };
}

// `a, f(b, c), { d }` -> its top-level parts, so each value is shown under its own name.
// shortcut: a regex literal holding a comma, quote or bracket is split wrongly and refused as a syntax error; wrap it in a string.
export function splitExprs(src: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = '', cur = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === '\\') cur += c + (src[++i] ?? '');
      else ((cur += c), c === quote && (quote = ''));
      continue;
    }
    if (c === ',' && !depth) { out.push(cur.trim()); cur = ''; continue; }
    if ('"\'`'.includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    cur += c;
  }
  out.push(cur.trim());
  const parts = out.filter(Boolean);
  if (!parts.length) throw new Error('give an expression to read, e.g. \'userId, payload.id\'');
  if (parts.length > EXPRS_MAX) throw new Error(`at most ${EXPRS_MAX} expressions`);
  return parts;
}

// One value as text, run in the page. Reads own data properties only (a getter is page code and is not called), bounded in
// depth and size, and always well-formed: a cut value never hides the quote that ends a secret from the redaction.
export const SHOW = `(root) => { let left = 6000; const seen = []; const show = (v, d) => {
  if (typeof v === 'string') { const s = JSON.stringify(v.length > 500 ? v.slice(0, 500) + '…' : v); left -= s.length; return s; }
  left -= 8;
  if (typeof v === 'function') return 'ƒ ' + String(v.name).slice(0, 80);
  if (typeof v === 'bigint') return v + 'n';
  if (v === null || typeof v !== 'object') return String(v);
  if (seen.includes(v)) return '(circular)';
  const tag = Object.prototype.toString.call(v).slice(8, -1);
  if (tag === 'Error' || tag === 'DOMException') return String(v).slice(0, 500);
  if (tag === 'Date' || tag === 'RegExp') return String(v);
  if (typeof Node === 'function' && v instanceof Node) return '<' + String(v.nodeName).toLowerCase() + (v.id ? '#' + String(v.id).slice(0, 80) : '') + '>';
  const list = Array.isArray(v) || (ArrayBuffer.isView(v) && tag !== 'DataView') || tag === 'Set' ? Array.from(tag === 'Set' ? v : Array.prototype.slice.call(v, 0, 20)).slice(0, 20) : null;
  const size = tag === 'Set' || tag === 'Map' ? v.size : list ? v.length : 0;
  const name = tag === 'Object' ? (v.constructor && typeof v.constructor === 'function' && v.constructor !== Object ? String(v.constructor.name).slice(0, 80) : '') : tag === 'Array' ? '' : tag;
  if (d >= 4 || left <= 0) return list ? name + '[… ' + size + ']' : (name || 'Object') + ' {…}';
  seen.push(v);
  const out = [];
  if (list) for (const x of list) out.push(left > 0 ? show(x, d + 1) : '…');
  else if (tag === 'Map') for (const [k, x] of Array.from(v).slice(0, 20)) out.push(left > 0 ? show(k, d + 1) + ': ' + show(x, d + 1) : '…');
  else { const keys = Object.keys(v); for (const k of keys.slice(0, 30)) { if (left <= 0) { out.push('…'); break; } const p = Object.getOwnPropertyDescriptor(v, k); out.push(JSON.stringify(k.slice(0, 100)) + ': ' + (p && 'value' in p ? show(p.value, d + 1) : '(getter)')); } if (keys.length > 30) out.push('… ' + (keys.length - 30) + ' more'); }
  if (size > 20) out.push('… ' + (size - 20) + ' more');
  seen.pop();
  return (name ? name + ' ' : '') + (list ? '[' + out.join(', ') + ']' : '{' + out.join(', ') + '}');
}; return show(root, 0); }`;

// An expression for the paused or passing frame: [[name, text], ...]. Each part fails alone. Variables of a frame
// (`locals`) that have no value yet are left out. The names are odd so they cannot hide the page's own variables.
export function readCode(exprs: string[], locals = false): string {
  const parts = exprs.map((e) => {
    const name = JSON.stringify(e);
    return `try { const __da_v = (${e}\n); ${locals ? 'if (__da_v !== undefined) ' : ''}__da_o.push([${name}, __da_s(__da_v)]); } catch (__da_e) { ${locals ? '' : `__da_o.push([${name}, '(threw ' + String(__da_e).slice(0, 200) + ')']);`} }`;
  });
  return `(() => { const __da_s = ${SHOW}, __da_o = []; ${parts.join('\n')} return __da_o; })()`;
}

const text = (v: unknown, max: number): string => String(typeof v === 'string' ? v : '').slice(0, max);
const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export function validStack(raw: any): StackTrace | undefined {
  let left = TRACE_FRAMES;
  const take = (s: any): StackTrace | undefined => {
    if (!Array.isArray(s?.callFrames)) return undefined;
    const callFrames: CallFrame[] = s.callFrames.slice(0, left).map((f: any) => ({ functionName: text(f?.functionName, 200), url: text(f?.url, 2000), lineNumber: int(f?.lineNumber), columnNumber: int(f?.columnNumber) }));
    left -= callFrames.length;
    const parent = left > 0 ? take(s.parent) : undefined;
    return { ...(s.description ? { description: text(s.description, 100) } : {}), callFrames, ...(parent ? { parent } : {}) };
  };
  return take(raw);
}

export function validHit(raw: any): TraceHit | undefined {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.values)) return undefined;
  const values = raw.values.slice(0, LOCALS_MAX).flatMap((v: any): [string, string][] => (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' ? [[v[0].slice(0, 500), v[1].slice(0, TEXT_MAX)]] : []));
  const stack = validStack(raw.stack);
  return { t: int(raw.t), ...(raw.what ? { what: text(raw.what, 2000) } : {}), values, ...(stack ? { stack } : {}) };
}

// A value read by a secret name (`token`, `payload.sig`) is masked whole; an object's own keys are masked one by one.
function redactValue(name: string, value: string, raw?: boolean): string {
  if (raw) return value;
  const secret = (name.match(/[\p{ID_Start}$_][\p{ID_Continue}$-]*/gu) ?? []).some(isSensitiveParam);
  if (secret && !/^(undefined|null|true|false|\(threw )/.test(value) && !/^[\w$ ]*\{/.test(value)) return `<redacted ${value.length} chars>`;
  // a request body is often JSON inside a string: "{\"token\":\"…\"}"
  return redactText(value).replace(/(\\"([^"\\\n]{1,64})\\"\s*:\s*)(\\"(?:(?!\\").)*(?:\\")?|[^\s,}\]{["\\]+)/g, (m, head: string, k: string, v: string) => (isSensitiveParam(k) ? `${head}<redacted ${v.length} chars>` : m));
}
const cut = (s: string) => (s.length > VALUE_MAX ? `${s.slice(0, VALUE_MAX)}… (${s.length} chars)` : s);

const none = (on: TraceOn): string =>
  'at' in on ? '(no records: the code at this place did not run between start and stop; "start" printed the exact place, which can lie after a return)'
  : 'xhr' in on ? `(no records: the page's own code sent no fetch or XHR with "${on.xhr}" in its URL between start and stop; "da net" lists what was sent)`
  : `(no records: no listener of the page ran for "${on.event}" between start and stop)`;

export function formatTrace(on: TraceOn, hits: TraceHit[], since: number, o: { raw?: boolean; notes?: string[] } = {}): string {
  const shown = [...hits].sort((a, b) => a.t - b.t).slice(0, TRACE_MAX);
  const out = shown.flatMap((h, i) => [
    `#${i + 1}  +${Math.max(0, h.t - since)} ms${h.what ? `  ${redactUrl(h.what, o.raw)}` : ''}`,
    ...h.values.map(([n, v]) => `  ${n} = ${cut(redactValue(n, v, o.raw))}`),
    ...formatStack(h.stack, TRACE_FRAMES, o.raw).map((l) => (l.startsWith('-- ') ? `  ${l}` : `  at ${l}`)),
  ]);
  if (!shown.length) out.push(none(on));
  if (hits.length >= TRACE_MAX) out.push(`(stopped recording at ${TRACE_MAX} records)`);
  return [...out, ...(o.notes ?? [])].join('\n');
}
