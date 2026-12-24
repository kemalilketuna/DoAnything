import { redactPairs, redactUrl } from './redact.ts';
import { formatStack } from './stack.ts';
import type { CallFrame, StackTrace } from './stack.ts';
import { capUrl } from './netlog.ts';

export const CONSOLE_MAX = 500;
export const CONSOLE_TEXT_MAX = 10_000; // per entry: 500 entries of a page logging megabytes would stay in the worker
const STACK_MAX = 5; // frames kept and shown under a console.error
export type ConsoleEntry = { t?: number; /* epoch ms */ level: string; text: string; url?: string; line?: number; stack?: StackTrace };

// Only errors keep their call chain. A chain is at most a few async parents deep, but page code names its functions.
export function errorStack(level: string, stack: StackTrace | undefined): { stack?: StackTrace } {
  if (level !== 'error' || !stack) return {};
  let left = STACK_MAX;
  const cut = (s: StackTrace): StackTrace => {
    const callFrames = s.callFrames.slice(0, left).map((f) => ({ functionName: String(f.functionName).slice(0, 200), url: capUrl(String(f.url)), lineNumber: f.lineNumber, columnNumber: f.columnNumber }));
    left -= callFrames.length;
    return { ...(s.description ? { description: String(s.description).slice(0, 100) } : {}), callFrames, ...(s.parent && left > 0 ? { parent: cut(s.parent) } : {}) };
  };
  return { stack: cut(stack) };
}

type P = any;

const q = (v: any) => (v.type === 'string' ? JSON.stringify(v.value) : v.type === 'undefined' ? 'undefined' : v.subtype === 'null' ? 'null' : String(v.value ?? v.description ?? v.type));

// RemoteObject -> short text, using the object preview when present.
export function formatRemote(o: P): string {
  if (!o) return '';
  if (o.type === 'string') return String(o.value);
  if (o.type === 'undefined') return 'undefined';
  if (o.subtype === 'null') return 'null';
  if (o.unserializableValue) return String(o.unserializableValue);
  if (o.type === 'function') return String(o.description ?? 'function').split('\n')[0]!;
  if (o.type === 'object') {
    const pv = o.preview;
    if (!pv) return String(o.description ?? o.className ?? 'object');
    const isArr = pv.subtype === 'array';
    const items = (pv.properties ?? []).map((p: P) => {
      const v = p.type === 'function' ? 'ƒ' : p.type === 'object' ? (p.subtype === 'null' ? 'null' : String(p.value ?? '…')) : q(p);
      return isArr ? v : `${p.name}: ${v}`;
    });
    if (pv.overflow) items.push('…');
    if (isArr) return `${o.description} [${items.join(', ')}]`;
    const body = `{${items.join(', ')}}`;
    return o.description === 'Object' ? body : `${o.description} ${body}`;
  }
  return String(o.value ?? o.description ?? o.type);
}

export const at = (t: unknown) => (typeof t === 'number' && Number.isFinite(t) ? { t } : {});
const frameLoc = (f?: CallFrame) => (f ? { url: f.url, line: f.lineNumber + 1 } : {});
const LEVEL: Record<string, string> = { warning: 'warn', assert: 'error', verbose: 'debug', debug: 'debug', error: 'error', info: 'info', warn: 'warn' };

// Returns null for events that are not console output.
export function toConsoleEntry(method: string, p: P): ConsoleEntry | null {
  if (method === 'Runtime.consoleAPICalled') {
    const level = LEVEL[p.type] ?? 'log';
    return { ...at(p.timestamp), level, text: (p.args ?? []).map(formatRemote).join(' '), ...frameLoc(p.stackTrace?.callFrames?.[0]), ...errorStack(level, p.stackTrace) };
  }
  if (method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails ?? {};
    const text = d.exception?.description ?? (d.exception ? formatRemote(d.exception) : d.text) ?? 'exception';
    const f = d.stackTrace?.callFrames?.[0];
    return { ...at(p.timestamp), level: 'error', text: d.exception ? `Uncaught ${text}` : text, ...(f ? frameLoc(f) : d.url ? { url: d.url, line: (d.lineNumber ?? 0) + 1 } : {}) };
  }
  if (method === 'Log.entryAdded') {
    const e = p.entry ?? {};
    return { ...at(e.timestamp), level: LEVEL[e.level] ?? 'log', text: e.text ?? '', ...(e.url ? { url: e.url, line: (e.lineNumber ?? 0) + 1 } : {}) };
  }
  return null;
}

// URLs inside free text (messages, stack lines); trailing punctuation stays outside the URL.
export const redactText = (t: string, raw = false): string => raw ? t : redactPairs(t.replace(/(?<![\w:/])(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'`<>]+/gi, (u) => { const tail = /[)\]}.,;:!?]*$/.exec(u)![0]; return redactUrl(u.slice(0, u.length - tail.length)) + tail; }));

export const formatConsoleEntry = (e: ConsoleEntry, raw = false): string => `${e.level}  ${redactText(e.text, raw)}${e.url ? `  (${redactUrl(e.url, raw)}:${e.line})` : ''}${formatStack(e.stack, STACK_MAX, raw).map((l) => `\n    ${l}`).join('')}`;

// `parse` maps a browser event to an entry (CDP by default; Firefox passes its own mapping).
export function createConsoleLog(max = CONSOLE_MAX, parse: (method: string, params: P) => ConsoleEntry | null = toConsoleEntry) {
  let list: ConsoleEntry[] = [];
  return {
    handle(method: string, params: P) {
      const e = parse(method, params);
      if (!e) return;
      if (e.text.length > CONSOLE_TEXT_MAX) e.text = `${e.text.slice(0, CONSOLE_TEXT_MAX)}… (${e.text.length} chars)`;
      if (e.url) e.url = capUrl(e.url);
      list.push(e);
      if (list.length > max) list.shift();
    },
    entries: () => list.slice(),
    clear: () => void (list = []),
  };
}

// `da console` text; `clear` empties the log after reading.
export function consoleText(con: ReturnType<typeof createConsoleLog>, clear?: boolean, raw?: boolean): string {
  const out = con.entries().map((e) => formatConsoleEntry(e, raw)).join('\n');
  if (clear) con.clear();
  return out;
}
