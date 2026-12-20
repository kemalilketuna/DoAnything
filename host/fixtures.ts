import fs from 'node:fs';
import path from 'node:path';
import { scriptsDir, ensureDirs, type VersionStore } from './store.ts';

// The old disk store, as the one-time import finds it (tests only: nothing writes it any more).
export function putScript(id: string, code: string, enabled = true): void {
  ensureDirs();
  fs.writeFileSync(path.join(scriptsDir(), `${id}.user.js${enabled ? '' : '.disabled'}`), code);
}
export function putVersions(id: string, v: VersionStore): void {
  fs.mkdirSync(path.join(scriptsDir(), '.versions'), { recursive: true });
  fs.writeFileSync(path.join(scriptsDir(), '.versions', `${id}.json`), JSON.stringify(v));
}
