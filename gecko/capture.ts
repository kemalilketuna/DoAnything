import { alreadyCaptured, createCapture, type Capture, type CaptureSink } from '../shared/capture.ts';
import type { NetEntry } from '../shared/netlog.ts';
import type { ExtensionRequest } from '../shared/protocol.ts';
import { settle } from '../shared/record.ts';
import { gripText } from './eval.ts';
import { headerRecord } from './netlog.ts';
import type { Gecko, Located, Tab } from './session.ts';
import { BODY_MAX, handleWatch, responseBody } from './watch.ts';

type Req = Extract<ExtensionRequest, { op: 'capture' }>;
const OPEN_MAX = 10_000; // requests still running

// The resources as the DevTools server sends them. Headers and bodies are not in them: each request is asked for its own when it
// is done, before the browser drops them. `requestId` is the `actor` of its `network-event.available`.
function feeder(g: Gecko, s: Tab, cap: Capture): NonNullable<Tab['captureFeed']> {
  const open = new Map<string, NetEntry>(); // by resourceId; the net log fills the entry in
  const headers = async (e: NetEntry, type: string) => headerRecord((await g.request(e.requestId, type)).headers);
  const done = (e: NetEntry) => {
    const id = e.requestId, status = e.status;
    cap.read(id, 'headers', async () => ({ requestHeaders: await headers(e, 'getRequestHeaders'), ...(status !== undefined ? { responseHeaders: await headers(e, 'getResponseHeaders') } : {}) }));
    if (e.hasPostData) cap.read(id, 'requestBody', async () => {
      const t = (await g.request(id, 'getRequestPostData')).postData?.text;
      return { body: await g.use((rdp) => gripText(rdp, t, BODY_MAX)) };
    });
    if (e.error || status === undefined || e.method === 'HEAD' || [101, 204, 205].includes(status) || (status >= 300 && status < 400)) return;
    cap.read(id, 'responseBody', async () => {
      const body = await responseBody(g, e);
      if (!body) throw new Error('the browser no longer has it');
      return { ...body, mimeType: e.mimeType };
    });
  };
  return (type, kind, r) => {
    cap.push(`${type}.${kind}`, r);
    if (type !== 'network-event') return;
    const id = String(r?.resourceId);
    if (kind === 'available') {
      const e = s.net.entries().at(-1);
      if (e && e.requestId === r?.actor && open.size < OPEN_MAX) open.set(id, e);
      return;
    }
    const e = open.get(id);
    if (e?.end === undefined) return;
    open.delete(id);
    done(e);
  };
}

// `da capture` on Zen/Firefox: this runs in the host, which writes what `sink` gets.
export async function handleCapture(g: Gecko, req: Req, loc: Located, sink: CaptureSink): Promise<{ tabId: number; url: string }> {
  const { tabId, url } = loc;
  if (req.action === 'start') {
    const s = await g.withTab(loc, async (s) => {
      if (s.capture) throw alreadyCaptured(tabId);
      s.capture = createCapture(String(req.key), sink);
      s.captureFeed = feeder(g, s, s.capture);
      return s;
    });
    const was = s.watching;
    await handleWatch(g, { id: 0, op: 'watch', tab: tabId, reload: req.reload }, loc);
    s.keepWatch = was;
  } else if (req.action === 'stop') {
    await g.withTab(loc, async (s) => {
      const cap = s.capture;
      if (!cap || (req.key && cap.key !== req.key)) return;
      await settle(s);
      await cap.finish();
      s.capture = s.captureFeed = undefined;
      if (!s.keepWatch) await g.detach(tabId);
    });
  }
  return { tabId, url };
}
