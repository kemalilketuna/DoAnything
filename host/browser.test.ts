import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createFrameDecoder, encodeFrame } from '../shared/framing.ts';
import * as endpoint from './endpoint.ts';
import { launcherPath } from './layout.ts';

const here = import.meta.dirname;
// The longest any single wait may take (fast machines never get near it); tests that spawn get a larger timeout.
const SLOW_MS = 30_000;
const TEST_MS = 300_000;

const never = () => {
  throw new Error('the parent process must not be looked up');
};

test('hostBrowser: chrome unless edge, brave or gecko, zen/firefox from the parent name', () => {
  const c = (s: string) => () => s;
  assert.equal(endpoint.hostBrowser({}, c('zen'), 'darwin'), 'chrome');
  assert.equal(endpoint.hostBrowser({}, never, 'win32'), 'chrome');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'edge' }, c('zen'), 'darwin'), 'edge');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'edge' }, c('zen'), 'win32'), 'edge');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'brave' }, never, 'darwin'), 'brave');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'brave' }, never, 'linux'), 'brave');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'brave' }, never, 'win32'), 'brave');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'gecko' }, c('/Applications/Zen.app/Contents/MacOS/zen\n'), 'darwin'), 'zen');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'gecko' }, c('firefox'), 'linux'), 'firefox');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'gecko' }, c('librewolf'), 'linux'), 'firefox');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'gecko' }, () => { throw new Error('no ps'); }, 'linux'), 'firefox');
  assert.equal(endpoint.hostBrowser({ DOANYTHING_BROWSER: 'gecko' }, c('zen-bin'), 'linux'), 'zen');
});

test('hostBrowser: macOS Brave shares Chrome\'s launcher (chrome-or-brave) and is told apart by its parent', () => {
  const both = { DOANYTHING_BROWSER: 'chrome-or-brave' };
  const c = (s: string) => () => s;
  assert.equal(endpoint.hostBrowser(both, c('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser\n'), 'darwin'), 'brave');
  assert.equal(endpoint.hostBrowser(both, c('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n'), 'darwin'), 'chrome');
  assert.equal(endpoint.hostBrowser(both, c('C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'), 'win32'), 'brave');
  assert.equal(endpoint.hostBrowser(both, () => { throw new Error('no ps'); }, 'darwin'), 'chrome'); // unknown: the old default
  assert.equal(endpoint.hostApp(both, c('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'), 'darwin'), 'brave');
});

test('hostApp: DOANYTHING_GECKO_APP (one Gecko app installed) skips the parent lookup', () => {
  const g = (app: string) => ({ DOANYTHING_BROWSER: 'gecko', DOANYTHING_GECKO_APP: app });
  assert.equal(endpoint.hostApp(g('zen'), never, 'win32'), 'zen');
  assert.equal(endpoint.hostBrowser(g('zen'), never, 'win32'), 'zen');
  assert.equal(endpoint.hostApp(g('firefox'), never, 'win32'), 'firefox');
  assert.equal(endpoint.hostApp(g('nightly'), never, 'win32'), 'nightly');
  assert.equal(endpoint.hostBrowser(g('nightly'), never, 'win32'), 'firefox');
  assert.equal(endpoint.hostApp(g('zen'), never, 'linux'), 'zen');
  // An unknown value (or an inherited prototype key) is ignored: the parent decides.
  assert.equal(endpoint.hostApp(g('bogus'), () => 'C:\\Program Files\\Zen Browser\\zen.exe', 'win32'), 'zen');
  assert.equal(endpoint.hostApp(g('toString'), () => 'firefox', 'linux'), 'firefox');
  // Only a gecko launcher reads it.
  assert.equal(endpoint.hostApp({ DOANYTHING_GECKO_APP: 'zen' }, never, 'win32'), 'chrome');
  // A failed or timed-out lookup (endpoint.WIN_PARENT_TIMEOUT_MS) falls back to firefox.
  assert.equal(endpoint.hostApp({ DOANYTHING_BROWSER: 'gecko' }, () => { throw Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }); }, 'win32'), 'firefox');
  assert.ok(endpoint.WIN_PARENT_TIMEOUT_MS > 0 && endpoint.WIN_PARENT_TIMEOUT_MS <= 10_000);
});

test('hostApp: the Firefox flavour picks its own app (POSIX and Windows)', () => {
  const g = { DOANYTHING_BROWSER: 'gecko' };
  const c = (s: string) => () => s;
  assert.equal(endpoint.hostApp({ DOANYTHING_BROWSER: 'edge' }, c('zen'), 'win32'), 'edge');
  assert.equal(endpoint.hostApp(g, c('/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox'), 'darwin'), 'firefox-developer-edition');
  assert.equal(endpoint.hostApp(g, c('/Applications/Firefox Nightly.app/Contents/MacOS/firefox'), 'darwin'), 'nightly');
  assert.equal(endpoint.hostApp(g, c('/Applications/Firefox.app/Contents/MacOS/firefox'), 'darwin'), 'firefox');
  assert.equal(endpoint.hostApp(g, c('firefox-nightly'), 'linux'), 'nightly');
  assert.equal(endpoint.hostBrowser(g, c('/Applications/Firefox Nightly.app/Contents/MacOS/firefox'), 'darwin'), 'firefox');
  // Windows executable paths
  assert.equal(endpoint.hostApp(g, c('C:\\Program Files\\Zen Browser\\zen.exe\r\n'), 'win32'), 'zen');
  assert.equal(endpoint.hostBrowser(g, c('C:\\Program Files\\Zen Browser\\zen.exe'), 'win32'), 'zen');
  assert.equal(endpoint.hostApp(g, c('C:\\Program Files\\Mozilla Firefox\\firefox.exe'), 'win32'), 'firefox');
  assert.equal(endpoint.hostApp(g, c('C:\\Program Files\\Firefox Developer Edition\\firefox.exe'), 'win32'), 'firefox-developer-edition');
  assert.equal(endpoint.hostApp(g, c('C:\\Program Files\\Firefox Nightly\\firefox.exe'), 'win32'), 'nightly');
  assert.equal(endpoint.hostBrowser(g, c('C:\\Program Files\\Firefox Nightly\\firefox.exe'), 'win32'), 'firefox');
});

test('sockPath and launcherPath names (POSIX and Windows)', () => {
  process.env.DOANYTHING_HOME = '/h';
  assert.equal(endpoint.sockPath('chrome', 'darwin'), '/h/da.sock');
  assert.equal(endpoint.sockPath('edge', 'darwin'), '/h/da-edge.sock');
  assert.equal(endpoint.sockPath('brave', 'darwin'), '/h/da-brave.sock');
  assert.equal(endpoint.sockPath('brave', 'linux'), '/h/da-brave.sock');
  assert.equal(endpoint.sockPath('zen', 'darwin'), '/h/da-zen.sock');
  assert.equal(endpoint.sockPath('firefox', 'darwin'), '/h/da-firefox.sock');

  process.env.DOANYTHING_HOME = 'C:\\Users\\Alice\\.doanything';
  const chromePipe = endpoint.sockPath('chrome', 'win32');
  const edgePipe = endpoint.sockPath('edge', 'win32');
  const zenPipe = endpoint.sockPath('zen', 'win32');
  assert.match(chromePipe, /^\\\\\.\\pipe\\doanything-[0-9a-f]{12}-chrome$/);
  assert.equal(edgePipe, chromePipe.replace(/-chrome$/, '-edge'));
  assert.equal(endpoint.sockPath('brave', 'win32'), chromePipe.replace(/-chrome$/, '-brave'));
  assert.equal(zenPipe, chromePipe.replace(/-chrome$/, '-zen'));
  process.env.DOANYTHING_HOME = 'C:\\Users\\Bob\\.doanything';
  assert.notEqual(endpoint.sockPath('chrome', 'win32'), chromePipe);

  assert.equal(launcherPath('/h', 'host', 'darwin'), '/h/.doanything/bin/host');
  assert.equal(launcherPath('/h', 'host-edge', 'linux'), '/h/.doanything/bin/host-edge');
  assert.equal(launcherPath('/h', 'host-brave', 'darwin'), '/h/.doanything/bin/host-brave');
  assert.equal(launcherPath('C:\\Users\\Alice', 'host-brave', 'win32'), 'C:\\Users\\Alice\\.doanything\\bin\\host-brave.cmd');
  assert.equal(launcherPath('C:\\Users\\Alice', 'host', 'win32'), 'C:\\Users\\Alice\\.doanything\\bin\\host.cmd');
  assert.equal(launcherPath('C:\\Users\\Alice', 'host-edge', 'win32'), 'C:\\Users\\Alice\\.doanything\\bin\\host-edge.cmd');
  assert.equal(launcherPath('C:\\Users\\Alice', 'host-gecko', 'win32'), 'C:\\Users\\Alice\\.doanything\\bin\\host-gecko.cmd');
});

// A gecko host talks to the DevTools socket in its own data dir (never a default port): the user's real Zen may be running.
async function geckoHome(): Promise<string> {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
}

function da(home: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    // timeout: a stuck da is killed, so it can never hold the test file open.
    const p = spawn(process.execPath, [path.join(here, 'da.ts'), ...args], { env: { ...process.env, DOANYTHING_HOME: home, ...env }, timeout: SLOW_MS });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

function inHome<T>(home: string, f: () => T): T {
  const prev = process.env.DOANYTHING_HOME;
  process.env.DOANYTHING_HOME = home;
  try {
    return f();
  } finally {
    if (prev === undefined) delete process.env.DOANYTHING_HOME;
    else process.env.DOANYTHING_HOME = prev;
  }
}

const sockAlive = (p: string) =>
  new Promise<boolean>((r) => {
    const s = net.connect(p);
    s.on('connect', () => (s.destroy(), r(true)));
    s.on('error', () => r(false));
  });

// Polls every 50 ms, so a fast machine waits no longer than before; gives up only after SLOW_MS, because a loaded
// machine (CI, a GPU job) can take seconds to start node and, on Windows, the gecko host's parent lookup.
async function waitSock(p: string, ms = SLOW_MS): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await sockAlive(p)) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A host.ts child that is always cleaned up: a failed assertion must not leave it running (and the file hanging).
function startHost(home: string, env: Record<string, string>) {
  const h = spawn(process.execPath, [path.join(here, 'host.ts')], { env: { ...process.env, DOANYTHING_HOME: home, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>((r) => h.on('exit', r));
  const running = () => h.exitCode === null && h.signalCode === null;
  return {
    h,
    exited,
    // Ends stdin (a clean shutdown) and waits; kills it when it does not exit in time.
    async stop(): Promise<number | null> {
      if (running()) h.stdin!.end();
      const t = setTimeout(() => running() && h.kill(), SLOW_MS);
      try {
        return await exited;
      } finally {
        clearTimeout(t);
      }
    },
    kill: () => void (running() && h.kill()),
  };
}

const sockFor = (home: string, name: endpoint.Browser) => inHome(home, () => endpoint.sockPath(name));

// A fake host that answers da's handshake with `key` (the home's host key by default) and every request with its name.
function fake(home: string, name: endpoint.Browser, key = inHome(home, () => endpoint.hostKey(true)!), seen: string[] = [], tabId = 1): Promise<net.Server> {
  const srv = net.createServer((s) =>
    s.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        const m = JSON.parse(line);
        if (m.hello) s.write(JSON.stringify({ proof: endpoint.proof(key, m.hello) }) + '\n');
        else (seen.push(m.op), s.write(JSON.stringify({ id: m.id, ok: true, result: [{ id: tabId, url: name, title: name }] }) + '\n'));
      }
    }),
  );
  return new Promise((r) => srv.listen(sockFor(home, name), () => r(srv)));
}

test('da sends nothing to a socket that cannot prove the host key', { timeout: TEST_MS }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  inHome(home, () => endpoint.hostKey(true));
  const seen: string[] = [];
  const impostor = await fake(home, 'chrome', crypto.randomBytes(32), seen);
  try {
    const r = await da(home, ['tabs']);
    assert.equal(r.code, 1);
    assert.match(r.err, /is not answered by this DoAnything host/);
    assert.deepEqual(seen, []);
  } finally {
    impostor.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('da picks the browser that is connected', { timeout: TEST_MS }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  const none = await da(home, ['tabs']);
  assert.equal(none.code, 1);
  assert.match(none.err, /DoAnything is not connected to a browser: run "da doctor"/);
  assert.match((await da(home, ['tabs', '--browser', 'zen'])).err, /not connected to zen: run "da doctor"/);
  assert.match((await da(home, ['ls'])).err, /not connected to a browser: run "da doctor"/); // script commands go through the extension

  const zen = await fake(home, 'zen');
  const hidden = await fake(home, 'chrome-hidden'); // never picked unless named
  assert.equal((await da(home, ['tabs'])).out, '1\tzen\tzen\n');
  assert.equal((await da(home, ['tabs', '--browser', 'chrome-hidden'])).out, '1\tchrome-hidden\tchrome-hidden\n');
  hidden.close();
  const chrome = await fake(home, 'chrome');
  const two = await da(home, ['tabs']);
  assert.match(two.err, /several browsers are connected \(chrome, zen\): pass --browser <name>/);
  assert.equal((await da(home, ['--browser', 'chrome', 'tabs'])).out, '1\tchrome\tchrome\n');
  assert.equal((await da(home, ['tabs'], { DA_BROWSER: 'zen' })).out, '1\tzen\tzen\n');
  assert.equal((await da(home, ['tabs', '--browser', 'zen'])).out, '1\tzen\tzen\n');
  const edge = await fake(home, 'edge');
  assert.equal((await da(home, ['tabs', '--browser', 'edge'])).out, '1\tedge\tedge\n');
  const brave = await fake(home, 'brave');
  assert.equal((await da(home, ['tabs', '--browser', 'brave'])).out, '1\tbrave\tbrave\n');
  assert.match((await da(home, ['tabs'])).err, /several browsers are connected \(chrome, edge, brave, zen\)/);
  edge.close();
  zen.close();
  chrome.close();
  brave.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('a tab id open in one browser only is enough when several are connected', { timeout: TEST_MS }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  const chromeOps: string[] = [], zenOps: string[] = [];
  const servers = [await fake(home, 'chrome', undefined, chromeOps, 700), await fake(home, 'zen', undefined, zenOps, 3)];
  try {
    assert.equal((await da(home, ['close', '700'])).code, 0);
    assert.deepEqual([chromeOps, zenOps], [['tabs', 'close'], ['tabs']]);
    assert.equal((await da(home, ['close', '3'])).code, 0);
    assert.equal(zenOps.at(-1), 'close');
    assert.match((await da(home, ['close', '9'])).err, /several browsers are connected/); // in none
    servers.push(await fake(home, 'edge', undefined, [], 700));
    assert.match((await da(home, ['close', '700'])).err, /several browsers are connected/); // in two
    assert.equal(chromeOps.filter((o) => o === 'close').length, 1);
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('da picks Brave when only Brave is connected', { timeout: TEST_MS }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-'));
  const brave = await fake(home, 'brave');
  try {
    assert.equal((await da(home, ['tabs'])).out, '1\tbrave\tbrave\n');
    assert.equal((await da(home, ['tabs'], { DA_BROWSER: 'brave' })).out, '1\tbrave\tbrave\n');
    assert.match((await da(home, ['tabs', '--browser', 'edge'])).err, /not connected to edge: run "da doctor"/);
  } finally {
    brave.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a gecko host listens on its own socket and removes only that', { timeout: TEST_MS }, async () => {
  const home = await geckoHome();
  const other = path.join(home, 'da.sock');
  fs.writeFileSync(other, '');
  const ffSock = sockFor(home, 'firefox');
  // No DOANYTHING_GECKO_APP: the real parent lookup runs (ps, or the capped PowerShell walk on Windows).
  const host = startHost(home, { DOANYTHING_BROWSER: 'gecko' });
  try {
    assert.ok(await waitSock(ffSock), `no listener on ${ffSock}`);
    assert.equal(await host.stop(), 0);
    assert.ok(!(await sockAlive(ffSock)));
    if (process.platform !== 'win32') assert.ok(!fs.existsSync(ffSock));
    assert.ok(fs.existsSync(other));
  } finally {
    host.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a gecko host with DOANYTHING_GECKO_APP listens on that app\'s socket at once', { timeout: TEST_MS }, async () => {
  const home = await geckoHome();
  const zenSock = sockFor(home, 'zen');
  const host = startHost(home, { DOANYTHING_BROWSER: 'gecko', DOANYTHING_GECKO_APP: 'zen' });
  try {
    assert.ok(await waitSock(zenSock), `no listener on ${zenSock}`);
    assert.ok(!(await sockAlive(sockFor(home, 'firefox'))));
    assert.equal(await host.stop(), 0);
  } finally {
    host.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a gecko host locates devtools ops through the extension, forwards the rest', { timeout: TEST_MS }, async () => {
  const home = await geckoHome();
  const ffSock = sockFor(home, 'firefox');
  const host = startHost(home, { DOANYTHING_BROWSER: 'gecko', DOANYTHING_GECKO_APP: 'firefox', DOANYTHING_TIMEOUT_MS: '2000' });
  const frames: any[] = [];
  const dec = createFrameDecoder((m) => frames.push(m));
  host.h.stdout!.on('data', (d) => dec.push(d));
  const frame = async (op: string) => {
    const end = Date.now() + SLOW_MS;
    while (Date.now() < end) {
      const f = frames.find((m) => m.op === op);
      if (f) return f;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`no ${op} frame`);
  };
  try {
    assert.ok(await waitSock(ffSock), `no listener on ${ffSock}`);
    const nav = da(home, ['nav', 'a.com', 'http://x/', '--browser', 'firefox']);
    const loc = await frame('locate'); // the DevTools server is not touched: the locate failure ends the request
    assert.equal(loc.tab, 'a.com');
    host.h.stdin!.write(encodeFrame({ id: loc.id, ok: false, error: 'no tab matches "a.com"' }));
    const r = await nav;
    assert.equal(r.code, 1);
    assert.match(r.err, /no tab matches "a.com"/);
    assert.equal(frames.filter((m) => m.op === 'locate').length, 1);
    const tabs = da(home, ['tabs', '--browser', 'firefox']);
    const t = await frame('tabs');
    host.h.stdin!.write(encodeFrame({ id: t.id, ok: true, result: [{ id: 1, url: 'u', title: 't' }] }));
    assert.equal((await tabs).out, '1\tu\tt\n');
    await host.stop();
  } finally {
    host.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
