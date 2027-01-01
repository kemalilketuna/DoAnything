import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { check, eq, until } from './harness.ts';

// `da capture`: the same steps and expectations on Chrome (e2e.ts) and Zen (e2e-firefox.ts). More requests and messages than
// `da net` (1000) and `da console` (500) keep.
const REQUESTS = 1100, MESSAGES = 600, BIG = 3_000_000; // BIG: over the 2 MB a plain watch keeps of one body on Chrome
const PAGE = `<!doctype html><title>Cap</title><button id="go">Go</button><script>
const S = 'S3C' + 'R3T'; // whole only when it is sent or logged: masking goes by name, not by what a source file holds
document.getElementById('go').onclick = async () => {
  for (let i = 0; i < ${MESSAGES}; i++) console.log('message-' + i, 'token=' + S);
  for (let i = 0; i < ${REQUESTS}; i += 50) await Promise.all(Array.from({ length: 50 }, (_, k) => fetch('/api/n/' + (i + k)).then((r) => r.text())));
  await fetch('/api/access-token/' + S + '/post', { method: 'POST', headers: { Authorization: S }, body: JSON.stringify({ password: S, note: 'posted' }) });
  await (await fetch('/api/big')).text();
  document.title = 'done';
};</script>`;

export async function captureScenario(name: string, da: (...a: string[]) => Promise<string>, daFail: (...a: string[]) => Promise<string>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'da-capture-'));
  const server = http.createServer((q, s) => {
    const u = q.url!;
    q.resume();
    const send = (type: string, body: string) => (s.writeHead(200, { 'content-type': type, 'set-cookie': 'capture-sid=S3CR3T' }), s.end(body));
    if (u === '/cap') return send('text/html', PAGE);
    if (u === '/api/big') return send('text/plain', 'b'.repeat(BIG));
    if (u.startsWith('/api/')) return send('application/json', JSON.stringify({ u: u.split('/').at(-1), access_token: 'S3CR3T' }));
    s.writeHead(204).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/cap`;
  const open = async () => (await da('open', url)).split('\t')[0]!;
  const read = (d: string) => fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { sequence: number; method: string; params: any });
  try {
    await check(`${name} capture: every request, body and message beyond the limits of da net and da console is on disk, without a secret`, async () => {
      const T = await open(), out = path.join(dir, 'run');
      await da('capture', 'start', T, out, '--reload');
      await da('wait', T, '#go');
      await da('unwatch', T); // does not end it
      await da('click', T, '#go');
      await until('the page to finish', async () => (await da('eval', T, 'document.title')).includes('done'), 60_000);
      const m = JSON.parse(await da('capture', 'stop', T));
      const ev = read(out);
      console.log(`     ${m.events} events, ${m.bytes} bytes, missing ${m.missing}`, ev.filter((e) => e.method === 'capture.missing').slice(0, 3).map((e) => JSON.stringify(e.params)).join(' '));
      eq([m.status, m.issues, m.missing, m.events], ['complete', [], 0, ev.length], 'manifest');
      eq(ev.every((e, i) => e.sequence === i + 1), true, 'sequence without gaps');
      const started = ev.filter((e) => e.method === 'Network.requestWillBeSent' || e.method === 'network-event.available').map((e) => ({ id: e.params.requestId ?? e.params.actor, url: String(e.params.request?.url ?? e.params.url) }));
      const body = new Map(ev.filter((e) => e.method === 'capture.responseBody').map((e) => [e.params.requestId, e.params.body as string]));
      const bodyOf = (end: string) => body.get(started.find((r) => r.url.endsWith(end))?.id);
      for (let i = 0; i < REQUESTS; i++) if (!bodyOf(`/api/n/${i}`)?.includes(`"u":"${i}"`)) throw new Error(`no body of request ${i}: ${bodyOf(`/api/n/${i}`)}`);
      eq(bodyOf('/api/big')?.length, BIG, 'the big body');
      const text = JSON.stringify(ev);
      for (let i = 0; i < MESSAGES; i++) if (!text.includes(`message-${i}"`) && !text.includes(`message-${i}\\"`)) throw new Error(`no message ${i}`);
      if (!text.includes('posted')) throw new Error('no request body');
      if (text.includes('S3CR3T')) throw new Error(`a secret is on disk: …${text.slice(text.indexOf('S3CR3T') - 200, text.indexOf('S3CR3T') + 20)}`);
      await daFail('net', T); // the watch it began is over
      if (!/EEXIST/.test(await daFail('capture', 'start', T, out))) throw new Error('wrote into an existing folder');
      await da('close', T);
    });
    await check(`${name} capture: a closed tab leaves an incomplete capture that says so`, async () => {
      const T = await open(), out = path.join(dir, 'cut');
      await da('capture', 'start', T, out);
      await da('close', T);
      const m = () => JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
      await until('the end of the capture', () => m().status !== 'recording');
      eq(m().status, 'incomplete', 'status');
      console.log(`     ${m().issues}`);
      if (!/closed/.test(m().issues[0])) throw new Error(JSON.stringify(m()));
    });
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
