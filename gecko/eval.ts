import crypto from 'node:crypto';
import { errMsg } from '../shared/error.ts';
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

// One string grip's text; the server sends strings over ~10000 chars as a longString actor read in pieces.
async function text(rdp: Rdp, v: any): Promise<string> {
  if (typeof v === 'string') return v;
  if (v?.type !== 'longString') throw new Error(`unexpected result ${JSON.stringify(v)?.slice(0, 80)}`);
  if (!(v.length <= MAX_RESULT)) throw new Error(`result is too large (${v.length} chars, limit ${MAX_RESULT})`);
  let out = '';
  for (let i = 0; i < v.length; i += CHUNK) out += (await rdp.request(v.actor, 'substring', { start: i, end: Math.min(v.length, i + CHUNK) })).substring;
  return out;
}

// One evaluateJSAsync: the ack carries a resultID, the answer comes as an `evaluationResult` event of the console.
// Returns the raw result (a primitive, or a grip such as {type:'undefined'}); a thrown error becomes an Error.
export async function evalRaw(rdp: Rdp, con: string, source: string, ms = EVAL_MS): Promise<any> {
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
    want = (await rdp.request(con, 'evaluateJSAsync', { text: source }, ms)).resultID;
    const p = early.get(want!) ?? (await Promise.race([answer, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`evaluation timed out after ${ms} ms`)), ms)))]));
    if (p.hasException) throw new Error(String(p.exceptionMessage ?? 'script error'));
    return p.result;
  } finally {
    clearTimeout(timer);
    off();
  }
}

// The value of a JS expression, as `da eval` gives it: JSON-able values come back as is, undefined as undefined, a thrown
// error as an Error ("TypeError: x is not a function"). Promises are awaited. The page runs the expression as a job and
// parks the outcome in a slot (devtools evaluation has no top-level await); we poll the slot, then delete it.
export async function evalIn(rdp: Rdp, con: string, expression: string, ms = EVAL_MS): Promise<unknown> {
  const end = Date.now() + ms;
  const slot = `globalThis[Symbol.for(${JSON.stringify(`doanything.eval.${crypto.randomUUID()}`)})]`;
  const run = `(() => { const o = ${slot} = {}; Promise.resolve().then(() => (${expression}\n)).then((v) => { o.v = v === undefined ? undefined : JSON.stringify(v); o.d = 1; }).catch((e) => { o.e = String(e); o.d = 1; }); })()`;
  const read = `(() => { const o = ${slot}; if (!o || !o.d) return 0; delete ${slot}; return JSON.stringify(o); })()`;
  await evalRaw(rdp, con, run, ms);
  try {
    for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
      const r = await evalRaw(rdp, con, read, Math.max(1000, end - Date.now()));
      if (r !== 0) {
        const o = JSON.parse(await text(rdp, r));
        if (o.e !== undefined) throw new Error(o.e);
        return o.v === undefined ? undefined : JSON.parse(o.v);
      }
      if (Date.now() + wait > end) throw new Error(`evaluation timed out after ${ms} ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  } catch (e) {
    await evalRaw(rdp, con, `delete ${slot}`, 2000).catch(() => {});
    throw e instanceof Error ? e : new Error(errMsg(e));
  }
}

// A string result of a plain (synchronous) expression; undefined for anything else.
export async function evalString(rdp: Rdp, con: string, source: string, ms = EVAL_MS): Promise<string | undefined> {
  const r = await evalRaw(rdp, con, source, ms);
  return typeof r === 'string' || r?.type === 'longString' ? text(rdp, r) : undefined;
}
