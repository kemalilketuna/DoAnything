import { at, CONSOLE_MAX, createConsoleLog, errorStack, type ConsoleEntry } from '../shared/consolelog.ts';
import { toStack } from './netlog.ts';

type P = any;
const LEVEL: Record<string, string> = { warn: 'warn', error: 'error', debug: 'debug', info: 'info', assert: 'error' };
const STR_CAP = 100;
const PREVIEW_PROPS = 5;

const cut = (s: string) => (s.length > STR_CAP ? `${s.slice(0, STR_CAP)}…` : s);

// An RDP value (primitive or grip) in nested position: strings quoted, objects by class.
function leaf(v: P): string {
  if (typeof v === 'string') return JSON.stringify(cut(v));
  if (v?.type === 'longString') return JSON.stringify(cut(String(v.initial ?? '')));
  if (v?.type === 'object') return v.class === 'Function' ? 'ƒ' : v.class === 'Array' ? `Array(${v.preview?.length ?? v.ownPropertyLength ?? 0})` : String(v.class ?? 'Object');
  if (v && typeof v === 'object') return String(v.type ?? 'unknown'); // undefined, null, NaN, Infinity, -0, ...
  return String(v);
}
const items = (xs: string[], total: number, max: number) => (total > max ? [...xs, '…'] : xs).join(', ');

// Top-level argument -> the text shared/consolelog.ts gives for a CDP RemoteObject.
export function formatGrip(v: P): string {
  if (typeof v === 'string') return v;
  if (v?.type === 'longString') return String(v.initial ?? '');
  if (v?.type !== 'object') return leaf(v);
  const pv = v.preview;
  if (pv?.kind === 'ArrayLike' && Array.isArray(pv.items)) return `${v.class}(${pv.length}) [${items(pv.items.slice(0, 100).map(leaf), pv.length, 100)}]`;
  if (pv?.kind === 'Error') return `${pv.name ?? 'Error'}: ${pv.message ?? ''}`;
  if (pv?.kind === 'Object' && pv.ownProperties) {
    const keys = Object.keys(pv.ownProperties);
    const body = `{${items(keys.slice(0, PREVIEW_PROPS).map((k) => `${k}: ${leaf(pv.ownProperties[k]?.value)}`), pv.ownPropertiesLength ?? keys.length, PREVIEW_PROPS)}}`;
    return v.class === 'Object' ? body : `${v.class} ${body}`;
  }
  return leaf(v);
}

// method is the resource type: `console-message` (console.*) or `error-message` (uncaught errors, warnings from the engine).
export function toConsoleEntry(method: string, p: P): ConsoleEntry | null {
  if (!p || typeof p !== 'object') return null;
  if (method === 'console-message') {
    const args = Array.isArray(p.arguments) ? p.arguments : [];
    const level = LEVEL[String(p.level)] ?? 'log';
    return { ...at(p.timeStamp), level, text: args.map(formatGrip).join(' '), ...(typeof p.filename === 'string' && p.filename ? { url: p.filename, line: Number(p.lineNumber) || 0 } : {}), ...errorStack(level, toStack(p.stacktrace)) };
  }
  if (method === 'error-message') {
    const e = p.pageError;
    if (!e || typeof e !== 'object') return null;
    const text = String(e.errorMessage ?? 'exception');
    const level = e.error ? 'error' : e.warning ? 'warn' : 'info';
    return {
      ...at(e.timeStamp), level, text: e.hasException ? `Uncaught ${text}` : text,
      ...(typeof e.sourceName === 'string' && e.sourceName ? { url: e.sourceName, line: Number(e.lineNumber) || 0 } : {}),
      ...errorStack(level, toStack(e.stacktrace)),
    };
  }
  return null;
}

export const createRdpConsole = (max = CONSOLE_MAX) => createConsoleLog(max, toConsoleEntry);
