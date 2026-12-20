import { listenerLine, noMatch } from '../shared/page.ts';
import type { Gecko, Tab } from './session.ts';

// The element's ancestors as selectors made only of numbers: html, then :root>:nth-child(i)>... (the walker has no `parents`).
const PATH = (sel: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
  const out = [];
  for (let n = el.parentElement; n; n = n.parentElement) {
    const idx = []; for (let c = n; c.parentElement; c = c.parentElement) idx.push([...c.parentElement.children].indexOf(c) + 1);
    out.push(':root' + idx.reverse().map((i) => '>:nth-child(' + i + ')').join(''));
  }
  return out;
})()`;

const nodeName = (n: any): string => {
  const id = (Array.isArray(n.attrs) ? n.attrs : []).find((a: any) => a?.name === 'id')?.value;
  return String(n.nodeName).toLowerCase() + (id ? '#' + id : '');
};

// What devtools shows for each listener: flags are the capture phase and the framework tag (jQuery, ...); `hide` lists what does
// not apply to that entry. Both are only what the protocol reports.
const flagsOf = (l: any): string[] => [l.capturing && !l.hide?.capturing && 'capture', ...String(l.tags ?? '').split(',').map((t) => t.trim())].filter(Boolean) as string[];

// devtools.chrome.enabled (needed for the DevTools server) makes the collector list Firefox's own handlers; the packet has no marker, so go by origin.
const isChromeOrigin = (origin: unknown) => /^(resource|chrome|moz-src|jar):/.test(String(origin ?? ''));
const collapse = (t: unknown) => String(t ?? '').replace(/\s+/g, ' ').trim();
const TARGETS = [['window', 'w'], ['#document', 'w.document'], ['html', 'w.document.documentElement']] as const;

// What the browser itself lists on window, document and the html element: only strings and booleans leave the page's process.
async function targetsOf(g: Gecko, s: Tab): Promise<{ name: string; type: string; capturing: boolean; src: string }[][]> {
  const r = await g.content(s, `return [${TARGETS.map((t) => t[1]).join(', ')}].map((x) => (Services.els.getListenerInfoFor(x) || []).filter((i) => !i.inSystemEventGroup).map((i) => {
    let src = ''; try { src = Function.prototype.toString.call(i.listenerObject); } catch {}
    return { type: String(i.type), capturing: !!i.capturing, src };
  }));`) as { type: string; capturing: boolean; src: string }[][];
  return r.map((t, i) => t.map((x) => ({ ...x, name: TARGETS[i]![0] })));
}

// The owner of a merged entry by type, phase and handler text; when several targets fit, all of them are named.
function ownerOf(owners: Awaited<ReturnType<typeof targetsOf>>, l: any): string {
  const fit = owners.map((t) => t.some((x) => x.type === l.type && x.capturing === !!l.capturing && collapse(x.src) === collapse(l.handler)));
  const names = TARGETS.map((t) => t[0]).filter((_, i) => fit[i]);
  return (names.length ? names : TARGETS.map((t) => t[0])).join('|');
}

// shortcut: nodes inside shadow roots have no ancestor path; the browser reports no passive/once flags.
export async function listeners(g: Gecko, s: Tab, selector: string, ancestors?: boolean): Promise<string> {
  const { frame } = await g.request(s.desc, 'getTarget');
  const { walker } = await g.request(frame.inspectorActor, 'getWalker');
  const made: string[] = [];
  const query = async (sel: string) => {
    const q = await g.request(walker.actor, 'querySelector', { node: walker.root.actor, selector: sel });
    if (q.node?.actor) made.push(q.node.actor);
    return q.node;
  };
  try {
    const first = await query(selector);
    if (!first) throw new Error(noMatch(selector));
    const nodes = [first];
    if (ancestors) {
      const paths = await g.evaluate(s, PATH(selector)) as string[] | null;
      if (!paths) throw new Error(noMatch(selector));
      for (const p of paths) {
        const n = await query(p);
        if (!n) throw new Error(`an ancestor of ${selector} vanished while reading; retry`);
        nodes.push(n);
      }
      nodes.push(walker.root); // the document
    }
    const lines: string[] = [];
    const merged = new Map<string, number>(); // entries the html node already reported for the document
    for (const n of nodes) {
      const { events } = await g.request(n.actor, 'getEventListenerInfo');
      const list: any[] = Array.isArray(events) ? events : [];
      const isHtml = n.nodeName === 'HTML', isDoc = n === walker.root;
      // devtools merges window, html and document listeners into the html node: the browser says whose each one is
      const owners = isHtml && list.length ? await targetsOf(g, s) : [];
      for (const l of list) {
        if (isChromeOrigin(l.origin)) continue;
        const key = `${l.type}|${!!l.capturing}|${l.origin}|${l.handler}`;
        if (isDoc && merged.get(key)) { merged.set(key, merged.get(key)! - 1); continue; }
        if (isHtml) merged.set(key, (merged.get(key) ?? 0) + 1);
        const name = isHtml ? ownerOf(owners, l) : nodeName(n);
        lines.push(listenerLine(name, String(l.type), flagsOf(l), String(l.origin ?? '(unknown)'), String(l.handler ?? '')));
      }
    }
    return lines.join('\n') || '(no listeners)';
  } finally {
    for (const n of made) await g.request(walker.actor, 'releaseNode', { node: n, force: true }).catch(() => {});
  }
}
