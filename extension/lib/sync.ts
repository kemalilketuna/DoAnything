import { errMsg } from '../../shared/error.ts';
import { conflictIds, checkUrl, DEFAULT_SPACE } from '../../shared/sync.ts';
import type { Space, Summary, SyncReply, SyncStatus } from '../../shared/sync.ts';
import type { Kv } from '../../shared/store.ts';
import { isValidId, widensCode, writeHeader } from '../../shared/userscript.ts';
import { readCapped } from './gmfetch.ts';
import { coalesce, makeSerial } from './serial.ts';

// Script sync with the user's own server (server/): the host's old sync, now in the extension, same API and rules.
export type Remote = { id: string; code: string; enabled: boolean; deleted: boolean; rev: number; updated_at: number };
export type Base = { rev: number; hash: string | null; gated?: string[] }; // hash null = deleted; gated = why a pull landed turned off
export type Local = { code: string; enabled: boolean };
export type Op = 'nothing' | 'push' | 'pull' | 'record' | 'conflict';
// The script store as sync sees it: every write goes through the background's writes queue.
export type SyncStore = {
  list(): Promise<{ id: string; code: string; enabled: boolean }[]>;
  write(id: string, code: string, startOff: boolean, files?: Record<string, string>): Promise<void>; // never refuses a missing lib/ file
  files(id: string): Promise<Record<string, string>>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  remove(id: string): Promise<void>;
};

type Config = { url: string; token: string; space?: string }; // no space: set up before spaces, so `default`
export const CONFIG_KEY = 'sync:config'; // a Config: the token is a secret, only this module and the import read it
export const STATE_KEY = 'sync:state'; // Record<id, Base>
export const STATUS_KEY = 'sync:status';
const MAX_LIST_BYTES = 50 * 1024 * 1024;
const MAX_ROWS = 5000;

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export const hashOf = async (s: { enabled: boolean; code: string } | null | undefined): Promise<string | null> =>
  s ? hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${!!s.enabled}\n${s.code}`))) : null;
// D1 returns enabled/deleted as 0/1: `!!` keeps a remote row's hash equal to its boolean local copy.
const remoteHash = (r: Remote | null | undefined) => (r && !r.deleted ? hashOf(r) : Promise.resolve(null));

// Decision for one id. local: null = no script; remote: null = no row; base: null = never synced.
export async function planOne(local: Local | null | undefined, remote: Remote | null | undefined, base: Base | null | undefined): Promise<Op> {
  // No remote row (not a tombstone) = the server does not know this id (reset DB, new URL): the base is stale.
  // Only a tombstone may delete a local script.
  if (!remote) base = null;
  const lh = await hashOf(local);
  const localChanged = lh !== (base?.hash ?? null);
  const remoteChanged = (remote?.rev ?? 0) !== (base?.rev ?? 0);
  if (!localChanged && !remoteChanged) return 'nothing';
  if (localChanged && !remoteChanged) return 'push';
  if (!localChanged) return 'pull';
  if (lh === (await remoteHash(remote))) return 'record';
  // Local deleted but remote edited: nothing local to lose, take the remote.
  return local ? 'conflict' : 'pull';
}

export async function plan(local: Map<string, Local>, remote: Map<string, Remote>, base: Record<string, Base>) {
  const ids = new Set([...local.keys(), ...remote.keys(), ...Object.keys(base)]);
  return Promise.all([...ids].sort().map(async (id) => ({ id, op: await planOne(local.get(id), remote.get(id), base[id]) })));
}

// `<id>-conflict`, then `-conflict-2`..., trimming id so the result stays within the 64-char id limit.
export function conflictId(id: string, taken: Set<string>): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '-conflict' : `-conflict-${n}`;
    const c = id.slice(0, 64 - suffix.length) + suffix;
    if (!taken.has(c)) return c;
  }
}

// The server's path for a space. `default` keeps the old routes, so it also works on a server from before spaces.
const spacePath = (space = DEFAULT_SPACE) => (space === DEFAULT_SPACE ? '' : `/spaces/${space}`);
const NO_SPACES = 'this sync server has no spaces (HTTP 404): redeploy it with `pnpm run sync:deploy`, or check the URL';

export function makeSync({ kv, store, ownSpace, fetchFn = (...a) => fetch(...a), timeoutMs = 30_000, now = Date.now }: { kv: Kv; store: SyncStore; ownSpace: () => Promise<string>; fetchFn?: typeof fetch; timeoutMs?: number; now?: () => number }) {
  const config = async () => (await kv.get(CONFIG_KEY)) as Config | undefined;
  const states = async () => ((await kv.get(STATE_KEY)) as Record<string, Base> | undefined) ?? {};
  const status = async () => ((await kv.get(STATUS_KEY)) as SyncStatus | undefined) ?? null;

  const request = (cfg: Config, p: string, init?: RequestInit, ms = timeoutMs) =>
    fetchFn(cfg.url.replace(/\/+$/, '') + p, { ...init, credentials: 'omit', signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' } });

  async function syncOnce(cfg: Config): Promise<Summary> {
    const out: Summary = { pushed: 0, pulled: 0, conflicts: 0, errors: [] };
    const call = (p: string, init?: RequestInit) => request(cfg, spacePath(cfg.space) + p, init);
    const base = await states();
    try {
      const res = await call('/scripts');
      if (res.status === 404 && spacePath(cfg.space)) throw new Error(NO_SPACES);
      if (!res.ok) throw new Error(`GET /scripts: HTTP ${res.status}`);
      const text = await readCapped(res, MAX_LIST_BYTES + 1);
      if (new TextEncoder().encode(text).length > MAX_LIST_BYTES) throw new Error(`GET /scripts: response over ${MAX_LIST_BYTES} bytes`);
      const rows = (JSON.parse(text) as { scripts: Remote[] } | null)?.scripts;
      if (!Array.isArray(rows)) throw new Error('GET /scripts: malformed response (scripts is not an array)');
      if (rows.length > MAX_ROWS) throw new Error(`GET /scripts: more than ${MAX_ROWS} rows`);
      const remote = new Map<string, Remote>(rows.map((r) => [r.id, r]));
      const local = new Map<string, Local>((await store.list()).map((s) => [s.id, { code: s.code, enabled: s.enabled }]));
      // Ids that a conflict copy must not reuse: anything local, remote (tombstones too) or already made this run.
      const taken = new Set([...local.keys(), ...remote.keys()]);

      const put = (id: string, body: object, baseRev: number) =>
        call(`/scripts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ ...body, baseRev }) });
      const record = async (id: string, r: Remote | null | undefined) => {
        if (r) base[id] = { rev: r.rev, hash: await remoteHash(r) };
        else delete base[id];
      };
      // A pull must not silently gain power: a new script, or an edit that widens scope, lands off and is listed (da sync status).
      const takeRemote = async (id: string, r: Remote | null | undefined, l?: Local) => {
        if (r && !r.deleted) {
          const pulled = writeHeader(r.code, { review: '' }); // the author cannot mark their own script safe
          const codeChanged = !!l && writeHeader(l.code, { review: '' }) !== pulled; // compared without @review, so a review-only difference is no change
          const code = l && !codeChanged ? l.code : pulled; // unchanged code keeps the user's own @review
          const prev = base[id]?.gated && l && !l.enabled ? base[id]!.gated! : []; // still waiting for the user: a later pull must not turn it on
          const editedOff = !prev.length && !!l && !l.enabled && code !== l.code; // an edit must not turn on what the user switched off
          const why = [...new Set([...prev, ...(l ? widensCode(l.code, code) : ['new script']), ...(editedOff ? ['edited while off'] : [])])];
          if (!why.length && l?.enabled && codeChanged) why.push('code changed'); // new code must not run unseen, even without wider scope
          const enabled = !!r.enabled && !why.length && (!l || l.enabled); // a pull never turns on what the user switched off
          await store.write(id, code, !enabled); // never on for a moment
          await store.setEnabled(id, enabled);
          base[id] = { rev: r.rev, hash: await hashOf({ code, enabled }), ...(!enabled && why.length && (r.enabled || prev.length || !l || editedOff) ? { gated: why } : {}) }; // base = what we wrote, so the next sync does not push it back
        } else {
          await store.remove(id);
          await record(id, r);
        }
      };

      const handle = async (id: string, l: Local | undefined, r: Remote | null | undefined, retried: boolean): Promise<void> => {
        let op = await planOne(l, r, base[id]);
        if (op === 'pull' || op === 'conflict') { // `local` was read before the PUTs awaited above: an edit made since must be seen, not overwritten
          const s = (await store.list()).find((x) => x.id === id);
          l = s && { code: s.code, enabled: s.enabled };
          op = await planOne(l, r, base[id]);
        }
        if ((op === 'pull' || op === 'conflict') && r && base[id] && r.rev < base[id]!.rev) throw new Error(`remote rev ${r.rev} is older than synced rev ${base[id]!.rev}, refused (rollback)`);
        if (!r) delete base[id]; // stale base; a successful push records a fresh one
        if (op === 'push') {
          const res = await put(id, l ? { code: l.code, enabled: l.enabled, deleted: false } : { code: '', enabled: true, deleted: true }, r ? (base[id]?.rev ?? 0) : 0);
          const body = (await res.json().catch(() => ({}))) as { script?: Remote | null };
          if (res.ok) {
            await record(id, body.script);
            out.pushed++;
          } else if (res.status === 409 && !retried && body.script !== undefined) {
            await handle(id, l, body.script, true); // someone else wrote first: re-plan once, now a conflict
          } else throw new Error(`PUT ${id}: HTTP ${res.status}`);
        } else if (op === 'pull') {
          await takeRemote(id, r, l);
          out.pulled++;
        } else if (op === 'record') await record(id, r);
        else if (op === 'conflict') {
          const c = conflictId(id, taken);
          taken.add(c);
          await store.write(c, l!.code, true, await store.files(id)); // save the local copy with its files, off from the start, before the remote overwrites it
          await takeRemote(id, r, l);
          out.conflicts++;
          await handle(c, { code: l!.code, enabled: false }, null, true); // pushes as a new script
        }
      };

      for (const { id } of await plan(local, remote, base)) {
        try {
          await handle(id, local.get(id), remote.get(id), false);
        } catch (e) {
          out.errors.push(`${id}: ${errMsg(e)}`);
        }
      }
    } catch (e) {
      out.errors.push(errMsg(e));
    } finally {
      await kv.set(STATE_KEY, base);
    }
    return out;
  }

  // One run at a time; a call during a run shares one more run after it.
  // Setup and leave wait for it: a run that ends after them would write the old space's base over theirs.
  const serial = makeSerial();
  const runner = coalesce(() => serial(async () => {
    const cfg = await config();
    if (!cfg?.url || !cfg?.token) throw new Error('sync is not configured: run `da sync setup <url>`');
    const summary = await syncOnce(cfg);
    await kv.set(STATUS_KEY, { time: now(), summary, ...(summary.errors.length ? { error: summary.errors.join('; ') } : {}) } satisfies SyncStatus);
  }));
  // The config goes first: cut off half way, no config is left beside another space's base.
  const forget = async () => {
    for (const k of [CONFIG_KEY, STATE_KEY, STATUS_KEY]) await kv.remove(k);
  };
  async function spaces(cfg: Config): Promise<Space[]> {
    const res = await request(cfg, '/spaces', undefined, 8000); // `da` waits 10 s
    if (res.status === 404 && !spacePath(cfg.space)) return []; // `default` needs no spaces
    if (res.status === 404) throw new Error(NO_SPACES);
    if (!res.ok) throw new Error(`GET /spaces: HTTP ${res.status}`);
    const list = (JSON.parse(await readCapped(res, MAX_LIST_BYTES)) as { spaces?: Space[] } | null)?.spaces;
    if (!Array.isArray(list)) throw new Error('GET /spaces: malformed response (spaces is not an array)');
    return list.map((s) => ({ name: String(s.name), scripts: Number(s.scripts) }));
  }

  // Pulled scripts still waiting for the user to turn them on.
  async function gated() {
    const off = new Set((await store.list()).filter((s) => !s.enabled).map((s) => s.id));
    return Object.entries(await states()).filter(([id, b]) => b.gated && off.has(id)).map(([id, b]) => ({ id, reasons: b.gated! }));
  }

  return {
    configured: async () => !!(await config()),
    // `da sync setup`: the token is stored, never returned. Without a space: the one in use at this URL, else this profile's own.
    // Another space or URL starts with no base: its rows were never synced here, so nothing missing on either side reads as
    // a delete. Answers the server's other spaces; a server that refuses changes nothing.
    configure: (url: string, token: string, space?: string): Promise<Space[]> =>
      serial(async () => {
        if (!token) throw new Error('empty token');
        const cur = await config();
        const same = cur && checkUrl(cur.url) === checkUrl(url);
        const next = { url: checkUrl(url), token, space: space ?? (same ? (cur.space ?? DEFAULT_SPACE) : await ownSpace()) };
        if (!isValidId(next.space)) throw new Error(`invalid space name: ${next.space} (a-z, 0-9 and -)`);
        const all = await spaces(next);
        if (!same || (cur.space ?? DEFAULT_SPACE) !== next.space) await forget();
        await kv.set(CONFIG_KEY, next satisfies Config);
        return all.filter((s) => s.name !== next.space);
      }),
    // `da sync leave`: this profile stops; its scripts stay and the server is not told.
    leave: () => serial(forget),
    // A sync now. Throws when not configured. The summary is the last run's (the one this call waited for).
    async run(): Promise<Summary> {
      await runner();
      return (await status())!.summary!;
    },
    async report(): Promise<SyncReply> {
      const ids = (await store.list()).map((s) => s.id);
      const cfg = await config();
      return { configured: !!cfg, ...(cfg ? { space: cfg.space ?? DEFAULT_SPACE } : {}), status: await status(), gated: await gated(), conflicts: conflictIds(ids) };
    },
  };
}
