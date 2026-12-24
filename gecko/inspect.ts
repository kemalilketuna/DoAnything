import { inspectReport, PAGE_INFO } from '../shared/page.ts';
import { unknownOp, type ExtensionRequest } from '../shared/protocol.ts';
import { finite } from './eval.ts';
import { ax } from './ax.ts';
import { coverage } from './coverage.ts';
import { listeners } from './listeners.ts';
import { source, sources } from './sources.ts';
import { trace } from './trace.ts';
import type { Gecko, Located, Tab } from './session.ts';

type Req = Extract<ExtensionRequest, { op: 'inspect' | 'shot' | 'listeners' | 'ax' | 'sources' | 'source' | 'coverage' | 'trace' }>;

// Script count of the top document: <script> elements plus scripts the resource timing saw that no element names.
const PAGE = `(() => {
  const els = [...document.scripts], seen = new Set(els.map((s) => s.src));
  const dyn = performance.getEntriesByType('resource').filter((e) => e.initiatorType === 'script' && !seen.has(e.name) && seen.add(e.name)).length;
  return { scripts: els.length + dyn };
})()`;

// Document URLs of the tab's frame tree (itself first), from the browser, not from the page: a page cannot name a host here
// to get that host's cookies listed.
const frameUrlsOf = (bcid: number) => `(BrowsingContext.get(${finite(bcid)})?.getAllBrowsingContextsInSubtree() ?? [])
  .map((b) => b.currentWindowGlobal?.documentURI?.spec).filter((u) => typeof u === 'string').slice(0, 1000)`;

// Cookie names, domains and flags of the tab's container for the frame hosts. Chrome code, so it filters before anything
// leaves the browser: values are never read into the result.
const cookiesOf = (bcid: number, hosts: string[]) => `(() => {
  const uc = BrowsingContext.get(${finite(bcid)})?.originAttributes?.userContextId ?? 0, hosts = ${JSON.stringify(hosts)};
  const out = [];
  for (const c of Services.cookies.cookies) {
    const d = c.host.replace(/^\\./, '');
    if (c.originAttributes.userContextId === uc && hosts.some((h) => h === d || h.endsWith('.' + d))) out.push({ name: c.name, domain: c.host, httpOnly: c.isHttpOnly });
    if (out.length >= 1000) break;
  }
  return out;
})()`;

async function inspect(g: Gecko, s: Tab): Promise<string> {
  const info: any = await g.evaluate(s, PAGE_INFO, 15_000);
  const page = await g.evaluate(s, PAGE) as { scripts: number };
  const urls = await g.chrome(frameUrlsOf(s.bcid)) as string[];
  const hosts = [...new Set(urls.flatMap((u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? [x.hostname] : []; } catch { return []; } }))];
  const cookies = hosts.length ? await g.chrome(cookiesOf(s.bcid, hosts)) as { name: string; domain: string; httpOnly: boolean }[] : [];
  return inspectReport(info, urls.length, page.scripts, cookies);
}

// Same 1:1 PNG data URL as Chrome's. The parent process draws the tab's window global (what Marionette does): it needs no
// visible window, and sees the page as laid out. The canvas is the hidden window's, so nothing flashes on screen.
const MAX_PIXELS = 50_000_000;
const snapshot = (bcid: number, x: number, y: number, w: number, h: number, scale: number) => `(async () => {
  const wg = BrowsingContext.get(${finite(bcid)})?.currentWindowGlobal;
  if (!wg) throw new Error('the tab has no page to capture');
  const bmp = await wg.drawSnapshot(new DOMRect(${finite(x)}, ${finite(y)}, ${finite(w)}, ${finite(h)}), ${finite(scale)}, 'rgb(255,255,255)');
  const c = Services.appShell.hiddenDOMWindow.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close();
  return c.toDataURL('image/png');
})()`;

// The scale is under 1 when a phone or tablet view (da device) zooms a wide page out: the PNG is then the device's screen.
// The rect is in document coordinates, so it starts where the page is scrolled to.
async function shot(g: Gecko, s: Tab): Promise<string> {
  const v = await g.evaluate(s, '({ x: scrollX, y: scrollY, w: innerWidth, h: innerHeight, dpr: devicePixelRatio * Math.min(1, globalThis.visualViewport?.scale ?? 1) })') as { x: number; y: number; w: number; h: number; dpr: number };
  [v.x, v.y, v.w, v.h, v.dpr].forEach(finite);
  if (!(v.w > 0 && v.h > 0)) throw new Error('the tab has no visible area to capture');
  if (!(v.dpr > 0)) throw new Error('the page reports an invalid pixel ratio');
  const scale = v.w * v.h * v.dpr * v.dpr <= MAX_PIXELS ? v.dpr : 1;
  if (v.w * v.h * scale * scale > MAX_PIXELS) throw new Error(`the page is too large to capture (${v.w}x${v.h})`);
  return await g.chrome(snapshot(s.bcid, v.x, v.y, v.w, v.h, scale), 30_000) as string;
}

export function handleInspect(g: Gecko, req: Req, loc: Located): Promise<unknown> {
  return g.withTab(loc, (s) => {
    switch (req.op) {
      case 'inspect': return inspect(g, s);
      case 'shot': return shot(g, s);
      case 'listeners': return listeners(g, s, req.selector, req.ancestors);
      case 'ax': return ax(g, s, req.selector);
      case 'sources': return sources(g, s);
      case 'source': return source(g, s, req.query, req.grep, req.lines);
      case 'coverage': return coverage(g, s, req.action);
      case 'trace': return trace(g, s, req);
      default: return unknownOp(req);
    }
  });
}
