import fs from 'node:fs';
import { isLocalRequire, parseHeader } from '../shared/userscript.ts';
import type { ImportReply } from '../shared/protocol.ts';
import { errMsg } from '../shared/error.ts';
import { homeDir } from '../shared/home.ts';
import path from 'node:path';
import type { SyncImport } from '../shared/protocol.ts';
import { MAX_NATIVE_MESSAGE } from './assets.ts';
import { libFile, list, MAX_FILE, readVersionStore } from './store.ts';

// The one-time import into the extension's own store: read-only, nothing on disk is changed or removed.
export const importIds = (): string[] => list().map((s) => s.id);

// The folder goes to one profile, ever: the first to connect, named in this file. One that imported before the file
// existed takes it too, so a later profile starts empty.
export function claimImport(id: string): boolean {
  const f = path.join(homeDir(), 'imported-by');
  try {
    fs.writeFileSync(f, id, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return fs.readFileSync(f, 'utf8') === id;
  }
}

// One script with its versions (every version's code) and the lib/ files it requires, as one reply under the native cap.
export function importScript(id: string): ImportReply {
  const s = list().find((x) => x.id === id);
  if (!s) return { id, skipped: 'no such script' };
  const warnings: string[] = [];
  const files: Record<string, string> = {};
  const h = parseHeader(s.code);
  for (const name of h.ok ? h.meta.requires.filter(isLocalRequire) : []) {
    try {
      const f = libFile(name); // refuses a link out of the lib folder
      if (fs.statSync(f).size > MAX_FILE) throw new Error(`over ${MAX_FILE} bytes`);
      files[name] = fs.readFileSync(f, 'utf8');
    } catch (e) {
      warnings.push(`${name} left out: ${errMsg(e)}`);
    }
  }
  let versions;
  try {
    versions = readVersionStore(id) ?? undefined;
  } catch (e) {
    warnings.push(`versions left out: ${errMsg(e)}`);
  }
  const out = { id, code: s.code, enabled: s.enabled, files, ...(versions ? { versions } : {}), ...(warnings.length ? { warnings } : {}) };
  const n = Buffer.byteLength(JSON.stringify(out));
  if (n > MAX_NATIVE_MESSAGE) return { id, skipped: `script, versions and files are ${Math.round(n / 1000)} KB; the limit is ${MAX_NATIVE_MESSAGE / 1000} KB` };
  return out;
}

// The old host sync's config and per-script revisions; read-only, the files stay. null: sync was never set up here.
export function importSyncConfig(): SyncImport | null {
  const read = (f: string): any => {
    try {
      return JSON.parse(fs.readFileSync(path.join(homeDir(), f), 'utf8'));
    } catch (e: any) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  };
  const c = read('sync.json');
  if (typeof c?.url !== 'string' || typeof c?.token !== 'string') return null;
  const state = read('sync-state.json');
  return { url: c.url, token: c.token, state: state && typeof state === 'object' ? state : {} };
}
