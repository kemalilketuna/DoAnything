import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { APPS, installed, type App, type Found } from './apps.ts';
import { readConfig, targetFor, writeConfig } from './config.ts';
import { chromeConsole, evalIn } from './eval.ts';
import { checkListener, checkSocket, lsofListeners, sockHolders, statSock, type SockInfo } from './listener.ts';
import { hasUnsignedOptIn, userPrefs, writeUserJs } from './profile.ts';
import { connectRdp } from './rdp.ts';
import { errMsg } from '../shared/error.ts';
import { assertPrivateHome, homeDir } from '../shared/home.ts';
import { POWERSHELL_EXE } from '../shared/winexe.ts';

export interface Opts { app?: string; restart?: boolean; install?: string; port?: number; bin?: string; profile?: string }

export interface Deps {
  installed: () => Found[];
  pids: (bin: string) => number[]; // processes whose executable is bin
  busy: (port: number) => Promise<boolean>; // something listens on the port (Windows)
  remote: (target: string | number) => Promise<boolean>; // the DevTools server (socket path, or Windows port) sends its hello
  listeners: (target: string | number) => string; // raw `lsof -F` of the holders of the port or socket; throws when lsof cannot run for a port
  sock: (path: string) => SockInfo | undefined; // the socket file and its folder
  rm: (path: string) => void;
  spawn: (bin: string, args: string[]) => number | undefined;
  install: (target: string | number, xpi: string) => Promise<string>; // the add-on id
  run: (cmd: string, args: string[]) => void;
  sleep: (ms: number) => Promise<void>;
  isTTY: boolean;
  log: (m: string) => void;
  platform?: NodeJS.Platform;
}

export function parseWinPids(output: string, bin: string): number[] {
  const want = path.win32.normalize(bin).toLowerCase();
  return output.split(/\r?\n/).flatMap((l) => {
    const i = l.indexOf('\t');
    if (i < 0) return [];
    const pid = Number(l.slice(0, i).trim());
    const exe = l.slice(i + 1).trim();
    return Number.isInteger(pid) && pid > 0 && exe && path.win32.normalize(exe).toLowerCase() === want ? [pid] : [];
  });
}

// Permanent install, as the browser's own "Install Add-on From File": the parent process's AddonManager, no prompt.
const installExpr = (xpi: string) => `(async () => {
  const why = (c) => c === -5 ? 'the add-on is not signed; Zen/Firefox only installs signed add-ons unless you opted into unsigned ones at install (--allow-unsigned)'
    : ({ '-1': 'network failure', '-2': 'incorrect hash', '-3': 'corrupt file', '-4': 'file access failed', '-6': 'unexpected add-on type', '-7': 'incorrect add-on id', '-8': 'invalid domain', '-9': 'unexpected add-on version', '-10': 'the add-on is blocklisted', '-11': 'the add-on is incompatible with this browser', '-12': 'unsupported add-on type', '-13': 'installs only by an administrator', '-14': 'the add-on is soft-blocked' })[c] || 'unknown error';
  const bad = (what, c) => new Error(what + ': ' + why(c) + ' (AddonManager error ' + c + ')');
  const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
  const f = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
  f.initWithPath(${JSON.stringify(xpi)});
  if (!f.exists()) throw new Error('no such file');
  const inst = await AddonManager.getInstallForFile(f, 'application/x-xpinstall');
  if (!inst) throw new Error('not an add-on file');
  if (inst.error) throw bad('not a usable add-on', inst.error);
  return new Promise((ok, no) => {
    inst.addListener({
      onInstallEnded: (_i, a) => ok(a.id),
      onDownloadFailed: (i) => no(bad('not a usable add-on', i.error)),
      onInstallFailed: (i) => no(bad('install failed', i.error)),
      onInstallCancelled: () => no(new Error('install cancelled')),
    });
    inst.install();
  });
})()`;

export const defaultDeps = (): Deps => ({
  installed,
  pids(bin) {
    if (process.platform === 'win32') {
      const name = path.win32.basename(bin).replace(/'/g, "''");
      const script = `Get-CimInstance Win32_Process -Filter "Name='${name}'" | ForEach-Object { "$($_.ProcessId)\`t$($_.ExecutablePath)" }`;
      const out = execFileSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
      return parseWinPids(out, bin);
    }
    const mac = process.platform === 'darwin';
    // shortcut: Linux comm is the name cut to 15 chars, so same-named binaries elsewhere match; fine for a browser.
    const want = mac ? bin : path.basename(bin).slice(0, 15);
    return execFileSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' }).split('\n').flatMap((l) => {
      const m = /^\s*(\d+)\s+(.*)$/.exec(l);
      return m && m[2] === want ? [Number(m[1])] : [];
    });
  },
  busy: (port) => new Promise((r) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => (s.destroy(), r(true)));
    s.on('error', () => r(false));
  }),
  async remote(target) {
    try { (await connectRdp(target, { timeoutMs: 1500 })).close(); return true; } catch { return false; }
  },
  listeners: (t) => (typeof t === 'number' ? lsofListeners(t) : sockHolders(t)),
  sock: statSock,
  rm: (p) => fs.rmSync(p, { force: true }),
  spawn(bin, args) {
    const c = nodeSpawn(bin, args, { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
    return c.pid;
  },
  async install(target, xpi) {
    const rdp = await connectRdp(target);
    try {
      return String(await evalIn(rdp, await chromeConsole(rdp), installExpr(xpi), 30_000));
    } finally { rdp.close(); }
  },
  run: (cmd, args) => { execFileSync(cmd, args, { stdio: 'inherit' }); },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  isTTY: !!process.stdout.isTTY,
  log: (m) => console.log(m),
  platform: process.platform,
});

function chooseApp(opts: Opts, d: Deps, saved: string[]): Found {
  const all = d.installed();
  const name = opts.app ?? saved[0] ?? (all.length === 1 ? all[0].app : undefined);
  if (!name) {
    if (!all.length) throw new Error('no Zen or Firefox found');
    throw new Error(`several browsers found, pick one: da start ${all.map((a) => a.app).join('|')}`);
  }
  if (!(name in APPS)) throw new Error(`unknown app ${name} (chrome, ${Object.keys(APPS).join(', ')})`);
  const f = all.find((a) => a.app === name);
  if (f) return opts.bin ? { ...f, bin: opts.bin } : f;
  if (opts.bin) return { app: name as App, name: APPS[name as App].name, bin: opts.bin, profileRoot: '', port: APPS[name as App].port };
  throw new Error(`${APPS[name as App].name} is not installed (pass --bin <path>)`);
}

export async function start(opts: Opts, d: Deps = defaultDeps()): Promise<void> {
  const cfg = readConfig();
  const a = chooseApp(opts, d, Object.keys(cfg).filter((k) => k in APPS));
  const platform = d.platform ?? process.platform;
  const win = platform === 'win32';
  if (!win && opts.port !== undefined) throw new Error('--port is for Windows only; elsewhere the DevTools server uses a Unix socket in the DoAnything data folder');
  // Windows has no Unix socket there: the DevTools server listens on a loopback TCP port. Elsewhere it is a socket in the 0700 data dir.
  const first = opts.port ?? cfg[a.app]?.port ?? a.port;
  let target: string | number = win ? first : targetFor(a.app, cfg, platform);
  const where = () => (typeof target === 'number' ? `on port ${target}` : `on ${target}`);
  // A --profile browser is a separate instance (-no-remote), so the user's running one is not ours to look at.
  const running = () => (opts.profile ? [] : d.pids(a.bin));
  // An answering server is only ours if its holder is the browser (spawned pid or its binary), ours, and private.
  const verify = (spawned?: number) => {
    const pids = [...(spawned ? [spawned] : []), ...running()];
    const e = typeof target === 'number'
      ? checkListener(d.listeners(target), target, a.name, a.bin, pids)
      : checkSocket(target, d.sock(target), d.listeners(target), a.name, a.bin, pids);
    if (e) throw new Error(e);
  };

  if (!win) {
    fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
    assertPrivateHome();
  }
  let said = false;
  if (running().length) {
    if (await d.remote(target)) { verify(); d.log(`already running with remote control ${where()}`); said = true; } else if (!opts.restart) throw new Error(`${a.name} is running without remote control: run "da start --restart" (tabs come back)`);
    else {
      d.log(`Quit ${a.name} (${platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Shift+Q'}); your tabs come back through Zen's session restore. Waiting…`);
      const limit = d.isTTY ? Infinity : 120_000;
      for (let t = 0; running().length; t += 500) {
        if (t >= limit) throw new Error(`${a.name} did not quit within 2 minutes`);
        await d.sleep(500);
      }
    }
  }

  if (await d.remote(target)) {
    if (!said) { verify(); d.log(`already running with remote control ${where()}`); }
  } else {
    if (typeof target === 'number') {
      while (await d.busy(target)) if (++target > first + 10) throw new Error(`no free port in ${first}..${first + 10}`);
    } else if (d.sock(target)) d.rm(target); // nothing answered on it: a leftover of a browser that died
    if (opts.profile) {
      fs.mkdirSync(opts.profile, { recursive: true });
      writeUserJs(opts.profile, userPrefs({ allowUnsigned: hasUnsignedOptIn(opts.profile) }));
    }
    const pid = d.spawn(a.bin, [...(opts.profile ? ['-no-remote', '-profile', opts.profile] : []), '--start-debugger-server', String(target)]);
    let up = false;
    for (let t = 0; t < 10_000 && !(up = await d.remote(target)); t += 250) await d.sleep(250);
    if (!up) throw new Error(`${a.name} did not open its DevTools server ${where()} within 10 s${typeof target === 'string' ? ` (a first run can make ${a.name} relaunch itself without the flag: quit it and run "da start" again)` : ''}`);
    verify(pid);
    d.log(`started ${a.name} with remote control ${where()}`);
  }
  writeConfig({ ...readConfig(), [a.app]: { bin: a.bin, profileRoot: a.profileRoot, ...(win ? { port: target as number } : {}) } });

  if (opts.install) {
    const xpi = path.resolve(opts.install);
    try {
      d.log(`installed ${await d.install(target, xpi)}`);
    } catch (e) {
      const mac = platform === 'darwin';
      const [cmd, args] = mac ? ['open', ['-a', a.name, xpi]] : [a.bin, [xpi]];
      d.log(`install failed: ${errMsg(e)}\nInstall it by hand: ${[cmd, ...args].join(' ')}`);
      if (d.isTTY) d.run(cmd as string, args as string[]);
    }
  }
}
