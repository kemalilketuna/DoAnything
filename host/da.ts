#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DRAIN_MS } from '../shared/capture.ts';
import { DEVICE_MODES } from '../shared/device.ts';
import { diffCaptures, formatDiff } from '../shared/netdiff.ts';
import * as endpoint from './endpoint.ts';
import { blindUnsafeWindow, parseHeader, UNSAFE_WINDOW_NOTE, VERDICTS } from '../shared/userscript.ts';
import { checkUrl, type Summary, type SyncReply } from '../shared/sync.ts';
import { clean } from '../shared/clean.ts';
import { errMsg, isBug } from '../shared/error.ts';
import { createLineDecoder } from '../shared/framing.ts';
import { tabMatches } from '../shared/page.ts';
import { checkLabel, type Profile } from '../shared/profile.ts';
import { MAX_FILE } from '../shared/store.ts';
import { parsePoint, splitExprs, type TraceOn } from '../shared/trace.ts';
import { isLocalRequire } from '../shared/userscript.ts';
import { MAX_NATIVE_MESSAGE } from './assets.ts';
import { compiled, root } from './layout.ts';
import type { Status } from './doctor.ts';
import type { Manifest } from './capture.ts';
import type { ExtensionRequest, LsEntry, Versions, Without } from '../shared/protocol.ts';

const HELP = `da - DoAnything CLI
  da profiles                  list the connected browser profiles: browser<TAB>label<TAB>id
  da profile name <label>      rename the profile (its label is the signed-in account until then)
  da tabs                      list tabs: id<TAB>url<TAB>title; with several profiles connected, of all of them, and <TAB>browser/label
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
  da capture start <tab> <dir> [--reload]
                               write every network and console event of the tab to disk until stop, without the limits of da net (1000) and
                               da console (500) and without the 15 minutes: <dir> is made new, with events.jsonl and manifest.json (secrets masked)
  da capture stop <tab>        end it and print the manifest; exit code 1 when it is incomplete (tab closed, Cancel, disk full)
  da capture status <tab>      print the manifest of the running (or last) capture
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
  da awake <tab> [off]         a background tab goes on as if it were in front (else Chrome slows its timers and stops its animations),
                               until off (Chrome only; attaches the debugger and uses more CPU)
  da start [zen|firefox|firefox-developer-edition|nightly] [--restart] [--install <xpi>] [--port n] [--bin path]
                               start the browser with remote control (needed for nav, shot... on Zen/Firefox); --port is for Windows only
  da start chrome [--restart]  start Chrome without the "started debugging this browser" bar (for every extension)
  da ls                        list scripts: id<TAB>enabled|disabled<TAB>name
  da cat <id>                  print a script
  da write <id> <file|->       write a script (validated); - reads stdin
  da enable|disable|rm <id>    enable, disable or delete a script
  da version <id>              list its versions (* runs); a script has none until one is made
  da version <id> new <file|-> [note] [--by <name>]  save the code as a new version and run it (only when asked for one); --by: who made it
  da version <id> use <n>      run version n again (da write edits the version that runs)
  da review <id> safe|caution|risky <note>  record your security verdict on a script from a link (shown to the user)
  da sync                      sync scripts with your server once: pushed/pulled/conflicts
  da sync setup <url> [--space <name>]
                               configure the server in the profile (token read from stdin or prompted, never argv), then sync;
                               --space: share the scripts of that space (default: a space of this profile's own)
  da sync leave                stop syncing in this profile; its scripts stay, nothing changes on the server
  da sync status               the space, last sync time/result/error and open <id>-conflict scripts
  da doctor [--home <dir>]     check every link (read-only): ✓/✗ per browser, with the fix command
  --profile <label|id>         (anywhere, or env DA_PROFILE) pick the profile when several are connected: its label, a part of it, or its id
                               (a tab open in one profile only finds its own)
  --browser chrome|edge|brave|zen|firefox  (anywhere, or env DA_BROWSER) pick the browser, when a profile of several is connected`;

class Fail extends Error {}
const fail = (m: string): never => {
  throw new Fail(m);
};

let wanted: { browser?: endpoint.Browser; profile?: string } = {}; // --browser and --profile (or their env), set once by takeChoice
const notConnected = (b?: string) => `DoAnything is not connected to ${b ?? 'a browser'}: run "da doctor"`;
class Gone extends Fail {} // nothing listens there: a closed browser, or a crashed host's leftover

// A connected browser profile. `id` is '' while we cannot name it (an older extension, a socket that is not ours): --profile never picks it.
type Conn = { browser: endpoint.Browser; path: string } & Profile;
const nameOf = (c: Conn) => `${c.browser}/${c.label}`;
const names = (c: Conn[]) => c.map((x) => (x.id ? `${nameOf(x)} [${x.id}]` : nameOf(x))).join(', ');

async function connections(): Promise<Conn[]> {
  const all = await Promise.all(
    endpoint.sockets().map(async ({ browser, path }): Promise<Conn[]> => {
      try {
        const { profile } = await exchange(path, undefined, 2000);
        return [{ browser, path, ...(profile ?? { id: '', label: '(older extension, reload it)' }) }];
      } catch (e) {
        return e instanceof Gone ? [] : [{ browser, path, id: '', label: '(not answered by this DoAnything host)' }];
      }
    }),
  );
  return all.flat();
}

// The connected profiles that --browser and --profile leave; at least one.
async function candidates(): Promise<Conn[]> {
  const up = (await connections()).filter((c) => !wanted.browser || c.browser === wanted.browser);
  if (!up.length) {
    endpoint.sockPath('firefox', process.platform, '00000000'); // says so when no host can listen in this folder
    fail(notConnected(wanted.browser));
  }
  if (wanted.profile === undefined) return up;
  const q = wanted.profile.toLowerCase();
  const named = up.filter((c) => c.id);
  const exact = named.filter((c) => c.id === q || c.label.toLowerCase() === q);
  const hits = exact.length ? exact : named.filter((c) => c.label.toLowerCase().includes(q));
  if (hits.length === 1) return hits;
  return fail(hits.length ? `--profile ${wanted.profile} fits several profiles (${names(hits)}): use the id` : `no connected profile fits --profile ${wanted.profile} (connected: ${names(up)})`);
}

// The one profile a request goes to, never a guess: a wrong one is another account. A tab open in one profile only names it.
async function pick(tab?: number | string): Promise<Conn> {
  const up = await candidates();
  if (up.length === 1) return up[0]!;
  if (tab !== undefined) {
    const lists = await Promise.all(up.map((c) => ask(c, { op: 'tabs' }).catch(() => null))) as ({ id: number; url?: string }[] | null)[];
    const has = up.filter((_, i) => lists[i]?.some((t) => (typeof tab === 'number' ? t.id === tab : tabMatches(t.url, tab))));
    if (has.length > 1) fail(`tab ${tab} fits tabs in several profiles (${names(has)}): pass --profile <name>`);
    if (has.length === 1 && lists.every(Boolean)) return has[0]!; // one that did not answer may have it too
  }
  return fail(`several profiles are connected (${names(up)}): pass --profile <name> or --browser <name>`);
}

// For ops an extension from before profiles does not know: it would take `sync leave` for a plain sync.
async function pickCurrent(): Promise<Conn> {
  const c = await pick();
  return c.id ? c : fail(`${nameOf(c)}: this needs the current extension and host; reload the extension in the browser's extensions page`);
}

const timeoutMs = endpoint.requestTimeoutMs() + 2000;
type Request = Without<ExtensionRequest, 'id'>;

const call = async (req: Request): Promise<unknown> => ask(await pick('tab' in req ? req.tab : undefined), req);
const ask = async (c: Conn, req: Request): Promise<unknown> => (await exchange(c.path, req, req.op === 'capture' ? timeoutMs + DRAIN_MS : timeoutMs)).result;

// One connection to a host: it proves itself and names its profile, then answers `req`, if any.
function exchange(path: string, req: Request | undefined, ms: number): Promise<{ profile?: Profile; result?: unknown }> {
  const key = endpoint.hostKey();
  if (!key) return Promise.reject(new Gone(notConnected()));
  const nonce = crypto.randomBytes(16).toString('hex');
  const want = Buffer.from(endpoint.proof(key, nonce));
  return new Promise((resolve, reject) => {
    const sock = net.connect(path);
    let trusted = false;
    const timer = setTimeout(() => (sock.destroy(), reject(new Fail('timeout waiting for the host'))), ms);
    const done = (f: () => void) => (clearTimeout(timer), sock.destroy(), f());
    sock.setEncoding('utf8');
    // Nothing of the request goes out until the other end proves it holds our host key.
    sock.on('connect', () => sock.write(JSON.stringify({ hello: nonce }) + '\n'));
    const lines = createLineDecoder((line) => {
      if (trusted) {
        const r = JSON.parse(line);
        done(() => (r.ok ? resolve({ result: r.result }) : reject(new Fail(String(r.error)))));
        return true;
      }
      let got: { proof?: unknown; profile?: Profile } | undefined;
      try { got = JSON.parse(line); } catch {}
      const g = Buffer.from(typeof got?.proof === 'string' ? got.proof : '');
      if (g.length !== want.length || !crypto.timingSafeEqual(g, want)) {
        done(() => reject(new Fail(`${path} is not answered by this DoAnything host (an older host, or another program); reload the extension to restart it, then run "da doctor"`)));
        return true;
      }
      if (!req) {
        done(() => resolve({ profile: got?.profile }));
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
    sock.on('error', (e: NodeJS.ErrnoException) => done(() => reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Gone(notConnected(wanted.browser)) : new Fail(e.message))));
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
    if (r.space) say(`space: ${r.space}`);
    say(st ? `last sync: ${new Date(st.time).toISOString()}${st.summary ? `  ${summaryLine(st.summary)}` : ''}${st.error ? `\nerror: ${st.error}` : ''}` : r.configured ? 'never synced' : 'never synced (not configured: da sync setup <url>)');
    printGated(r);
    if (r.conflicts.length) console.log(`conflicts (disabled copies of your local edits, keep one):\n${r.conflicts.map((i) => `  ${i}`).join('\n')}`);
    return;
  }
  if (a[1] === 'setup') {
    const { pos, f } = flags(a, [], ['--space']);
    const url = checkUrl(arg(pos, 1, 'sync setup <url> [--space <name>]'));
    const c = await pickCurrent();
    const token = await readToken();
    if (!token) fail('empty token');
    const r = (await ask(c, { op: 'sync', action: 'setup', url, token, space: f['--space'] })) as SyncReply;
    say(`space: ${r.space}`);
    if (r.spaces?.length) say(`other spaces on this server (to share one's scripts: da sync setup <url> --space <name>):\n${r.spaces.map((s) => `  ${s.name}  ${s.scripts} scripts`).join('\n')}`);
    return printRun(r);
  }
  if (a[1] === 'leave') {
    await ask(await pickCurrent(), { op: 'sync', action: 'leave' });
    return console.log('this profile no longer syncs; its scripts stay');
  }
  fail('usage: da sync [setup <url> [--space <name>] | leave | status]');
}

async function startBrowser(a: string[]): Promise<void> {
  const o: Record<string, string | undefined> = {};
  let app: string | undefined;
  for (let i = 1; i < a.length; i++) {
    if (a[i] === '--restart') o.restart = '1';
    else if (['--install', '--port', '--bin', '--profile'].includes(a[i]!)) o[a[i]!.slice(2)] = a[++i] ?? fail(`${a[i - 1]} needs a value`);
    else if (!a[i]!.startsWith('--') && !app) app = a[i];
    else fail('usage: da start [app] [--restart] [--install <xpi>] [--port n] [--bin path]');
  }
  if (app === 'chrome') {
    if (a.length > (o.restart ? 3 : 2)) fail('usage: da start chrome [--restart]');
    return (await import('./chrome.ts')).startChrome({ restart: !!o.restart });
  }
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
  const up = await connections();
  const r = await doctor({
    home,
    platform: process.platform,
    geckoApps: installed({ home, platform: process.platform, exists: fs.existsSync, onPath, env: process.env }),
    ports: Object.fromEntries(Object.entries(cfg).flatMap(([k, v]) => (v.port ? [[k, v.port]] : []))),
    exists: fs.existsSync,
    read: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } },
    profile: defaultProfile,
    profiles: async (b) => Promise.all(up.filter((c) => c.browser === b).map(async (c) => ({ label: c.label, status: (await ask(c, { op: 'status' }).catch(() => undefined)) as Status | undefined }))),
    remote: (await import('../gecko/launch.ts')).defaultDeps().remote,
    node: compiled ? undefined : process.versions.node,
    daOnPath: !!onPath('da'),
    repoVersion: JSON.parse(fs.readFileSync(path.join(root, 'extension', 'package.json'), 'utf8')).version,
    syncConfigured: await (call({ op: 'sync', action: 'status' }).then((r) => (r as SyncReply).configured, () => undefined)), // undefined: no single connected profile to ask
    regRead,
    env: process.env,
    homeOpt: hi > 0,
  });
  for (const l of r.lines) say(l);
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
      const up = await candidates();
      const lists = await Promise.allSettled(up.map((c) => ask(c, { op: 'tabs' }) as Promise<{ id: number; url: string; title: string }[]>));
      for (const [i, l] of lists.entries()) {
        if (l.status === 'fulfilled') for (const t of l.value) say(up.length > 1 ? `${tabLine(t)}\t${nameOf(up[i]!)}` : tabLine(t));
        else if (up.length === 1) throw l.reason;
        else (console.error(clean(`da: ${nameOf(up[i]!)}: ${errMsg(l.reason)}`)), (process.exitCode = 1));
      }
      return;
    }
    case 'profiles':
      for (const c of await candidates()) say(`${c.browser}\t${c.label}\t${c.id || '-'}`);
      return;
    case 'profile':
      if (a[1] !== 'name' || a[2] === undefined || a.length > 3) fail('usage: da profile name <label>');
      await ask(await pickCurrent(), { op: 'profile', name: checkLabel(a[2]!) });
      return;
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
    case 'awake': {
      const t = tab(arg(a, 1, 'awake <tab> [off]'));
      if (a.length > 3 || (a[2] !== undefined && a[2] !== 'off')) return fail('usage: da awake <tab> [off]');
      say(await call({ op: 'awake', tab: t, on: a[2] !== 'off' }));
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
    case 'capture': {
      const { pos, f } = flags(a, ['--reload']);
      const u = 'capture start <tab> <dir> [--reload] | stop <tab> | status <tab>';
      const [action] = pos;
      const t = tab(arg(pos, 1, u));
      if ((action !== 'start' && action !== 'stop' && action !== 'status') || pos.length !== (action === 'start' ? 3 : 2)) return fail(`usage: da ${u}`);
      const m = (await call(action === 'start' ? { op: 'capture', tab: t, action, dir: path.resolve(pos[2]!), reload: f['--reload'] } : { op: 'capture', tab: t, action })) as Manifest;
      say(JSON.stringify(m, null, 2), true);
      if (action === 'stop' && m.status !== 'complete') process.exitCode = 1;
      return;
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

function takeChoice(a: string[]): string[] {
  const take = (flag: string, env: string | undefined) => {
    const i = a.indexOf(flag);
    if (i < 0) return env || undefined;
    const v = a[i + 1] || fail(`${flag} needs a value`);
    a = a.filter((_, j) => j !== i && j !== i + 1);
    return v;
  };
  const b = take('--browser', process.env.DA_BROWSER);
  if (b && !(endpoint.BROWSERS as readonly string[]).includes(b)) fail(`--browser must be one of: ${endpoint.BROWSERS.join(', ')}`);
  wanted = { browser: b as endpoint.Browser | undefined };
  if (a[0] !== 'start') wanted.profile = take('--profile', process.env.DA_PROFILE); // `da start --profile` is the browser's profile folder
  return a;
}

Promise.resolve().then(() => main(takeChoice(process.argv.slice(2)))).catch((e) => {
  console.error(clean(`da: ${errMsg(e).split('\n')[0]}`));
  if (isBug(e)) console.error(clean(String((e as Error).stack)));
  process.exit(1);
});
