import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { EXTENSION_ID, HOST_NAME } from '../shared/constants.ts';
import { homeDir } from '../shared/home.ts';
import { chromeBin, SILENT } from './chrome.ts';
import { sockPath } from './endpoint.ts';
import { root } from './layout.ts';

// `da start chrome --hidden`: a second, ordinary Chrome with a profile of its own (the user logs in there once), whose window macOS
// never shows. Not headless and no debugging port, so there is nothing for a site to see and nothing to disguise.
const dir = () => path.join(homeDir(), 'chrome-hidden');
const profileDir = () => path.join(dir(), 'profile');
const appCopy = () => path.join(dir(), 'Google Chrome.app');

export interface Deps {
  platform: NodeJS.Platform;
  bin: () => string | undefined;
  running: () => boolean;
  connected: () => Promise<boolean>;
  copyApp: (from: string, to: string) => void;
  open: (args: string[]) => void;
  sleep: (ms: number) => Promise<void>;
  log: (m: string) => void;
}

const defaultDeps = (): Deps => ({
  platform: process.platform,
  bin: chromeBin,
  running() {
    try {
      const pid = /-(\d+)$/.exec(fs.readlinkSync(path.join(profileDir(), 'SingletonLock')))![1]!;
      return execFileSync('/bin/ps', ['-ww', '-o', 'args=', '-p', pid], { encoding: 'utf8' }).includes(`--user-data-dir=${profileDir()}`);
    } catch {
      return false; // no lock, or its process is gone
    }
  },
  connected: () =>
    new Promise((r) => {
      const s = net.connect(sockPath('chrome-hidden'));
      s.on('connect', () => (s.destroy(), r(true)));
      s.on('error', () => r(false));
    }),
  copyApp: (from, to) => void execFileSync('/bin/cp', ['-c', '-R', from, to], { stdio: 'pipe' }), // copy-on-write: instant, no space
  open: (args) => void execFileSync('/usr/bin/open', args, { stdio: 'pipe' }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (m) => console.log(m),
});

const SETUP = () => `Set it up once, in the Chrome window that is open now:
  1. chrome://extensions: turn on Developer mode, click Load unpacked and pick ${path.join(root, 'extension/.output/chrome-mv3')}
  2. DoAnything > Details: turn on Allow User Scripts
  3. log in to your sites (signing in to Chrome with sync brings your passwords too)
Then quit that Chrome (Cmd+Q) and run "da start chrome --hidden" again: from then on it starts hidden.`;

export async function startHidden(d: Deps = defaultDeps()): Promise<void> {
  if (d.platform !== 'darwin') throw new Error('da start chrome --hidden works on macOS only');
  const app = d.bin();
  if (!app) throw new Error('Google Chrome is not installed');
  // DoAnything has run in its profile: set up.
  const ready = fs.existsSync(path.join(profileDir(), 'Default', 'Local Extension Settings', EXTENSION_ID));
  if (d.running()) {
    if (await d.connected()) return d.log('the hidden Chrome is already running: use da --browser chrome-hidden');
    if (ready) throw new Error('the hidden Chrome is running, but DoAnything in it is not connected: quit it (right click its Dock icon) and run this again');
    d.open(['-a', appCopy()]); // still being set up: to the front
    return d.log(SETUP());
  }
  fs.mkdirSync(path.join(profileDir(), 'NativeMessagingHosts'), { recursive: true, mode: 0o700 });
  // Run from a copy of the app: for macOS a click on Chrome in the Dock means any running Chrome of the same path, so with the
  // user's own Chrome closed it would bring up this one. Taken again at every start, so it follows Chrome's updates.
  fs.rmSync(appCopy(), { recursive: true, force: true });
  d.copyApp(app, appCopy());
  // Its own launcher names the host, so it never takes the socket of the user's Chrome. (The installer refuses unsafe data dir paths.)
  const launcher = path.join(dir(), 'host');
  fs.writeFileSync(launcher, `#!/bin/sh\nexport DOANYTHING_HIDDEN=1\nexec "${path.join(homeDir(), 'bin', 'host')}"\n`, { mode: 0o700 });
  const manifest = { name: HOST_NAME, description: 'DoAnything native host', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] };
  fs.writeFileSync(path.join(profileDir(), 'NativeMessagingHosts', `${HOST_NAME}.json`), JSON.stringify(manifest, null, 2) + '\n');

  // --no-startup-window: a window opened at the start shows itself even with `open -j`; the extension opens the first one, unfocused.
  const args = [`--user-data-dir=${profileDir()}`, SILENT, '--no-first-run', '--no-default-browser-check'];
  d.open(['-n', ...(ready ? ['-g', '-j'] : []), '-a', appCopy(), '--args', ...args, ready ? '--no-startup-window' : 'chrome://extensions']);
  if (!ready) return d.log(SETUP());
  for (let t = 0; t < 20_000; t += 250) {
    if (await d.connected()) return d.log('started the hidden Chrome: use da --browser chrome-hidden (its Dock icon shows the window)');
    await d.sleep(250);
  }
  throw new Error('the hidden Chrome started, but DoAnything in it did not connect within 20 s: click its Dock icon and check chrome://extensions');
}
