import { errMsg } from '../shared/error.ts';
import { buildHar, harBodies } from '../shared/har.ts';
import { decodeBase64, describeBody, formatDetail, type BodyData, type NetEntry } from '../shared/netlog.ts';
import { type CDP_OPS, type ExtensionRequest } from '../shared/protocol.ts';
import { notWatched, readLog, requestEntry } from '../shared/watchlog.ts';
import type { Gecko, Located, Tab } from './session.ts';

const GONE = /no such network data|no such request|not found/i;

type Req = Extract<ExtensionRequest, { op: (typeof CDP_OPS)[number] }>;

export async function getData(g: Gecko, s: Tab, requestId: string, dataType: 'response' | 'request'): Promise<BodyData | null> {
  if (!s.collector) return null;
  try {
    const r = await g.send('network.getData', { dataType, request: requestId, collector: s.collector });
    const b = r?.bytes;
    return b && typeof b.value === 'string' ? { body: b.value, base64Encoded: b.type === 'base64' } : null;
  } catch (e) {
    if (GONE.test(errMsg(e))) return null;
    throw e;
  }
}
const hasResponse = (e: NetEntry) => !e.error && (e.status !== undefined || e.end !== undefined);

export async function handleWatch(g: Gecko, req: Req, loc: Located): Promise<unknown> {
  const { tabId } = loc;
  if (req.op === 'watch') {
    return g.withTab(loc, async (s) => {
      await g.startWatch(s, req.captureID, req.metadataOnly === true);
      if (req.reload) await g.send('browsingContext.reload', { context: s.context, wait: 'none' });
      return { tabId, watching: true };
    });
  }
  if (req.op === 'unwatch') {
    const s = g.tabs.get(tabId);
    if (req.captureID && s?.capture?.captureID !== req.captureID) throw new Error('this watch does not belong to the requested recording');
    let capture;
    if (req.finishCapture && s?.capture) {
      const recording = s.capture; s.capture = undefined;
      try { capture = await recording.finish(); }
      finally { await g.detach(tabId); }
    } else await g.detach(tabId);
    return { tabId, watching: false, ...(capture ? { capture } : {}) };
  }
  const s = g.tabs.get(tabId);
  if (!s?.watching) throw notWatched(tabId);
  return g.withTab(loc, async () => {
    if (req.op === 'net' || req.op === 'console') return readLog(req, s);
    if (req.op === 'req') {
      const e = requestEntry(s.net, req.n, tabId);
      const view = { ...e };
      if (e.hasPostData && !e.postData) {
        try {
          const r = await getData(g, s, e.requestId, 'request');
          if (r) view.postData = r.base64Encoded ? decodeBase64(r.body) : r.body;
        } catch {}
      }
      let body: string | undefined;
      if (hasResponse(e)) {
        const r = e.redirectTo ? null : await getData(g, s, e.requestId, 'response').catch((err) => ({ err: errMsg(err) }));
        body = describeBody(r, e.mimeType);
      }
      return formatDetail(view, { raw: req.raw, body });
    }
    // har
    const entries = s.net.entries();
    const bodies = await harBodies(entries, (e) => !e.redirectTo, (e) => getData(g, s, e.requestId, 'response'));
    return buildHar(entries, { raw: req.raw, bodies });
  });
}
