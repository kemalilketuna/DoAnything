import fs from 'node:fs';
import net from 'node:net';
import { createFrameDecoder, createLineDecoder, encodeFrame } from '../shared/framing.ts';
import { EXTENSION_OPS, unknownOp } from '../shared/protocol.ts';
import type { HostRequest } from '../shared/protocol.ts';
import { gmAbort, gmChunk, gmFetch } from './gmfetch.ts';
import { fitMessage, pushMessages, withAssets } from './assets.ts';
import * as store from './store.ts';
import * as endpoint from './endpoint.ts';
import { lockedSync, syncConfigured } from './sync.ts';
import { createRelay } from './relay.ts';
import { errMsg } from '../shared/error.ts';
import { createCaptureStore } from './capture.ts';
import { tabMatches } from '../shared/page.ts';
import type { ExtensionRequest, Without } from '../shared/protocol.ts';

// stdout is reserved for native-messaging frames: log to stderr only.
const log = (...a: unknown[]) => console.error('[da-host]', ...a);
const timeoutMs = endpoint.requestTimeoutMs();

const send = (msg: unknown) => process.stdout.write(encodeFrame(msg));

store.ensureDirs();
const KEY = endpoint.hostKey(true)!;
// Once: on Windows a gecko host without DOANYTHING_GECKO_APP finds its app by a (slow) parent-process walk.
const APP = endpoint.hostApp();
const BROWSER = endpoint.browserOf(APP);
const SOCK = endpoint.sockPath(BROWSER);
const captures = createCaptureStore();

// Gecko only: devtools ops run over BiDi in this process; Chromium hosts never load the driver.
const isChromium = BROWSER === 'chrome' || BROWSER === 'edge' || BROWSER === 'brave';
type Driver = ReturnType<typeof import('../gecko/driver.ts').createDriver>; // type only: the import stays lazy
const relay = createRelay<net.Socket>({ send, reply, timeoutMs, isChromium, driver: () => driver });
const driver: Promise<Driver | undefined> =
  isChromium
    ? Promise.resolve(undefined)
    : import('../gecko/driver.ts').then((m) => m.createDriver({ app: APP as Exclude<typeof APP, 'chrome' | 'edge' | 'brave'>, askExtension: relay.ask, captureSink: async (id, event) => {
      // Let BiDi body replies and timers run between durable disk ACKs. A chain
      // of immediately-resolved writes otherwise starves the protocol socket.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return captures.append(id, event);
    } }));
driver.catch((e) => log('driver failed', e));

// ---- scripts push ----
let lastPushed = '';
function push(): void {
  // Files are fetched only for scripts that are on: installing one turned off downloads nothing.
  const scripts = store.list().map((s) => fitMessage(s.enabled ? withAssets(s, safePush) : s));
  const key = JSON.stringify(scripts);
  if (key === lastPushed) return;
  lastPushed = key;
  for (const msg of pushMessages(scripts)) send(msg);
}
function safePush(): void {
  try {
    push();
  } catch (e) {
    log('push failed', e);
  }
}

// ---- sync (only when sync.json exists) ----
// Scripts as of the last sync start: the watcher only syncs when they differ, so files the sync itself
// wrote cause at most one extra no-op sync, never a loop.
let syncedKey = '';
let syncing = false;
async function trySync(): Promise<void> {
  if (syncing || !syncConfigured()) return;
  syncing = true;
  try {
    syncedKey = JSON.stringify(store.list());
    const r = await lockedSync();
    if (r && (r.pushed || r.pulled || r.conflicts || r.errors.length)) log('sync', JSON.stringify(r));
  } catch (e) {
    log('sync failed', errMsg(e));
  } finally {
    syncing = false;
  }
}
const syncTimer = setInterval(trySync, 60_000);
syncTimer.unref();

let debounce: NodeJS.Timeout | undefined;
const watcher = fs.watch(store.scriptsDir(), () => {
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    safePush();
    try {
      if (JSON.stringify(store.list()) !== syncedKey) void trySync();
    } catch (e) {
      log('sync check failed', e);
    }
  }, 100);
});
watcher.on('error', (e) => log('watch error', e));
// `@require lib/...` files: an edit there pushes again, which rereads them.
let libDebounce: NodeJS.Timeout | undefined;
const libWatcher = fs.watch(store.libDir(), { recursive: true }, () => {
  clearTimeout(libDebounce);
  libDebounce = setTimeout(safePush, 100);
});
libWatcher.on('error', (e) => log('lib watch error', e));

// ---- requests from the extension ----
// Coerced again: the extension is trusted, but the frame is still data from another process.
function handleHostRequest(m: HostRequest): void {
  if (m.op === 'gmfetch')
    return void gmFetch(String(m.key), m.req).then((result) => send({ id: m.id, ok: true, result }), (e) => send({ id: m.id, ok: false, error: errMsg(e) }));
  try {
    let result: unknown = null;
    switch (m.op) {
      case 'captureEvent': result = captures.append(String(m.captureID), m.event); break;
      // Sent again as batched pushes: one reply holding every script and its files could pass the 1 MB message cap.
      case 'resend':
        lastPushed = '';
        push();
        break;
      case 'write': store.write(String(m.scriptId), String(m.code), m.startOff === true); break;
      case 'setEnabled': store.setEnabled(String(m.scriptId), !!m.enabled); break;
      case 'remove': store.remove(String(m.scriptId)); break;
      case 'useVersion': store.useVersion(String(m.scriptId), Number(m.version)); break;
      case 'writeLib': store.writeLib(String(m.name), String(m.code)); break;
      case 'gmchunk': result = gmChunk(String(m.key), Number(m.n)); break;
      case 'gmabort': gmAbort(String(m.key)); break;
      default: unknownOp(m);
    }
    send({ id: m.id, ok: true, result });
  } catch (e) {
    send({ id: m.id, ok: false, error: errMsg(e) });
  }
}

// ---- da CLI socket ----
function reply(sock: net.Socket, msg: unknown): void {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
}

const captureControl = new Set(['record', 'record-stop', 'record-status']);
const captureBusy = new Set<number>();
async function recording(req: { op?: string; tab?: unknown; directory?: unknown; maxBytes?: unknown; reload?: unknown; metadataOnly?: unknown }) {
  const known = req.op !== 'record' && typeof req.tab === 'number' && captures.forTab(req.tab);
  const list = known ? [{ id: known.tabId }] : await relay.invoke({ op: 'tabs' }) as { id: number; url?: string }[];
  const matches = list.filter((t) => typeof req.tab === 'number' ? t.id === req.tab : typeof req.tab === 'string' && tabMatches(t.url, req.tab));
  if (matches.length !== 1) throw new Error('recording needs exactly one matching tab; use its numeric tab ID');
  const tabId = matches[0]!.id;
  if (captureBusy.has(tabId)) throw new Error('another recording control operation is running on this tab');
  if (req.op === 'record-status') return captures.forTab(tabId);
  captureBusy.add(tabId);
  const control = async (op: Without<ExtensionRequest, 'id'>) => isChromium ? relay.invoke(op) : (await driver)!.handle({ id: 0, ...op } as ExtensionRequest);
  try {
    if (req.op === 'record') {
      if (typeof req.directory !== 'string' || !req.directory) throw new Error('record needs an output directory');
      if (req.metadataOnly === true && isChromium) throw new Error('Metadata-only recording requires Firefox or Zen.');
      const m = captures.start(req.directory, BROWSER, tabId, req.maxBytes === undefined ? undefined : Number(req.maxBytes));
      try {
        await control({ op: 'watch', tab: tabId, captureID: m.captureID, reload: req.reload === true, metadataOnly: req.metadataOnly === true });
        if (!captures.forTab(tabId)?.lastSequence) throw new Error('recording source did not acknowledge durable capture; update the extension/native host');
        return captures.forTab(tabId);
      } catch (e) {
        try { await control({ op: 'unwatch', tab: tabId, captureID: m.captureID }); } catch {}
        captures.finish(m.captureID, undefined, errMsg(e));
        throw e;
      }
    }
    const m = captures.forTab(tabId);
    if (!m) throw new Error('no recording for this tab');
    if (m.endedAt) return m;
    try {
      const r = await control({ op: 'unwatch', tab: tabId, finishCapture: true, captureID: m.captureID }) as { capture?: { captureID: string; lastSequence: number } };
      return captures.finish(m.captureID, r.capture?.captureID === m.captureID ? r.capture.lastSequence : undefined);
    } catch (e) {
      captures.finish(m.captureID, undefined, errMsg(e));
      throw e;
    }
  } finally { captureBusy.delete(tabId); }
}

const decoder = createFrameDecoder((msg) => {
  const m = msg as { id?: number; op?: string; ok?: boolean; result?: unknown; error?: string };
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
      reply(sock, { proof: endpoint.proof(KEY, req.hello) });
      return;
    }
    if (captureControl.has(String(req.op))) {
      void recording(req).then((result) => reply(sock, { id: req.id, ok: true, result }), (e) => reply(sock, { id: req.id, ok: false, error: errMsg(e) }));
      return;
    }
    if (!(EXTENSION_OPS as readonly string[]).includes(String(req.op))) {
      reply(sock, { id: req.id, ok: false, error: `unknown op: ${req.op}` });
      return;
    }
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
const isPipe = SOCK.startsWith('\\\\.\\pipe\\');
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

if (!isPipe) fs.rmSync(SOCK, { force: true }); // stale socket from a crashed host
server.once('listening', () => {
  if (!isPipe) {
    store.chmodIfPosix(SOCK, 0o600);
    sockIno = fs.statSync(SOCK).ino;
  }
  safePush();
  void trySync();
});
server.listen(SOCK);

// ---- lifecycle ----
let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  clearTimeout(listenRetry);
  clearTimeout(debounce);
  clearInterval(syncTimer);
  watcher.close();
  clearTimeout(libDebounce);
  libWatcher.close();
  relay.close();
  captures.shutdown();
  for (const s of sockets) s.destroy();
  server.close();
  // A newer host (another profile, a reconnect) may have taken the path since; its socket is not ours to remove.
  if (!isPipe && sockIno !== undefined && fs.statSync(SOCK, { throwIfNoEntry: false })?.ino === sockIno) fs.rmSync(SOCK, { force: true });
  // BiDi session must end before exit; capped so a stuck browser cannot hold the host.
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
