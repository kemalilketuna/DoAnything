import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onPath } from '../gecko/apps.ts';
import { POWERSHELL_EXE } from '../shared/winexe.ts';
import { chromiumBrowserBins } from './layout.ts';

// Hides the "started debugging this browser" bar, for every extension. Chrome reads it only at its own start.
export const SILENT = '--silent-debugger-extension-api';
const MAC_APP = '/Applications/Google Chrome.app';

export interface Deps {
  bin: () => string | undefined; // the .app on macOS
  running: () => string | undefined; // command line of the Chrome that holds the default profile
  other: () => boolean; // macOS: any Chrome runs, whatever its profile folder
  launch: (cmd: string, args: string[]) => void;
  sleep: (ms: number) => Promise<void>;
  isTTY: boolean;
  log: (m: string) => void;
  platform: NodeJS.Platform;
}

export function chromeBin(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'darwin') return fs.existsSync(MAC_APP) ? MAC_APP : undefined;
  if (platform === 'win32') return chromiumBrowserBins(os.homedir(), platform, process.env).chrome.find((b) => fs.existsSync(b));
  return onPath('google-chrome') ?? onPath('google-chrome-stable');
}

// Gives a macOS launcher made by osacompile Chrome's own icon. Signed again, as the change breaks osacompile's signature.
export function copyChromeIcon(launcher: string, chrome = MAC_APP): void {
  const from = path.join(chrome, 'Contents/Resources'), to = path.join(launcher, 'Contents/Resources');
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { stdio: 'pipe' });
  for (const f of ['app.icns', 'Assets.car']) fs.accessSync(path.join(from, f)); // both or none
  fs.copyFileSync(path.join(from, 'app.icns'), path.join(to, 'applet.icns'));
  fs.copyFileSync(path.join(from, 'Assets.car'), path.join(to, 'Assets.car'));
  run('/usr/bin/plutil', '-replace', 'CFBundleIconName', '-string', 'AppIcon', path.join(launcher, 'Contents/Info.plist'));
  run('/usr/bin/codesign', '--force', '--sign', '-', launcher);
}

// The browser process of the default profile: child processes have --type, a separate Chrome (tests, automation) --user-data-dir.
export const mainCommandLine = (lines: string, bin: string) =>
  lines.split(/\r?\n/).find((l) => l.toLowerCase().includes(bin.toLowerCase()) && !/--(type|user-data-dir)=/.test(l));

function running(): string | undefined {
  if (process.platform === 'win32') {
    const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ForEach-Object { $_.CommandLine }`;
    return mainCommandLine(execFileSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true }), chromeBin() ?? 'chrome.exe');
  }
  // Chrome's own lock on the profile is a link to "<host>-<pid>"; a crash leaves it behind, so the pid is checked too.
  const dir = process.platform === 'darwin' ? 'Library/Application Support/Google/Chrome' : '.config/google-chrome';
  try {
    const pid = /-(\d+)$/.exec(fs.readlinkSync(path.join(os.homedir(), dir, 'SingletonLock')))![1]!;
    const args = execFileSync('ps', ['-ww', '-o', 'args=', '-p', pid], { encoding: 'utf8' }).trim();
    return /chrome/i.test(args) ? args : undefined;
  } catch {
    return undefined; // no lock, or its process is gone
  }
}

const defaultDeps = (): Deps => ({
  bin: chromeBin,
  running,
  other() {
    try { return !!execFileSync('/usr/bin/pgrep', ['-x', 'Google Chrome'], { encoding: 'utf8' }); } catch { return false; } // exit 1: none
  },
  launch(cmd, args) {
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    c.on('error', () => {}); // startChrome sees that nothing came up
    c.unref();
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  isTTY: !!process.stdout.isTTY,
  log: (m) => console.log(m),
  platform: process.platform,
});

export async function startChrome(opts: { restart?: boolean } = {}, d: Deps = defaultDeps()): Promise<void> {
  const bin = d.bin();
  if (!bin) throw new Error('Google Chrome is not installed');
  const mac = d.platform === 'darwin';
  const now = d.running();
  if (now?.includes(SILENT)) {
    if (mac) d.launch('open', ['-a', bin]); // a click on the launcher brings it to the front
    return d.log('Chrome is already running without the debugging bar');
  }
  if (now !== undefined) {
    const quit = mac ? 'Cmd+Q' : 'menu > Exit';
    if (!opts.restart) throw new Error(`Chrome is already running with the debugging bar on, and only a fresh start can turn it off. Quit Chrome (${quit}) and start it again from here, or run "da start chrome --restart".`);
    d.log(`Quit Chrome (${quit}); your tabs come back if Chrome's "On startup" is "Continue where you left off", else reopen them from History. Waiting…`);
    const limit = d.isTTY ? Infinity : 120_000;
    for (let t = 0; d.running() !== undefined; t += 500) {
      if (t >= limit) throw new Error('Chrome did not quit within 2 minutes');
      await d.sleep(500);
    }
  }
  // macOS: through `open`, so camera and microphone permission stays Chrome's and not the terminal's.
  // -n only beside a Chrome with another profile folder (`open` would just show that one): the Dock gives a -n start an icon of its own.
  if (mac) d.launch('open', [...(d.other() ? ['-n'] : []), '-a', bin, '--args', SILENT]);
  else d.launch(bin, [SILENT]);
  for (let t = 0; t < 10_000; t += 250) {
    if (d.running()?.includes(SILENT)) return d.log('started Chrome without the debugging bar');
    await d.sleep(250);
  }
  throw new Error(`Chrome did not start with ${SILENT} within 10 s`);
}
