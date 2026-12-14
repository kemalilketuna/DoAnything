import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { APPS, installed, type App, type Found } from './apps.ts';
import { readConfig, writeConfig } from './config.ts';
import { connectBidi, openSession } from './bidi.ts';
import { checkListener, lsofListeners } from './listener.ts';
import { errMsg } from '../shared/error.ts';
import { POWERSHELL_EXE } from '../shared/winexe.ts';

export interface Opts { app?: string; restart?: boolean; install?: string; port?: number; bin?: string; profile?: string }

export interface Deps {
  installed: () => Found[];
  pids: (bin: string) => number[]; // processes whose executable is bin
  busy: (port: number) => Promise<boolean>; // something listens on the port
  remote: (port: number) => Promise<boolean>; // a sessionless session.status is answered
  listeners: (port: number) => string; // raw `lsof -F` of the listeners on the port; throws when lsof cannot run
  spawn: (bin: string, args: string[]) => number | undefined;
  install: (port: number, app: string, xpi: string) => Promise<string>;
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

const url = (port: number) => `ws://127.0.0.1:${port}/session`;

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
  async remote(port) {
    try {
      const b = await connectBidi(url(port), { timeoutMs: 1500 });
      try { await b.send('session.status', {}, 2000); return true; } finally { b.close(); }
    } catch { return false; }
  },
  listeners: lsofListeners,
  spawn(bin, args) {
    const c = nodeSpawn(bin, args, { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
    return c.pid;
  },
  async install(port, app, xpi) {
    const s = await openSession(url(port), app);
    try {
      const r = await s.bidi.send('webExtension.install', { extensionData: { type: 'archivePath', path: xpi }, 'moz:permanent': true }, 30000);
      return String(r.extension);
    } finally { await s.end(); }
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
  if (!(name in APPS)) throw new Error(`unknown app ${name} (${Object.keys(APPS).join(', ')})`);
  const f = all.find((a) => a.app === name);
  if (f) return opts.bin ? { ...f, bin: opts.bin } : f;
  if (opts.bin) return { app: name as App, name: APPS[name as App].name, bin: opts.bin, profileRoot: '', port: APPS[name as App].port };
  throw new Error(`${APPS[name as App].name} is not installed (pass --bin <path>)`);
}

export async function start(opts: Opts, d: Deps = defaultDeps()): Promise<void> {
  const cfg = readConfig();
  const a = chooseApp(opts, d, Object.keys(cfg).filter((k) => k in APPS));
  const first = opts.port ?? cfg[a.app]?.port ?? a.port;
  // A --profile browser is a separate instance (-no-remote), so the user's running one is not ours to look at.
  const running = () => (opts.profile ? [] : d.pids(a.bin));
  // An answering port is only ours if the listener is the browser (spawned pid or its binary) and loopback-only.
  const verify = (port: number, spawned?: number) => {
    const e = checkListener(d.listeners(port), port, a.name, a.bin, [...(spawned ? [spawned] : []), ...running()]);
    if (e) throw new Error(e);
  };

  const platform = d.platform ?? process.platform;
  if (running().length) {
    if (await d.remote(first)) { verify(first); d.log(`already running with remote control on port ${first}`); } else if (!opts.restart) throw new Error(`${a.name} is running without remote control: run "da start --restart" (tabs come back)`);
    else {
      d.log(`Quit ${a.name} (${platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Shift+Q'}); your tabs come back through Zen's session restore. Waiting…`);
      const limit = d.isTTY ? Infinity : 120_000;
      for (let t = 0; running().length; t += 500) {
        if (t >= limit) throw new Error(`${a.name} did not quit within 2 minutes`);
        await d.sleep(500);
      }
    }
  }

  let port = first;
  if (await d.remote(first)) { if (!running().length) verify(first); } else {
    while (await d.busy(port)) if (++port > first + 10) throw new Error(`no free port in ${first}..${first + 10}`);
    const pid = d.spawn(a.bin, [...(opts.profile ? ['-no-remote', '-profile', opts.profile] : []), '--remote-debugging-port', String(port)]);
    let up = false;
    for (let t = 0; t < 10_000 && !(up = await d.remote(port)); t += 250) await d.sleep(250);
    if (!up) throw new Error(`${a.name} did not open remote control on port ${port} within 10 s`);
    verify(port, pid);
    d.log(`started ${a.name} with remote control on port ${port}`);
  }
  writeConfig({ ...readConfig(), [a.app]: { bin: a.bin, profileRoot: a.profileRoot, port } });

  if (opts.install) {
    const xpi = path.resolve(opts.install);
    try {
      d.log(`installed ${await d.install(port, a.name, xpi)}`);
    } catch (e) {
      const mac = platform === 'darwin';
      const [cmd, args] = mac ? ['open', ['-a', a.name, xpi]] : [a.bin, [xpi]];
      d.log(`install failed: ${errMsg(e)}\nInstall it by hand: ${[cmd, ...args].join(' ')}`);
      if (d.isTTY) d.run(cmd as string, args as string[]);
    }
  }
}
