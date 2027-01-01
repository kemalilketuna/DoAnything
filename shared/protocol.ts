import type { DeviceMode } from './device.ts';
import type { TraceOn } from './trace.ts';
export const EVAL_RESULT_CAP = 100_000;
// An eval result as sent back: JSON-able values over the cap become a truncated string.
export function capResult(value: unknown, cap = EVAL_RESULT_CAP): unknown {
  const s = JSON.stringify(value);
  if (s === undefined) return null;
  if (s.length <= cap) return value;
  return `${s.slice(0, cap)}...[truncated: result was ${s.length} chars, cap ${cap}]`;
}
// A devtools op result (HAR, PNG data URL, text) is never cut mid-way: that would hand `da` a broken file. Over the cap it is an error.
// 32 MB: half of MAX_FRAME (64 MB), so JSON escaping cannot push a frame over; ~10x a large HAR or full-page PNG.
export const OP_RESULT_MAX = 32 * 1024 * 1024;
export function limitOpResult(value: unknown, max = OP_RESULT_MAX): unknown {
  const s = JSON.stringify(value);
  const n = s === undefined ? 0 : new TextEncoder().encode(s).length; // bytes, not UTF-16 units: the frame cap is in bytes
  if (n > max) throw new Error(`result too large: ${Math.round(n / 1048576)} MB, the limit is ${Math.round(max / 1048576)} MB (nothing was truncated; narrow the request)`);
  return value;
}
export const REQUEST_TIMEOUT_MS = 10_000;
// How long a debugger/session stays attached when idle: after a one-shot command, and while watching (net, console).
export const ONE_SHOT_MS = 2 * 60_000;
// After asking for a reload: until the tab shows another document, so the next command does not act on the old one. `doc` names the
// document; it may fail while the tab changes. A slower server is not waited for: the request itself ends at REQUEST_TIMEOUT_MS.
const RELOAD_MS = 6000;
export async function reloaded(doc: () => Promise<unknown>, reload: () => Promise<unknown>, ms = RELOAD_MS): Promise<void> {
  const now = async () => { try { return await doc(); } catch { return undefined; } };
  const old = await now();
  await reload();
  for (const until = Date.now() + ms; old !== undefined && Date.now() < until; await new Promise((ok) => setTimeout(ok, 50))) {
    const d = await now();
    if (d !== undefined && d !== old) return;
  }
}

export const WATCH_MS = 15 * 60_000;

// `requires` and `resources` are the downloaded @require/@resource files; `error` is set while they cannot be had.
export type ScriptFile = { id: string; code: string; enabled: boolean; requires?: string[]; resources?: Record<string, { mime: string; b64: string }>; error?: string; versions?: Versions };
// Only scripts that were given a second version have these; `active` is the one in the script file.
export type Versions = { active: number; list: { n: number; note?: string; by?: string; at: string }[] };

type Tab = number | string;

// da -> host -> extension. The host forwards exactly these ops.
export type ExtensionRequest =
  | { id: number; op: 'tabs' }
  | { id: number; op: 'eval'; tab: Tab; code: string; main?: boolean }
  | { id: number; op: 'shot'; tab: Tab }
  | { id: number; op: 'open'; url: string }
  | { id: number; op: 'close'; tab: Tab }
  | { id: number; op: 'watch'; tab: Tab; reload?: boolean }
  | { id: number; op: 'unwatch'; tab: Tab }
  | { id: number; op: 'net'; tab: Tab; all?: boolean; grep?: string; json?: boolean; raw?: boolean }
  | { id: number; op: 'req'; tab: Tab; n: number; raw?: boolean }
  | { id: number; op: 'har'; tab: Tab; raw?: boolean }
  | { id: number; op: 'console'; tab: Tab; clear?: boolean; raw?: boolean }
  | { id: number; op: 'inspect'; tab: Tab }
  | { id: number; op: 'listeners'; tab: Tab; selector: string; ancestors?: boolean }
  | { id: number; op: 'ax'; tab: Tab; selector?: string }
  | { id: number; op: 'sources'; tab: Tab }
  | { id: number; op: 'source'; tab: Tab; query: string; grep?: string; lines?: string }
  | { id: number; op: 'coverage'; tab: Tab; action: 'start' | 'stop' }
  | { id: number; op: 'trace'; tab: Tab; action: 'start'; on: TraceOn }
  | { id: number; op: 'trace'; tab: Tab; action: 'stop'; raw?: boolean }
  | { id: number; op: 'record'; tab: Tab; action: 'start'; reload?: boolean }
  | { id: number; op: 'record'; tab: Tab; action: 'stop'; raw?: boolean }
  // `dir` is from da, for the host; the host names the capture with `key` and passes that on instead
  | { id: number; op: 'capture'; tab: Tab; action: 'start'; dir?: string; key?: string; reload?: boolean }
  | { id: number; op: 'capture'; tab: Tab; action: 'stop' | 'status'; key?: string }
  | { id: number; op: 'click'; tab: Tab; selector: string }
  | { id: number; op: 'type'; tab: Tab; selector: string; text: string }
  | { id: number; op: 'key'; tab: Tab; key: string }
  | { id: number; op: 'nav'; tab: Tab; url: string }
  | { id: number; op: 'wait'; tab: Tab; selector: string; ms?: number }
  | { id: number; op: 'device'; tab: Tab; mode: DeviceMode }
  | { id: number; op: 'awake'; tab: Tab; on: boolean }
  | { id: number; op: 'ls' }
  | { id: number; op: 'cat'; script: string }
  | { id: number; op: 'write'; script: string; code: string; files?: Record<string, string> } // files: its lib/ files; absent keeps the stored ones
  | { id: number; op: 'rm'; script: string }
  | { id: number; op: 'enable'; script: string }
  | { id: number; op: 'disable'; script: string }
  | { id: number; op: 'review'; script: string; verdict: string; note: string }
  | { id: number; op: 'version'; script: string; new?: { code: string; note?: string; by?: string }; use?: number } // neither: list
  | { id: number; op: 'sync'; action?: 'now' | 'status' | 'setup' | 'leave'; url?: string; token?: string; space?: string } // default now; a SyncReply
  | { id: number; op: 'profile'; name: string } // rename this profile
  | { id: number; op: 'status' };
export type LsEntry = { id: string; enabled: boolean; name: string; description: string };

// Internal (browser driver -> extension), not in EXTENSION_OPS: `da` cannot send it.
export type LocateRequest = { id: number; op: 'locate'; tab: Tab };
export type LocateResult = { tabId: number; url: string; active: boolean; windowId: number; nonce: string };
export type StatusResult = { browser: 'chrome' | 'firefox'; version: string; userScriptsAvailable: boolean };

// Ops that need a debugging session on a tab, split by the module that handles them.
export const CDP_OPS = ['watch', 'unwatch', 'net', 'req', 'har', 'console'] as const;
export const INSPECT_OPS = ['inspect', 'listeners', 'ax', 'sources', 'source', 'coverage', 'trace', 'shot'] as const;
export const ACTION_OPS = ['click', 'type', 'key', 'nav', 'wait'] as const;
export const DEVTOOLS_OPS = [...CDP_OPS, ...INSPECT_OPS, ...ACTION_OPS] as const;

export const EXTENSION_OPS = [
  'tabs', 'eval', 'open', 'close', 'device', 'awake', 'record', 'capture', ...DEVTOOLS_OPS, 'ls', 'cat', 'write', 'rm', 'enable', 'disable', 'review', 'version', 'sync', 'profile', 'status',
] as const satisfies readonly ExtensionRequest['op'][];
// The other direction: every request op is in the list, or the host would refuse it as unknown.
true satisfies [Exclude<ExtensionRequest['op'], (typeof EXTENSION_OPS)[number]>] extends [never] ? true : false;

// GM_xmlhttpRequest allowed only by `@connect *`: the host fetches it. `gmfetch` answers with the head and the number
// of chunks; the body (base64, GM_CHUNK raw bytes each, under Chrome's 1 MB host->extension cap) is pulled with `gmchunk`.
export type GmFetchReq = { method: string; url: string; headers: [string, string][]; body?: { text?: string; b64?: string }; timeout: number };
export type GmFetchResult = { status: number; statusText: string; finalUrl: string; headers: string; mime: string; chunks: number };
// The end of an exhaustive switch over ops: a new op the switch misses fails to compile, and a forged one fails here.
export function unknownOp(req: never): never {
  throw new Error(`unknown op: ${(req as { op?: unknown }).op}`);
}

export const GM_CHUNK = 589_824; // a multiple of 3, so chunks' base64 strings concatenate
export const GM_MAX_BODY = 16 * 1024 * 1024; // the same cap whether the extension or the host fetches

// extension -> host
export type HostRequest =
  | { id: number; op: 'gmfetch'; key: string; req: GmFetchReq }
  | { id: number; op: 'gmchunk'; key: string; n: number }
  | { id: number; op: 'gmabort'; key: string }
  | { id: number; op: 'import'; scriptId?: string }
  | { id: number; op: 'syncimport' };

// The one-time import of ~/.doanything: `import` without scriptId answers the ids (string[]); with one, that script
// (one request per script keeps every reply under the 1 MB native message cap). `skipped` says why it cannot be had.
export type ImportScript = {
  id: string; code: string; enabled: boolean;
  files: Record<string, string>; // its `@require lib/<path>` files, keyed by that path
  versions?: { active: number; list: { n: number; note?: string; by?: string; at: string; code: string }[] };
  warnings?: string[]; // parts left out (a lib file that could not be read, versions that were unreadable)
};
export type ImportReply = ImportScript | { id: string; skipped: string };
// `syncimport`: the host's ~/.doanything/sync.json and sync-state.json (null when there is no sync.json), once, so sync carries on in the extension.
export type SyncImport = { url: string; token: string; state: Record<string, { rev: number; hash: string | null; gated?: string[] }> };

// A request as its sender writes it: the transport adds the id. Distributes over the union, so each op keeps its fields.
export type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// extension -> host, no id: `{ op: 'hello', profile }`, first on every connection (the host's socket is named after the profile) and
// again when its label changes. host -> extension, no id: `{ op: 'ready', import? }` once the host serves; `import`: this profile
// may take the scripts on disk. extension -> host, no id: `{ op: 'captured', key, event }`, one event of a running `da capture` (Chromium;
// on Gecko the host makes them itself).
