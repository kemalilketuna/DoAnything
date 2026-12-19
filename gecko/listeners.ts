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

// shortcut: `window` listeners are not listed (devtools shows them on the html node); nodes inside shadow roots have no ancestor path.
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
    for (const n of nodes) {
      const { events } = await g.request(n.actor, 'getEventListenerInfo');
      for (const l of Array.isArray(events) ? events : []) lines.push(listenerLine(nodeName(n), String(l.type), flagsOf(l), String(l.origin ?? '(unknown)'), String(l.handler ?? '')));
    }
    return lines.join('\n') || '(no listeners)';
  } finally {
    for (const n of made) await g.request(walker.actor, 'releaseNode', { node: n, force: true }).catch(() => {});
  }
}
