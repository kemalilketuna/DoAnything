import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertPrivateHome, dataDirIn, homeDir } from '../shared/home.ts';
import { APPS, type App } from '../gecko/apps.ts';
import { isLocalRequire, isValidId, parseHeader } from '../shared/userscript.ts';
import { REQUEST_TIMEOUT_MS } from '../shared/protocol.ts';
import type { ScriptFile, Versions } from '../shared/protocol.ts';
import { POWERSHELL_EXE } from '../shared/winexe.ts';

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

// Only files that exist (the manager edits what a script loads, it never creates paths); replaced by rename, so a
// link swapped in between the check and the write is replaced, never written through.
export function writeLib(name: string, code: string): void {
  const f = libFile(name);
  if (Buffer.byteLength(code) > MAX_FILE) throw new Error(`over ${MAX_FILE} bytes`);
  const tmp = `${f}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, code, { mode: 0o600 });
    fs.renameSync(tmp, f);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
export const BROWSERS = ['chrome', 'edge', 'brave', 'zen', 'firefox'] as const;
export type Browser = (typeof BROWSERS)[number];
export function chmodIfPosix(p: string, mode: number, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') fs.chmodSync(p, mode);
}
export type LauncherName = 'host' | 'host-edge' | 'host-brave' | 'host-gecko';
// What `./install.sh` writes and `da doctor` checks: the native host launchers and Firefox's manifest folder.
export const launcherPath = (home: string, name: LauncherName, platform: NodeJS.Platform = process.platform) => {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(dataDirIn(home, platform), 'bin', platform === 'win32' ? `${name}.cmd` : name);
};
export const geckoManifestDir = (home: string, platform: NodeJS.Platform = process.platform) => {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return platform === 'darwin'
    ? p.join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts')
    : p.join(home, '.mozilla', 'native-messaging-hosts');
};
// --home installs (useHomeLocal) ignore the real LOCALAPPDATA, so a test home never points at the user's own.
const winLocalAppData = (home: string, env: NodeJS.ProcessEnv | undefined, useHomeLocal: boolean) =>
  useHomeLocal ? path.win32.join(home, 'AppData', 'Local') : (env?.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'));
export function chromiumBrowserDirs(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env?: NodeJS.ProcessEnv,
  useHomeLocal = false,
): { chrome: string[]; edge: string[]; brave: string[] } {
  if (platform === 'win32') {
    const p = path.win32;
    const base = winLocalAppData(home, env, useHomeLocal);
    return {
      chrome: [
        p.join(base, 'Google', 'Chrome', 'User Data'),
        p.join(base, 'Google', 'ChromeForTesting', 'User Data'),
        p.join(base, 'Chromium', 'User Data'),
      ],
      edge: [p.join(base, 'Microsoft', 'Edge', 'User Data')],
      brave: [p.join(base, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    };
  }
  const p = path.posix;
  const mac = p.join(home, 'Library', 'Application Support');
  return {
    chrome: [
      p.join(mac, 'Google', 'Chrome'),
      p.join(mac, 'Google', 'ChromeForTesting'),
      p.join(mac, 'Chromium'),
      p.join(home, '.config', 'google-chrome'),
      p.join(home, '.config', 'chromium'),
    ],
    edge: [
      p.join(mac, 'Microsoft Edge'),
      p.join(home, '.config', 'microsoft-edge'),
    ],
    brave: [
      p.join(mac, 'BraveSoftware', 'Brave-Browser'),
      p.join(home, '.config', 'BraveSoftware', 'Brave-Browser'),
    ],
  };
}
// Brave on macOS reads Chrome's user manifest folder, not its own: brave-core's app/brave_main_delegate.cc points
// chrome::DIR_USER_NATIVE_MESSAGING at ~/Library/Application Support/Google/Chrome/NativeMessagingHosts. So there
// Brave shares Chrome's manifest and `host` launcher, which then tells the two apart by its parent process
// (DOANYTHING_BROWSER=chrome-or-brave). Linux Brave reads its own folder; Windows Brave a registry key (winreg.ts).
export const braveSharedChromeDir = (home: string, platform: NodeJS.Platform = process.platform) =>
  platform === 'darwin' ? path.posix.join(home, 'Library', 'Application Support', 'Google', 'Chrome') : undefined;
export function chromiumBrowserBins(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env?: NodeJS.ProcessEnv,
  useHomeLocal = false,
): { chrome: string[]; edge: string[]; brave: string[] } {
  if (platform !== 'win32') return { chrome: [], edge: [], brave: [] };
  const p = path.win32;
  const local = winLocalAppData(home, env, useHomeLocal);
  const pf = useHomeLocal ? env?.ProgramFiles : (env?.ProgramFiles ?? 'C:\\Program Files');
  const pf86 = useHomeLocal ? env?.['ProgramFiles(x86)'] : (env?.['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)');
  const under = (roots: (string | undefined)[], rel: string) =>
    [...new Set(roots.filter((r): r is string => !!r))].map((r) => p.join(r, rel));
  return {
    chrome: under([pf, pf86, local], 'Google\\Chrome\\Application\\chrome.exe'),
    edge: under([pf86, pf, local], 'Microsoft\\Edge\\Application\\msedge.exe'),
    brave: under([pf, pf86, local], 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
  };
}
// A secret in the private data dir: the host proves it holds it (proof) before da sends a request, so a socket or pipe
// served by anyone else is refused. Linked into place, so a reader never sees a half-written key.
const hostKeyPath = () => path.join(homeDir(), 'host.key');
const KEY_BYTES = 32;
export function hostKey(create = false): Buffer | undefined {
  const read = () => {
    try {
      const k = Buffer.from(fs.readFileSync(hostKeyPath(), 'utf8').trim(), 'hex');
      return k.length === KEY_BYTES ? k : undefined;
    } catch {
      return undefined;
    }
  };
  const k = read();
  if (k || !create) return k;
  const tmp = `${hostKeyPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, crypto.randomBytes(KEY_BYTES).toString('hex'), { mode: 0o600 });
  try {
    fs.linkSync(tmp, hostKeyPath());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const made = read();
  if (!made) throw new Error(`${hostKeyPath()} is not a valid key; delete it and restart the host`);
  return made;
}
export const proof = (key: Buffer, nonce: string) => crypto.createHmac('sha256', key).update(nonce).digest('hex');
// Test-only override of how long a request may wait for the extension.
export const requestTimeoutMs = () => Number(process.env.DOANYTHING_TIMEOUT_MS) || REQUEST_TIMEOUT_MS;
export const sockPath = (b: Browser = 'chrome', platform: NodeJS.Platform = process.platform) => {
  if (platform === 'win32') {
    // Pipes live in one machine-wide namespace, not in the private data dir. The default pipe DACL lets only us write,
    // libuv's first-instance flag keeps the host from joining a squatter's pipe, and da checks the host's proof of
    // hostKey before it sends anything, so another user who opens this name first gets nothing.
    const hash = crypto.createHash('sha256').update(path.win32.resolve(homeDir()).toLowerCase()).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\doanything-${hash}-${b}`;
  }
  return path.posix.join(homeDir(), b === 'chrome' ? 'da.sock' : `da-${b}.sock`);
};

const posixParentComm = () => execFileSync('ps', ['-o', 'comm=', '-p', String(process.ppid)], { encoding: 'utf8' });
// The Windows parent walk starts powershell.exe and asks WMI: hundreds of ms when idle, seconds on a loaded machine.
// The host cannot listen before it knows its pipe, so the walk is capped; on timeout the host takes the firefox pipe.
export const WIN_PARENT_TIMEOUT_MS = 5000;
const winParentComm = () => {
  const script = `$p=${process.ppid};for($i=0;$i -lt 4 -and $p;$i++){$o=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue;if(!$o){break};$n=($o.Name -as [string]).ToLower();if($n -ne 'cmd.exe' -and $n -ne 'conhost.exe'){if($o.ExecutablePath){$o.ExecutablePath}else{$o.Name};break};$p=$o.ParentProcessId}`;
  return execFileSync(POWERSHELL_EXE, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: WIN_PARENT_TIMEOUT_MS,
  });
};
const defaultComm = (platform: NodeJS.Platform) => (platform === 'win32' ? winParentComm : posixParentComm);
export type HostApp = App | 'chrome' | 'edge' | 'brave';
// Which browser started this host. Chrome, Edge and Brave hosts get it from their launcher (DOANYTHING_BROWSER),
// except where Brave shares Chrome's launcher (macOS, `chrome-or-brave`): there the parent process tells.
// A gecko host takes DOANYTHING_GECKO_APP when the installer found a single Gecko app (Windows: no process spawn),
// otherwise the parent process tells which app it is, and so its BiDi port
// (Firefox, Developer Edition and Nightly share the binary name, but on macOS the path names the .app).
export function hostApp(env = process.env, comm?: () => string, platform: NodeJS.Platform = process.platform): HostApp {
  const b = env.DOANYTHING_BROWSER;
  if (b === 'edge' || b === 'brave') return b;
  if (b === 'chrome-or-brave') {
    try {
      return /brave/i.test((comm ?? defaultComm(platform))()) ? 'brave' : 'chrome';
    } catch {
      return 'chrome';
    }
  }
  if (b !== 'gecko') return 'chrome';
  const hint = env.DOANYTHING_GECKO_APP;
  if (hint && Object.hasOwn(APPS, hint)) return hint as App;
  try {
    const c = (comm ?? defaultComm(platform))().trim();
    const base = (platform === 'win32' ? path.win32 : path.posix).basename(c).toLowerCase();
    if (base.startsWith('zen')) return 'zen'; // zen, zen-bin (Linux tarball), or zen.exe (Windows)
    const apps = Object.keys(APPS) as App[];
    if (platform === 'win32') {
      const lower = c.toLowerCase();
      return (
        apps.find((a) => a !== 'firefox' && lower.includes(APPS[a].name.toLowerCase())) ??
        apps.find((a) => base === APPS[a].linux.bin) ??
        'firefox'
      );
    }
    // The macOS .app path first: every flavour's binary there is named firefox.
    return apps.find((a) => c.startsWith(`${APPS[a].mac.app}/`)) ?? apps.find((a) => base === APPS[a].linux.bin) ?? 'firefox';
  } catch {
    return 'firefox';
  }
}
// The socket per browser family: every Firefox flavour answers on the firefox socket.
export const browserOf = (a: HostApp): Browser => (a === 'chrome' || a === 'edge' || a === 'brave' || a === 'zen' ? a : 'firefox');
export function hostBrowser(env = process.env, comm?: () => string, platform: NodeJS.Platform = process.platform): Browser {
  return browserOf(hostApp(env, comm, platform));
}

export function ensureDirs(): void {
  fs.mkdirSync(scriptsDir(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(libDir(), { recursive: true, mode: 0o700 });
  chmodIfPosix(homeDir(), 0o700);
  chmodIfPosix(scriptsDir(), 0o700);
  assertPrivateHome();
}

function checkId(id: string): void {
  if (!isValidId(id)) throw new Error(`invalid script id: ${id}`);
}
const file = (id: string) => path.join(scriptsDir(), id + EXT);

// ---- versions: opt-in, made only on request (`da version <id> new`). ----
// The script file stays the one that runs; .versions/<id>.json keeps every version's code, `active` names the one in the file.
// shortcut: versions are local, sync carries only the active code; sync them too if people version on two machines.
type VersionStore = { active: number; list: { n: number; note?: string; by?: string; at: string; code: string }[] };
const versionsFile = (id: string) => path.join(scriptsDir(), '.versions', id + '.json');
function readVersionStore(id: string): VersionStore | null {
  try {
    return JSON.parse(fs.readFileSync(versionsFile(id), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`unreadable versions of ${id}: ${(e as Error).message}`); // never overwrite it
  }
}
function writeVersionStore(id: string, v: VersionStore): void {
  fs.mkdirSync(path.dirname(versionsFile(id)), { recursive: true, mode: 0o700 });
  const tmp = versionsFile(id) + `.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(tmp, versionsFile(id));
}
const meta = (v: VersionStore): Versions => ({ active: v.active, list: v.list.map(({ code: _, ...m }) => m) });

export function versions(id: string): Versions | null {
  checkId(id);
  const v = readVersionStore(id);
  return v && meta(v);
}

// The current code becomes version 1 the first time; `code` becomes the next version and runs. `by`: who made it (the agent's name).
export function newVersion(id: string, code: string, note?: string, by?: string): number {
  checkCode(code); // before the version record says n is active
  const cur = read(id).code;
  const v = readVersionStore(id) ?? { active: 1, list: [{ n: 1, at: new Date().toISOString(), code: cur }] };
  const n = Math.max(...v.list.map((x) => x.n)) + 1;
  v.list.push({ n, ...(note ? { note } : {}), ...(by ? { by } : {}), at: new Date().toISOString(), code });
  writeVersionStore(id, { ...v, active: n }); // first: write() then saves the code into version n
  write(id, code);
  return n;
}

export function useVersion(id: string, n: number): void {
  checkId(id);
  const v = readVersionStore(id);
  const target = v?.list.find((x) => x.n === n);
  if (!v || !target) throw new Error(`${id} has no version ${n}`);
  writeVersionStore(id, { ...v, active: n });
  write(id, target.code);
}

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

export function read(id: string): ScriptFile {
  checkId(id);
  const s = list().find((x) => x.id === id);
  if (!s) throw new Error(`no such script: ${id}`);
  return s;
}

function checkCode(code: string): void {
  if (Buffer.byteLength(code) > MAX_FILE) throw new Error(`script over ${MAX_FILE} bytes`);
  const h = parseHeader(code);
  if (!h.ok) throw new Error(`invalid script header: ${h.error}`);
}

// Keeps the current enabled state; new scripts start enabled unless `startOff` (written straight to the .disabled file, so it never runs).
export function write(id: string, code: string, startOff = false): void {
  checkId(id);
  checkCode(code);
  ensureDirs();
  // A versioned script's edits go to its active version, so switching away and back keeps them.
  const v = readVersionStore(id);
  const active = v?.list.find((x) => x.n === v.active);
  if (v && active && active.code !== code) writeVersionStore(id, { ...v, list: v.list.map((x) => (x === active ? { ...x, code } : x)) });
  const disabled = fs.existsSync(file(id) + OFF) || (startOff && !fs.existsSync(file(id)));
  const target = file(id) + (disabled ? OFF : '');
  const tmp = path.join(scriptsDir(), `.${id}.${process.pid}.tmp`); // dot-prefixed: never listed
  try {
    fs.writeFileSync(tmp, code, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function setEnabled(id: string, enabled: boolean): void {
  checkId(id);
  const [from, to] = enabled ? [file(id) + OFF, file(id)] : [file(id), file(id) + OFF];
  if (fs.existsSync(to)) {
    if (fs.existsSync(from)) fs.rmSync(from);
    return;
  }
  if (!fs.existsSync(from)) throw new Error(`no such script: ${id}`);
  fs.renameSync(from, to);
}

export function remove(id: string): void {
  checkId(id);
  fs.rmSync(file(id), { force: true });
  fs.rmSync(file(id) + OFF, { force: true });
  fs.rmSync(versionsFile(id), { force: true });
}
