import { formatAx, type AXNode } from '../shared/ax.ts';
import { noMatch } from '../shared/page.ts';
import type { Gecko, Tab } from './session.ts';

// Gecko's role names that differ from the ones Chrome prints (rdp-notes d: only those seen on real pages); the rest pass through.
export const ROLES: Record<string, string> = { document: 'RootWebArea', 'text leaf': 'StaticText', label: 'LabelText', 'internal frame': 'Iframe' };
const MAX_NODES = 20_000;

// The accessible's snapshot tree (one request for the whole subtree) as the flat nodes Chrome's formatter reads.
// Blank text is marked ignored, as Chrome leaves it out.
export function toNodes(root: any): AXNode[] {
  const out: AXNode[] = [];
  const walk = (n: any, parentId?: string): string => {
    const nodeId = String(out.length);
    const role = String(n.role ?? 'unknown');
    const node: AXNode = { nodeId, parentId, childIds: [], role: { value: ROLES[role] ?? role }, name: { value: n.name ?? '' }, ignored: role === 'text leaf' && !String(n.name ?? '').trim() };
    out.push(node);
    for (const c of Array.isArray(n.children) ? n.children : []) if (out.length < MAX_NODES) node.childIds!.push(walk(c, nodeId));
    return nodeId;
  };
  walk(root);
  return out;
}

// shortcut: a cross-origin iframe shows as its Iframe node only; past MAX_NODES the tree is cut (the line cap prints the notice), raise it if real pages need more.
export async function ax(g: Gecko, s: Tab, selector?: string): Promise<string> {
  // The accessibility engine costs the whole browser: turn it on only for this call, and only when nobody else had it on.
  const wasOn = await g.chrome('Services.appinfo.accessibilityEnabled') === true;
  const { parentAccessibilityActor: parent } = await g.request('root', 'getRoot');
  if (!wasOn) await g.request(parent, 'enable');
  try {
    const { frame } = await g.request(s.desc, 'getTarget');
    const walker = (await g.request(frame.accessibilityActor, 'getWalker')).walker.actor;
    let actor: string | undefined;
    if (selector) {
      const dom = (await g.request(frame.inspectorActor, 'getWalker')).walker;
      const q = await g.request(dom.actor, 'querySelector', { node: dom.root.actor, selector });
      if (!q.node?.actor) throw new Error(noMatch(selector));
      try {
        actor = (await g.request(walker, 'getAccessibleFor', { node: q.node.actor })).accessible?.actor;
        if (!actor) throw new Error('none');
        return fmt((await g.request(actor, 'snapshot')).snapshot);
      } catch { throw new Error(`no accessibility node for ${selector}`); }
      finally { await g.request(dom.actor, 'releaseNode', { node: q.node.actor, force: true }).catch(() => {}); }
    }
    actor = (await g.request(walker, 'children')).children?.[0]?.actor;
    if (!actor) return '(empty)';
    return fmt((await g.request(actor, 'snapshot')).snapshot);
  } finally {
    if (!wasOn) await g.request(parent, 'disable').catch(() => {});
  }
}

const fmt = (snapshot: any) => formatAx(toNodes(snapshot)) || '(empty)';
