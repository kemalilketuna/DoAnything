import { isLocalRequire, isValidId, parseHeader } from './userscript.ts';
import type { ScriptFile, Versions } from './protocol.ts';

// The script store rules (host/store.ts) over a key-value map; chrome.storage.local implements `Kv`.
// `keys()` lists every key (storage.get(null)); the store only looks at `script:<id>`.
export interface Kv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

// The cap on a script, and on each lib/ file a script carries.
export const MAX_FILE = 2 * 1024 * 1024;
const PREFIX = 'script:';
const key = (id: string) => PREFIX + id;
const size = (s: string) => new TextEncoder().encode(s).length;

export type VersionStore = { active: number; list: { n: number; note?: string; by?: string; at: string; code: string }[] };
type Rec = { code: string; enabled: boolean; files?: Record<string, string>; versions?: VersionStore };

const meta = (v: VersionStore): Versions => ({ active: v.active, list: v.list.map(({ code: _, ...m }) => m) });
const checkId = (id: string) => {
  if (!isValidId(id)) throw new Error(`invalid script id: ${id}`);
};
function checkCode(code: string): void {
  if (size(code) > MAX_FILE) throw new Error(`script over ${MAX_FILE} bytes`);
  const h = parseHeader(code);
  if (!h.ok) throw new Error(`invalid script header: ${h.error}`);
}
// Every `@require lib/<path>` must be a file the script carries.
function checkFiles(code: string, files: Record<string, string> | undefined): void {
  const h = parseHeader(code);
  if (!h.ok) throw new Error(`invalid script header: ${h.error}`);
  for (const u of h.meta.requires) if (isLocalRequire(u) && files?.[u] === undefined) throw new Error(`@require ${u}: the script has no such file (send it with the script)`);
}
function checkFile(name: string, text: string): void {
  if (!isLocalRequire(name)) throw new Error(`not a lib/ path: ${name}`);
  if (size(text) > MAX_FILE) throw new Error(`${name} over ${MAX_FILE} bytes`);
}

// Where a script imported from disk goes when `id` is taken: `<id>-imported`, then `<id>-imported-2`...; null if none is a valid id.
export function importId(id: string, taken: ReadonlySet<string>): string | null {
  for (let n = 1; n <= 99; n++) {
    const c = `${id}-imported${n > 1 ? `-${n}` : ''}`;
    if (!isValidId(c)) return null;
    if (!taken.has(c)) return c;
  }
  return null;
}

export function makeStore(kv: Kv) {
  async function rec(id: string): Promise<Rec | null> {
    checkId(id);
    return ((await kv.get(key(id))) as Rec | undefined) ?? null;
  }
  async function must(id: string): Promise<Rec> {
    const r = await rec(id);
    if (!r) throw new Error(`no such script: ${id}`);
    return r;
  }
  const put = (id: string, r: Rec) => kv.set(key(id), r);
  const out = (id: string, r: Rec): ScriptFile => ({ id, code: r.code, enabled: r.enabled, ...(r.versions ? { versions: meta(r.versions) } : {}) });

  // Keeps the current enabled state; new scripts start enabled unless `startOff`.
  // `files` replaces the script's lib/ files; without it the stored ones stay.
  // `lenient`: a missing `@require lib/` file is allowed (sync stores what it pulled; the script then shows its own error).
  async function write(id: string, code: string, startOff = false, files?: Record<string, string>, lenient = false): Promise<void> {
    const cur = await rec(id);
    checkCode(code);
    for (const [n, t] of Object.entries(files ?? {})) checkFile(n, t);
    const f = files ?? cur?.files;
    if (!lenient) checkFiles(code, f);
    // A versioned script's edits go to its active version, so switching away and back keeps them.
    const v = cur?.versions;
    const versions = v && { ...v, list: v.list.map((x) => (x.n === v.active ? { ...x, code } : x)) };
    await put(id, { code, enabled: cur ? cur.enabled : !startOff, ...(f ? { files: f } : {}), ...(versions ? { versions } : {}) });
  }

  return {
    write,
    // A whole record at once (the disk import): one storage write, so a script is there complete or not at all.
    // A missing `@require lib/` file is allowed here: the script then shows its own error instead of being lost.
    async putRecord(id: string, r: { code: string; enabled: boolean; files?: Record<string, string>; versions?: VersionStore }): Promise<void> {
      checkId(id);
      checkCode(r.code);
      for (const [n, t] of Object.entries(r.files ?? {})) checkFile(n, t);
      for (const x of r.versions?.list ?? []) checkCode(x.code);
      if (r.versions && !r.versions.list.some((x) => x.n === r.versions!.active)) throw new Error('the active version is not in the list');
      await put(id, { code: r.code, enabled: !!r.enabled, ...(r.files ? { files: r.files } : {}), ...(r.versions ? { versions: r.versions } : {}) });
    },
    async writeFile(id: string, name: string, text: string): Promise<void> {
      const r = await must(id);
      checkFile(name, text);
      await put(id, { ...r, files: { ...r.files, [name]: text } });
    },
    async read(id: string): Promise<ScriptFile> {
      return out(id, await must(id));
    },
    async readFile(id: string, name: string): Promise<string> {
      const t = (await must(id)).files?.[name];
      if (t === undefined) throw new Error(`${id} has no file ${name}`);
      return t;
    },
    // The script's own lib/ files, by name (empty when it has none).
    async files(id: string): Promise<Record<string, string>> {
      return { ...(await rec(id))?.files };
    },
    async list(): Promise<ScriptFile[]> {
      const ids = (await kv.keys()).filter((k) => k.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length)).filter(isValidId);
      const all = await Promise.all(ids.map(async (id) => [id, await rec(id)] as const));
      return all.flatMap(([id, r]) => (r ? [out(id, r)] : [])).sort((a, b) => a.id.localeCompare(b.id));
    },
    async setEnabled(id: string, enabled: boolean): Promise<void> {
      await put(id, { ...(await must(id)), enabled });
    },
    async remove(id: string): Promise<void> {
      checkId(id);
      await kv.remove(key(id)); // versions and files live in the record
    },
    async versions(id: string): Promise<Versions | null> {
      const v = (await rec(id))?.versions;
      return v ? meta(v) : null;
    },
    // The current code becomes version 1 the first time; `code` becomes the next version and runs. `by`: who made it.
    async newVersion(id: string, code: string, note?: string, by?: string): Promise<number> {
      const r = await must(id);
      checkCode(code);
      checkFiles(code, r.files);
      const at = new Date().toISOString();
      const v = r.versions ?? { active: 1, list: [{ n: 1, at, code: r.code }] };
      const n = Math.max(...v.list.map((x) => x.n)) + 1;
      v.list.push({ n, ...(note ? { note } : {}), ...(by ? { by } : {}), at, code });
      await put(id, { ...r, code, versions: { ...v, active: n } });
      return n;
    },
    async useVersion(id: string, n: number): Promise<void> {
      const r = await rec(id);
      const target = r?.versions?.list.find((x) => x.n === n);
      if (!r || !target) throw new Error(`${id} has no version ${n}`);
      checkFiles(target.code, r.files);
      await put(id, { ...r, code: target.code, versions: { ...r.versions!, active: n } });
    },
  };
}
