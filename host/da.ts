#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { diffCaptures, formatDiff } from '../shared/netdiff.ts';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';
import { blindUnsafeWindow, parseHeader, UNSAFE_WINDOW_NOTE, VERDICTS, writeHeader } from '../shared/userscript.ts';
import { checkUrl, conflictIds, gatedList, syncConfigured, lockedSync, readStatus, writeConfig, type Summary } from './sync.ts';
import { clean } from '../shared/clean.ts';
import { errMsg, isBug } from '../shared/error.ts';
import { createLineDecoder } from '../shared/framing.ts';
import type { ExtensionRequest, Without } from '../shared/protocol.ts';

const HELP = `da - DoAnything CLI
  da tabs                      list tabs: id<TAB>url<TAB>title
  da eval <tab> <code|-> [--main]  run JS in a tab (number = tab id, else host+path text such as youtube.com or github.com/foo; must match one tab); - reads stdin;
                               --main runs in the page's own world (page globals visible)
  da shot <tab> <out.png>      screenshot a tab to a PNG file
  da open <url>                open a URL in a background tab, wait for load: id<TAB>url<TAB>title
  da close <tab>               close a tab (never a window)
  da activate <tab>            bring an existing tab to the foreground
  da watch <tab> [--reload]    start capturing network + console (attaches the debugger; always unwatch after)
  da unwatch <tab>             stop capturing, detach, drop the log
  da record <tab> <directory> [--reload] [--max-bytes n] [--metadata-only]
                               start a private durable recording; --metadata-only is available in Firefox and Zen
  da record-stop <tab>         flush recording and detach; fails if evidence is incomplete
  da record-status <tab>       recording receipt (archive files remain after unwatch)
  da net <tab> [--all] [--grep <re>] [--json] [--raw]
                               requests: n METHOD status type ms size url <- initiator (API traffic unless --all)
  da req <tab> <n> [--raw]     one request in full: headers, bodies, timing, initiator, WS frames (credential headers, secret URL params, userinfo and location/referer URLs redacted)
  da har <tab> <out.har> [--raw]  export the log as HAR 1.2
  da net-diff <a.json> <b.json>  compare two "da net --json" captures: + added, - removed, ~ changed (no host needed)
  da console <tab> [--clear] [--raw] console output and uncaught errors since watch
  da inspect <tab>             page summary: frames, scripts, storage keys, cookie names, service workers, resources
  da listeners <tab> <selector> [--ancestors]  event listeners of an element (and ancestors, window)
  da ax <tab> [selector]       accessibility tree (compact)
  da sources <tab>             scripts: id url length sourceMap
  da source <tab> <id|url> [--grep <re>] [--lines a:b]  script text (default first 200 lines) or grep hits
  da coverage start|stop <tab> functions that ran between start and stop
  da click <tab> <selector>    trusted mouse click at the element's center (scrolls into view; errors if hidden or covered)
  da type <tab> <selector> <text|->  focus the element and insert text (- reads stdin); prints the element value
  da key <tab> <key>           press a key: Enter, Escape, Tab, Backspace, Delete, Arrow*, Home, End, PageUp, PageDown, Space, or a char
  da nav <tab> <url>           navigate (http(s) or about:blank), wait for load: url<TAB>title
  da wait <tab> <selector> [ms]  wait for an element to exist (default 5000 ms): found|timeout <ms>
  da start [zen|firefox|firefox-developer-edition|nightly] [--restart] [--install <xpi>] [--port n] [--bin path]
                               start the browser with remote control (needed for watch, net, shot... on Zen/Firefox)
  da ls                        list scripts: id<TAB>enabled|disabled<TAB>name
  da cat <id>                  print a script
  da write <id> <file|->       write a script (validated); - reads stdin
  da enable|disable|rm <id>    enable, disable or delete a script
  da version <id>              list its versions (* runs); a script has none until one is made
  da version <id> new <file|-> [note] [--by <name>]  save the code as a new version and run it (only when asked for one); --by: who made it
  da version <id> use <n>      run version n again (da write edits the version that runs)
  da review <id> safe|caution|risky <note>  record your security verdict on a script from a link (shown to the user)
  da sync                      sync scripts with your server once: pushed/pulled/conflicts
  da sync setup <url>          configure the server (token read from stdin or prompted, never argv), then sync
  da sync status               last sync time/result/error and open <id>-conflict scripts
  da doctor [--home <dir>]     check every link (read-only): ✓/✗ per browser, with the fix command
  --browser chrome|edge|brave|zen|firefox  (anywhere, or env DA_BROWSER) pick the browser when several are connected`;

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

async function pickBrowser(want: endpoint.Browser | undefined): Promise<endpoint.Browser> {
  if (want) return (await alive(want)) ? want : fail(notConnected(want));
  const up = (await Promise.all(endpoint.BROWSERS.map(async (b) => ((await alive(b)) ? b : null)))).filter((b) => b !== null);
  if (up.length > 1) fail(`several browsers are connected (${up.join(', ')}): pass --browser <name>`);
  return up[0] ?? fail(notConnected());
}

const timeoutMs = endpoint.requestTimeoutMs() + 2000;

async function call(req: Without<ExtensionRequest, 'id'> | import('../shared/protocol.ts').RecordingRequest, browser = wanted): Promise<unknown> {
  const b = await pickBrowser(browser);
  const path = endpoint.sockPath(b);
  const key = endpoint.hostKey() ?? fail(notConnected(b));
  const nonce = crypto.randomBytes(16).toString('hex');
  const want = Buffer.from(endpoint.proof(key, nonce));
  return new Promise((resolve, reject) => {
    const sock = net.connect(path);
    let trusted = false;
    const timer = setTimeout(() => (sock.destroy(), reject(new Fail('timeout waiting for the host'))), req.op.startsWith('record') ? 65_000 : timeoutMs);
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

function printGated(): void {
  const g = gatedList();
  if (g.length) say(`pulled but turned off (new or wider than your copy), review then \`da enable <id>\`:\n${g.map((x) => `  ${x.id}: ${x.reasons.join('; ')}`).join('\n')}`);
}

async function runSync(): Promise<void> {
  const s = (await lockedSync()) ?? fail('another sync is already running');
  console.log(summaryLine(s));
  printGated();
  for (const e of s.errors) console.error(clean(`  ${e}`));
  if (s.errors.length) process.exitCode = 1;
}

async function sync(a: string[]): Promise<void> {
  if (a[1] === undefined) return runSync();
  if (a[1] === 'status') {
    const st = readStatus();
    say(st ? `last sync: ${new Date(st.time).toISOString()}${st.summary ? `  ${summaryLine(st.summary)}` : ''}${st.error ? `\nerror: ${st.error}` : ''}` : 'never synced');
    printGated();
    const c = conflictIds(store.list().map((s) => s.id));
    if (c.length) console.log(`conflicts (disabled copies of your local edits, keep one):\n${c.map((i) => `  ${i}`).join('\n')}`);
    return;
  }
  if (a[1] === 'setup') {
    const url = checkUrl(arg(a, 2, 'sync setup <url>'));
    const token = await readToken();
    if (!token) fail('empty token');
    writeConfig({ url, token });
    return runSync();
  }
  fail('usage: da sync [setup <url> | status]');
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
    ports: Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, v.port])),
    exists: fs.existsSync,
    read: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } },
    profile: defaultProfile,
    sock: alive,
    status: async (b) => { try { return (await call({ op: 'status' }, b)) as never; } catch { return undefined; } },
    remote: (await import('../gecko/launch.ts')).defaultDeps().remote,
    node: process.versions.node,
    daOnPath: !!onPath('da'),
    repoVersion: JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'extension', 'package.json'), 'utf8')).version,
    syncConfigured: syncConfigured(),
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
    case 'activate':
      await call({ op: cmd, tab: tab(arg(a, 1, `${cmd} <tab>`)) });
      return;
    case 'record': {
      const { pos, f } = flags(a, ['--reload', '--metadata-only'], ['--max-bytes']);
      const r = await call({ op: cmd, tab: tab(arg(pos, 0, 'record <tab> <directory>')), directory: path.resolve(arg(pos, 1, 'record <tab> <directory>')), reload: !!f['--reload'], metadataOnly: !!f['--metadata-only'], ...(f['--max-bytes'] ? { maxBytes: Number(f['--max-bytes']) } : {}) });
      say(JSON.stringify(r), true);
      return;
    }
    case 'record-stop':
    case 'record-status': {
      const r = await call({ op: cmd, tab: tab(arg(a, 1, `${cmd} <tab>`)) }) as { status?: string } | null;
      say(JSON.stringify(r), true);
      if (cmd === 'record-stop' && r?.status !== 'complete') process.exitCode = 1;
      return;
    }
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
      for (const s of store.list()) {
        const name = /^\s*\/\/\s*@name\s+(.*?)\s*$/m.exec(s.code)?.[1] ?? '';
        const desc = /^\s*\/\/\s*@description\s+(.*?)\s*$/m.exec(s.code)?.[1] ?? '';
        say(`${s.id}\t${s.enabled ? 'enabled' : 'disabled'}\t${name}${desc ? `\t${desc}` : ''}`);
      }
      return;
    case 'cat': {
      const c = store.read(arg(a, 1, 'cat <id>')).code;
      process.stdout.write(process.stdout.isTTY ? clean(c) : c);
      return;
    }
    case 'write': {
      const code = readInput(arg(a, 2, 'write <id> <file|->'));
      store.write(arg(a, 1, 'write <id> <file|->'), code);
      const p = parseHeader(code);
      if (p.ok && blindUnsafeWindow(p.meta)) console.error(`note: ${UNSAFE_WINDOW_NOTE}`);
      return;
    }
    case 'review': {
      const u = 'review <id> safe|caution|risky <note>';
      const id = arg(a, 1, u);
      const verdict = arg(a, 2, u);
      const note = a.slice(3).join(' ').trim();
      if (!(VERDICTS as readonly string[]).includes(verdict) || !note) fail(`usage: da ${u}`);
      store.write(id, writeHeader(store.read(id).code, { review: `${verdict} ${note}` }));
      return;
    }
    case 'enable':
    case 'disable':
      store.setEnabled(arg(a, 1, `${cmd} <id>`), cmd === 'enable');
      return;
    case 'rm':
      store.remove(arg(a, 1, 'rm <id>'));
      return;
    case 'version': {
      const u = 'version <id> [new <file|-> [note] [--by <name>] | use <n>]';
      const id = arg(a, 1, u);
      if (a[2] === 'new') {
        const bi = a.indexOf('--by');
        const by = bi > 3 ? (a[bi + 1] ?? fail('--by needs a value')) : undefined;
        const note = a.slice(4).filter((_, i) => bi < 0 || (i + 4 !== bi && i + 4 !== bi + 1)).join(' ').trim();
        return void console.log(`version ${store.newVersion(id, readInput(arg(a, 3, u)), note || undefined, by)}`);
      }
      if (a[2] === 'use') return store.useVersion(id, Number(arg(a, 3, u)));
      if (a[2] !== undefined) fail(`usage: da ${u}`);
      store.read(id);
      const v = store.versions(id);
      if (!v) return void console.log(`${id} has no versions`);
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
