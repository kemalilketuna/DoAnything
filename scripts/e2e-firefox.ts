#!/usr/bin/env node
// End-to-end in a real Zen (temp profile, temp DOANYTHING_HOME; the DevTools server is a socket in its data dir).
// Zen looks for native manifests in the user's real folder whatever $HOME is, so the test Zen is told, in its own memory and before
// the extension is installed, to look in the temp home. Nothing outside the temp dir is written: safe beside the user's Zen.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { HOST_NAME } from '../shared/constants.ts';
import { dataDirIn } from '../shared/home.ts';
import { APPS } from '../gecko/apps.ts';
import { geckoManifestDir } from '../host/layout.ts';
import { click } from '../gecko/input.ts';
import { connectRdp } from '../gecko/rdp.ts';
import { createGecko, type Tab } from '../gecko/session.ts';
import { check, eq, results, sleep, until } from './harness.ts';
import { captureScenario } from './capture-scenario.ts';
import { recordScenario } from './record-scenario.ts';

const repo = path.resolve(import.meta.dirname, '..');
const mac = process.platform === 'darwin';
const tmp = fs.mkdtempSync('/tmp/daff-');
const home = path.join(tmp, 'h');
const profile = path.join(tmp, 'p');
const dataDir = dataDirIn(home);
const execP = promisify(execFile);
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

let zenPid: number | undefined;
let cleaned = false;

const procs = () => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').flatMap((l) => {
  const m = /^\s*(\d+)\s+(.*)$/.exec(l);
  return m ? [{ pid: Number(m[1]), cmd: m[2]! }] : [];
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Zen may relaunch itself with a plain command line, so the only identity of our Zen is the pid holding its .parentlock.
const lockPid = () => {
  try { return Number(execFileSync('lsof', ['-t', path.join(profile, '.parentlock')], { encoding: 'utf8' }).split('\n')[0]) || undefined; } catch { return undefined; }
};

function stopZen() {
  const pid = lockPid() ?? zenPid; // re-read: a relaunch changes the pid; lockPid() is empty once Zen is gone
  zenPid = undefined;
  if (!pid || !alive(pid) || lockPid() !== pid) return;
  console.log(`kill SIGTERM ${pid} (holds ${profile}/.parentlock)`);
  process.kill(pid, 'SIGTERM');
  for (let t = 0; t < 5000 && alive(pid); t += 100) sleepSync(100);
  if (alive(pid)) { console.log(`kill SIGKILL ${pid}`); process.kill(pid, 'SIGKILL'); sleepSync(500); }
}

function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { stopZen(); } catch (e) { console.log(`stop zen: ${e}`); }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => (cleanup(), process.exit(130)));
process.on('uncaughtException', (e) => (console.error(e), cleanup(), process.exit(1)));
process.on('exit', cleanup);



const COOKIE_VAL = 'cookieval-s3cr3t';
const TPAGE = `<!doctype html><title>T Page</title><meta charset=utf-8><meta name=viewport content="width=device-width">
<button id="btn">Press me</button>
<input id="inp" aria-label="Name field">
<form id="f"><input id="fi" name="q"></form>
<div id="hid" style="display:none">hidden</div>
<script>
localStorage.setItem('lskey', 'lsvalue-s3cr3t');
document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); fetch('/api/submitted'); });
setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'late'; document.body.append(d); }, 1000);
fetch('/api/items').then((r) => r.json());
</script>
<script src="/app.js"></script>
<script src="/min.js"></script>`;
const APP_JS = `function namedHandler(e) {
  fetch('/api/post?trusted=' + e.isTrusted + '&vis=' + document.visibilityState, { method: 'POST', headers: { Authorization: 'Bearer secret123', 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'world' }) });
  console.log('clicked-log');
  console.error('clicked-err');
  setTimeout(() => { throw new Error('uncaught-e2e'); }, 0);
}
document.getElementById('btn').addEventListener('click', namedHandler);
`;
const MIN_JS = `window.__minSign=function(p,k){var s=p.id+k;return s};(function(){var a=1,b=2;window.__min="MARKER_XYZ_12345";${'a=a+b;'.repeat(60)}})();`;

let server: http.Server | undefined;
let failedSetup = false;
try {
  server = http.createServer((req, res) => {
    const u = (req.url ?? '/').split('?')[0];
    const send = (type: string, body: string, extra: Record<string, string> = {}) => (res.writeHead(200, { 'content-type': type, ...extra }), res.end(body));
    if (u === '/t') return send('text/html', TPAGE, { 'set-cookie': `sid=${COOKIE_VAL}; HttpOnly; Path=/` });
    if (u === '/other') return send('text/html', '<!doctype html><title>Other</title><p>other');
    if (u === '/app.js') return send('text/javascript', APP_JS);
    if (u === '/min.js') return send('text/javascript', MIN_JS);
    if (u === '/api/items') return send('application/json', JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }));
    if (u === '/api/submitted') return send('text/plain', 'ok');
    if (u === '/api/post') { req.resume(); return void req.on('end', () => send('application/json', JSON.stringify({ ok: true, got: 'post-reply' }))); }
    send('text/html', '<!doctype html><title>DA Test</title><h1 id="t">Hello</h1>');
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

  // ---- build + xpi ----
  const ext = path.join(repo, 'extension/.output/firefox-mv3');
  if (!fs.existsSync(path.join(ext, 'manifest.json'))) spawnSync('pnpm', ['build'], { cwd: repo, stdio: 'inherit' });
  const xpi = path.join(tmp, 'da.xpi');
  execFileSync('zip', ['-qr', xpi, '.'], { cwd: ext });

  // ---- profile: first-run prefs, profiles.ini (so install/doctor find it), then install --home ----
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'user.js'), [
    'user_pref("zen.welcome-screen.seen", true);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("startup.homepage_welcome_url", "");',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("extensions.webextOptionalPermissionPrompts", false);', // no doorhanger for permissions.request
    '',
  ].join('\n'));
  const root = path.join(home, mac ? APPS.zen.mac.root : APPS.zen.linux.root);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles.ini'), `[Profile0]\nName=e2e\nIsRelative=0\nPath=${profile}\nDefault=1\n`);
  const env = { ...process.env, DOANYTHING_HOME: dataDir };
  const node = (...a: string[]) => execP(process.execPath, a, { env, timeout: 60000 });
  await node(path.join(repo, 'host/install.ts'), '--home', home, '--allow-unsigned');

  const manifests = path.dirname(geckoManifestDir(home));
  const manifest = path.join(geckoManifestDir(home), `${HOST_NAME}.json`);
  if (!JSON.parse(fs.readFileSync(manifest, 'utf8')).path.startsWith(tmp)) throw new Error('manifest path is not inside the temp home');

  // ---- leftovers check, then start the one test Zen ----
  // only earlier e2e leftovers (their temp dirs are /tmp/daff-*); the user's own plain Zen never matches
  const stray = procs().filter((p) => p.cmd.includes('/tmp/daff-') && !p.cmd.includes(tmp) && !p.cmd.includes('ps -axo'));
  if (stray.length) throw new Error(`unexpected processes, stopping:\n${stray.map((p) => `${p.pid} ${p.cmd}`).join('\n')}`);

  const da = async (...a: string[]) => (await execP(process.execPath, [path.join(repo, 'host/da.ts'), '--browser', 'zen', ...a], { env, timeout: 40000 })).stdout.trim();
  const daFail = async (...a: string[]) => {
    try { await da(...a); } catch (e: any) { return String(e.stderr ?? e.message).trim(); }
    throw new Error(`da ${a.join(' ')} should have failed`);
  };

  const start = (...a: string[]) => execP(process.execPath, [path.join(repo, 'host/da.ts'), 'start', 'zen', '--profile', profile, ...a], { env: { ...env, MOZ_HEADLESS: '1' }, timeout: 60000 }).then((r) => console.log(r.stdout.trim()));
  const zenSock = () => fs.readdirSync(dataDir).some((n) => /^da-zen-[0-9a-f]{8}\.sock$/.test(n));
  await start();
  zenPid = await until('the pid holding the profile lock', async () => lockPid(), 30000).catch(() => undefined);
  if (!zenPid) throw new Error('could not find the test Zen pid');
  console.log(`test Zen pid ${zenPid} socket ${path.join(dataDir, 'gecko-zen.sock')} profile ${profile}`);

  const parent = createGecko(() => connectRdp(path.join(dataDir, 'gecko-zen.sock')));
  try {
    eq(await parent.chrome(`(async () => { const { NativeManifests: n } = ChromeUtils.importESModule('resource://gre/modules/NativeManifests.sys.mjs'); await n.init();
      n._lookup = (type, name, context) => n._tryPaths(type, name, [${JSON.stringify(manifests)}], context); return typeof n._tryPaths; })()`), 'function', 'the manifest lookup of this Zen'); // else the user's own host would be started
  } finally { await parent.shutdown(); }
  await start('--install', xpi);

  await until('extension connected through native messaging', async () => zenSock() && (await da('tabs')) !== undefined, 60000);

  const idOf = (out: string) => out.split('\t')[0]!;
  const tabLine = async (sub: string) => (await da('tabs')).split('\n').find((l) => l.split('\t')[1]?.includes(sub));

  let T2 = '';
  await check('0. a trusted click on "Grant permissions" grants it', async () => {
    // `da click` cannot find the extension's own moz-extension:// page (it locates tabs by a nonce set in the page), so the
    // trusted click goes straight over RDP, through the same code `da click` uses.
    await until('manager tab', async () => (await da('tabs')).split('\n').find((l) => l.includes('manager.html')), 30000);
    const g = createGecko(() => connectRdp(path.join(dataDir, 'gecko-zen.sock')));
    try {
      const { tabs } = await g.request('root', 'listTabs');
      const m = tabs.find((t: any) => String(t.url).includes('manager.html'));
      if (!m) throw new Error('manager tab not found over RDP');
      const mt = { tabId: -1, desc: m.actor, bcid: m.browsingContextID, procs: new Map(), watching: false, targets: new Map() } as unknown as Tab;
      await until('Grant button clicked', async () => (await click(g, mt, '#grant-permissions').then(() => true, () => false)), 30000);
    } finally { await g.shutdown(); }
    T2 = idOf(await da('open', base)); // opened after the click, so the manager tab stayed in front for it
    await until('T2 loaded', async () => (await tabLine(base))?.includes('DA Test'));
    await until('eval works after the grant', async () => (await da('eval', T2, '1+1')) === '2', 30000);
  });

  const one = base + 'one'; // T2 (below) holds plain base, so use a distinct url
  await check('1. socket + tabs / eval / open / close', async () => {
    if (!zenSock()) throw new Error('no da-zen-<id>.sock');
    const opened = await da('open', one);
    const id = idOf(opened);
    if (!/^\d+$/.test(id)) throw new Error(`bad open output: ${opened}`);
    await until('listed', async () => tabLine(one));
    await until('title', async () => (await tabLine(one))?.includes('DA Test'));
    await da('close', id);
    await until('gone', async () => !(await tabLine(one)));
  });

  const tn = base + 't';
  const T = idOf(await da('open', tn));
  await until('T loaded', async () => (await tabLine(tn))?.includes('T Page'));
  const O = idOf(await da('open', base + 'other')); // opened after T, so T is in the background
  const netN = async (grep: string) => {
    const l = (await da('net', T, '--grep', grep)).split('\n').find((x) => x.trim());
    if (!l) throw new Error(`no net line for ${grep}`);
    return l.trim().split(/\s+/)[0]!;
  };

  await check('1b. device: phone and tablet emulate and outlive a navigation; both; off restores', async () => {
    const LOOK = `[innerWidth, matchMedia('(pointer: coarse)').matches, 'ontouchstart' in window, /Android/.test(navigator.userAgent), navigator.webdriver]`;
    const look = async () => JSON.stringify(JSON.parse(await da('eval', T, '--main', LOOK)));
    const before = await look();
    const w = JSON.parse(before)[0];
    if (!/^phone 390x\d+$/.test(await da('device', T, 'phone'))) throw new Error('phone output');
    await da('nav', T, tn + '?phone');
    await until('phone after nav', async () => (await look()) === '[390,true,true,true,false]');
    if (!(await da('click', T, '#btn')).includes('clicked')) throw new Error('click');
    if (!/^tablet 768x\d+$/.test(await da('device', T, 'tablet'))) throw new Error('tablet output');
    await da('nav', T, tn + '?tablet'); // a headless Zen lays a background tab out again only then
    await until('tablet', async () => (await look()).startsWith('[768,true'));
    await da('device', T, 'both');
    await until('phone identity, own size', async () => (await look()).startsWith(`[${w},true,`) && (await look()).endsWith('true,false]'));
    const frames = `document.getElementById('da-device-both')?.shadowRoot.querySelectorAll('iframe').length ?? 0`;
    eq(await da('eval', T, frames), '2', 'frames');
    await da('device', T, 'off');
    eq(await da('eval', T, frames), '0', 'removed');
    await da('device', T, 'phone');
    await da('device', T, 'off');
    await da('nav', T, tn);
    await until('as before', async () => (await look()) === before);
  });

  await check('2. watch --reload captures the load GET; net default/--all/--grep/--json', async () => {
    await da('watch', T, '--reload');
    await until('GET captured', async () => (await da('net', T)).includes('/api/items'));
    const out = await da('net', T);
    if (out.includes('/min.js')) throw new Error('default net shows scripts');
    if (!(await da('net', T, '--all')).includes('/min.js')) throw new Error('--all lacks /min.js');
    const g = await da('net', T, '--grep', 'api/items');
    if (!g.includes('/api/items')) throw new Error(`grep wrong:\n${g}`);
    const j = JSON.parse(await da('net', T, '--json'));
    if (!Array.isArray(j) || !j.length) throw new Error('--json not an array');
  });

  await check('3. click on a background tab triggers POST; req details + redaction', async () => {
    await da('click', T, '#btn');
    await until('POST captured', async () => (await da('net', T)).includes('POST'));
    const n = await netN('api/post');
    const r = await da('req', T, n);
    if (!r.includes('"hello"') || !r.includes('world')) throw new Error(`post data missing:\n${r}`);
    if (!/"ok": true/.test(r)) throw new Error(`response body not pretty JSON:\n${r}`);
    if (!/redacted/.test(r) || r.includes('secret123')) throw new Error(`Authorization not redacted:\n${r}`);
    if (!(await da('req', T, n, '--raw')).includes('secret123')) throw new Error('--raw does not show the token');
    const line = await da('net', T, '--grep', 'api/post');
    if (!line.includes('trusted=true')) throw new Error(`click not trusted:\n${line}`);
    console.log(`     click ran with ${/vis=(\w+)/.exec(line)?.[1]} visibility`);
  });

  await check('4. har is valid HAR 1.2 with bodies', async () => {
    const f = path.join(tmp, 'x.har');
    await da('har', T, f);
    const h = JSON.parse(fs.readFileSync(f, 'utf8'));
    eq(h.log.version, '1.2', 'version');
    const es = h.log.entries as any[];
    const post = es.find((e) => e.request.method === 'POST');
    if (!post) throw new Error('no POST entry');
    if (!String(post.response.content?.text).includes('post-reply')) throw new Error('no response body');
    if (JSON.stringify(post).includes('secret123')) throw new Error('har leaks token');
    if (!es.some((e) => e.request.url.endsWith('/api/items'))) throw new Error('no GET entry');
  });

  await check('5. console shows log, error, uncaught; --clear empties', async () => {
    const c = await until('console', async () => { const o = await da('console', T); return o.includes('uncaught-e2e') && o; });
    if (!c.includes('clicked-log') || !c.includes('clicked-err')) throw new Error(c);
    // the error of an earlier click can still arrive: a background tab's timers are slow
    await until('empty after --clear', async () => { await da('console', T, '--clear'); return (await da('console', T)) === ''; });
  });

  await check('6. inspect: cookie name + httpOnly, storage key, no values', async () => {
    const i = await da('inspect', T);
    if (!/sid/.test(i) || !/httpOnly/i.test(i) || !i.includes('lskey')) throw new Error(i);
    if (i.includes(COOKIE_VAL) || i.includes('lsvalue-s3cr3t')) throw new Error('inspect leaks a value');
  });

  await check('7. sources lists scripts; source --grep gives a bounded window', async () => {
    const s = await da('sources', T);
    if (!s.includes('/app.js') || !s.includes('/min.js')) throw new Error(s);
    const g = await da('source', T, '/min.js', '--grep', 'MARKER_XYZ_12345');
    if (!g.includes('MARKER_XYZ_12345')) throw new Error(g);
    if (g.length > 1200) throw new Error(`window not bounded: ${g.length} chars`);
  });

  await check('8. webdriver is false; listeners and ax work; coverage lists the clicked handler', async () => {
    eq(JSON.parse(await da('eval', T, '--main', 'navigator.webdriver')), false, 'navigator.webdriver in the page');
    const l = await da('listeners', T, '#btn');
    if (!/click/.test(l) || !l.includes('/app.js')) throw new Error(`listeners:\n${l}`);
    const ax = await da('ax', T);
    if (!/button/i.test(ax) || !ax.includes('Press me')) throw new Error(`ax:\n${ax}`);
    await da('coverage', 'start', T);
    await da('click', T, '#btn');
    const c = await da('coverage', 'stop', T);
    if (!/namedHandler .*\/app\.js:\d+:\d+ /.test(c)) throw new Error(`coverage:\n${c}`);
  });

  await check('8b. trace: the values at a place in a minified line, who sends a request, who handles a click; secrets masked', async () => {
    const during = async (...on: string[]) => { await da('trace', 'start', T, ...on); await da('click', T, '#btn'); await sleep(500); return da('trace', 'stop', T); };
    const has = (s: string, ...res: RegExp[]) => { for (const re of res) if (!re.test(s)) throw new Error(`missing ${re}:\n${s}`); };
    const place = /\/min\.js:(\d+:\d+)/.exec((await da('coverage', 'start', T), await da('eval', T, '--main', 'void __minSign({ id: 42, token: "S3CR3T" }, 7)'), await da('coverage', 'stop', T)))?.[1];
    if (!place) throw new Error('coverage does not show the minified function');
    await da('trace', 'start', T, '--at', `min.js:${place}`, 'p, k, p.token');
    await da('eval', T, '--main', 'void __minSign({ id: 42, token: "S3CR3T" }, 7)');
    const t = await da('trace', 'stop', T);
    has(t, /p = \{"id": 42, "token": "<redacted/, /k = 7/, /p\.token = <redacted/, /at \S+ \S+\/min\.js:1:\d+/);
    if (t.includes('S3CR3T')) throw new Error(`a secret is shown:\n${t}`);
    has(await during('--xhr', '/api/post'), /^#1 .*\/api\/post/, /e = PointerEvent|e = MouseEvent/, /at namedHandler \S+\/app\.js:\d+:\d+/);
    has(await during('--event', 'click'), /^#1 .* click/, /at namedHandler \S+\/app\.js:\d+:\d+/);
    has(await during('--event', 'keyup'), /^\(no records/);
  });

  await recordScenario('8c.', da, daFail, async (tab, sel) => {
    const g = createGecko(() => connectRdp(path.join(dataDir, 'gecko-zen.sock')));
    try {
      const find = `const w = Services.wm.getMostRecentWindow('navigator:browser'), t = w.gBrowser.tabs.find((x) => x.linkedBrowser.currentURI.spec.endsWith('/details'))`;
      if (sel === '#fr') {
        // a headless Zen routes no mouse into a frame of another site: a trusted click in that frame's own process
        const desc = (await g.request('root', 'listTabs')).tabs.find((x: any) => String(x.url).endsWith('/details')).actor;
        const frame = Number(await g.chrome(`(() => { ${find}; return t.linkedBrowser.browsingContext.children[0].id; })()`));
        await g.content({ tabId: -1, desc, procs: new Map() } as unknown as Tab, `const el = w.document.getElementById('deep');
          for (const type of ['mousedown', 'mouseup']) w.windowUtils.dispatchDOMEventViaPresShellForTesting(el, new w.MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: w, button: 0, detail: 1 }));`, frame);
      } else {
        // through the browser window, which finds the element under the point
        const [x, y] = JSON.parse(await da('eval', tab, `(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)).map(Number);
        await g.chrome(`(async () => { ${find}, wait = (ms) => new Promise((r) => w.setTimeout(r, ms)); w.gBrowser.selectedTab = t; await wait(600);
          const at = t.linkedBrowser.getBoundingClientRect();
          for (const type of ['mousemove', 'mousedown', 'mouseup']) w.synthesizeMouseEvent(type, at.left + ${x}, at.top + ${y}, { button: 0, buttons: type === 'mousedown' ? 1 : 0, clickCount: type === 'mousemove' ? 0 : 1 }, {});
          await wait(300); })()`);
      }
    } finally { await g.shutdown(); }
  }, async () => {});

  await captureScenario('8d.', da, daFail);

  await check('9. type returns value; key Enter submits; hidden element has no box', async () => {
    eq(await da('type', T, '#inp', 'hello'), 'hello', 'value');
    await da('type', T, '#fi', 'abc');
    await da('key', T, 'Enter');
    await until('form submitted', async () => (await da('net', T)).includes('/api/submitted'));
    const h = await daFail('click', T, '#hid');
    if (!/no box/i.test(h)) throw new Error(h);
  });

  await check('10. nav, wait finds the delayed element and times out on a missing one', async () => {
    const o = await da('nav', T, tn);
    if (!o.includes('/t')) throw new Error(o);
    if (!(await da('wait', T, '#late')).startsWith('found')) throw new Error('late not found');
    if (!(await da('wait', T, '#nope', '600')).startsWith('timeout')) throw new Error('no timeout');
    const e = await daFail('nav', T, 'file:///etc/hosts');
    if (!/file|http/i.test(e)) throw new Error(e);
  });

  await check('11. shot of a background tab writes a PNG', async () => {
    const f = path.join(tmp, 'bg.png');
    await da('shot', T, f);
    const b = fs.readFileSync(f);
    if (b.subarray(1, 4).toString() !== 'PNG' || b.length < 200) throw new Error('not a PNG');
  });

  await check('12. closing a watched tab drops its state', async () => {
    await da('close', T);
    await until('closed', async () => !(await tabLine(tn)));
    const e = await daFail('net', T);
    console.log(`     net on the closed tab: ${e.split('\n')[0]}`);
    await da('close', O);
  });

  const put = async (id: string, code: string) => { const f = path.join(tmp, id + '.js'); fs.writeFileSync(f, code); await da('write', id, f); };

  await check('14. da eval in the isolated and MAIN worlds', async () => {
    eq(JSON.parse(await da('eval', T2, '1+1')), 2, 'isolated');
    await da('eval', T2, '--main', 'window.__m = 41');
    eq(JSON.parse(await da('eval', T2, '--main', 'window.__m + 1')), 42, 'main');
    eq(JSON.parse(await da('eval', T2, 'typeof window.__m')), 'undefined', 'isolated cannot see page vars');
  });

  await check('15. put / list / rm; script changes the page and re-applies on reload', async () => {
    await put('e2e-css', `// ==UserScript==\n// @name e2e css\n// @match http://127.0.0.1/*\n// ==/UserScript==\ndocument.getElementById('t').style.color = 'rgb(255, 0, 0)';\n`);
    if (!(await da('ls')).includes('e2e-css')) throw new Error('not listed');
    const red = `getComputedStyle(document.getElementById('t')).color`;
    await until('applied on the open tab', async () => JSON.parse(await da('eval', T2, red)) === 'rgb(255, 0, 0)');
    await da('nav', T2, base);
    await until('applied after reload', async () => JSON.parse(await da('eval', T2, red)) === 'rgb(255, 0, 0)');
    await da('rm', 'e2e-css');
    if ((await da('ls')).includes('e2e-css')) throw new Error('still listed');
    await da('nav', T2, base);
    await until('gone after reload', async () => JSON.parse(await da('eval', T2, red)) !== 'rgb(255, 0, 0)');
  });

  await check('16. GM_setValue/getValue persist, GM_xmlhttpRequest reaches the local server', async () => {
    await put('e2e-gm', `// ==UserScript==\n// @name e2e gm\n// @match http://127.0.0.1/*\n// @grant GM_getValue\n// @grant GM_setValue\n// @grant GM_xmlhttpRequest\n// @noframes\n// ==/UserScript==\nconst n = GM_getValue('n', 0) + 1;\nGM_setValue('n', n);\nGM_xmlhttpRequest({ url: '/api/items', responseType: 'json', onload: (r) => (document.body.dataset.gmXhr = String(r.response.items.length)) });\ndocument.body.dataset.gmN = String(n);\n`);
    const ds = async (k: string) => JSON.parse(await da('eval', T2, `document.body.dataset.${k} ?? ''`));
    await until('first run (injected into the open tab)', async () => (await ds('gmN')) === '1');
    await until('xhr to the local server', async () => (await ds('gmXhr')) === '2');
    await da('nav', T2, base);
    await until('value persisted', async () => (await ds('gmN')) === '2');
    await da('rm', 'e2e-gm');
  });

  await check('17. da doctor is fully green', async () => {
    let out = '';
    try { out = (await execP(process.execPath, [path.join(repo, 'host/da.ts'), 'doctor', '--home', home], { env, timeout: 60000 })).stdout; }
    catch (e: any) { out = String(e.stdout ?? ''); }
    console.log(out.trim().split('\n').map((l) => `     ${l}`).join('\n'));
    const bad = out.split('\n').filter((l) => l.startsWith('✗'));
    if (bad.length) throw new Error(`doctor problems:\n${bad.join('\n')}`);
    if (!out.includes('✓')) throw new Error('doctor printed nothing useful');
  });
} catch (e) {
  failedSetup = true;
  console.error(`SETUP FAILED: ${e instanceof Error ? e.stack : e}`);
} finally {
  server?.close();
  cleanup();
}

const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed${failedSetup ? ' (setup failed)' : ''}`);
for (const [n, , m] of failed) console.log(`  FAIL ${n}: ${m}`);
const left = procs().filter((p) => p.cmd.includes(tmp) && p.pid !== process.pid);
if (left.length) console.log(`LEFTOVER processes with ${tmp} (not killed):\n${left.map((p) => `${p.pid} ${p.cmd}`).join('\n')}`);
process.exit(failed.length || failedSetup ? 1 : 0);
