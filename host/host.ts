import fs from 'node:fs';
import net from 'node:net';
import { createFrameDecoder, createLineDecoder, encodeFrame } from '../shared/framing.ts';
import { EXTENSION_OPS, unknownOp } from '../shared/protocol.ts';
import type { ExtensionRequest, HostRequest, Without } from '../shared/protocol.ts';
import { gmAbort, gmChunk, gmFetch } from './gmfetch.ts';
import { claimImport, importIds, importScript, importSyncConfig } from './import.ts';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';
import { createRelay } from './relay.ts';
import { createCaptures, type Manifest } from './capture.ts';
import { DRAIN_MS, type CaptureEvent } from '../shared/capture.ts';
import { errMsg } from '../shared/error.ts';
import { isProfileId, MAX_LABEL, type Profile } from '../shared/profile.ts';

// stdout is reserved for native-messaging frames: log to stderr only.
const log = (...a: unknown[]) => console.error('[da-host]', ...a);
const timeoutMs = endpoint.requestTimeoutMs();

const send = (msg: unknown) => process.stdout.write(encodeFrame(msg));

store.ensureDirs();
const KEY = endpoint.hostKey(true)!;
// Once: on Windows a gecko host without DOANYTHING_GECKO_APP finds its app by a (slow) parent-process walk.
const APP = endpoint.hostApp();
const BROWSER = endpoint.browserOf(APP);

// Gecko only: devtools ops run over the browser's DevTools server in this process; Chromium hosts never load the driver.
const isChromium = BROWSER === 'chrome' || BROWSER === 'edge' || BROWSER === 'brave';
type Driver = ReturnType<typeof import('../gecko/driver.ts').createDriver>; // type only: the import stays lazy
const relay = createRelay<net.Socket>({ send, reply, timeoutMs, isChromium, driver: () => driver });
const driver: Promise<Driver | undefined> =
  isChromium
    ? Promise.resolve(undefined)
    : import('../gecko/driver.ts').then((m) => m.createDriver({ app: APP as Exclude<typeof APP, 'chrome' | 'edge' | 'brave'>, askExtension: relay.ask, onCapture }));
driver.catch((e) => log('driver failed', e));

// ---- da capture: the browser sends the events, this process writes them ----
const captures = createCaptures(BROWSER);
type CaptureReq = Extract<ExtensionRequest, { op: 'capture' }>;
const source = async (req: Without<CaptureReq, 'id'>) =>
  (isChromium ? relay.ask(req, timeoutMs + DRAIN_MS) : (await driver)!.handle({ id: 0, ...req } as CaptureReq)) as Promise<{ tabId: number; url?: string }>;
function onCapture(key: string, event: CaptureEvent): void {
  if (!captures.append(key, event)) release(key);
}
// Only the capture of that key ends: another one on the tab goes on.
function release(key: string, tab: CaptureReq['tab'] | undefined = captures.tabOf(key)): void {
  if (tab !== undefined) source({ op: 'capture', action: 'stop', tab, key }).catch((e) => log('capture', e));
}
async function capture(req: CaptureReq): Promise<Manifest> {
  const { tab } = req;
  if (req.action === 'start') {
    const key = captures.start(String(req.dir));
    try {
      return captures.started(key, await source({ op: 'capture', action: 'start', tab, key, reload: !!req.reload }));
    } catch (e) {
      release(key, tab);
      captures.failed(key, errMsg(e));
      throw e;
    }
  }
  const known = typeof tab === 'number' ? captures.of(tab) : undefined;
  if (known && (known.endedAt || req.action === 'status')) return known; // the tab may be closed by now
  const { tabId } = await source({ op: 'capture', action: req.action, tab });
  if (req.action === 'stop') captures.closeTab(tabId, 'the browser did not know of this capture any more');
  return captures.of(tabId) ?? Promise.reject(new Error(`tab ${tabId} is not being captured: run "da capture start ${tabId} <folder>" first`));
}

// ---- requests from the extension ----
// Coerced again: the extension is trusted, but the frame is still data from another process.
function handleHostRequest(m: HostRequest): void {
  if (m.op === 'gmfetch')
    return void gmFetch(String(m.key), m.req).then((result) => send({ id: m.id, ok: true, result }), (e) => send({ id: m.id, ok: false, error: errMsg(e) }));
  try {
    let result: unknown = null;
    switch (m.op) {
      case 'import': mayImport(); result = m.scriptId === undefined ? importIds() : importScript(String(m.scriptId)); break;
      case 'syncimport': mayImport(); result = importSyncConfig(); break;
      case 'gmchunk': result = gmChunk(String(m.key), Number(m.n)); break;
      case 'gmabort': gmAbort(String(m.key)); break;
      default: unknownOp(m);
    }
    send({ id: m.id, ok: true, result });
  } catch (e) {
    send({ id: m.id, ok: false, error: errMsg(e) });
  }
}

// ---- the profile this host serves ----
let profile: Profile | undefined;
let SOCK: string | undefined; // set once we listen
function mayImport(): void {
  if (!profile) throw new Error('this extension is older than the host: reload it');
  if (!claimImport(profile.id)) throw new Error('another profile has already imported ~/.doanything');
}
// The extension's first message names its profile, and so our socket. A later one only renames it.
function onHello(p: Partial<Profile> | undefined): void {
  if (!isProfileId(p?.id)) throw new Error('bad profile id');
  if (SOCK && profile?.id !== p.id) throw new Error('the profile came after the host began to serve'); // shuts down: the extension connects again
  profile = { id: p.id, label: String(p.label).slice(0, MAX_LABEL) };
  if (!SOCK) listen();
}
// An extension from before profiles never says hello: it is served on the browser's one shared socket, as it was.
const HELLO_MS = 3000;
const noHello = setTimeout(() => listen(), HELLO_MS);

// ---- da CLI socket ----
function reply(sock: net.Socket, msg: unknown): void {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
}

const decoder = createFrameDecoder((msg) => {
  const m = msg as { id?: number; op?: string; ok?: boolean; result?: unknown; error?: string; profile?: Partial<Profile>; key?: unknown; event?: CaptureEvent };
  if (m.op === 'hello') return onHello(m.profile);
  if (m.op === 'captured') return onCapture(String(m.key), m.event!);
  if (typeof m.id !== 'number') return;
  if (m.op) handleHostRequest(m as HostRequest);
  else relay.onReply(m.id, m as { ok: boolean });
});

const sockets = new Set<net.Socket>();
const server = net.createServer((sock) => {
  sockets.add(sock);
  sock.setEncoding('utf8');
  const lines = createLineDecoder((line) => {
    let req: { id?: unknown; op?: string; [k: string]: unknown };
    try {
      req = JSON.parse(line);
    } catch {
      reply(sock, { id: null, ok: false, error: 'bad json' });
      return;
    }
    // da's handshake: prove we hold the key before it trusts this socket (endpoint.hostKey).
    if (typeof req.hello === 'string' && req.hello.length <= 64) {
      reply(sock, { proof: endpoint.proof(KEY, req.hello), ...(profile ? { profile } : {}) });
      return;
    }
    if (!(EXTENSION_OPS as readonly string[]).includes(String(req.op))) {
      reply(sock, { id: req.id, ok: false, error: `unknown op: ${req.op}` });
      return;
    }
    if (req.op === 'capture') return void capture(req as CaptureReq).then((result) => reply(sock, { id: req.id, ok: true, result }), (e) => reply(sock, { id: req.id, ok: false, error: errMsg(e) }));
    relay.request(sock, req);
  });
  sock.on('data', (d: string) => {
    try {
      lines.push(d);
    } catch (e) {
      reply(sock, { id: null, ok: false, error: errMsg(e) });
      sock.destroy();
    }
  });
  const drop = () => {
    sockets.delete(sock);
    relay.drop(sock);
  };
  sock.on('close', drop);
  sock.on('error', drop);
});
const isPipe = process.platform === 'win32';
let sockIno: number | undefined;
let listenTries = 0;
let listenRetry: NodeJS.Timeout | undefined;
server.on('error', (e: NodeJS.ErrnoException) => {
  if (isPipe && e.code === 'EADDRINUSE' && ++listenTries <= 5) {
    listenRetry = setTimeout(() => {
      if (!closing) server.listen(SOCK);
    }, 100);
    return;
  }
  log('socket server error', e);
  shutdown();
});

server.once('listening', () => {
  if (!isPipe) {
    store.chmodIfPosix(SOCK!, 0o600);
    sockIno = fs.statSync(SOCK!).ino;
  }
  send({ op: 'ready', ...(profile && claimImport(profile.id) ? { import: true } : {}) });
});
function listen(): void {
  clearTimeout(noHello);
  SOCK = endpoint.sockPath(BROWSER, process.platform, profile?.id);
  if (!isPipe) fs.rmSync(SOCK, { force: true }); // stale socket from a crashed host
  server.listen(SOCK);
}

// ---- lifecycle ----
let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  clearTimeout(listenRetry);
  clearTimeout(noHello);
  relay.close();
  captures.shutdown();
  for (const s of sockets) s.destroy();
  server.close();
  // A newer host (the same profile's reconnect) may have taken the path since; its socket is not ours to remove.
  if (!isPipe && SOCK && sockIno !== undefined && fs.statSync(SOCK, { throwIfNoEntry: false })?.ino === sockIno) fs.rmSync(SOCK, { force: true });
  // The DevTools connection must end before exit; capped so a stuck browser cannot hold the host.
  void Promise.race([driver.then((d) => d?.shutdown()).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]).then(() => process.exit(0));
}

process.stdin.on('data', (c: Buffer) => {
  try {
    decoder.push(c);
  } catch (e) {
    log('bad frame', e);
    shutdown();
  }
});
// Framing errors are caught above and shut down; anything else escaping (a bad HTTP reply, a stray rejection) is logged and survived.
process.on('uncaughtException', (e) => log('uncaught', e));
process.on('unhandledRejection', (e) => log('unhandled rejection', e));
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
