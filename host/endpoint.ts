import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { homeDir } from '../shared/home.ts';
import { APPS, type App } from '../gecko/apps.ts';
import { REQUEST_TIMEOUT_MS } from '../shared/protocol.ts';
import { POWERSHELL_EXE } from '../shared/winexe.ts';

// How da reaches a host and trusts it: which browser a host serves, its socket or pipe, and the key it proves.
export const BROWSERS = ['chrome', 'edge', 'brave', 'zen', 'firefox'] as const;
export type Browser = (typeof BROWSERS)[number];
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
const PIPES = '\\\\.\\pipe\\';
// Test-only override of how long a request may wait for the extension.
export const requestTimeoutMs = () => Number(process.env.DOANYTHING_TIMEOUT_MS) || REQUEST_TIMEOUT_MS;
// Each profile (`id`) has its own. Without an id: the one per browser that an extension from before profiles shares.
export const sockPath = (b: Browser = 'chrome', platform: NodeJS.Platform = process.platform, id = '') => {
  const of = id && `-${id}`;
  if (platform === 'win32') {
    // Pipes live in one machine-wide namespace, not in the private data dir. The default pipe DACL lets only us write,
    // libuv's first-instance flag keeps the host from joining a squatter's pipe, and da checks the host's proof of
    // hostKey before it sends anything, so another user who opens this name first gets nothing.
    const hash = crypto.createHash('sha256').update(path.win32.resolve(homeDir()).toLowerCase()).digest('hex').slice(0, 12);
    return `${PIPES}doanything-${hash}-${b}${of}`;
  }
  const p = path.posix.join(homeDir(), b === 'chrome' && !id ? 'da.sock' : `da-${b}${of}.sock`);
  if (Buffer.byteLength(p) > 103) throw new Error(`the socket path ${p} is longer than 103 bytes; point DOANYTHING_HOME at a shorter folder`);
  return p;
};
// Every host's socket or pipe there is, a crashed host's leftover too: connecting tells. By browser, then name.
export function sockets(platform: NodeJS.Platform = process.platform, readdir: (dir: string) => string[] = fs.readdirSync): { browser: Browser; path: string }[] {
  const dir = platform === 'win32' ? PIPES : homeDir();
  let names: string[];
  try {
    names = readdir(dir).sort();
  } catch {
    return [];
  }
  return BROWSERS.flatMap((browser) =>
    names.flatMap((n) => {
      const id = /-([0-9a-f]{8})(\.sock)?$/.exec(n)?.[1] ?? '';
      const p = sockPath(browser, platform, id);
      return p === (platform === 'win32' ? dir + n : path.posix.join(dir, n)) ? [{ browser, path: p }] : [];
    }),
  );
}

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
// otherwise the parent process tells which app it is, and so its DevTools socket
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
