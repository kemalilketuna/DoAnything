import { cap, frameUrls, inspectReport, pickScript, PAGE_INFO, readSource, sourceLine } from '../shared/page.ts';
import { decodeBase64 } from '../shared/netlog.ts';
import type { Script as BaseScript } from '../shared/page.ts';
import { unknownOp, type INSPECT_OPS, type ExtensionRequest } from '../shared/protocol.ts';
import { evaluate, type Gecko, type Located, type Tab } from './session.ts';
import { getData } from './watch.ts';
import { errMsg } from '../shared/error.ts';

type Req = Extract<ExtensionRequest, { op: (typeof INSPECT_OPS)[number] }>;
type Script = BaseScript & { context: string; text?: string };

const NOTE = '(Zen/Firefox: <script> elements and loaded script files only; eval and worker scripts are not listed)';
const NO = {
  listeners: 'no API exposes event listeners); try: da source <tab> <url> --grep addEventListener',
  ax: 'WebDriver BiDi has no accessibility tree)',
  coverage: 'no debugger API)',
} as const;

const json = async (g: Gecko, context: string, expression: string) => JSON.parse(await evaluate(g, context, `Promise.resolve(${expression}).then((r) => JSON.stringify(r))`));

// <script> elements in document order, then resource-timing scripts no element names (dynamic ones removed after load).
const SCRIPTS = `(() => {
  const els = [...document.scripts].map((s) => (s.src ? { url: s.src } : { text: s.text }));
  const seen = new Set(els.map((e) => e.url));
  const size = new Map(performance.getEntriesByType('resource').map((e) => [e.name, e.decodedBodySize]));
  for (const e of performance.getEntriesByType('resource')) if (e.initiatorType === 'script' && !seen.has(e.name)) { seen.add(e.name); els.push({ url: e.name }); }
  return els.map((e) => (e.url ? { ...e, length: size.get(e.url) || undefined } : e));
})()`;

async function pageScripts(g: Gecko, context: string): Promise<Omit<Script, 'id'>[]> {
  const list: { url?: string; text?: string; length?: number }[] = await json(g, context, SCRIPTS);
  return list.map((e) => {
    const text = e.text ?? '';
    const map = e.url ? undefined : /[#@]\s*sourceMappingURL=(\S+)\s*$/.exec(text.slice(-500))?.[1];
    return { context, url: e.url ?? '', text: e.url ? undefined : text, length: e.url ? e.length : text.length, endLine: text.split('\n').length - 1, sourceMapURL: map };
  });
}

// Top frame first, then child frames depth-first (Chrome lists scripts in parse order, so no frame grouping to copy); ids d1..dN across all.
async function scripts(g: Gecko, context: string): Promise<Script[]> {
  const { contexts } = await g.send('browsingContext.getTree', { root: context });
  const ids: string[] = [];
  (function walk(c: any) { if (typeof c?.context === 'string') ids.push(c.context); for (const k of Array.isArray(c?.children) ? c.children : []) walk(k); })(contexts?.[0]);
  if (ids[0] !== context) ids.unshift(context);
  const per = await Promise.all(ids.map((id) => pageScripts(g, id).catch((e) => { if (id === context) throw e; return []; }))); // a child that cannot run scripts is skipped
  return per.flat().map((x, i) => ({ ...x, id: `d${i + 1}` }));
}

async function inspect(g: Gecko, context: string): Promise<string> {
  const info = await json(g, context, PAGE_INFO);
  const { contexts } = await g.send('browsingContext.getTree', { root: context });
  const urls = frameUrls({ frame: { url: '' }, childFrames: contexts.map(function f(c: any): any { return { frame: c, childFrames: (c.children ?? []).map(f) }; }) }).slice(1);
  const hosts = new Set(urls.flatMap((u) => { try { return [new URL(u).hostname]; } catch { return []; } }));
  const { cookies: all } = await g.send('storage.getCookies', { partition: { type: 'context', context } });
  const cookies = (all as any[]).filter((c) => [...hosts].some((h) => h === c.domain.replace(/^\./, '') || h.endsWith(`.${c.domain.replace(/^\./, '')}`)));
  return inspectReport(info, urls.length, (await scripts(g, context)).length, cookies);
}

const FETCH = `(async (u) => { const r = await fetch(u, { cache: 'force-cache' }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })`;

async function body(g: Gecko, s: Tab, sc: Script): Promise<string> {
  if (sc.text !== undefined) return sc.text;
  const hit = s.watching ? s.net.entries().findLast((e) => e.url === sc.url && !e.error && e.status !== undefined) : undefined;
  const data = hit && (await getData(g, s, hit.requestId, 'response'));
  if (data) return data.base64Encoded ? decodeBase64(data.body) : data.body;
  try {
    return await evaluate(g, sc.context, `${FETCH}(${JSON.stringify(sc.url)})`);
  } catch (e) {
    throw new Error(`could not fetch ${sc.url} (${errMsg(e)}); run "da watch ${s.tabId} --reload" first`);
  }
}

async function source(g: Gecko, s: Tab, query: string, grep?: string, range?: string): Promise<string> {
  const all = await scripts(g, s.context);
  return readSource(await body(g, s, pickScript(all, query)), grep, range);
}

export function handleInspect(g: Gecko, req: Req, loc: Located): Promise<unknown> {
  if (req.op === 'listeners' || req.op === 'ax' || req.op === 'coverage') {
    return Promise.reject(new Error(`${req.op} is not available in Firefox/Zen (${NO[req.op]}`));
  }
  return g.withTab(loc, async (s) => {
    switch (req.op) {
      case 'inspect': return inspect(g, s.context);
      case 'shot': return `data:image/png;base64,${(await g.send('browsingContext.captureScreenshot', { context: s.context })).data}`;
      case 'sources': return cap([NOTE, ...(await scripts(g, s.context)).map(sourceLine)].join('\n'));
      case 'source': return source(g, s, req.query, req.grep, req.lines);
      default: return unknownOp(req);
    }
  });
}
