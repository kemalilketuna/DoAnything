import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { errMsg } from '../shared/error.ts';
import { assertPrivateHome, homeDir } from '../shared/home.ts';
import { widensCode, writeHeader } from '../shared/userscript.ts';
import { list, write, setEnabled, remove } from './store.ts';

export type Remote = { id: string; code: string; enabled: boolean; deleted: boolean; rev: number; updated_at: number };
export type Base = { rev: number; hash: string | null; gated?: string[] }; // hash null = deleted; gated = why a pull landed turned off
export type Local = { code: string; enabled: boolean };
export type Action = { id: string; op: 'nothing' | 'push' | 'pull' | 'record' | 'conflict' };
export type Summary = { pushed: number; pulled: number; conflicts: number; errors: string[] };

const syncJson = () => path.join(homeDir(), 'sync.json');
const stateJson = () => path.join(homeDir(), 'sync-state.json');

export const hashOf = (s: { enabled: boolean; code: string } | null | undefined): string | null =>
  s ? crypto.createHash('sha256').update(`${!!s.enabled}\n${s.code}`).digest('hex') : null;
// D1 returns enabled/deleted as 0/1: `!!` keeps a remote row's hash equal to its boolean local copy.
const remoteHash = (r: Remote | null | undefined) => (r && !r.deleted ? hashOf(r) : null);

// Decision for one id. local: null = no file; remote: null = no row; base: null = never synced.
export function planOne(local: Local | null | undefined, remote: Remote | null | undefined, base: Base | null | undefined): Action['op'] {
  // No remote row (not a tombstone) = the server does not know this id (reset DB, new URL): the base is stale.
  // Only a tombstone may delete a local script.
  if (!remote) base = null;
  const lh = hashOf(local);
  const localChanged = lh !== (base?.hash ?? null);
  const remoteChanged = (remote?.rev ?? 0) !== (base?.rev ?? 0);
  if (!localChanged && !remoteChanged) return 'nothing';
  if (localChanged && !remoteChanged) return 'push';
  if (!localChanged) return 'pull';
  if (lh === remoteHash(remote)) return 'record';
  // Local deleted but remote edited: nothing local to lose, take the remote.
  return local ? 'conflict' : 'pull';
}

export function plan(local: Map<string, Local>, remote: Map<string, Remote>, base: Record<string, Base>): Action[] {
  const ids = new Set([...local.keys(), ...remote.keys(), ...Object.keys(base)]);
  return [...ids].sort().map((id) => ({ id, op: planOne(local.get(id), remote.get(id), base[id]) }));
}

// `<id>-conflict`, then `-conflict-2`..., trimming id so the result stays within the 64-char id limit.
export function conflictId(id: string, taken: Set<string>): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '-conflict' : `-conflict-${n}`;
    const c = id.slice(0, 64 - suffix.length) + suffix;
    if (!taken.has(c)) return c;
  }
}

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};
function writePrivate(p: string, data: unknown): void {
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  assertPrivateHome();
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}
export const writeConfig = (cfg: { url: string; token: string }) => writePrivate(syncJson(), cfg);

const MAX_LIST_BYTES = 50 * 1024 * 1024;
const MAX_ROWS = 5000;
// res.json() with a byte cap: a hostile or broken server cannot make the host buffer without limit.
async function readCapped(res: Response, max: number): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of res.body ?? []) {
    n += c.length;
    if (n > max) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`GET /scripts: response over ${max} bytes`);
    }
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function syncOnce(fetchFn: typeof fetch = globalThis.fetch): Promise<Summary> {
  const out: Summary = { pushed: 0, pulled: 0, conflicts: 0, errors: [] };
  const cfg = readJson(syncJson());
  if (!cfg?.url || !cfg?.token) throw new Error(`sync not configured: ${syncJson()} needs { url, token }`);
  const call = (p: string, init?: RequestInit) =>
    fetchFn(cfg.url.replace(/\/+$/, '') + p, { ...init, signal: AbortSignal.timeout(Number(process.env.DOANYTHING_SYNC_TIMEOUT_MS) || 30_000), headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' } });

  const base: Record<string, Base> = readJson(stateJson()) ?? {};
  try {
    const res = await call('/scripts');
    if (!res.ok) throw new Error(`GET /scripts: HTTP ${res.status}`);
    const rows = ((await readCapped(res, MAX_LIST_BYTES)) as { scripts: Remote[] } | null)?.scripts;
    if (!Array.isArray(rows)) throw new Error('GET /scripts: malformed response (scripts is not an array)');
    if (rows.length > MAX_ROWS) throw new Error(`GET /scripts: more than ${MAX_ROWS} rows`);
    const remote = new Map<string, Remote>(rows.map((r) => [r.id, r]));
    const local = new Map<string, Local>(list().map((s) => [s.id, { code: s.code, enabled: s.enabled }]));
    // Ids that a conflict copy must not reuse: anything local, remote (tombstones too) or already made this run.
    const taken = new Set([...local.keys(), ...remote.keys()]);

    const put = (id: string, body: object, baseRev: number) =>
      call(`/scripts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ ...body, baseRev }) });
    const record = (id: string, r: Remote | null | undefined) => {
      if (r) base[id] = { rev: r.rev, hash: remoteHash(r) };
      else delete base[id];
    };
    // A pull must not silently gain power: a new script, or an edit that widens scope, lands off and is listed (da sync status).
    const takeRemote = (id: string, r: Remote | null | undefined, l?: Local) => {
      if (r && !r.deleted) {
        const code = writeHeader(r.code, { review: '' }); // the author cannot mark their own script safe
        const prev = base[id]?.gated && l && !l.enabled ? base[id]!.gated! : []; // still waiting for the user: a later pull must not turn it on
        const editedOff = !prev.length && !!l && !l.enabled && code !== l.code; // an edit must not turn on what the user switched off
        const why = [...new Set([...prev, ...(l ? widensCode(l.code, code) : ['new script']), ...(editedOff ? ['edited while off'] : [])])];
        const enabled = !!r.enabled && !why.length;
        write(id, code, !enabled); // never on for a moment
        setEnabled(id, enabled);
        base[id] = { rev: r.rev, hash: hashOf({ code, enabled }), ...(!enabled && (r.enabled || prev.length || !l || editedOff) ? { gated: why } : {}) }; // base = what we wrote, so the next sync does not push it back
      } else {
        remove(id);
        record(id, r);
      }
    };

    const handle = async (id: string, l: Local | undefined, r: Remote | null | undefined, retried: boolean): Promise<void> => {
      let op = planOne(l, r, base[id]);
      if (op === 'pull' || op === 'conflict') { // `local` was read before the PUTs awaited above: an edit made since must be seen, not overwritten
        const s = list().find((x) => x.id === id);
        l = s && { code: s.code, enabled: s.enabled };
        op = planOne(l, r, base[id]);
      }
      if ((op === 'pull' || op === 'conflict') && r && base[id] && r.rev < base[id]!.rev) throw new Error(`remote rev ${r.rev} is older than synced rev ${base[id]!.rev}, refused (rollback)`);
      if (!r) delete base[id]; // stale base; a successful push records a fresh one
      if (op === 'push') {
        const res = await put(id, l ? { code: l.code, enabled: l.enabled, deleted: false } : { code: '', enabled: true, deleted: true }, r ? (base[id]?.rev ?? 0) : 0);
        const body = (await res.json().catch(() => ({}))) as { script?: Remote | null };
        if (res.ok) {
          record(id, body.script);
          out.pushed++;
        } else if (res.status === 409 && !retried && body.script !== undefined) {
          await handle(id, l, body.script, true); // someone else wrote first: re-plan once, now a conflict
        } else throw new Error(`PUT ${id}: HTTP ${res.status}`);
      } else if (op === 'pull') {
        takeRemote(id, r, l);
        out.pulled++;
      } else if (op === 'record') record(id, r);
      else if (op === 'conflict') {
        const c = conflictId(id, taken);
        taken.add(c);
        write(c, l!.code, true); // save the local copy, off from the start, before the remote overwrites it
        takeRemote(id, r, l);
        out.conflicts++;
        await handle(c, { code: l!.code, enabled: false }, null, true); // pushes as a new script
      }
    };

    for (const { id } of plan(local, remote, base)) {
      try {
        await handle(id, local.get(id), remote.get(id), false);
      } catch (e) {
        out.errors.push(`${id}: ${errMsg(e)}`);
      }
    }
  } catch (e) {
    out.errors.push(errMsg(e));
  } finally {
    writePrivate(stateJson(), base);
  }
  return out;
}

// ---- lock + persisted last result: shared by `da sync` and the host (timer, watcher) ----
const lockPath = () => path.join(homeDir(), 'sync.lock');
const statusJson = () => path.join(homeDir(), 'sync-status.json');
const LOCK_STALE_MS = 10 * 60_000;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === 'EPERM';
  }
};
function acquire(): boolean {
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath(), String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const pid = Number(fs.readFileSync(lockPath(), 'utf8'));
        stale = !alive(pid) || Date.now() - fs.statSync(lockPath()).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true; // vanished or unreadable
      }
      if (!stale) return false;
      fs.rmSync(lockPath(), { force: true }); // shortcut: two processes can race on stealing, narrow window, upgrade to a real flock if it bites
    }
  }
  return false;
}

export type Status = { time: number; summary?: Summary; error?: string };
export const readStatus = (): Status | null => readJson(statusJson());
export const syncConfigured = () => fs.existsSync(syncJson());

// One sync under the lock. null = another sync is running. Throws only when not configured.
export async function lockedSync(fetchFn?: typeof fetch): Promise<Summary | null> {
  if (!syncConfigured()) await syncOnce(fetchFn); // throws the "not configured" error
  if (!acquire()) return null;
  try {
    const summary = await syncOnce(fetchFn);
    writePrivate(statusJson(), { time: Date.now(), summary, ...(summary.errors.length ? { error: summary.errors.join('; ') } : {}) } satisfies Status);
    return summary;
  } catch (e) {
    writePrivate(statusJson(), { time: Date.now(), error: errMsg(e) } satisfies Status);
    throw e;
  } finally {
    try { // only our own lock: past LOCK_STALE_MS another process may have taken it over
      if (fs.readFileSync(lockPath(), 'utf8') === String(process.pid)) fs.rmSync(lockPath(), { force: true });
    } catch {} // already gone
  }
}

export function checkUrl(u: string): string {
  let x: URL;
  try {
    x = new URL(u);
  } catch {
    throw new Error(`invalid URL: ${u}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  if (x.protocol !== 'https:' && !(x.protocol === 'http:' && local)) throw new Error('URL must be https (http only for localhost)');
  return x.origin + x.pathname.replace(/\/+$/, '');
}

// Pulled scripts still waiting for the user to turn them on.
export function gatedList(): { id: string; reasons: string[] }[] {
  const base: Record<string, Base> = readJson(stateJson()) ?? {};
  const off = new Set(list().filter((s) => !s.enabled).map((s) => s.id));
  return Object.entries(base).filter(([id, b]) => b.gated && off.has(id)).map(([id, b]) => ({ id, reasons: b.gated! }));
}
export const conflictIds = (ids: string[]) => ids.filter((i) => /-conflict(-\d+)?$/.test(i));
