import { alreadyCaptured, createCapture, type CaptureEvent, type CaptureSink } from '../../shared/capture.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { settle } from '../../shared/record.ts';
import { endWatch, handleCdp, withSession, type CdpSession } from './cdp.ts';

type Req = Extract<ExtensionRequest, { op: 'capture' }>;
// The network and the console; not what a trace or an action does on the same session.
const KEEP = /^(Network|Log)\.|^Runtime\.(consoleAPICalled|exceptionThrown)$/;
const NO_BODY = new Set(['EventSource', 'Preflight']); // its messages are events already; it has none
const OPEN_MAX = 10_000; // requests still running

// Chrome drops a body when the page goes away or its buffer is full, so each is read the moment it is complete.
function follow(s: CdpSession, cap: NonNullable<CdpSession['capture']>): () => void {
  const open = new Map<string, { status?: number; mimeType?: string; method?: string; type?: string }>();
  return s.listen((method, p) => {
    if (!KEEP.test(method)) return;
    cap.push(method, p);
    const id = String(p?.requestId);
    if (method === 'Network.requestWillBeSent') {
      if (open.size < OPEN_MAX) open.set(id, { method: p.request.method, type: p.type });
      if (p.request.hasPostData && p.request.postData === undefined) cap.read(id, 'requestBody', async () => ({ body: (await s.send('Network.getRequestPostData', { requestId: id })).postData }));
    } else if (method === 'Network.responseReceived') {
      const r = open.get(id);
      if (r) Object.assign(r, { status: p.response.status, mimeType: p.response.mimeType, type: p.type });
    } else if (method === 'Network.loadingFailed') open.delete(id);
    else if (method === 'Network.loadingFinished') {
      const r = open.get(id);
      open.delete(id);
      if (r && (r.method === 'HEAD' || [204, 205, 304].includes(r.status ?? 0) || NO_BODY.has(r.type ?? ''))) return;
      cap.read(id, 'responseBody', async () => ({ ...(await s.send('Network.getResponseBody', { requestId: id })), mimeType: r?.mimeType }));
    }
  });
}

// `da capture` on Chrome. The host writes what `post` sends it.
export async function handleCapture(req: Req, tab: chrome.tabs.Tab, post: (m: { op: 'captured'; key: string; event: CaptureEvent }) => void): Promise<{ tabId: number; url?: string }> {
  const tabId = tab.id!;
  const answer = { tabId, url: tab.url };
  if (req.action === 'status') return answer;
  if (req.action === 'start') {
    const sink: CaptureSink = (key, event) => post({ op: 'captured', key, event });
    const s = await withSession(tabId, async (s) => {
      if (s.capture) throw alreadyCaptured(tabId);
      const cap = (s.capture = createCapture(String(req.key), sink));
      s.captureOff = follow(s, cap);
      return s;
    });
    const was = s.watching;
    await handleCdp({ id: 0, op: 'watch', tab: tabId, reload: req.reload }, tabId);
    s.keepWatch = was;
    return answer;
  }
  await withSession(tabId, async (s) => {
    const cap = s.capture;
    if (!cap || (req.key && cap.key !== req.key)) return;
    await settle(s);
    await cap.finish();
    await endWatch(s);
  });
  return answer;
}
