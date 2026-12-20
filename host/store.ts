import fs from 'node:fs';
import path from 'node:path';
import { assertPrivateHome, homeDir } from '../shared/home.ts';
import { isLocalRequire, isValidId } from '../shared/userscript.ts';
import type { ScriptFile, Versions } from '../shared/protocol.ts';

const EXT = '.user.js';
const OFF = '.disabled';

export const scriptsDir = () => path.join(homeDir(), 'scripts');
export const libDir = () => path.join(homeDir(), 'lib');
// The cap on a downloaded @require/@resource file and on a lib/ file.
export const MAX_FILE = 2 * 1024 * 1024;

// The real path of an existing `lib/...` file; refused when it, or a folder on the way, links out of the lib folder.
export function libFile(name: string): string {
  if (!isLocalRequire(name)) throw new Error(`not a lib/ path: ${name}`);
  const dir = fs.realpathSync(libDir());
  const f = fs.realpathSync(path.join(libDir(), name.slice('lib/'.length)));
  if (!f.startsWith(dir + path.sep)) throw new Error('it is outside the lib folder');
  if (!fs.statSync(f).isFile()) throw new Error('not a file'); // a FIFO would block the host on read
  return f;
}

export function chmodIfPosix(p: string, mode: number, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') fs.chmodSync(p, mode);
}
export function ensureDirs(): void {
  fs.mkdirSync(scriptsDir(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(libDir(), { recursive: true, mode: 0o700 });
  chmodIfPosix(homeDir(), 0o700);
  chmodIfPosix(scriptsDir(), 0o700);
  assertPrivateHome();
}

// ---- what the one-time import reads from the old disk store (nothing here writes it any more) ----
// .versions/<id>.json kept every version's code, `active` named the one in the script file.
export type VersionStore = { active: number; list: { n: number; note?: string; by?: string; at: string; code: string }[] };
const versionsFile = (id: string) => path.join(scriptsDir(), '.versions', id + '.json');
export function readVersionStore(id: string): VersionStore | null {
  try {
    return JSON.parse(fs.readFileSync(versionsFile(id), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`unreadable versions of ${id}: ${(e as Error).message}`); // a broken file is reported, not skipped
  }
}
const meta = (v: VersionStore): Versions => ({ active: v.active, list: v.list.map(({ code: _, ...m }) => m) });

export function list(): ScriptFile[] {
  ensureDirs();
  const out: ScriptFile[] = [];
  for (const name of fs.readdirSync(scriptsDir())) {
    const enabled = name.endsWith(EXT);
    const base = enabled ? name.slice(0, -EXT.length) : name.endsWith(EXT + OFF) ? name.slice(0, -(EXT + OFF).length) : null;
    if (base === null || !isValidId(base)) continue;
    try {
      const code = fs.readFileSync(path.join(scriptsDir(), name), 'utf8');
      let v: VersionStore | null = null;
      try {
        v = readVersionStore(base);
      } catch {} // a broken versions file hides the picker; write() still refuses to touch it
      out.push({ id: base, code, enabled, ...(v ? { versions: meta(v) } : {}) });
    } catch {} // removed between readdir and read
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
