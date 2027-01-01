#!/usr/bin/env node
// End-to-end in a real Chrome for Testing. Run `pnpm build` first. Headless: no window takes the focus from what you are doing.
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { EXTENSION_ID } from '../shared/constants.ts';
import { dataDirIn } from '../shared/home.ts';
import { check, eq, results, sleep, until } from './harness.ts';
import { captureScenario } from './capture-scenario.ts';
import { recordScenario } from './record-scenario.ts';

const repo = path.resolve(import.meta.dirname, '..');
const cache = path.join(os.homedir(), '.cache', 'doanything-e2e');
const shots = fs.mkdtempSync('/tmp/da-shots-'); // outlives the run (tmp is removed); mkdtemp is private, not a fixed path
const tmp = fs.mkdtempSync('/tmp/da-');
const home = path.join(tmp, 'h');
const udd = path.join(tmp, 'u');
const socks = () => fs.readdirSync(dataDirIn(home)).filter((n) => /^da-chrome-[0-9a-f]{8}\.sock$/.test(n)).map((n) => path.join(dataDirIn(home), n)); // one per profile
const execP = promisify(execFile);

// ---- minimal CDP over the global WebSocket ----
class Cdp {
  ws: WebSocket;
  n = 0;
  waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      m.error ? w.no(new Error(`${m.error.message}`)) : w.ok(m.result);
    };
  }
  static async open(url: string) {
    const ws = new WebSocket(url);
    await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = () => no(new Error('ws failed')))));
    return new Cdp(ws);
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.n;
    return new Promise((ok, no) => {
      this.waiting.set(id, { ok, no });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async open_(url: string) {
    const { targetId } = await this.send('Target.createTarget', { url });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return { targetId, sessionId, eval: (expression: string) => this.evalIn(sessionId, expression) };
  }
  async evalIn(sessionId: string, expression: string): Promise<any> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
}

// ---- chrome ----
async function chromeBinary(): Promise<string> {
  const find = () => {
    const base = path.join(cache, 'chrome');
    if (!fs.existsSync(base)) return null;
    for (const v of fs.readdirSync(base).sort().reverse())
      for (const p of fs.readdirSync(path.join(base, v))) {
        const bin = path.join(base, v, p, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
        if (fs.existsSync(bin)) return bin;
        const lin = path.join(base, v, p, 'chrome');
        if (fs.existsSync(lin)) return lin;
      }
    return null;
  };
  const found = find();
  if (found) return found;
  await execP('npx', ['-y', '@puppeteer/browsers@3.3.3', 'install', 'chrome@stable', '--path', cache], { timeout: 600000 });
  return find() ?? (() => { throw new Error('Chrome for Testing not found'); })();
}


const MODAL = `<div id="modal" role="dialog"><p>Want popcorn?</p><button id="no">No thanks</button></div>`;
const PAGE = `<!doctype html><title>DA Test</title><meta charset=utf-8>
<script>
window.__early = !!document.querySelector('style[data-da]');
document.addEventListener('DOMContentLoaded', () => (window.__dcl = !!document.querySelector('style[data-da]')));
</script>
<h1 id="t">Hello</h1>
<script>
let dismissed = 0;
const show = () => { const d = document.createElement('div'); d.innerHTML = ${JSON.stringify(MODAL)}; const m = d.firstChild; m.querySelector('button').onclick = () => m.remove(); document.body.append(m); };
show();
new MutationObserver(() => { if (!document.getElementById('modal') && ++dismissed === 1) setTimeout(show, 500); }).observe(document.body, { childList: true });
</script>`;

const COOKIE_VAL = 'cookieval-s3cr3t';
const APP_JS = `function namedHandler(e) {
  window.__trusted = e.isTrusted;
  fetch('/api/post', { method: 'POST', headers: { Authorization: 'Bearer secret123', 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'world' }) });
  console.log('clicked-log');
  console.error('clicked-err');
  setTimeout(() => { throw new Error('uncaught-e2e'); }, 0);
}
document.getElementById('btn').addEventListener('click', namedHandler);
`;
// coverage fixtures: hot function, a function at the end of a >2000-statement script, a lazy script with a load-time and a timer function
const COV_JS = `function hotFn() { return 1; }
document.getElementById('cvg').addEventListener('click', function covClick() {
  for (let i = 0; i < 50; i++) hotFn();
  bigEnd();
  const s = document.createElement('script'); s.src = '/lazy.js'; document.head.append(s);
  const f = document.createElement('iframe'); f.src = '/frame'; document.body.append(f);
});
`;
const BIG_JS = `var x = 0;\n${Array.from({ length: 2500 }, (_, i) => `x += ${i};`).join('\n')}\nfunction bigEnd() { return x; }\n`;
const LAZY_JS = `function lazyLoad() { return 1; }\nlazyLoad();\nsetTimeout(function lazyTimer() { return 2; }, 100);\n`;
const FRAME = `<!doctype html><title>F</title><script>\nfunction frameFn() { return 3; }\nframeFn();\n</script>`;
const MIN_JS = `window.__minSign=function(p,k){var s=p.id+k;return s};(function(){var a=1,b=2;window.__min="MARKER_XYZ_12345";${'a=a+b;'.repeat(60)}})();`;
const TPAGE = `<!doctype html><title>T Page</title><meta charset=utf-8>
<style>#ov { position: fixed; left: 0; top: 200px; width: 400px; height: 80px; background: rgba(0,0,0,.2); }</style>
<button id="btn">Press me</button>
<button id="cvg" style="position:absolute;left:200px;top:300px">cvg</button>
<input id="inp" aria-label="Name field">
<form id="f"><input id="fi" name="q"></form>
<div id="hid" style="display:none">hidden</div>
<button id="cov" style="position:absolute;left:10px;top:220px">covered</button>
<div id="ov"></div>
<script>
localStorage.setItem('lskey', 'lsvalue-s3cr3t');
document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); window.__submitted = true; });
setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'late'; document.body.append(d); }, 1000);
window.__r = {};
window.__ready = Promise.all([
  fetch('/api/items').then((r) => r.json()).then((j) => (window.__r.fetch = j)),
  new Promise((ok) => { const x = new XMLHttpRequest(); x.open('GET', '/api/items'); x.responseType = 'json'; x.onload = () => { window.__r.xhr = x.response; ok(); }; x.send(); }),
]);
new WebSocket('ws://' + location.host + '/ws');
</script>
<script src="/app.js"></script>
<script src="/min.js"></script>
<script src="/big.js"></script>
<script src="/cov.js"></script>`;
const DBG = `<!doctype html><title>Dbg</title><script>window.__c = 0; setInterval(() => window.__c++, 100); setInterval(() => { debugger; }, 200);</script>`;

const CSS = `// ==UserScript==
// @name        e2e css
// @match       http://127.0.0.1/*
// @run-at      document-start
// ==/UserScript==
const s = document.createElement('style');
s.dataset.da = '1';
s.textContent = '#t { color: rgb(255, 0, 0) !important; }';
document.documentElement.append(s);
signal.addEventListener('abort', () => s.remove());
`;
const killer = (rev: number) => `// ==UserScript==
// @name        e2e killer
// @match       http://127.0.0.1/*
// ==/UserScript==
// rev ${rev}
globalThis.__runs = (globalThis.__runs ?? 0) + 1;
const kill = () => { const m = document.querySelector('[role="dialog"]'); if (m) m.remove(); };
kill();
const mo = new MutationObserver(() => { globalThis.__cnt = (globalThis.__cnt ?? 0) + 1; kill(); });
mo.observe(document.body, { childList: true, subtree: true });
signal.addEventListener('abort', () => mo.disconnect());
`;
const BOOM = `// ==UserScript==
// @name        e2e boom
// @match       http://127.0.0.1/*
// ==/UserScript==
throw new Error('boom-e2e');
`;

// `da device`: buttons in the far corner (a click at the wrong scale or offset misses them), an input, a root overflow of its own.
const devPage = (meta: boolean) => `<!doctype html><html style="overflow: scroll"><title>Dev</title><meta charset=utf-8>${meta ? '<meta name=viewport content="width=device-width, initial-scale=1">' : ''}
<style>body{margin:0;height:2000px} #corner{position:fixed;right:4px;bottom:4px;width:40px;height:30px} #in{position:fixed;left:4px;top:4px}</style>
<input id=in><button id=corner onclick="window.__hit=(window.__hit||0)+1">x</button>`;
const BUST = `<!doctype html><title>Bust</title><style id=x>body{display:none}</style><body><p>secret</p>
<script>if (self === top) document.getElementById('x').remove(); else top.location = self.location;</script>`;
const seen: { url: string; ua: string; mobile: string; platform: string }[] = [];

let chrome: ChildProcess | undefined;
let server: http.Server | undefined;
let tlsServer: https.Server | undefined;
const slow = { started: 0, finished: 0, closedEarly: 0 };
try {
  server = http.createServer((req, res) => {
    const u = (req.url ?? '/').split('?')[0];
    const send = (type: string, body: string, extra: Record<string, string> = {}) => (res.writeHead(200, { 'content-type': type, ...extra }), res.end(body));
    if (u === '/dev' || u === '/nometa') {
      seen.push({ url: req.url!, ua: String(req.headers['user-agent']), mobile: String(req.headers['sec-ch-ua-mobile']), platform: String(req.headers['sec-ch-ua-platform']) });
      return send('text/html', devPage(u === '/dev'));
    }
    if (u === '/xfo') return send('text/html', '<!doctype html><title>XFO</title><p>no frames', { 'x-frame-options': 'DENY' });
    if (u === '/csp') return send('text/html', '<!doctype html><title>CSP</title><p>no frames', { 'content-security-policy': "frame-ancestors 'none'" });
    if (u === '/nosrc') return send('text/html', '<!doctype html><title>Nosrc</title><p>no child frames', { 'content-security-policy': "frame-src 'none'" });
    if (u === '/bust') return send('text/html', BUST);
    if (u === '/t') return send('text/html', TPAGE, { 'set-cookie': `sid=${COOKIE_VAL}; HttpOnly; Path=/` });
    if (u === '/other') return send('text/html', '<!doctype html><title>Other</title><p>other');
    if (u === '/dbg') return send('text/html', DBG);
    if (u === '/app.js') return send('text/javascript', APP_JS);
    if (u === '/cov.js') return send('text/javascript', COV_JS);
    if (u === '/big.js') return send('text/javascript', BIG_JS);
    if (u === '/lazy.js') return send('text/javascript', LAZY_JS);
    if (u === '/frame') return send('text/html', FRAME);
    if (u === '/min.js') return send('text/javascript', MIN_JS);
    if (u === '/report') return send('text/csv', 'a,b\n1,2\n', { 'content-disposition': `attachment; filename*=UTF-8''r%C3%A9port.csv` });
    if (u === '/slow') {
      slow.started++;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('start');
      const t = setTimeout(() => (res.end('end'), slow.finished++), 3000);
      return void res.on('close', () => !res.writableFinished && (clearTimeout(t), slow.closedEarly++));
    }
    if (u === '/doc') return send('application/xml', '<root><item id="a">x</item></root>');
    if (u === '/redir') return (res.writeHead(302, { location: '/api/items' }), res.end());
    if (u === '/api/items') return send('application/json', JSON.stringify({ items: [{ id: 1, promoted: true }, { id: 2, promoted: false }] }));
    if (u === '/api/post') {
      req.resume();
      return req.on('end', () => send('application/json', JSON.stringify({ ok: true, got: 'post-reply' })));
    }
    send('text/html', PAGE);
  });
  // minimal WebSocket: handshake + one unmasked text frame
  server.on('upgrade', (req, socket) => {
    const key = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    const p = Buffer.from('hello-ws-frame');
    socket.write(Buffer.concat([Buffer.from([0x81, p.length]), p]));
    socket.on('error', () => {});
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

  // A self-signed https server for the install-from-a-link check: the install page takes https links only.
  // Chrome trusts exactly this key (--ignore-certificate-errors-spki-list), nothing else.
  await execP('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=e2e-link.example.com', '-addext', 'subjectAltName=DNS:e2e-link.example.com', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem')]);
  const certPem = fs.readFileSync(path.join(tmp, 'c.pem'));
  const spki = crypto.createHash('sha256').update(new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const LINK = `// ==UserScript==
// @name        e2e link
// @match       http://127.0.0.1/*
// @run-at      document-start
// ==/UserScript==
document.documentElement.dataset.fromLink = '1';
`;
  tlsServer = https.createServer({ key: fs.readFileSync(path.join(tmp, 'k.pem')), cert: certPem }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' });
    res.end(LINK);
  });
  await new Promise<void>((r) => tlsServer!.listen(0, '127.0.0.1', r));
  const tlsPort = (tlsServer.address() as { port: number }).port;
  // The install page refuses local addresses: a non-local name that Chrome maps to the server (--host-resolver-rules) stands in.
  const linkUrl = `https://e2e-link.example.com:${tlsPort}/e2e-link.user.js`;
  const localLinkUrl = `https://127.0.0.1:${tlsPort}/e2e-link.user.js`;

  const ext = path.join(repo, 'extension/.output/chrome-mv3');
  if (!fs.existsSync(path.join(ext, 'manifest.json'))) throw new Error('run `pnpm build` first');
  fs.mkdirSync(home);
  const env = { ...process.env, DOANYTHING_HOME: dataDirIn(home) };
  await execP(process.execPath, [path.join(repo, 'host/install.ts'), '--home', home, '--user-data-dir', udd]);

  // Downloads go to a temp dir, never the real ~/Downloads.
  const dlDir = path.join(tmp, 'downloads');
  fs.mkdirSync(path.join(udd, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(udd, 'Default/Preferences'), JSON.stringify({ download: { default_directory: dlDir, prompt_for_download: false } }));
  const bin = await chromeBinary();
  const launch = async () => {
    fs.rmSync(path.join(udd, 'DevToolsActivePort'), { force: true }); // of an earlier launch
    const c = (chrome = spawn(
      bin,
      ['--headless=new', `--user-data-dir=${udd}`, `--load-extension=${ext}`, `--ignore-certificate-errors-spki-list=${spki}`, '--host-resolver-rules=MAP e2e-link.example.com 127.0.0.1', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--window-size=1200,800', 'about:blank'],
      { stdio: 'ignore' },
    ));
    const exited = new Promise<void>((r) => c.on('exit', () => r()));
    const dta = await until('DevToolsActivePort', () => {
      const p = path.join(udd, 'DevToolsActivePort');
      return fs.existsSync(p) && fs.readFileSync(p, 'utf8').split('\n').length >= 2 ? fs.readFileSync(p, 'utf8').split('\n') : false;
    });
    return { cdp: await Cdp.open(`ws://127.0.0.1:${dta[0]}${dta[1]}`), exited };
  };
  let { cdp, exited } = await launch();

  const da = async (...a: string[]) => (await execP(process.execPath, [path.join(repo, 'host/da.ts'), ...a], { env, timeout: 30000 })).stdout.trim();
  const put = async (id: string, code: string) => {
    const f = path.join(tmp, id + '.js');
    fs.writeFileSync(f, code);
    await da('write', id, f);
  };
  const daJson = async (tab: string, code: string) => JSON.parse(await da('eval', tab, code));

  // Allow User Scripts via chrome://extensions
  const extPage = await cdp.open_('chrome://extensions');
  await until('chrome://extensions', async () => (await extPage.eval(`typeof chrome.developerPrivate?.updateExtensionConfiguration`)) === 'function');
  await extPage.eval(`chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(EXTENSION_ID)}, userScriptsAccess: true })`);
  const mgr = await cdp.open_(`chrome-extension://${EXTENSION_ID}/manager.html`);
  const status = () => mgr.eval(`chrome.storage.session.get('status').then(r => r.status)`);
  await until('host connected', async () => (await status())?.connected, 30000);
  const reconnect = () => mgr.eval(`chrome.runtime.sendMessage({ op: 'reconnect' })`);
  await reconnect();
  await until('userScriptsAvailable', async () => (await status())?.userScriptsAvailable);
  // The background writes status.scripts last in a sync: once a script is there, its registration and open-tab runs are done,
  // so a tab opened after this runs it once.
  const synced = (...ids: string[]) => until(`${ids.join(', ')} synced`, async () => mgr.eval(`chrome.storage.session.get('status').then(r => ${JSON.stringify(ids)}.every(id => (r.status?.scripts ?? []).some(s => s.id === id)))`));
  const regIds = async (): Promise<string[]> => (await mgr.eval(`chrome.userScripts.getScripts().then(a => a.map(s => s.id).sort())`)) as string[];

  const page = await cdp.open_(base);
  await until('page loaded', async () => (await page.eval('document.readyState')) === 'complete');
  const styleOn = `getComputedStyle(document.getElementById('t')).color === 'rgb(255, 0, 0)'`;
  const modalGone = async () => {
    // wait past the re-appear (500 ms after first dismissal) and assert absence at the end
    await sleep(1500);
    return !(await page.eval(`!!document.getElementById('modal')`));
  };

  await check('1. tabs / eval / open / close', async () => {
    const tabs = await da('tabs');
    if (!tabs.includes(base)) throw new Error(`test page not listed:\n${tabs}`);
    eq(await daJson(base, 'document.title'), 'DA Test', 'title');
    const opened = await da('open', base + '?bg');
    const id = opened.split('\t')[0]!;
    if (!/^\d+$/.test(id)) throw new Error(`bad open output: ${opened}`);
    await da('close', id);
    if ((await da('tabs')).split('\n').some((l) => l.startsWith(id + '\t'))) throw new Error('tab still listed after close');
  });

  await check('2. css + modal killer applied to open tab without reload', async () => {
    await put('e2e-css', CSS);
    await put('e2e-killer', killer(1));
    await until('css applied', async () => page.eval(styleOn));
    await until('killer registered', async () => (await regIds()).includes('e2e-killer'));
    if (!(await modalGone())) throw new Error('modal present (including re-appearing one)');
    eq(await daJson(base, `getComputedStyle(document.getElementById('t')).color`), 'rgb(255, 0, 0)', 'color via da eval');
  });

  await check('3. reload keeps both; css exists at document-start', async () => {
    await page.eval('location.reload()');
    await sleep(300);
    await until('reloaded', async () => (await page.eval('document.readyState')) === 'complete');
    if (!(await page.eval(styleOn))) throw new Error('css not applied after reload');
    if (!(await modalGone())) throw new Error('modal present after reload');
    eq(await page.eval('window.__early'), true, 'style present in first inline head script (before DOMContentLoaded)');
  });

  await check('4. no churn on a reconnect with identical state; 3 updates leave exactly one observer', async () => {
    const runs0 = await daJson(base, 'globalThis.__runs');
    await reconnect(); // reconnects the host link; the store and registrations are unchanged
    await sleep(1500);
    eq(await daJson(base, 'globalThis.__runs'), runs0, 'runs after identical resync');
    for (const rev of [2, 3, 4]) {
      await put('e2e-killer', killer(rev));
      await until(`rev ${rev} applied`, async () => (await daJson(base, 'globalThis.__runs')) === runs0 + rev - 1);
    }
    const c0 = await daJson(base, 'globalThis.__cnt ?? 0');
    await page.eval(`document.body.append(document.createElement('i'))`);
    await sleep(500);
    eq((await daJson(base, 'globalThis.__cnt ?? 0')) - c0, 1, 'observer callbacks for one mutation');
    eq(await daJson(base, 'Object.values(globalThis.__da.ac).filter(a => !a.signal.aborted).length'), 2, 'live controllers');
  });

  await check('5. disable / enable / rm', async () => {
    await da('disable', 'e2e-css');
    await until('style removed', async () => !(await page.eval(styleOn)));
    eq(await page.eval(`!!document.querySelector('style[data-da]')`), false, 'style element');
    eq((await regIds()).includes('e2e-css'), false, 'unregistered on disable');
    await da('enable', 'e2e-css');
    await until('style back', async () => page.eval(styleOn));
    await da('rm', 'e2e-css');
    await da('rm', 'e2e-killer');
    await until('style gone', async () => !(await page.eval(styleOn)));
    await until('unregistered', async () => (await regIds()).length === 0);
    eq(await da('ls'), '', 'ls');
    eq(await daJson(base, 'Object.values(globalThis.__da.ac).filter(a => !a.signal.aborted).length'), 0, 'live controllers');
  });

  await check('6. __da.errors empty; throwing script is reported', async () => {
    eq(await daJson(base, 'JSON.stringify(globalThis.__da.errors)'), '{}', 'errors');
    await put('e2e-boom', BOOM);
    await until('error recorded', async () => String(await daJson(base, `globalThis.__da.errors['e2e-boom'] ?? ''`)).includes('boom-e2e'));
    await da('rm', 'e2e-boom');
    await until('boom unregistered', async () => (await regIds()).length === 0);
  });

  await check('6b. GM API: values persist, own-host xhr, @connect refusal, menu, isolation, cleanup', async () => {
    const other = base.replace('127.0.0.1', 'localhost');
    await put('e2e-gm', `// ==UserScript==
// @name        e2e gm
// @match       http://127.0.0.1/*
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_xmlhttpRequest
// @grant       GM_registerMenuCommand
// @noframes
// ==/UserScript==
const n = GM_getValue('n', 0) + 1;
GM_setValue('n', n);
GM_registerMenuCommand('Mark', () => (document.body.dataset.gmMenu = 'ran'));
GM_xmlhttpRequest({ url: '/api/items', responseType: 'json', onload: (r) => (document.body.dataset.gmXhr = String(r.response.items.length)) });
GM_xmlhttpRequest({ url: '${other}api/items', onload: () => (document.body.dataset.gmBlocked = 'LOADED'), onerror: (r) => (document.body.dataset.gmBlocked = r.error) });
document.body.dataset.gmN = String(n);
`);
    const ds = (k: string) => page.eval(`document.body.dataset.${k} ?? ''`);
    await until('runs in the open tab', async () => (await ds('gmN')) === '1');
    await until('own-host xhr', async () => (await ds('gmXhr')) === '2');
    await until('@connect refusal', async () => /@connect does not allow localhost/.test(String(await ds('gmBlocked'))));
    await page.eval('location.reload()');
    await sleep(300);
    await until('value persisted across reload', async () => (await ds('gmN')) === '2');
    const tabId = Number((await da('tabs')).split('\n').find((l) => l.includes(base))!.split('\t')[0]);
    eq(await mgr.eval(`chrome.runtime.sendMessage({ op: 'menus', tabId: ${tabId}, scriptId: 'e2e-gm' }).then(r => r.result)`), [[1, 'Mark']], 'menu list');
    await mgr.eval(`chrome.runtime.sendMessage({ op: 'runMenu', tabId: ${tabId}, scriptId: 'e2e-gm', cmd: 1 })`);
    await until('menu command ran', async () => (await ds('gmMenu')) === 'ran');
    // Neither the default user-script world nor the page can message the extension.
    eq(await daJson(base, 'typeof chrome.runtime?.sendMessage'), 'undefined', 'default world messaging');
    eq(JSON.parse(await da('eval', base, '--main', 'typeof globalThis.chrome?.runtime?.sendMessage')), 'undefined', 'page messaging');
    // An empty push never prunes values (a host that failed to load sends one), so another script stays while e2e-gm goes.
    await put('e2e-keep', `// ==UserScript==\n// @name        e2e keep\n// @match       http://127.0.0.1/none\n// ==/UserScript==\n`);
    await da('rm', 'e2e-gm');
    await until('values dropped with the script', async () => (await mgr.eval(`chrome.storage.local.get('gm:e2e-gm').then(r => Object.keys(r).length)`)) === 0);
    await da('rm', 'e2e-keep');
  });

  await check('6e. values are live across tabs: listener remote=true, other scripts not told', async () => {
    const mk = (id: string, key: string, setter: boolean) => put(id, `// ==UserScript==
// @name        ${id}
// @match       http://127.0.0.1/*
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_addValueChangeListener
// @noframes
// ==/UserScript==
document.body.dataset.${key}Ready = '1';
GM_addValueChangeListener('k', (n, o, v, r) => (document.body.dataset.${key}Seen = JSON.stringify([n, o, v, r, GM_getValue('k')])));
${setter ? `window.addEventListener('message', (e) => e.data === 'set' && GM_setValue('k', 'hello'));` : ''}
`);
    await mk('e2e-live', 'one', true);
    await mk('e2e-live2', 'two', false);
    await sleep(500);
    const a = await cdp.open_(base);
    const b = await cdp.open_(base);
    const ds = (t: typeof a, k: string) => t.eval(`document.body.dataset.${k} ?? ''`);
    await until('both tabs run both scripts', async () => (await Promise.all([ds(a, 'oneReady'), ds(a, 'twoReady'), ds(b, 'oneReady'), ds(b, 'twoReady')])).every((v) => v === '1'));
    await sleep(500); // the value ports open just after the scripts start
    await a.eval(`window.postMessage('set', '*')`);
    await until('tab B sees it live, remote=true, via GM_getValue too', async () => (await ds(b, 'oneSeen')) === '["k",null,"hello",true,"hello"]');
    eq(await ds(a, 'oneSeen'), '["k",null,"hello",false,"hello"]', 'tab A fires locally');
    await sleep(300);
    eq([await ds(a, 'twoSeen'), await ds(b, 'twoSeen')], ['', ''], 'another script is not notified');
    for (const t of [a, b]) await cdp.send('Target.closeTarget', { targetId: t.targetId });
    await da('rm', 'e2e-live');
    await da('rm', 'e2e-live2');
  });

  await check('6f. GM_xmlhttpRequest abort cancels the request; responseType document parses', async () => {
    await put('e2e-xhr', `// ==UserScript==
// @name        e2e xhr abort
// @match       http://127.0.0.1/xhr
// @grant       GM_xmlhttpRequest
// @noframes
// ==/UserScript==
const ev = [];
const h = GM_xmlhttpRequest({ url: '/slow', onload: () => ev.push('load'), onerror: () => ev.push('error'), onabort: () => ev.push('abort'), onloadend: () => ev.push('end') });
setTimeout(() => { h.abort(); h.abort(); }, 500);
setTimeout(() => (document.body.dataset.xhrEv = ev.join()), 1500);
GM_xmlhttpRequest({ url: '/doc', responseType: 'document', onload: (r) => (document.body.dataset.xhrDoc = [r.response instanceof Document, r.response.querySelector('item')?.getAttribute('id'), r.responseXML === r.response].join()) });
GM_xmlhttpRequest({ url: '/', responseType: 'document', onload: (r) => (document.body.dataset.xhrHtml = r.response.documentElement.localName + ',' + String(r.responseXML)) });
`);
    // A fresh tab on its own path: the script runs once, so the counters below see exactly one /slow request.
    await synced('e2e-xhr');
    const was = { ...slow };
    const t = await cdp.open_(base + 'xhr');
    const ds = (k: string) => t.eval(`document.body.dataset.${k} ?? ''`);
    await until('script ran its checks', async () => (await ds('xhrEv')) !== '');
    eq(await ds('xhrEv'), 'abort,end', 'callbacks after abort');
    await until('server saw the connection close early', async () => slow.closedEarly > was.closedEarly);
    eq([slow.started - was.started, slow.closedEarly - was.closedEarly, slow.finished - was.finished], [1, 1, 0], '/slow requests started, closed early, finished');
    eq(await ds('xhrDoc'), 'true,a,true', 'xml document');
    eq(await ds('xhrHtml'), 'html,null', 'html document');
    await cdp.send('Target.closeTarget', { targetId: t.targetId });
    await da('rm', 'e2e-xhr');
  });

  // The scripts below patch their own world's chrome.runtime.sendMessage, the one place a script can speak to the extension directly.
  const PATCH = (rewrite: string) => `const rt = chrome.runtime, send = rt.sendMessage.bind(rt);
rt.sendMessage = (m, ...r) => send(${rewrite}, ...r);`;

  await check('6g. a script cannot abort another script\'s in-flight request', async () => {
    const hdr = (n: string) => `// ==UserScript==
// @name        ${n}
// @match       http://127.0.0.1/abort
// @grant       GM_xmlhttpRequest
// @noframes
// ==/UserScript==
`;
    await put('e2e-abort-a', hdr('e2e abort a') + PATCH(`(m?.op === 'xhr' && (document.body.dataset.ridA = m.rid), m)`) + `
GM_xmlhttpRequest({ url: '/slow', onload: () => (document.body.dataset.aEv = 'load'), onabort: () => (document.body.dataset.aEv = 'abort'), onerror: () => (document.body.dataset.aEv = 'error') });
`);
    await put('e2e-abort-b', hdr('e2e abort b') + PATCH(`m?.op === 'xhrAbort' ? (document.body.dataset.ridSent = document.body.dataset.ridA, { ...m, rid: document.body.dataset.ridA }) : m`) + `
window.addEventListener('message', (e) => e.data === 'abortA' && GM_xmlhttpRequest({ url: '/api/items' }).abort());
`);
    await synced('e2e-abort-a', 'e2e-abort-b');
    const early = slow.closedEarly;
    const t = await cdp.open_(base + 'abort');
    const ds = (k: string) => t.eval(`document.body.dataset.${k} ?? ''`);
    await until("A's request is in flight", async () => (await ds('ridA')) !== '');
    await sleep(500); // B registers its listener at document-idle too
    await t.eval(`window.postMessage('abortA', '*')`);
    await until("B sent xhrAbort with A's rid", async () => (await ds('ridSent')) === (await ds('ridA')));
    await until('A finished normally', async () => (await ds('aEv')) === 'load', 8000);
    eq([slow.closedEarly - early, await ds('aEv')], [0, 'load'], "A's request was not cancelled");
    await cdp.send('Target.closeTarget', { targetId: t.targetId });
    await da('rm', 'e2e-abort-a');
    await da('rm', 'e2e-abort-b');
  });

  await check('6h. a value port with a wrong token is disconnected and hears nothing', async () => {
    const hdr = (n: string) => `// ==UserScript==
// @name        ${n}
// @match       http://127.0.0.1/*
// @grant       GM_getValue
// @grant       GM_setValue
// @noframes
// ==/UserScript==
`;
    await put('e2e-vict', hdr('e2e vict') + `window.addEventListener('message', (e) => e.data === 'set' && GM_setValue('secret', 'v1'));\n`);
    await put('e2e-forge', hdr('e2e forge') + `const p = chrome.runtime.connect({ name: JSON.stringify({ id: 'e2e-vict', token: 'wrong' }) });
document.body.dataset.fMsgs = '0';
p.onMessage.addListener(() => (document.body.dataset.fMsgs = String(+document.body.dataset.fMsgs + 1)));
p.onDisconnect.addListener(() => (document.body.dataset.fGone = '1'));
`);
    await sleep(500);
    const t = await cdp.open_(base);
    const ds = (k: string) => t.eval(`document.body.dataset.${k} ?? ''`);
    await until('forged port refused', async () => (await ds('fGone')) === '1');
    await sleep(500);
    await t.eval(`window.postMessage('set', '*')`);
    await until('the value was saved', async () => (await mgr.eval(`chrome.storage.local.get('gm:e2e-vict').then(r => r['gm:e2e-vict']?.secret)`)) === 'v1');
    await sleep(500);
    eq([await ds('fMsgs'), await ds('fGone')], ['0', '1'], 'forged port: messages, disconnected');
    await cdp.send('Target.closeTarget', { targetId: t.targetId });
    await da('rm', 'e2e-vict');
    await da('rm', 'e2e-forge');
  });

  await check('6i. a restarted service worker: values still reach the other tab', async () => {
    const swTargets = async () => ((await cdp.send('Target.getTargets')).targetInfos as { targetId: string; type: string; url: string }[]).filter((x) => x.type === 'service_worker' && x.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
    await put('e2e-sw', `// ==UserScript==
// @name        e2e sw
// @match       http://127.0.0.1/*
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_addValueChangeListener
// @noframes
// ==/UserScript==
document.body.dataset.ready = '1';
GM_addValueChangeListener('k', (n, o, v, r) => (document.body.dataset.seen = JSON.stringify([v, r, GM_getValue('k')])));
window.addEventListener('message', (e) => e.data === 'set' && GM_setValue('k', 'after-restart'));
`);
    await sleep(500);
    const a = await cdp.open_(base);
    const b = await cdp.open_(base);
    const ds = (t: typeof a, k: string) => t.eval(`document.body.dataset.${k} ?? ''`);
    await until('both tabs run it', async () => (await ds(a, 'ready')) === '1' && (await ds(b, 'ready')) === '1');
    await sleep(500);
    const before = await swTargets();
    if (!before.length) throw new Error('no extension service worker target to stop');
    for (const x of before) await cdp.send('Target.closeTarget', { targetId: x.targetId });
    await until('the worker is gone', async () => !(await swTargets()).some((x) => before.some((o) => o.targetId === x.targetId)));
    await sleep(2500); // past the first reconnect backoff (1 s); the port wakes the worker
    await a.eval(`window.postMessage('set', '*')`);
    await until('tab B sees it after the restart', async () => (await ds(b, 'seen')) === '["after-restart",true,"after-restart"]', 20000);
    for (const t of [a, b]) await cdp.send('Target.closeTarget', { targetId: t.targetId });
    await da('rm', 'e2e-sw');
    await reconnect();
    await until('host connected again', async () => (await status())?.connected, 30000);
  });

  await check('6d. regex @include runs on a matching page only', async () => {
    const other = base.replace('127.0.0.1', 'localhost');
    await put('e2e-re', `// ==UserScript==
// @name        e2e regex
// @include     /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//
// @grant       GM_getValue
// @noframes
// ==/UserScript==
document.body.dataset.re = 'ran';
`);
    await sleep(500);
    const here = await cdp.open_(base);
    const away = await cdp.open_(other);
    await until('runs on the matching page', async () => (await here.eval(`document.body.dataset.re ?? ''`)) === 'ran');
    await sleep(500);
    eq(await away.eval(`document.body.dataset.re ?? ''`), '', 'non-matching page');
    for (const t of [here, away]) await cdp.send('Target.closeTarget', { targetId: t.targetId });
    await da('rm', 'e2e-re');
  });

  await check('6c. GM_download saves from an allowed host and follows no redirect', async () => {
    await put('e2e-dl', `// ==UserScript==
// @name        e2e dl
// @match       http://127.0.0.1/*
// @grant       GM_download
// @noframes
// ==/UserScript==
GM_download({ url: '/api/items', name: 'e2e-dl.json', onload: () => (document.body.dataset.dlOk = 'saved'), onerror: (e) => (document.body.dataset.dlOk = e.error) });
GM_download({ url: '/report', onload: () => (document.body.dataset.dlNamed = 'saved'), onerror: (e) => (document.body.dataset.dlNamed = e.error) });
GM_download({ url: '/redir', name: 'e2e-redir.json', onload: () => (document.body.dataset.dlRedir = 'SAVED'), onerror: (e) => (document.body.dataset.dlRedir = e.error) });
`);
    const ds = (k: string) => page.eval(`document.body.dataset.${k} ?? ''`);
    await until('download saved', async () => (await ds('dlOk')) === 'saved');
    await until('redirect refused', async () => /redirects are not followed/.test(String(await ds('dlRedir'))));
    await until('named by the server', async () => (await ds('dlNamed')) === 'saved');
    for (const name of ['e2e-dl.json', 'réport.csv']) await until(`${name} saved`, async () => fs.existsSync(path.join(dlDir, name)));
    await da('rm', 'e2e-dl');
  });

  await check('7. manager UI renders list, saves through UI, screenshots', async () => {
    await put('e2e-ui', CSS.replace('e2e css', 'e2e ui'));
    await until('list renders', async () => mgr.eval(`document.body.innerText.includes('e2e-ui')`));
    await mgr.eval(`[...document.querySelectorAll('a')].find(a => a.href.endsWith('s/e2e-ui')).click()`);
    await until('editor', async () => mgr.eval(`!!document.querySelector('textarea[aria-label="Script code"]')`));
    await mgr.eval(`(() => { const t = document.querySelector('textarea[aria-label="Script code"]'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, t.value + '// saved-from-ui\\n'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until('save enabled', async () => mgr.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Save' && !b.disabled) ? true : false`));
    await mgr.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Save').click()`);
    await until('saved in the store', async () => (await da('cat', 'e2e-ui')).includes('saved-from-ui'));
    const shot = async (url: string, out: string, w: number, h: number) => {
      const t = await cdp.open_(url);
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, t.sessionId);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: false }, t.sessionId);
      await sleep(1200);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, t.sessionId);
      fs.writeFileSync(out, Buffer.from(data, 'base64'));
      await cdp.send('Target.closeTarget', { targetId: t.targetId });
      console.log(`     screenshot ${out}`);
    };
    await shot(`chrome-extension://${EXTENSION_ID}/popup.html`, path.join(shots, 'da-popup.png'), 380, 520);
    await shot(`chrome-extension://${EXTENSION_ID}/manager.html`, path.join(shots, 'da-manager.png'), 1100, 700);
    await da('rm', 'e2e-ui');
  });

  // ================= phase 2 =================
  const daFail = async (...a: string[]) => {
    try { await da(...a); } catch (e: any) { return String(e.stderr ?? e.message).trim(); }
    throw new Error(`da ${a.join(' ')} should have failed`);
  };
  const T = await cdp.open_(base + 't'); // foreground tab
  await until('T loaded', async () => (await T.eval('document.readyState')) === 'complete');
  const tn = base + 't';
  const attached = async (tabId: number) =>
    (await mgr.eval(`chrome.debugger.getTargets().then(a => a.some(t => t.tabId === ${tabId} && t.attached))`)) as boolean;
  const tabIdOf = async (sub: string) => Number((await da('tabs')).split('\n').find((l) => l.split('\t')[1]!.includes(sub))!.split('\t')[0]);
  const netN = async (grep: string, ...extra: string[]) => {
    const l = (await da('net', tn, '--grep', grep, ...extra)).split('\n').find((x) => x.trim());
    if (!l) throw new Error(`no net line for ${grep}`);
    return l.trim().split(/\s+/)[0]!;
  };
  const tId = await tabIdOf(tn);
  const aJson = path.join(tmp, 'a.json'), bJson = path.join(tmp, 'b.json');

  await check('9. watch --reload captures the load GET; net default/--all/--grep/--json', async () => {
    await da('watch', tn, '--reload');
    await until('GET captured', async () => (await da('net', tn)).includes('/api/items'));
    const out = await da('net', tn);
    if (!/GET.*\/api\/items.*←/.test(out)) throw new Error(`no initiator on GET line:\n${out}`);
    if (out.includes('/min.js')) throw new Error('default net shows scripts');
    if (!(await da('net', tn, '--all')).includes('/min.js')) throw new Error('--all lacks /min.js');
    const g = await da('net', tn, '--grep', 'api/items');
    if (g.includes('/ws') || !g.includes('/api/items')) throw new Error(`grep wrong:\n${g}`);
    const j = JSON.parse(await da('net', tn, '--json'));
    if (!Array.isArray(j) || !j.length) throw new Error('--json not an array');
    fs.writeFileSync(aJson, JSON.stringify(j));
  });

  await check('10. da click triggers POST; net shows it with initiator; req details + redaction', async () => {
    await da('click', tn, '#btn');
    await until('POST captured', async () => (await da('net', tn)).includes('POST'));
    const line = (await da('net', tn, '--grep', 'api/post')).split('\n')[0]!;
    if (!line.includes('←')) throw new Error(`no initiator: ${line}`);
    const n = await netN('api/post');
    const r = await da('req', tn, n);
    if (!r.includes('"hello"') || !r.includes('world')) throw new Error(`post data missing:\n${r}`);
    if (!/"ok": true/.test(r)) throw new Error(`response body not pretty JSON:\n${r}`);
    if (!/redacted/.test(r) || r.includes('secret123')) throw new Error(`Authorization not redacted:\n${r}`);
    if (!(await da('req', tn, n, '--raw')).includes('secret123')) throw new Error('--raw does not show the token');
    fs.writeFileSync(bJson, JSON.stringify(JSON.parse(await da('net', tn, '--json'))));
  });

  await check('11. WebSocket entry shows frames', async () => {
    const n = await until('ws entry', () => netN('/ws', '--all'));
    const r = await da('req', tn, n);
    if (!r.includes('hello-ws-frame')) throw new Error(`no frame in req:\n${r}`);
  });

  await check('12. har is valid HAR 1.2 with bodies', async () => {
    const f = path.join(tmp, 'x.har');
    await da('har', tn, f);
    const h = JSON.parse(fs.readFileSync(f, 'utf8'));
    eq(h.log.version, '1.2', 'version');
    const es = h.log.entries as any[];
    const post = es.find((e) => e.request.method === 'POST');
    if (!post) throw new Error('no POST entry');
    if (!JSON.stringify(post.request.postData).includes('hello')) throw new Error('no post data');
    if (!String(post.response.content?.text).includes('post-reply')) throw new Error('no response body');
    if (JSON.stringify(post).includes('secret123')) throw new Error('har leaks token');
    if (!es.some((e) => e.request.url.endsWith('/api/items'))) throw new Error('no GET entry');
  });

  await check('13. console shows log, error, uncaught; --clear empties', async () => {
    const c = await until('console', async () => { const o = await da('console', tn); return o.includes('uncaught-e2e') && o; });
    if (!c.includes('clicked-log') || !c.includes('clicked-err')) throw new Error(c);
    await da('console', tn, '--clear');
    eq(await da('console', tn), '', 'console after clear');
  });

  await check('14. net-diff reports the POST as added', async () => {
    const d = await da('net-diff', aJson, bJson);
    if (!/api\/post/.test(d) || !d.includes('+')) throw new Error(d);
  });

  await check('15. listeners finds namedHandler with url:line; --ancestors runs', async () => {
    const l = await da('listeners', tn, '#btn');
    if (!l.includes('namedHandler') || !/app\.js:\d+/.test(l)) throw new Error(l);
    await da('listeners', tn, '#btn', '--ancestors');
  });

  await check('16. ax: button role/name; selector limits subtree', async () => {
    const full = await da('ax', tn);
    if (!/button "Press me"/.test(full)) throw new Error(full);
    const sub = await da('ax', tn, '#btn');
    if (!/button "Press me"/.test(sub) || sub.includes('Name field')) throw new Error(`subtree wrong:\n${sub}`);
  });

  await check('17. sources lists scripts; source --grep gives a window on minified', async () => {
    const s = await da('sources', tn);
    if (!s.includes('/app.js') || !s.includes('/min.js')) throw new Error(s);
    const g = await da('source', tn, '/min.js', '--grep', 'MARKER_XYZ_12345');
    if (!g.includes('MARKER_XYZ_12345')) throw new Error(g);
    if (g.length > 1200) throw new Error(`window not bounded: ${g.length} chars`);
  });

  await check('18. coverage start -> click -> stop lists namedHandler', async () => {
    await da('coverage', 'start', tn);
    await da('click', tn, '#btn');
    await da('click', tn, '#cvg');
    await sleep(500);
    const c = await da('coverage', 'stop', tn);
    console.log(c);
    for (const re of [/namedHandler \S+\/app\.js:1:27 1\b/, /covClick /, /hotFn \S+\/cov\.js:\d+:\d+ 20\+/, /bigEnd \S+\/big\.js:2502:20 1\b/, /lazyLoad \S+\/lazy\.js:1:22 1\b/, /lazyTimer /, /frameFn \S+\/frame:2:21 1\b/]) {
      if (!re.test(c)) throw new Error(`missing ${re}:\n${c}`);
    }
  });

  await check('18b. trace: the values at a place in a minified line, who sends a request, who handles a click; secrets masked', async () => {
    const during = async (...on: string[]) => { await da('trace', 'start', tn, ...on); await da('click', tn, '#btn'); await sleep(500); return da('trace', 'stop', tn); };
    const has = (s: string, ...res: RegExp[]) => { for (const re of res) if (!re.test(s)) throw new Error(`missing ${re}:\n${s}`); };
    const place = /\/min\.js:(\d+:\d+)/.exec((await da('coverage', 'start', tn), await da('eval', tn, '--main', 'void __minSign({ id: 42, token: "S3CR3T" }, 7)'), await da('coverage', 'stop', tn)))?.[1];
    if (!place) throw new Error('coverage does not show the minified function');
    await da('trace', 'start', tn, '--at', `min.js:${place}`, 'p, k, p.token');
    await da('eval', tn, '--main', 'void __minSign({ id: 42, token: "S3CR3T" }, 7)');
    const t = await da('trace', 'stop', tn);
    has(t, /p = \{"id": 42, "token": "<redacted/, /k = 7/, /p\.token = <redacted/, /at \S+ \S+\/min\.js:1:\d+/);
    if (t.includes('S3CR3T')) throw new Error(`a secret is shown:\n${t}`);
    has(await during('--xhr', '/api/post'), /^#1 .*\/api\/post/, /e = PointerEvent|e = MouseEvent/, /at namedHandler \S+\/app\.js:\d+:\d+/);
    has(await during('--event', 'click'), /^#1 .* click/, /at namedHandler \S+\/app\.js:\d+:\d+/);
    has(await during('--event', 'keyup'), /^\(no records/);
  });

  await recordScenario('18c.', da, daFail, (t, sel) => da('click', t, sel), async (u) => {
    const x = (await cdp.send('Target.getTargets')).targetInfos.find((i: any) => i.url.includes(u));
    await cdp.send('Target.activateTarget', { targetId: x.targetId });
  });

  await captureScenario('18d.', da, daFail);

  await check('19. inspect: cookie name + httpOnly, storage key, no values', async () => {
    const i = await da('inspect', tn);
    if (!/sid/.test(i) || !/httpOnly/i.test(i) || !i.includes('lskey')) throw new Error(i);
    if (i.includes(COOKIE_VAL) || i.includes('lsvalue-s3cr3t')) throw new Error('inspect leaks a value');
  });

  await check('20. click is trusted; hidden -> no box; covered -> names overlay', async () => {
    eq(await T.eval('window.__trusted'), true, 'isTrusted');
    eq(await da('eval', tn, 'window.__trusted', '--main'), 'true', 'da eval --main sees page globals');
    const h = await daFail('click', tn, '#hid');
    if (!/no box/i.test(h)) throw new Error(h);
    const c = await daFail('click', tn, '#cov');
    if (!/#ov/.test(c)) throw new Error(c);
  });

  await check('21. type returns value; key Enter submits form', async () => {
    eq(await da('type', tn, '#inp', 'hello'), 'hello', 'value');
    await da('type', tn, '#fi', 'abc');
    await da('key', tn, 'Enter');
    eq(await T.eval('window.__submitted'), true, 'submitted');
  });

  await check('22. wait finds the delayed element, times out on a missing one', async () => {
    await da('nav', tn, tn);
    await until('late exists soon', async () => true);
    if (!(await da('wait', tn, '#late')).startsWith('found')) throw new Error('late not found');
    if (!(await da('wait', tn, '#nope', '600')).startsWith('timeout')) throw new Error('no timeout');
  });

  await check('23. nav returns url/title and rejects file:', async () => {
    const o = await da('nav', tn, base + 'other');
    if (!o.includes('/other') || !o.includes('Other')) throw new Error(o);
    const e = await daFail('nav', base + 'other', 'file:///etc/hosts');
    if (!/file|http/i.test(e)) throw new Error(e);
    await da('nav', base + 'other', tn);
  });

  await check('24. shot of a background tab writes a PNG', async () => {
    const o = await da('open', base + 'other?bg');
    const id = o.split('\t')[0]!;
    const f = path.join(tmp, 'bg.png');
    await da('shot', id, f);
    const b = fs.readFileSync(f);
    if (b.subarray(1, 4).toString() !== 'PNG' || b.length < 200) throw new Error('not a PNG');
    await da('close', id);
  });

  await check('25. debugger; statement does not freeze the page while sources runs', async () => {
    const D = await cdp.open_(base + 'dbg');
    await sleep(800);
    await da('sources', base + 'dbg');
    const c0 = await D.eval('window.__c');
    await sleep(800);
    const c1 = await D.eval('window.__c');
    if (!(c1 > c0)) throw new Error(`counter frozen at ${c0}->${c1}`);
    await cdp.send('Target.closeTarget', { targetId: D.targetId });
  });

  await check('26. unwatch detaches; idle detach with test override', async () => {
    await da('unwatch', tn);
    // a tab opened through da is not also attached by this harness, so getTargets reflects only the extension
    const x = (await da('open', base + 'other?idle')).split('\t')[0]!;
    const xn = Number(x);
    eq(await attached(xn), false, 'attached before');
    await da('watch', x);
    eq(await attached(xn), true, 'attached after watch');
    await da('unwatch', x);
    eq(await attached(xn), false, 'attached after unwatch');
    await mgr.eval(`chrome.storage.local.set({ cdpIdleOverride: { oneShotMs: 1000, watchMs: 1500 } })`);
    await da('inspect', x);
    eq(await attached(xn), true, 'attached after one-shot');
    await until('one-shot idle detach', async () => !(await attached(xn)), 6000);
    await da('watch', x);
    eq(await attached(xn), true, 'attached after watch 2');
    await until('watch idle detach', async () => !(await attached(xn)), 8000);
    await mgr.eval(`chrome.storage.local.remove('cdpIdleOverride')`);
    await da('close', x);
  });

  // ================= da device =================
  const ev = async (tab: string, code: string) => daJson(tab, code);
  const LOOK = `({ w: innerWidth, h: innerHeight, coarse: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: none)').matches, narrow: matchMedia('(max-width: 400px)').matches, touch: navigator.maxTouchPoints, ua: navigator.userAgent, mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform, dpr: devicePixelRatio })`;
  const openTab = async (p: string) => (await da('open', base + p)).split('\t')[0]!;
  const stored = async (id: string) => (await mgr.eval(`chrome.storage.session.get('device:${id}').then(r => r['device:${id}'] ?? null)`)) as string | null;
  const pngSize = async (id: string) => {
    const f = path.join(shots, `da-${id}-${Date.now()}.png`);
    await da('shot', id, f);
    const b = fs.readFileSync(f);
    console.log(`     screenshot ${f}`);
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  };

  await check('29. device phone: width, pointer, hover, touch, UA and hints; a reload sends them', async () => {
    const id = await openTab('dev?a');
    const was = await ev(id, LOOK);
    eq([was.coarse, was.touch, was.narrow], [false, 0, false], 'before');
    const out = await da('device', id, 'phone');
    if (!/^phone 390x\d+$/.test(out)) throw new Error(out);
    eq(await attached(Number(id)), true, 'attached');
    const p = await ev(id, LOOK);
    eq([p.w, p.coarse, p.hover, p.narrow, p.touch, p.mobile, p.platform, p.dpr], [390, true, true, true, 5, true, 'Android', 3], 'phone');
    if (p.h > 844 || !/Android.* Mobile /.test(p.ua)) throw new Error(JSON.stringify(p));
    await da('nav', id, base + 'dev?b');
    const req = seen.filter((r) => r.url === '/dev?b').at(-1)!;
    if (!/Android.* Mobile /.test(req.ua)) throw new Error(req.ua);
    eq([req.mobile, req.platform], ['?1', '"Android"'], 'client hints on the request');
    eq(await ev(id, `'ontouchstart' in window`), true, 'touch events after a load');
    eq(await ev(id, LOOK).then((x) => x.w), 390, 'kept across navigation');
    await da('nav', id, base.replace('127.0.0.1', 'localhost') + 'dev?c');
    eq(await ev(id, '[innerWidth, navigator.maxTouchPoints]'), [390, 5], 'kept across a cross-site navigation');
    await da('device', id, 'off');
    const now = await ev(id, LOOK);
    eq([now.w, now.coarse, now.touch, now.ua, now.mobile, now.dpr], [was.w, false, 0, was.ua, false, was.dpr], 'restored');
    eq([await attached(Number(id)), await stored(id)], [false, null], 'detached, forgotten');
    eq(await da('device', id, 'off'), 'off', 'off when not on');
    eq(await attached(Number(id)), false, 'off attaches nothing');
    await da('close', id);
  });

  await check('30. device: click and type land, shot is the device screen; tablet after phone', async () => {
    for (const p of ['dev', 'nometa']) {
      const id = await openTab(p);
      await da('device', id, 'phone');
      await da('click', id, '#corner');
      eq(await ev(id, 'window.__hit ?? 0') , 0, 'isolated world has no page global');
      eq(JSON.parse(await da('eval', id, '--main', 'window.__hit ?? 0')), 1, `click on /${p}`);
      eq(await da('type', id, '#in', 'hi'), 'hi', 'type');
      const [vw, vh] = (await ev(id, p === 'dev' ? '[innerWidth, innerHeight]' : '[390, visualViewport.height * visualViewport.scale]')) as [number, number];
      const [w, h] = await pngSize(id);
      eq(w, vw * 3, 'shot width');
      if (Math.abs(h! - vh * 3) > 6) throw new Error(`shot height ${h}, viewport ${vh}`);
      eq(await ev(id, 'navigator.maxTouchPoints'), 5, 'kept after one-shots');
      const out = await da('device', id, 'tablet');
      if (!/^tablet 768x\d+$/.test(out)) throw new Error(out);
      const t = await ev(id, LOOK);
      eq([t.coarse, t.mobile], [true, false], 'tablet');
      if (/ Mobile /.test(t.ua) || !/Android/.test(t.ua)) throw new Error(t.ua);
      if (p === 'dev') eq(t.w, 768, 'tablet width');
      await da('click', id, '#corner');
      eq(JSON.parse(await da('eval', id, '--main', 'window.__hit')), 2, 'tablet click');
      await da('close', id);
      await until('forgotten with the tab', async () => (await stored(id)) === null);
    }
  });

  await check('31. device and watch: no idle detach; watch, unwatch and off keep what the other holds', async () => {
    const id = await openTab('dev');
    const n = Number(id);
    const real = await ev(id, '[innerWidth, navigator.userAgent]');
    await mgr.eval(`chrome.storage.local.set({ cdpIdleOverride: { oneShotMs: 800, watchMs: 1500 } })`);
    try {
      await da('watch', id);
      await da('device', id, 'phone');
      await da('unwatch', id);
      await sleep(1500);
      eq([await attached(n), await ev(id, 'innerWidth')], [true, 390], 'after unwatch and past the idle time');
      await da('watch', id);
      await until('watch idles out', async () => (await daFail('net', id)).includes('not watched'), 8000).catch(() => {});
      await sleep(2000); // "da net" itself restarts the idle time: leave it alone for one watch period
      const off = await daFail('net', id);
      if (!/not watched.*cut off at .*left unused/.test(off)) throw new Error(`watch still on, or no reason given: ${off}`);
      eq([await attached(n), await ev(id, 'innerWidth')], [true, 390], 'device outlives the watch idle time');
      await mgr.eval(`chrome.storage.local.remove('cdpIdleOverride')`);
      await da('watch', id);
      await da('device', id, 'off');
      eq([await attached(n), await ev(id, '[innerWidth, navigator.userAgent]')], [true, real], 'off under watch: restored, still attached');
      await da('nav', id, base + 'dev?w');
      if (!(await da('net', id, '--all')).includes('/dev?w')) throw new Error('watch stopped capturing');
      await da('device', id, 'off');
      eq(await attached(n), true, 'off when not on leaves the watch');
      await da('unwatch', id);
      eq(await attached(n), false, 'detached');
    } finally {
      await mgr.eval(`chrome.storage.local.remove('cdpIdleOverride')`);
    }
    await da('close', id);
  });

  await check('32. device survives a service worker restart; a lost target ends it', async () => {
    const id = await openTab('dev');
    await da('device', id, 'phone');
    await da('awake', id);
    const sw = async () => ((await cdp.send('Target.getTargets')).targetInfos as { targetId: string; type: string; url: string }[]).filter((x) => x.type === 'service_worker' && x.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
    const before = await sw();
    for (const x of before) await cdp.send('Target.closeTarget', { targetId: x.targetId });
    await until('the worker is gone', async () => !(await sw()).some((x) => before.some((o) => o.targetId === x.targetId)));
    await reconnect(); // wakes the worker
    await until('host connected again', async () => (await status())?.connected, 30000);
    await sleep(1000);
    eq([await ev(id, '[innerWidth, navigator.maxTouchPoints, document.visibilityState]'), await attached(Number(id))], [[390, 5, 'visible'], true], 'after restart');
    await da('click', id, '#corner');
    eq([JSON.parse(await da('eval', id, '--main', 'window.__hit')), await ev(id, 'innerWidth')], [1, 390], 'one-shot after restart');
    // The same onDetach as Cancel on the debugging bar (which cannot be clicked from here): Chrome drops the debugger itself.
    const { targetInfos } = await cdp.send('Target.getTargets');
    const t = (targetInfos as { targetId: string; url: string; type: string }[]).find((x) => x.type === 'page' && x.url === base + 'dev')!;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    await cdp.send('Page.navigate', { url: 'chrome://version' }, sessionId);
    await until('forgotten', async () => (await stored(id)) === null);
    await cdp.send('Page.navigate', { url: base + 'dev' }, sessionId);
    await cdp.send('Target.detachFromTarget', { sessionId });
    await until('back', async () => (await ev(id, 'location.pathname')) === '/dev');
    eq([await ev(id, 'navigator.maxTouchPoints'), await attached(Number(id))], [0, false], 'no longer emulated');
    await da('close', id);
  });

  const FRAMES = `[...(document.getElementById('da-device-both')?.shadowRoot.querySelectorAll('iframe') ?? [])]`;
  const overlay = `!!document.getElementById('da-device-both')`;

  await check('33. device both: two same-URL frames that say phone; off restores; switching; userscripts', async () => {
    await put('e2e-frames', `// ==UserScript==
// @name        e2e frames
// @match       http://127.0.0.1/*
// @all-frames
// ==/UserScript==
document.documentElement.dataset.runs = String(1 + Number(document.documentElement.dataset.runs ?? 0));
`);
    await synced('e2e-frames');
    const id = await openTab('dev?q=1#h');
    const n = Number(id);
    const styleOf = `[document.documentElement.hasAttribute('style'), document.documentElement.style.cssText]`;
    const was = await ev(id, styleOf);
    eq(await da('device', id, 'both'), 'both', 'output');
    eq(await ev(id, `${FRAMES}.map(f => [f.contentWindow.innerWidth, f.contentWindow.location.href === location.href])`), [[390, true], [768, true]], 'frames');
    eq(await ev(id, `[...document.getElementById('da-device-both').shadowRoot.querySelectorAll('iframe')].map(f => f.previousSibling.textContent)`), ['Phone · 390px', 'Tablet · 768px'], 'labels');
    eq(await ev(id, `${FRAMES}.map(f => { const n = f.contentWindow.navigator; return [/Android.* Mobile /.test(n.userAgent), n.userAgentData.mobile, n.userAgentData.platform, n.maxTouchPoints, f.contentWindow.matchMedia('(pointer: coarse)').matches]; })`), [[true, true, 'Android', 5, true], [true, true, 'Android', 5, true]], 'identity');
    eq([await attached(n), await stored(id)], [true, 'both'], 'held');
    eq(await ev(id, 'document.documentElement.style.overflow'), 'hidden', 'page does not scroll behind');
    await until('userscript ran in the frames', async () => (await ev(id, `${FRAMES}.map(f => f.contentDocument.documentElement.dataset.runs ?? '')`)).join() === '1,1');
    eq(await ev(id, `[document.documentElement.dataset.runs, ${FRAMES}.some(f => f.contentDocument.getElementById('da-device-both'))]`), ['1', false], 'once on top, no overlay inside');
    eq(await ev(id, `(() => { const b = document.getElementById('da-device-both').shadowRoot.firstChild; return [b.scrollWidth > b.clientWidth, b.scrollWidth >= 1230]; })()`), [true, true], 'a narrow tab scrolls sideways');
    const click = await daFail('click', id, '#corner');
    if (!/covered|da-device-both/.test(click)) throw new Error(click);
    await pngSize(id);
    const shot1 = await attached(n);
    await ev(id, `${FRAMES}[0].contentDocument.getElementById('corner').click()`);
    eq(await da('device', id, 'both'), 'both', 'again');
    eq(await ev(id, `${FRAMES}.length`), 2, 'still two');
    await da('device', id, 'phone');
    eq([await ev(id, overlay), await ev(id, 'innerWidth'), await ev(id, styleOf)], [false, 390, was], 'both -> phone');
    await da('device', id, 'both');
    eq(await ev(id, `[navigator.maxTouchPoints, ${FRAMES}.map(f => f.contentWindow.innerWidth), / Mobile /.test(${FRAMES}[0].contentWindow.navigator.userAgent)]`), [5, [390, 768], true], 'phone -> both');
    await da('device', id, 'tablet');
    eq([await ev(id, overlay), await ev(id, 'innerWidth')], [false, 768], 'both -> tablet');
    await da('device', id, 'both');
    eq(await da('device', id, 'off'), 'off', 'off');
    eq([await ev(id, overlay), await ev(id, styleOf)], [false, was], 'page restored');
    console.log(`     attached after shot: ${shot1}`);
    await da('device', id, 'both');
    await da('eval', id, 'location.reload()');
    await until('a reload ends it', async () => (await ev(id, `document.readyState === 'complete' && !${overlay} && navigator.maxTouchPoints === 0 && !/Android/.test(navigator.userAgent)`)) === true);
    await until('let go', async () => !(await attached(n)) && (await stored(id)) === null);
    await da('rm', 'e2e-frames');
    await da('close', id);
  });

  await check('34. device both on a page that refuses framing: an error, the page as before, the previous mode back', async () => {
    for (const p of ['xfo', 'csp', 'bust']) {
      const id = await openTab(p);
      const state = `[location.href, document.documentElement.getAttribute('style'), ${overlay}, getComputedStyle(document.body).display]`;
      const was = await ev(id, state);
      const e = await daFail('device', id, 'both').catch((err) => { throw new Error(`${p}: ${err.message}`); });
      if (!/phone" or "tablet/.test(e)) throw new Error(`${p}: ${e}`);
      await sleep(500);
      eq(await ev(id, state), was, `${p}: untouched`);
      eq([await ev(id, 'navigator.maxTouchPoints'), await stored(id)], [0, null], `${p}: desktop`);
      if (p === 'xfo') {
        await da('device', id, 'phone');
        await daFail('device', id, 'both');
        eq([await ev(id, 'navigator.maxTouchPoints'), await stored(id)], [5, 'phone'], 'phone is back');
        await da('device', id, 'off');
      }
      await da('close', id);
    }
  });

  await check('35. awake: a background tab draws and its timers run, across actions and sites, until off', async () => {
    const id = await openTab('dev');
    const n = Number(id);
    // Frames and 50 ms timers in 2 s, in the page itself.
    const look = `new Promise(r => { let f = 0, t = 0; const d = () => { f++; requestAnimationFrame(d); }; d(); const i = setInterval(() => t++, 50); setTimeout(() => { clearInterval(i); r([document.visibilityState, document.hasFocus(), f, t]); }, 2000); })`;
    const asleep = async (l: string) => { const v = await ev(id, look); if (v[0] !== 'hidden' || v[1] || v[2] > 5) throw new Error(`${l}: ${v}`); return v; };
    const awake = async (l: string) => { const v = await ev(id, look); if (v[0] !== 'visible' || !v[1] || v[2] < 40 || v[3] < 25) throw new Error(`${l}: ${v}`); return v; };
    console.log(`     asleep ${await asleep('before')}`);
    eq(await da('awake', id), 'awake', 'output');
    console.log(`     awake ${await awake('on')}`);
    eq(await mgr.eval(`chrome.tabs.get(${n}).then(t => t.active)`), false, 'still in the background');
    await da('click', id, '#corner');
    await da('device', id, 'phone');
    await da('device', id, 'off');
    await awake('after a click and device mode');
    await da('nav', id, base.replace('127.0.0.1', 'localhost') + 'dev');
    await awake('on another site');
    eq(await da('awake', id, 'off'), 'off', 'output of off');
    eq(await attached(n), false, 'detached');
    await asleep('off');
    await da('close', id);
  });

  await check('27. SKILL.md main-world fetch/XHR recipe patches both paths; disable restores', async () => {
    const skill = fs.readFileSync(path.join(repo, 'skills/doanything/SKILL.md'), 'utf8');
    const m = /## Recipe[\s\S]*?```js\n([\s\S]*?)```/.exec(skill);
    if (!m) throw new Error('recipe not found');
    await put('e2e-patch', m[1]!.replace('https://example.com/*', 'http://127.0.0.1/*'));
    await until('registered', async () => (await regIds()).includes('e2e-patch'));
    const read = async () => { await da('nav', tn, tn); return (await T.eval(`window.__ready.then(() => JSON.stringify(window.__r))`)) as string; };
    const p = JSON.parse(await read());
    eq(p.fetch.items.length, 1, 'fetch items patched');
    eq(p.xhr?.items?.length, 1, 'xhr(json) items patched');
    await da('disable', 'e2e-patch');
    await until('unregistered', async () => !(await regIds()).includes('e2e-patch'));
    const o = JSON.parse(await read());
    eq([o.fetch.items.length, o.xhr.items.length], [2, 2], 'originals restored');
    await da('rm', 'e2e-patch');
  });

  await check('27a2. a link on a local address is refused: no Install button', async () => {
    const link = await cdp.open_(localLinkUrl);
    const found = await until('install page opened', async () => (((await cdp.send('Target.getTargets')).targetInfos as { targetId: string; url: string }[]).find((t) => t.url.includes('/manager.html#/install'))) ?? false);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: found.targetId, flatten: true });
    await until('refusal shown', async () => cdp.evalIn(sessionId, `document.body.innerText.includes('Cannot install from this link')`));
    eq(await cdp.evalIn(sessionId, `[...document.querySelectorAll('button')].some(b => b.textContent === 'Install and turn on')`), false, 'no install button');
    await cdp.send('Target.closeTarget', { targetId: found.targetId });
    await cdp.send('Target.closeTarget', { targetId: link.targetId });
  });

  await check('27b. install from a link with the host stopped; the script runs on a page', async () => {
    // Chrome starts the host from this launcher: moved away, a reconnect finds no host. Only the pid this test started is stopped.
    const launcher = path.join(dataDirIn(home), 'bin', 'host');
    const pid = Number((await execP('lsof', ['-t', socks()[0]!]).catch(() => ({ stdout: '' }))).stdout.split('\n')[0]);
    if (!pid) throw new Error('could not find host pid via lsof');
    fs.renameSync(launcher, launcher + '.off');
    try {
      process.kill(pid, 'SIGTERM');
      await until('host stopped', async () => !(await status())?.connected);
      const link = await cdp.open_(linkUrl); // the background opens the install page beside it
      const targets = async () => ((await cdp.send('Target.getTargets')).targetInfos as { targetId: string; url: string }[]).filter((t) => t.url.includes('/manager.html#/install'));
      const found = await until('install page opened', async () => (await targets())[0] ?? false);
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: found.targetId, flatten: true });
      const btn = (label: string) => `[...document.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)} && !b.disabled)`;
      await until('install button', async () => cdp.evalIn(sessionId, `!!(${btn('Install and turn on')})`))
        .catch(async (e) => { throw new Error(`${(e as Error).message} | page: ${String(await cdp.evalIn(sessionId, 'document.body.innerText.slice(0, 400)'))}`); });
      await cdp.evalIn(sessionId, `${btn('Install and turn on')}.click()`);
      await until('stored', async () => mgr.eval(`chrome.storage.local.get('script:e2e-link').then(r => !!r['script:e2e-link']?.code)`));
      eq((await status())?.connected, false, 'the host stayed down');
      const p = await cdp.open_(base + 'other');
      await until('runs on the page', async () => (await p.eval(`document.documentElement.dataset.fromLink`)) === '1');
      await cdp.send('Target.closeTarget', { targetId: p.targetId });
      await cdp.send('Target.closeTarget', { targetId: found.targetId });
      await cdp.send('Target.closeTarget', { targetId: link.targetId });
    } finally {
      fs.renameSync(launcher + '.off', launcher);
      await reconnect();
      await until('host back', async () => (await status())?.connected, 30000);
    }
    await da('rm', 'e2e-link');
  });

  await check('27c. da write of the real youtube example stores its 4 lib files', async () => {
    const f = path.join(repo, 'examples/youtube/youtube-download.user.js');
    await da('write', 'e2e-yt', f);
    eq(await da('cat', 'e2e-yt'), fs.readFileSync(f, 'utf8').trim(), 'da cat returns the example');
    const files = (await mgr.eval(`chrome.storage.local.get('script:e2e-yt').then(r => Object.keys(r['script:e2e-yt'].files ?? {}).sort())`)) as string[];
    eq(files, ['lib/youtube/mp4.js', 'lib/youtube/style.css', 'lib/youtube/ui.js', 'lib/youtube/visionos.js'], 'lib files in the store');
    await da('rm', 'e2e-yt');
  });

  await check('27d. a second profile of the same Chrome: its own socket, no scripts, no tab mixed up', async () => {
    await put('e2e-first', CSS);
    const mine = (await da('profiles')).split('\t')[2]!;
    const old = socks();
    // A running headless Chrome takes no command to open another profile, so it starts again with both.
    await cdp.send('Browser.close').catch(() => {});
    await Promise.race([exited, sleep(15000)]);
    const stateFile = path.join(udd, 'Local State');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.profile.last_active_profiles = ['Default', 'Profile 1'];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    ({ cdp, exited } = await launch());
    await until('two sockets', () => socks().length === 2, 30000);
    await until('both answer', async () => (await da('profiles')).split('\n').length === 2);
    if (!old.every((s) => socks().includes(s))) throw new Error('the first profile lost its socket');
    const other = (await da('profiles')).split('\n').map((l) => l.split('\t')[2]!).find((id) => id !== mine)!;
    await da('profile', 'name', 'second', '--profile', other);
    await da('open', base, '--profile', mine);
    // The second profile has no window yet, and only its own extension can open one there. The blank tab stays: without a window Chrome unloads the profile.
    const infos = (await cdp.send('Target.getTargets')).targetInfos as { targetId: string; type: string; url: string; browserContextId: string }[];
    const first = infos.find((t) => t.type === 'page')!.browserContextId;
    const sw = infos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${EXTENSION_ID}/`) && t.browserContextId !== first)!;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    await cdp.evalIn(sessionId, `chrome.windows.create({ url: ['about:blank', ${JSON.stringify(base + 'other')}] }).then(() => 0)`);
    eq((await da('ls', '--profile', mine)).split('\t')[0], 'e2e-first', 'the first profile has its script');
    eq(await da('ls', '--profile', 'second'), '', 'the second starts empty');
    const err = await da('ls').then(() => '', (e) => String(e.stderr));
    if (!/several profiles are connected .*chrome\/second/.test(err)) throw new Error(`a guess instead of a refusal: ${err}`);
    await until('the page of the second profile is listed as its own', async () => (await da('tabs')).split('\n').some((l) => l.includes(base + 'other') && l.endsWith('\tchrome/second')));
    const id = (await da('tabs', '--profile', 'second')).split('\n').find((l) => l.includes(base + 'other'))!.split('\t')[0]!;
    await da('close', id); // the id alone finds its profile
    if ((await da('tabs', '--profile', 'second')).includes(base + 'other')) throw new Error('not closed');
    if (!(await da('tabs', '--profile', mine)).includes(base)) throw new Error('a tab of the first profile is gone');
    await da('rm', 'e2e-first', '--profile', mine);
  });

  await check('28. clean shutdown: host exits, socket removed', async () => {
    const pid = Number((await execP('lsof', ['-t', socks()[0]!]).catch(() => ({ stdout: '' }))).stdout.split('\n')[0]);
    if (!pid) throw new Error('could not find host pid via lsof');
    await cdp.send('Browser.close').catch(() => {});
    await Promise.race([exited, sleep(15000)]);
    await until('host exit', () => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    });
    await until('socket removed', () => !socks().length);
  });
} catch (e) {
  console.log(`FAIL setup\n     ${e instanceof Error ? e.stack : e}`);
  results.push(['setup', false, String(e)]);
} finally {
  chrome?.kill('SIGKILL');
  server?.close();
  tlsServer?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((r) => !r[1]).length;
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
