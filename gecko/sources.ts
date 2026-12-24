import { cap, MAX_SOURCE, pickScript, readSource, sourceLine, type Script } from '../shared/page.ts';
import { gripText } from './eval.ts';
import type { Gecko, Tab } from './session.ts';

const MAX_SOURCES = 5000; // scripts of one tab listed
const SETTLE_MS = 300; // quiet time after the last source announced; the server replays them right after watchResources
const SETTLE_MAX_MS = 5000;
const QUIET = { shouldPauseOnDebuggerStatement: false, pauseOnExceptions: false, ignoreCaughtExceptions: true, skipBreakpoints: true };

type Src = Script & { actor: string; inline?: { line: number; col: number }; type?: string };

// "server1.conn1.watcher4.process9//source24" -> [0, 9, 24]; a worker's "...process9//workerTarget18/source6" -> [1, 9, 18, 6].
// The server has no numeric script id and mints new source actors at every watch, so ids are the 1-based position in this order
// (the page's scripts by process and creation, then workers): stable while the page loads no new script.
export const sourceOrder = (actor: string): number[] => {
  const [proc = '', rest = ''] = actor.split('//');
  return [rest.includes('/') ? 1 : 0, ...[...proc.matchAll(/process(\d+)$/g), ...rest.matchAll(/\d+/g)].map((m) => Number(m[1] ?? m[0]))];
};
const byOrder = (a: Src, b: Src) => {
  const x = sourceOrder(a.actor), y = sourceOrder(b.actor);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? -1) !== (y[i] ?? -1)) return (x[i] ?? -1) - (y[i] ?? -1);
  return 0;
};

// One `source` resource as Chrome lists a script. Our own console evaluations ("debugger eval") are not the page's.
export function toSrc(r: any): Src | undefined {
  if (typeof r?.actor !== 'string' || r.introductionType === 'debugger eval' || r.extensionName) return undefined;
  const url = typeof r.url === 'string' ? r.url : '';
  const map = typeof r.sourceMapURL === 'string' && r.sourceMapURL ? r.sourceMapURL : undefined;
  return {
    id: '', actor: r.actor, url, endLine: 0, sourceMapURL: map, type: r.introductionType,
    length: Number.isFinite(r.sourceLength) ? r.sourceLength : undefined,
    inline: r.isInlineSource && r.sourceStartLine >= 1 ? { line: r.sourceStartLine, col: r.sourceStartColumn ?? 0 } : undefined,
  };
}

// An inline script's own text: the server's source of it is the whole document, with the script starting at line:col.
export function inlineText(doc: string, at: { line: number; col: number }, length?: number): string {
  let from = 0;
  for (let i = 1; i < at.line; i++) {
    const n = doc.indexOf('\n', from);
    if (n < 0) return '';
    from = n + 1;
  }
  from += at.col;
  return doc.slice(from, length === undefined ? undefined : from + length);
}

// shortcut: an inline script of a document over MAX_SOURCE chars is read from the clipped document; raise it if real pages need more.
async function text(g: Gecko, sc: Src): Promise<string> {
  const { source } = await g.request(sc.actor, 'source');
  const t = await g.use((rdp) => gripText(rdp, source, MAX_SOURCE + 1, true)); // one char over the limit lets readSource say it was cut
  return sc.inline ? inlineText(t, sc.inline, sc.length) : t;
}

// Watching `source` attaches the thread, which pauses the page on `debugger;`. Never leave it so: quiet every thread as soon as
// it is announced, resume any that paused, and stop watching before returning (that detaches again; tested live).
async function withSources<T>(g: Gecko, s: Tab, fn: (scripts: Src[]) => Promise<T>): Promise<T> {
  const { actor } = await g.request(s.desc, 'getWatcher', { isServerTargetSwitchingEnabled: true });
  // the target actors this watcher announced (the source resources come from them) and their threads; a tab that is being
  // `watch`ed announced its frames already, and the server will not do it again
  const targets = new Map<string, string | undefined>(s.watching ? s.targets : []);
  const threads = new Set<string>([...targets.values()].filter((t): t is string => !!t));
  const scripts: Src[] = [];
  const ignore = () => {};
  const quiet = (th: string) => g.request(th, 'reconfigure', { options: QUIET }).then(() => g.request(th, 'resume')).catch(ignore);
  let last = Date.now();
  const offs = [
    await g.on('target-available-form', (p) => {
      if (p.from !== actor) return;
      if (typeof p.target?.actor === 'string' && targets.size < MAX_SOURCES) targets.set(p.target.actor, p.target.threadActor);
      const th = p.target?.threadActor;
      if (typeof th === 'string' && threads.size < MAX_SOURCES && !threads.has(th)) (threads.add(th), void quiet(th));
    }),
    await g.on('paused', (p) => void (threads.has(p.from as string) && g.request(p.from as string, 'resume').catch(ignore))),
    await g.on('resources-available-array', (p) => {
      if (!targets.has(p.from as string)) return;
      for (const [type, list] of Array.isArray(p.array) ? p.array : []) {
        if (type !== 'source' || !Array.isArray(list)) continue;
        for (const r of list) {
          const sc = scripts.length < MAX_SOURCES ? toSrc(r) : undefined;
          if (sc) (scripts.push(sc), (last = Date.now()));
        }
      }
    }),
  ];
  // a tab being `watch`ed already has its frame targets; the worker targets and the source resource are ours to add and remove
  const frames = !s.watching;
  threads.forEach((th) => void quiet(th));
  try {
    if (frames) await g.request(actor, 'watchTargets', { targetType: 'frame' });
    await g.request(actor, 'watchTargets', { targetType: 'worker' });
    await g.request(actor, 'watchResources', { resourceTypes: ['source'] });
    last = Date.now();
    for (const t0 = last; Date.now() - last < SETTLE_MS && Date.now() - t0 < SETTLE_MAX_MS;) await new Promise((r) => setTimeout(r, 50));
    scripts.sort(byOrder).forEach((sc, i) => (sc.id = String(i + 1)));
    return await fn(scripts);
  } finally {
    offs.forEach((f) => f());
    await Promise.all([...threads].map(quiet));
    await g.use(async (r) => {
      r.oneway(actor, 'unwatchResources', { resourceTypes: ['source'] });
      r.oneway(actor, 'unwatchTargets', { targetType: 'worker' });
      if (frames) r.oneway(actor, 'unwatchTargets', { targetType: 'frame' });
    }).catch(ignore);
  }
}

// The script `da trace --at` names; its breakpoint goes by URL, so a script without one cannot be traced here.
export const findSource = (g: Gecko, s: Tab, query: string): Promise<Script> => withSources(g, s, async (all) => pickScript(all, query));

export const sources = (g: Gecko, s: Tab) => withSources(g, s, async (all) => cap(all.map(sourceLine).join('\n') || '(no scripts)'));

export const source = (g: Gecko, s: Tab, query: string, grep?: string, range?: string) => withSources(g, s, async (all) => {
  const sc = pickScript(all, query);
  return readSource(await text(g, sc), grep, range);
});
