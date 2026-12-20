import type { Rdp, RdpPacket } from './rdp.ts';

// Evaluation through a console actor of the DevTools server: a tab's (page privileges) or the parent process's (chrome).
export const EVAL_MS = 10_000;
const MAX_RESULT = 32 * 1024 * 1024; // chars of one result, after the long string is read back
const CHUNK = 4 * 1024 * 1024;

// The chrome-privileged console of the parent process: AddonManager, Services, BrowsingContext.
export async function chromeConsole(rdp: Rdp): Promise<string> {
  const { processDescriptor } = await rdp.request('root', 'getProcess', { id: 0 });
  const { process } = await rdp.request(processDescriptor.actor, 'getTarget');
  return process.consoleActor;
}

// Chrome-privileged code is built from text: a number put into it must be a real number, or a page that controls the
// value (it can override getBoundingClientRect, JSON, ...) could return source text and run it with system privileges.
export function finite(n: unknown): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('the page returned an invalid number');
  return n;
}

// One string grip's text; the server sends strings over ~10000 chars as a longString actor read in pieces.
// Over `max` chars it throws, or with `clip` gives the first `max`.
export async function gripText(rdp: Rdp, v: any, max = MAX_RESULT, clip = false): Promise<string> {
  if (typeof v === 'string') return v;
  if (v?.type !== 'longString') throw new Error(`unexpected result ${JSON.stringify(v)?.slice(0, 80)}`);
  if (!(v.length <= max) && !clip) throw new Error(`result is too large (${v.length} chars, limit ${max})`);
  const n = Math.min(v.length, max);
  let out = '';
  for (let i = 0; i < n; i += CHUNK) out += (await rdp.request(v.actor, 'substring', { start: i, end: Math.min(n, i + CHUNK) })).substring;
  return out;
}

// One evaluateJSAsync: the ack carries a resultID, the answer comes as an `evaluationResult` event of the console.
// Returns the raw result (a primitive, or a grip such as {type:'undefined'}); a thrown error becomes an Error.
export async function evalRaw(rdp: Rdp, con: string, source: string, ms = EVAL_MS, extra: object = {}): Promise<any> {
  const early = new Map<string, RdpPacket>(); // a result may arrive in the same chunk as its ack
  let want: string | undefined;
  let done!: (p: RdpPacket) => void;
  const answer = new Promise<RdpPacket>((ok) => (done = ok));
  const off = rdp.on('evaluationResult', (p) => {
    if (p.from !== con) return;
    if (want === undefined) early.set(p.resultID, p); else if (p.resultID === want) done(p);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    want = (await rdp.request(con, 'evaluateJSAsync', { text: source, ...extra }, ms)).resultID;
    const p = early.get(want!) ?? (await Promise.race([answer, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`evaluation timed out after ${ms} ms`)), ms)))]));
    if (p.topLevelAwaitRejected) throw new Error('evaluation rejected without a message');
    if (p.hasException) throw new Error(String(p.exceptionMessage ?? 'script error'));
    return p.result;
  } finally {
    clearTimeout(timer);
    off();
  }
}

// The value of a JS expression, as `da eval` gives it: JSON-able values come back as is, undefined as undefined, a thrown
// error as an Error ("TypeError: x is not a function"). Promises are awaited: the console actor awaits an async IIFE
// when `mapped.await` is set, so nothing is left in the page. The IIFE catches itself, because a rejection reaches us
// as `topLevelAwaitRejected` with no message.
export async function evalIn(rdp: Rdp, con: string, expression: string, ms = EVAL_MS): Promise<unknown> {
  const run = `(async () => { try { const v = await (${expression}\n); return JSON.stringify({ v: v === undefined ? undefined : JSON.stringify(v) }); } catch (e) { return JSON.stringify({ e: String(e) }); } })()`;
  const r = await evalRaw(rdp, con, run, ms, { mapped: { await: true } });
  const o = JSON.parse(await gripText(rdp, r));
  if (o.e !== undefined) throw new Error(o.e);
  return o.v === undefined ? undefined : JSON.parse(o.v);
}

// A string result of a plain (synchronous) expression; undefined for anything else.
export async function evalString(rdp: Rdp, con: string, source: string, ms = EVAL_MS, max = MAX_RESULT): Promise<string | undefined> {
  const r = await evalRaw(rdp, con, source, ms);
  return typeof r === 'string' || r?.type === 'longString' ? gripText(rdp, r, max) : undefined;
}
