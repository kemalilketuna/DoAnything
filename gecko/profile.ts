import fs from 'node:fs';
import path from 'node:path';

type Section = Record<string, string>;

function parseIni(text: string): [string, Section][] {
  const out: [string, Section][] = [];
  let cur: Section | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^\[(.+)\]$/.exec(line);
    if (h) out.push([h[1], (cur = {})]);
    else if (cur && line && !line.startsWith(';')) {
      const i = line.indexOf('=');
      if (i > 0) cur[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  return out;
}

// The profile dir the browser opens by default, or undefined if profiles.ini is missing or has none.
export function defaultProfile(root: string): string | undefined {
  let text: string;
  try { text = fs.readFileSync(path.join(root, 'profiles.ini'), 'utf8'); } catch { return undefined; }
  const secs = parseIni(text);
  const inst = secs.find(([n, s]) => n.startsWith('Install') && s.Default);
  if (inst) return path.resolve(root, inst[1].Default); // install paths are relative to root
  const p = secs.find(([n, s]) => n.startsWith('Profile') && s.Default === '1' && s.Path);
  if (!p) return undefined;
  return p[1].IsRelative === '0' ? p[1].Path : path.resolve(root, p[1].Path);
}

export type Prefs = Record<string, boolean | string | number>;

export const userPrefs = ({ allowUnsigned }: { allowUnsigned: boolean }): Prefs => ({
  // --start-debugger-server refuses to start without the first two; the third skips a prompt on every connection.
  'devtools.debugger.remote-enabled': true,
  'devtools.chrome.enabled': true,
  'devtools.debugger.prompt-connection': false,
  ...(allowUnsigned ? { 'xpinstall.signatures.required': false } : {}),
});

// True when our block already opts into unsigned add-ons (the installer's --allow-unsigned).
export function hasUnsignedOptIn(profileDir: string): boolean {
  const f = path.join(profileDir, 'user.js');
  const m = fs.existsSync(f) && fs.readFileSync(f, 'utf8').match(BLOCK);
  return !!m && /user_pref\("xpinstall\.signatures\.required", false\)/.test(m[0]);
}

const START = '// doanything:start';
const END = '// doanything:end';
const BLOCK = new RegExp(`\\n?${START}[\\s\\S]*?${END}\\n?`);

// Text without our block, kept byte for byte otherwise.
const strip = (t: string) => t.replace(BLOCK, (m) => (m.startsWith('\n') && m.endsWith('\n') ? '\n' : ''));

export function writeUserJs(profileDir: string, prefs: Prefs): void {
  const f = path.join(profileDir, 'user.js');
  const old = fs.existsSync(f) ? strip(fs.readFileSync(f, 'utf8')) : '';
  const lines = Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`);
  const sep = old && !old.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(f, `${old}${sep}${START}\n${lines.join('\n')}\n${END}\n`);
}

// Deletes the file only when nothing but our block was in it.
export function removeUserJs(profileDir: string): void {
  const f = path.join(profileDir, 'user.js');
  if (!fs.existsSync(f)) return;
  const text = fs.readFileSync(f, 'utf8');
  const rest = strip(text);
  if (rest.trim() === '') fs.rmSync(f);
  else if (rest !== text) fs.writeFileSync(f, rest);
}
