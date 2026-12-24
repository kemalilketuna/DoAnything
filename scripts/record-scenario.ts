import http from 'node:http';
import { check, sleep, until } from './harness.ts';

// `mouse` clicks where a person's mouse would: `da click` on Zen goes straight to the element.
// `da record`: the same steps and the same expectations on Chrome (e2e.ts) and Zen (e2e-firefox.ts).
const PAGE = (other: string) => `<!doctype html><title>Rec</title><meta charset=utf-8>
<button id="add"><b>Add to</b> cart</button> <button id="route">Details</button> <button id="self">Self</button>
<form id="f"><label for="who">Your name</label><input id="who"><input id="pw" type="password" placeholder="Password"><button>Send</button></form>
<label><input type="checkbox" id="gift"> Gift</label>
<div id="note" contenteditable>x</div><div id="mona"><textarea style="width:1px;height:1px;opacity:0"></textarea><div id="line">typed-in-editor</div></div><button aria-label="token=S3CR3T">Key</button>
<div id="host" style="display:inline-block"></div>
<iframe id="fr" src="${other}/frame" style="width:200px;height:80px;border:0"></iframe><img src="/gone.png">
<script>
const $ = (id) => document.getElementById(id);
$('add').addEventListener('click', async function addToCart() { const r = await fetch('/api/cart?token=S3CR3T', { method: 'POST' }); console.error('cart failed', r.status, 'token=S3CR3T'); setTimeout(() => { throw new Error('boom-rec'); }, 0); });
$('route').addEventListener('click', () => history.pushState(null, '', '/details'));
$('self').addEventListener('click', () => $('host').click());
$('host').attachShadow({ mode: 'open' }).innerHTML = '<button id="in">Inside</button>';
$('f').addEventListener('submit', (e) => { e.preventDefault(); location.href = '${other}/second?token=S3CR3T'; });
</script>`;

export async function recordScenario(name: string, da: (...a: string[]) => Promise<string>, daFail: (...a: string[]) => Promise<string>, mouse: (tab: string, selector: string) => Promise<unknown>, front: (url: string) => Promise<unknown>): Promise<void> {
  let port = 0;
  const server = http.createServer((q, s) => {
    const u = q.url!.split('?')[0]!;
    const send = (code: number, type: string, body: string) => (s.writeHead(code, { 'content-type': type }), s.end(body));
    q.resume();
    if (u === '/api/cart') return send(500, 'application/json', '{"error":"no stock"}');
    if (u === '/api/slow') return void setTimeout(() => send(200, 'application/json', '{}'), 1200);
    if (u === '/late') return void setTimeout(() => send(200, 'text/html', '<!doctype html><title>Late</title><input id="q"><script>let z; q.oninput = () => { clearTimeout(z); z = setTimeout(() => fetch("/api/found"), 300); }</script>'), 700);
    if (u === '/api/found') return send(200, 'application/json', '{}');
    if (u === '/frame') return send(200, 'text/html', '<!doctype html><body style="margin:0"><button id="deep" style="width:200px;height:80px">Deep</button>');
    if (u === '/second') return send(200, 'text/html', '<!doctype html><title>Second</title><button id="b2">Go</button><script>document.getElementById("b2").onclick = () => { open("/popup"); setTimeout(async () => { await fetch("/api/slow"); console.log("second-log"); }, 200); }</script>');
    if (u === '/popup') return send(200, 'text/html', '<!doctype html><title>Popup</title>');
    if (u === '/rec' || u === '/details') return send(200, 'text/html', PAGE(`http://localhost:${port}`)); // another site than 127.0.0.1
    send(404, 'text/plain', 'no');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const open = async (p: string) => (await da('open', base + p)).split('\t')[0]!;
  const has = (s: string, ...res: RegExp[]) => { for (const re of res) if (!re.test(s)) throw new Error(`missing ${re} in:\n${s}`); };
  const hasNot = (s: string, ...res: RegExp[]) => { for (const re of res) if (re.test(s)) throw new Error(`${re} must not be in:\n${s}`); };
  try {
    await check(`${name} record: --reload returns in the new page; in a background tab, where timers wait a second, stop still has the request that typing starts`, async () => {
      const T = await open('/late');
      await da('wait', T, '#q');
      const born = () => da('eval', T, 'performance.timeOrigin');
      let was = await born();
      for (const start of [['watch', T, '--reload'], ['record', 'start', T, '--reload']]) {
        await da(...start);
        const now = await born();
        if (now === was) throw new Error(`da ${start[0]} --reload returned while the old page was still there`);
        was = now;
      }
      await da('wait', T, '#q');
      await da('type', T, '#q', 'mug');
      has(await da('record', 'stop', T), / type {2}input#q/, / GET {2}200 .*\/api\/found/);
      await da('close', T);
    });
    await check(`${name} record: one list by time of what is done, requests and console, over pages of two sites; nothing typed is in it`, async () => {
      const T = await open('/rec');
      const before = await daFail('record', 'stop', T);
      has(before, /is not being recorded: run "da record start \d+" first/);
      await da('record', 'start', T, '--reload');
      has(await daFail('record', 'start', T), /already recording/);
      await da('wait', T, '#add');
      await until('the frame', async () => (await da('net', T, '--all')).includes('/gone.png'));
      await sleep(500);
      await da('click', T, '#add');
      await until('the error', async () => (await da('console', T)).includes('boom-rec'));
      await da('click', T, '#route');
      await da('click', T, '#self');
      await sleep(100);
      await mouse(T, '#host'); // hits the button in its shadow root
      await da('click', T, '#gift');
      await mouse(T, '#fr'); // hits the button in the frame of the other site
      await da('click', T, '#line');
      await da('click', T, 'button[aria-label^=token]');
      await da('type', T, '#note', 'Dear-diary');
      await da('type', T, '#who', 'Ada-Lovelace');
      await da('type', T, '#pw', 'hunter2-pass');
      await da('key', T, 'Enter');
      await da('wait', T, '#b2');
      await front('/second'); // Chrome tells who opened a tab only for a tab in front, as a person's is
      await da('click', T, '#b2');
      const out = await da('record', 'stop', T); // at once: it waits for what the click started
      console.log(out.split('\n').map((l) => `     ${l.slice(0, 230)}`).join('\n'));
      hasNot(out, /S3CR3T/, /typed-in-editor/, /diary/i, /lovelace/i, /hunter2/, /^note:/m);
      const rows = out.split('\n');
      let at = 0; // each one after the one before it
      for (const re of [
        /^recorded \d+\.\d s from /, / page {2}http:\/\/127\.0\.0\.1:\d+\/rec$/, / request {2}#\d+ {2}GET {2}404 .*\/gone\.png/,
        / click {2}button#add {2}"Add to cart"/, / request {2}#\d+ {2}POST {2}500 {2}\d+ ms .*\/api\/cart\?token=<redacted[^>]*> {2}← addToCart \S+\/rec:\d+:\d+/, / console {2}error {2}cart failed 500 token=<redacted/, / console {2}error {2}Uncaught Error: boom-rec/,
        / click {2}button#route {2}"Details"/, / address {2}\S+\/details$/, / click {2}button#self {2}"Self"/, / click {2}div#host >> button#in {2}"Inside"/, / check {2}on {2}input#gift {2}"Gift"/,
        / click {2}button#deep {2}"Deep" {2}\(in frame http:\/\/localhost:\d+\/frame\)/, / click {2}div#line$/, / click {2}button:nth-of-type\(\d\) {2}"token=<redacted/, / type {2}div#note/, / type {2}input#who {2}"Your name"/, / type {2}input#pw {2}"Password"/, / key {2}Enter {2}input#pw/, / click {2}by key {2}form#f > button {2}"Send"/, / submit {2}form#f/,
        / page {2}http:\/\/localhost:\d+\/second\?token=<redacted/, / click {2}button#b2 {2}"Go"/,
      ]) {
        const i = rows.findIndex((r, i) => i >= at && re.test(r));
        if (i < 0) throw new Error(`missing (or out of order) ${re} in:\n${out}`);
        at = i + 1;
      }
      has(out, / request {2}#\d+ {2}GET {2}200 {2}1\d\d\d ms .*\/api\/slow/, / console {2}log {2}second-log/, /^next: "da req \d+ <n>"/m, / new tab {2}id \d+/);
      if (rows.filter((r) => / click {2}/.test(r) && /#host/.test(r)).length !== 1) throw new Error(`a click made by a script is recorded:\n${out}`);
      if (rows.filter((r) => / (page|address) {2}\S+\/second/.test(r)).length !== 1) throw new Error(`a page load is listed twice:\n${out}`);
      const n = /#(\d+) {2}POST/.exec(out)![1]!;
      has(await da('req', T, n), /no stock/); // the numbers stay good for `da req`
      await da('click', T, '#b2');
      has(await daFail('record', 'stop', T), /is not being recorded/);
      await da('unwatch', T);
      const popup = (await da('tabs')).split('\n').filter((l) => l.includes(`:${port}/popup`)).map((l) => l.split('\t')[0]!);
      for (const t of [T, ...popup]) await da('close', t);
    });

    await check(`${name} record: a watch that ends or a closed tab loses nothing recorded before it, and stop says so`, async () => {
      const T = await open('/rec');
      await da('record', 'start', T); // a page that is open already
      await da('click', T, '#add');
      await until('the error', async () => (await da('console', T)).includes('boom-rec'));
      await da('unwatch', T);
      await da('click', T, '#route');
      await sleep(300);
      await da('close', T);
      await sleep(300);
      const out = await da('record', 'stop', T);
      has(out, /^note: page events end at \d\d:\d\d:\d\d: the tab was closed$/m, /^note: requests and console end before stop/m, /click {2}button#add/, /POST {2}500/, /boom-rec/, /click {2}button#route/);
      hasNot(out, / page {2}/);
    });
  } finally { server.close(); server.closeAllConnections(); }
}
