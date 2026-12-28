#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DEVICE_MODES } from '../shared/device.ts';
import { diffCaptures, formatDiff } from '../shared/netdiff.ts';
import * as endpoint from './endpoint.ts';
import { blindUnsafeWindow, parseHeader, UNSAFE_WINDOW_NOTE, VERDICTS } from '../shared/userscript.ts';
import { checkUrl, type Summary, type SyncReply } from '../shared/sync.ts';
import { clean } from '../shared/clean.ts';
import { errMsg, isBug } from '../shared/error.ts';
import { createLineDecoder } from '../shared/framing.ts';
import { MAX_FILE } from '../shared/store.ts';
import { parsePoint, splitExprs, type TraceOn } from '../shared/trace.ts';
import { isLocalRequire } from '../shared/userscript.ts';
import { MAX_NATIVE_MESSAGE } from './assets.ts';
import { compiled, root } from './layout.ts';
import type { ExtensionRequest, LsEntry, Versions, Without } from '../shared/protocol.ts';

const HELP = `da - DoAnything CLI
  da tabs                      list tabs: id<TAB>url<TAB>title
  da eval <tab> <code|-> [--main]  run JS in a tab (number = tab id, else host+path text such as youtube.com or github.com/foo; must match one tab); - reads stdin;
                               --main runs in the page's own world (page globals visible)
  da shot <tab> <out.png>      screenshot a tab to a PNG file
  da open <url>                open a URL in a background tab, wait for load: id<TAB>url<TAB>title
  da close <tab>               close a tab (never a window)
  da watch <tab> [--reload]    start capturing network + console (attaches the debugger; always unwatch after)
  da unwatch <tab>             stop capturing, detach, drop the log
  da net <tab> [--all] [--grep <re>] [--json] [--raw]
                               requests: n METHOD status type ms size url <- initiator (API traffic unless --all)
  da req <tab> <n> [--raw]     one request in full: headers, bodies, timing, initiator, WS frames (credential headers, secret URL params, userinfo and location/referer URLs redacted; secret keys in bodies/frames masked)
  da har <tab> <out.har> [--raw]  export the log as HAR 1.2
  da net-diff <a.json> <b.json>  compare two "da net --json" captures: + added, - removed, ~ changed (no host needed)
  da console <tab> [--clear] [--raw] console output and uncaught errors since watch (secret key=value pairs masked)
  da record start <tab> [--reload]  record what is done on the page (clicks, typing, keys, submits, page changes), its requests and its console
  da record stop <tab> [--raw] end it and print all of it in one list by time (typed text is left out unless the site puts it in a URL or message; secrets masked)
  da inspect <tab>             page summary: frames, scripts, storage keys, cookie names, service workers, resources
  da listeners <tab> <selector> [--ancestors]  event listeners of an element (and ancestors, window)
  da ax <tab> [selector]       accessibility tree (compact)
  da sources <tab>             scripts: id url length sourceMap
  da source <tab> <id|url> [--grep <re>] [--lines a:b]  script text (default first 200 lines) or grep hits
  da coverage start|stop <tab> functions that ran between start and stop
  da trace start <tab> --at <script>:<line>:<col> <expr>[, <expr>]
                               the values there each time that code runs, without pausing the page (copy the place from coverage or net)
  da trace start <tab> --xhr <url part> | --event <type>
                               who sends a fetch/XHR or handles an event: call chain and local variables
  da trace stop <tab> [--raw]  end it and print the records (secrets masked)
  da click <tab> <selector>    trusted mouse click at the element's center (scrolls into view; errors if hidden or covered)
  da type <tab> <selector> <text|->  focus the element and insert text (- reads stdin); prints the element value
  da key <tab> <key>           press a key: Enter, Escape, Tab, Backspace, Delete, Arrow*, Home, End, PageUp, PageDown, Space, or a char
  da nav <tab> <url>           navigate (http(s) or about:blank), wait for load: url<TAB>title
  da wait <tab> <selector> [ms]  wait for an element to exist (default 5000 ms): found|timeout <ms>
  da device <tab> phone|tablet|both|off  see the tab as a phone (390 px) or tablet (768 px): touch and mobile user agent,
                               until off (Chrome attaches the debugger, Zen/Firefox needs da start); both: the two side by side in
                               frames that both say phone to the site, a reload ends it
  da start [zen|firefox|firefox-developer-edition|nightly] [--restart] [--install <xpi>] [--port n] [--bin path]
                               start the browser with remote control (needed for nav, shot... on Zen/Firefox); --port is for Windows only
  da start chrome [--restart]  start Chrome without the "started debugging this browser" bar (for every extension)
  da start chrome --hidden     macOS: start a second Chrome with its own profile (log in there once) that never shows a window;
                               drive it with --browser chrome-hidden, quit it from the Dock
  da ls                        list scripts: id<TAB>enabled|disabled<TAB>name
  da cat <id>                  print a script
  da write <id> <file|->       write a script (validated); - reads stdin
  da enable|disable|rm <id>    enable, disable or delete a script
  da version <id>              list its versions (* runs); a script has none until one is made
  da version <id> new <file|-> [note] [--by <name>]  save the code as a new version and run it (only when asked for one); --by: who made it
  da version <id> use <n>      run version n again (da write edits the version that runs)
  da review <id> safe|caution|risky <note>  record your security verdict on a script from a link (shown to the user)
  da sync                      sync scripts with your server once: pushed/pulled/conflicts
  da sync setup <url>          configure the server in the browser (token read from stdin or prompted, never argv), then sync
  da sync status               last sync time/result/error and open <id>-conflict scripts
  da doctor [--home <dir>]     check every link (read-only): ✓/✗ per browser, with the fix command
  --browser chrome|edge|brave|zen|firefox|chrome-hidden  (anywhere, or env DA_BROWSER) pick the browser when several are connected (a tab id finds its own); chrome-hidden is only used when named`;

class Fail extends Error {}
const fail = (m: string): never => {
  throw new Fail(m);
};

let wanted: endpoint.Browser | undefined; // --browser / DA_BROWSER, set once by takeBrowser
const alive = (b: endpoint.Browser) =>
  new Promise<boolean>((r) => {
    const s = net.connect(endpoint.sockPath(b));
    s.on('connect', () => (s.destroy(), r(true)));
    s.on('error', () => r(false));
  });
const notConnected = (b?: string) => `DoAnything is not connected to ${b ?? 'a browser'}: run "da doctor"`;

// A tab id open in one browser only names the browser too: a second browser that connects must not break work under way.
async function pickBrowser(want: endpoint.Browser | undefined, tab?: unknown): Promise<endpoint.Browser> {
  if (want) return (await alive(want)) ? want : fail(notConnected(want));
  // The hidden Chrome runs beside the user's: it must not make their plain commands ambiguous, nor get them.
  const up = (await Promise.all(endpoint.BROWSERS.filter((b) => b !== 'chrome-hidden').map(async (b) => ((await alive(b)) ? b : null)))).filter((b) => b !== null);
  if (up.length > 1 && typeof tab === 'number') {
    const lists = await Promise.all(up.map((b) => call({ op: 'tabs' }, b).catch(() => null))) as ({ id: number }[] | null)[];
    const has = up.filter((_, i) => lists[i]?.some((t) => t.id === tab));
    if (has.length === 1 && lists.every(Boolean)) return has[0]!; // one that did not answer may have the same id
  }
  if (up.length > 1) fail(`several browsers are connected (${up.join(', ')}): pass --browser <name>`);
  return up[0] ?? fail(notConnected());
}

const timeoutMs = endpoint.requestTimeoutMs() + 2000;

async function call(req: Without<ExtensionRequest, 'id'>, browser = wanted): Promise<unknown> {
  const b = await pickBrowser(browser, 'tab' in req ? req.tab : undefined);
  const path = endpoint.sockPath(b);
  const key = endpoint.hostKey() ?? fail(notConnected(b));
  const nonce = crypto.randomBytes(16).toString('hex');
  const want = Buffer.from(endpoint.proof(key, nonce));
  return new Promise((resolve, reject) => {
    const sock = net.connect(path);
    let trusted = false;
    const timer = setTimeout(() => (sock.destroy(), reject(new Fail('timeout waiting for the host'))), timeoutMs);
    const done = (f: () => void) => (clearTimeout(timer), sock.destroy(), f());
    sock.setEncoding('utf8');
    // Nothing of the request goes out until the other end proves it holds our host key.
    sock.on('connect', () => sock.write(JSON.stringify({ hello: nonce }) + '\n'));
    const lines = createLineDecoder((line) => {
      if (trusted) {
        const r = JSON.parse(line);
        done(() => (r.ok ? resolve(r.result) : reject(new Fail(String(r.error)))));
        return true;
      }
      let got: unknown;
      try { got = JSON.parse(line).proof; } catch {}
      const g = Buffer.from(typeof got === 'string' ? got : '');
      if (g.length !== want.length || !crypto.timingSafeEqual(g, want)) {
        done(() => reject(new Fail(`${path} is not answered by this DoAnything host (an older host, or another program); reload the extension to restart it, then run "da doctor"`)));
        return true;
      }
      trusted = true;
      sock.write(JSON.stringify({ id: 1, ...req }) + '\n');
    });
    sock.on('data', (d: string) => {
      try {
        lines.push(d);
      } catch (e) {
        done(() => reject(new Fail(errMsg(e))));
      }
    });
    sock.on('error', (e: NodeJS.ErrnoException) =>
      done(() =>
        reject(
          new Fail(
            e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
              ? notConnected(browser)
              : e.message,
          ),
        ),
      ),
    );
    sock.on('close', () => done(() => reject(new Fail('host closed the connection'))));
  });
}

const readInput = (src: string) => fs.readFileSync(src === '-' ? 0 : src, 'utf8');
// The `@require lib/<path>` files of a script, read from <dir>/lib/<path>.
function libFiles(code: string, dir: string): Record<string, string> | undefined {
  const h = parseHeader(code);
  const names = h.ok ? h.meta.requires.filter(isLocalRequire) : [];
  if (!names.length) return undefined;
  const files: Record<string, string> = {};
  for (const n of names) {
    const f = path.join(dir, n);
    const st = fs.statSync(f, { throwIfNoEntry: false });
    if (!st?.isFile()) return fail(`@require ${n}: ${f} is not a file`);
    if (st.size > MAX_FILE) fail(`${f} over ${MAX_FILE} bytes`);
    files[n] = fs.readFileSync(f, 'utf8');
  }
  return files;
}
// One native message reaches the extension whole or not at all (1 MB): a script with its lib files over that is refused here, not cut.
function checkSize<T>(req: T): T {
  const n = Buffer.byteLength(JSON.stringify(req));
  if (n > MAX_NATIVE_MESSAGE) fail(`the script and its lib files are ${n} bytes, over the ${MAX_NATIVE_MESSAGE} bytes one message to the browser can carry`);
  return req;
}
const tab = (s: string) => (/^\d+$/.test(s) ? Number(s) : s);
const say = (s: unknown, json = false) => console.log(clean(String(s), json));
const tabLine = (t: { id: number; url: string; title: string }) => `${t.id}\t${t.url}\t${String(t.title).replace(/\s+/g, ' ')}`;
const arg = (a: string[], i: number, usage: string) => a[i] ?? fail(`usage: da ${usage}`);

// Minimal flag parser: bool flags and value flags are listed; everything else is positional.
// Each flag typed by its kind: a bool flag is true or absent, a value flag a string or absent.
function flags<B extends string, V extends string = never>(a: string[], boolFlags: readonly B[], valFlags: readonly V[] = []) {
  const bool: readonly string[] = boolFlags, val: readonly string[] = valFlags;
  const pos: string[] = [];
  const f: Record<string, string | true> = {};
  for (let i = 1; i < a.length; i++) {
    const x = a[i]!;
    if (bool.includes(x)) f[x] = true;
    else if (val.includes(x)) f[x] = a[++i] ?? fail(`${x} needs a value`);
    else if (x.startsWith('--')) fail(`unknown flag: ${x}`);
    else pos.push(x);
  }
  return { pos, f: f as Partial<Record<B, true> & Record<V, string>> };
}

const summaryLine = (s: Summary) => `pushed ${s.pushed}, pulled ${s.pulled}, conflicts ${s.conflicts}, errors ${s.errors.length}`;

function readToken(): Promise<string> {
  if (!process.stdin.isTTY) return Promise.resolve(fs.readFileSync(0, 'utf8').trim());
  return new Promise((resolve) => {
    process.stderr.write('Sync token (hidden): ');
    let t = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (c: string) => {
      for (const ch of c) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stderr.write('\n');
          return resolve(t.trim());
        }
        if (ch === '\u0003') (process.stdin.setRawMode(false), process.exit(130));
        t = ch === '\u007f' || ch === '\u0008' ? t.slice(0, -1) : t + ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

function printGated(r: SyncReply): void {
  if (r.gated.length) say(`pulled but turned off (new or wider than your copy), review then \`da enable <id>\`:\n${r.gated.map((x) => `  ${x.id}: ${x.reasons.join('; ')}`).join('\n')}`);
}

// The extension of the chosen browser does the sync; this prints what it reports.
function printRun(r: SyncReply): void {
  const s = r.summary;
  if (!s) return say('still syncing; `da sync status` shows the result');
  console.log(summaryLine(s));
  printGated(r);
  for (const e of s.errors) console.error(clean(`  ${e}`));
  if (s.errors.length) process.exitCode = 1;
}

async function sync(a: string[]): Promise<void> {
  if (a[1] === undefined) return printRun((await call({ op: 'sync' })) as SyncReply);
  if (a[1] === 'status') {
    const r = (await call({ op: 'sync', action: 'status' })) as SyncReply;
    const st = r.status;
    say(st ? `last sync: ${new Date(st.time).toISOString()}${st.summary ? `  ${summaryLine(st.summary)}` : ''}${st.error ? `\nerror: ${st.error}` : ''}` : r.configured ? 'never synced' : 'never synced (not configured: da sync setup <url>)');
    printGated(r);
    if (r.conflicts.length) console.log(`conflicts (disabled copies of your local edits, keep one):\n${r.conflicts.map((i) => `  ${i}`).join('\n')}`);
    return;
  }
  if (a[1] === 'setup') {
    const url = checkUrl(arg(a, 2, 'sync setup <url>'));
    const token = await readToken();
    if (!token) fail('empty token');
    return printRun((await call({ op: 'sync', action: 'setup', url, token })) as SyncReply);
  }
  fail('usage: da sync [setup <url> | status]');
}

async function startBrowser(a: string[]): Promise<void> {
  const o: Record<string, string | undefined> = {};
  let app: string | undefined;
  for (let i = 1; i < a.length; i++) {
    if (a[i] === '--restart') o.restart = '1';
    else if (a[i] === '--hidden') o.hidden = '1';
    else if (['--install', '--port', '--bin', '--profile'].includes(a[i]!)) o[a[i]!.slice(2)] = a[++i] ?? fail(`${a[i - 1]} needs a value`);
    else if (!a[i]!.startsWith('--') && !app) app = a[i];
    else fail('usage: da start [app] [--restart] [--install <xpi>] [--port n] [--bin path]');
  }
  if (app === 'chrome') {
    if (a.length > (o.restart || o.hidden ? 3 : 2)) fail('usage: da start chrome [--restart | --hidden]');
    if (o.hidden) return (await import('./hidden.ts')).startHidden();
    return (await import('./chrome.ts')).startChrome({ restart: !!o.restart });
  }
  if (o.hidden) fail('--hidden is for chrome only: da start chrome --hidden');
  const port = o.port === undefined ? undefined : Number(o.port);
  if (port !== undefined && !(port > 0 && port < 65536)) fail('--port must be 1-65535');
  return (await import('../gecko/launch.ts')).start({ app, restart: !!o.restart, install: o.install, port, bin: o.bin, profile: o.profile });
}

async function runDoctor(a: string[]): Promise<void> {
  const hi = a.indexOf('--home');
  const home = path.resolve(hi > 0 ? (a[hi + 1] ?? fail('--home needs a value')) : os.homedir());
  const { doctor } = await import('./doctor.ts');
  const { installed, onPath } = await import('../gecko/apps.ts');
  const { readConfig } = await import('../gecko/config.ts');
  const { defaultProfile } = await import('../gecko/profile.ts');
  const regRead = process.platform === 'win32' ? (await import('./winreg.ts')).winreg.read : undefined;
  const cfg = readConfig();
  const r = await doctor({
    home,
    platform: process.platform,
    geckoApps: installed({ home, platform: process.platform, exists: fs.existsSync, onPath, env: process.env }),
    ports: Object.fromEntries(Object.entries(cfg).flatMap(([k, v]) => (v.port ? [[k, v.port]] : []))),
    exists: fs.existsSync,
    read: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } },
    profile: defaultProfile,
    sock: alive,
    status: async (b) => { try { return (await call({ op: 'status' }, b)) as never; } catch { return undefined; } },
    remote: (await import('../gecko/launch.ts')).defaultDeps().remote,
    node: compiled ? undefined : process.versions.node,
    daOnPath: !!onPath('da'),
    repoVersion: JSON.parse(fs.readFileSync(path.join(root, 'extension', 'package.json'), 'utf8')).version,
    syncConfigured: await (call({ op: 'sync', action: 'status' }).then((r) => (r as SyncReply).configured, () => undefined)), // undefined: no single connected browser to ask
    regRead,
    env: process.env,
    homeOpt: hi > 0,
  });
  console.log(r.lines.join('\n'));
  console.log(r.ok ? 'all good' : 'some checks failed; run the FIX commands above');
  if (!r.ok) process.exitCode = 1;
}

async function main(a: string[]): Promise<void> {
  const [cmd] = a;
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    case 'tabs': {
      const tabs = (await call({ op: 'tabs' })) as { id: number; url: string; title: string }[];
      for (const t of tabs) say(tabLine(t));
      return;
    }
    case 'eval': {
      const { pos, f } = flags(a, ['--main']);
      const code = arg(pos, 1, 'eval <tab> <code|-> [--main]');
      const result = await call({ op: 'eval', tab: tab(arg(pos, 0, 'eval <tab> <code|-> [--main]')), code: code === '-' ? fs.readFileSync(0, 'utf8') : code, main: f['--main'] });
      say(JSON.stringify(result) ?? 'undefined', true);
      return;
    }
    case 'shot': {
      const url = (await call({ op: 'shot', tab: tab(arg(a, 1, 'shot <tab> <out.png>')) })) as string;
      const m = /^data:image\/png;base64,(.*)$/s.exec(url);
      if (!m) return fail('extension did not return a PNG data URL');
      const out = arg(a, 2, 'shot <tab> <out.png>');
      fs.writeFileSync(out, Buffer.from(m[1]!, 'base64'));
      console.log(out);
      return;
    }
    case 'open': {
      const t = (await call({ op: 'open', url: arg(a, 1, 'open <url>') })) as { id: number; url: string; title: string };
      say(tabLine(t));
      return;
    }
    case 'close':
      await call({ op: 'close', tab: tab(arg(a, 1, 'close <tab>')) });
      return;
    case 'watch':
    case 'unwatch':
    case 'net':
    case 'req':
    case 'har':
    case 'console': {
      const { pos, f } = flags(a, ['--reload', '--all', '--json', '--raw', '--clear'], ['--grep']);
      const u = `${cmd} <tab>`;
      const t = tab(arg(pos, 0, u));
      if (cmd === 'watch' || cmd === 'unwatch') await call({ op: cmd, tab: t, ...(f['--reload'] ? { reload: true } : {}) });
      else if (cmd === 'net' || cmd === 'console') {
        const r = (await call({ op: cmd, tab: t, all: f['--all'], grep: f['--grep'], json: f['--json'], clear: f['--clear'], raw: f['--raw'] })) as string;
        if (r) say(r, !!f['--json']);
      } else if (cmd === 'req') {
        const n = Number(arg(pos, 1, 'req <tab> <n>'));
        if (!Number.isInteger(n)) fail('usage: da req <tab> <n>');
        say(await call({ op: 'req', tab: t, n, raw: f['--raw'] }));
      } else {
        const out = arg(pos, 1, 'har <tab> <out.har>');
        const har = (await call({ op: 'har', tab: t, raw: f['--raw'] })) as { log: { entries: unknown[] } };
        fs.writeFileSync(out, JSON.stringify(har));
        console.log(`${out}  ${har.log.entries.length} entries`);
      }
      return;
    }
    case 'device': {
      const u = `device <tab> ${DEVICE_MODES.join('|')}`;
      const t = tab(arg(a, 1, u));
      const mode = DEVICE_MODES.find((m) => m === a[2]);
      if (!mode || a.length > 3) return fail(`usage: da ${u}`);
      say(await call({ op: 'device', tab: t, mode }));
      return;
    }
    case 'inspect':
    case 'listeners':
    case 'ax':
    case 'sources':
    case 'source':
    case 'coverage': {
      const { pos, f } = flags(a, ['--ancestors'], ['--grep', '--lines']);
      const i = cmd === 'coverage' ? 1 : 0; // coverage <start|stop> <tab>
      const t = tab(arg(pos, i, `${cmd} <tab>`));
      const r = await call(
        cmd === 'listeners' ? { op: cmd, tab: t, selector: arg(pos, 1, 'listeners <tab> <selector>'), ancestors: f['--ancestors'] }
        : cmd === 'ax' ? { op: cmd, tab: t, selector: pos[1] }
        : cmd === 'source' ? { op: cmd, tab: t, query: arg(pos, 1, 'source <tab> <id|url>'), grep: f['--grep'], lines: f['--lines'] }
        : cmd === 'coverage' ? { op: cmd, tab: t, action: pos[0] === 'start' || pos[0] === 'stop' ? pos[0] : fail('usage: da coverage start|stop <tab>') }
        : { op: cmd, tab: t },
      );
      if (r) say(r);
      return;
    }
    case 'record': {
      const { pos, f } = flags(a, ['--reload', '--raw']);
      const u = 'record start <tab> [--reload] | stop <tab> [--raw]';
      const t = tab(arg(pos, 1, u));
      if (pos.length !== 2 || (pos[0] !== 'start' && pos[0] !== 'stop')) fail(`usage: da ${u}`);
      return say(await call(pos[0] === 'start' ? { op: 'record', tab: t, action: 'start', reload: f['--reload'] } : { op: 'record', tab: t, action: 'stop', raw: f['--raw'] }));
    }
    case 'trace': {
      const { pos, f } = flags(a, ['--raw'], ['--at', '--xhr', '--event']);
      const t = tab(arg(pos, 1, 'trace start|stop <tab>'));
      if (pos[0] === 'stop') return say(await call({ op: 'trace', tab: t, action: 'stop', raw: f['--raw'] }));
      const u = 'usage: da trace start <tab> --at <script>:<line>:<col> <expr> | --xhr <url part> | --event <type>';
      if (pos[0] !== 'start' || [f['--at'], f['--xhr'], f['--event']].filter(Boolean).length !== 1 || (f['--at'] ? pos.length !== 3 : pos.length !== 2)) fail(u);
      let on: TraceOn;
      if (f['--at']) {
        parsePoint(f['--at']);
        const exprs = splitExprs(pos[2]!);
        // compiled only: a broken expression would make the breakpoint silently never record
        for (const e of exprs) try { new vm.Script(`(${e}\n)`); } catch (err) { fail(`not a JavaScript expression: ${e} (${errMsg(err)})`); }
        on = { at: f['--at'], exprs };
      } else on = f['--xhr'] ? { xhr: f['--xhr'] } : { event: f['--event']! };
      say(await call({ op: 'trace', tab: t, action: 'start', on }));
      return;
    }
    case 'click':
    case 'type':
    case 'key':
    case 'nav':
    case 'wait': {
      const u = {
        click: 'click <tab> <selector>', type: 'type <tab> <selector> <text|->', key: 'key <tab> <key>',
        nav: 'nav <tab> <url>', wait: 'wait <tab> <selector> [ms]',
      }[cmd];
      const t = tab(arg(a, 1, u));
      const x = arg(a, 2, u);
      let ms: number | undefined;
      if (cmd === 'wait' && a[3] !== undefined) {
        ms = Number(a[3]);
        if (!(ms > 0)) fail(`usage: da ${u}`);
      }
      const r: any = await call(
        cmd === 'click' ? { op: cmd, tab: t, selector: x }
        : cmd === 'type' ? { op: cmd, tab: t, selector: x, text: arg(a, 3, u) === '-' ? readInput('-') : a[3] }
        : cmd === 'key' ? { op: cmd, tab: t, key: x }
        : cmd === 'nav' ? { op: cmd, tab: t, url: x }
        : { op: cmd, tab: t, selector: x, ms },
      );
      if (cmd === 'nav') say(`${r.url}\t${r.title}`);
      else if (cmd === 'wait') console.log(r.found ? `found ${r.ms} ms` : `timeout ${r.ms} ms`);
      else if (r != null) say(r);
      return;
    }
    case 'net-diff': {
      const load = (f: string): any[] => {
        const v = JSON.parse(fs.readFileSync(f, 'utf8'));
        return Array.isArray(v) ? v : fail(`${f}: not a \`da net --json\` array`);
      };
      console.log(formatDiff(diffCaptures(load(arg(a, 1, 'net-diff <a.json> <b.json>')), load(arg(a, 2, 'net-diff <a.json> <b.json>')))));
      return;
    }
    case 'start':
      return startBrowser(a);
    case 'doctor':
      return runDoctor(a);
    case 'sync':
      return sync(a);
    case 'ls':
      for (const s of (await call({ op: 'ls' })) as LsEntry[]) say(`${s.id}\t${s.enabled ? 'enabled' : 'disabled'}\t${s.name}${s.description ? `\t${s.description}` : ''}`);
      return;
    case 'cat': {
      const c = (await call({ op: 'cat', script: arg(a, 1, 'cat <id>') })) as string;
      process.stdout.write(process.stdout.isTTY ? clean(c) : c);
      return;
    }
    case 'write': {
      const u = 'write <id> <file|->';
      const src = arg(a, 2, u);
      const code = readInput(src);
      const files = src === '-' ? undefined : libFiles(code, path.dirname(src));
      await call(checkSize({ op: 'write', script: arg(a, 1, u), code, ...(files ? { files } : {}) }));
      const p = parseHeader(code);
      if (p.ok && blindUnsafeWindow(p.meta)) console.error(`note: ${UNSAFE_WINDOW_NOTE}`);
      return;
    }
    case 'review': {
      const u = 'review <id> safe|caution|risky <note>';
      const script = arg(a, 1, u);
      const verdict = arg(a, 2, u);
      const note = a.slice(3).join(' ').trim();
      if (!(VERDICTS as readonly string[]).includes(verdict) || !note) fail(`usage: da ${u}`);
      await call({ op: 'review', script, verdict, note });
      return;
    }
    case 'enable':
    case 'disable':
    case 'rm':
      await call({ op: cmd, script: arg(a, 1, `${cmd} <id>`) });
      return;
    case 'version': {
      const u = 'version <id> [new <file|-> [note] [--by <name>] | use <n>]';
      const script = arg(a, 1, u);
      if (a[2] === 'new') {
        const bi = a.indexOf('--by');
        const by = bi > 3 ? (a[bi + 1] ?? fail('--by needs a value')) : undefined;
        const note = a.slice(4).filter((_, i) => bi < 0 || (i + 4 !== bi && i + 4 !== bi + 1)).join(' ').trim();
        const code = readInput(arg(a, 3, u));
        return void console.log(`version ${await call(checkSize({ op: 'version', script, new: { code, ...(note ? { note } : {}), ...(by ? { by } : {}) } }))}`);
      }
      if (a[2] === 'use') {
        await call({ op: 'version', script, use: Number(arg(a, 3, u)) });
        return;
      }
      if (a[2] !== undefined) fail(`usage: da ${u}`);
      const v = (await call({ op: 'version', script })) as Versions | null;
      if (!v) return void console.log(`${script} has no versions`);
      for (const x of v.list) console.log(`${x.n === v.active ? '*' : ' '} ${x.n}\t${x.at.slice(0, 10)}${x.by ? `\t${x.by}` : ''}${x.note ? `\t${x.note}` : ''}`);
      return;
    }
    default:
      fail(`unknown command: ${cmd} (try: da help)`);
  }
}

function takeBrowser(a: string[]): string[] {
  const i = a.indexOf('--browser');
  const v = i >= 0 ? a[i + 1] : process.env.DA_BROWSER;
  if (i >= 0) a = a.filter((_, j) => j !== i && j !== i + 1);
  if (v === undefined || v === '') return a;
  if (!(endpoint.BROWSERS as readonly string[]).includes(v)) fail(`--browser must be one of: ${endpoint.BROWSERS.join(', ')}`);
  wanted = v as endpoint.Browser;
  return a;
}

Promise.resolve().then(() => main(takeBrowser(process.argv.slice(2)))).catch((e) => {
  console.error(clean(`da: ${errMsg(e).split('\n')[0]}`));
  if (isBug(e)) console.error(clean(String((e as Error).stack)));
  process.exit(1);
});
