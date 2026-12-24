import fs from 'node:fs';
import path from 'node:path';
import { compile } from './compile.ts';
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

// A release install's folder in miniature, with a freshly compiled binary; returns the binary's path.
export function compiledApp(dir: string): string {
  const repo = path.join(import.meta.dirname, '..');
  for (const f of ['skills/doanything/SKILL.md', 'extension/package.json']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(repo, f), path.join(dir, f));
  }
  const bin = path.join(dir, 'dist', process.platform === 'win32' ? 'da.exe' : 'da');
  compile(bin);
  return bin;
}
