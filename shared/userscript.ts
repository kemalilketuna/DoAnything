import { runsHere, type Rules } from './matchPattern.ts';
export type RunAt = 'document_start' | 'document_end' | 'document_idle';
export type World = 'USER_SCRIPT' | 'MAIN';
export type Meta = {
  name: string;
  description: string;
  matches: string[];
  excludeMatches: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
  includeRegexes: string[]; // `/source/flags` as written
  excludeRegexes: string[];
  anyOf: boolean; // Tampermonkey rule: a match or an include runs it (regexes, or @match with @include)
  runAt: RunAt;
  world: World;
  allFrames: boolean;
  version: string;
  namespace: string;
  grants: string[]; // base names: GM_getValue and GM.getValue are both 'getValue'
  connects: string[];
  requires: string[];
  resources: { name: string; url: string }[];
  updateURL: string;
  downloadURL: string;
};
export type ParseResult = { ok: true; meta: Meta } | { ok: false; error: string };

const RUN_AT: Record<string, RunAt> = {
  'document-start': 'document_start',
  document_start: 'document_start',
  'document-end': 'document_end',
  document_end: 'document_end',
  'document-idle': 'document_idle',
  document_idle: 'document_idle',
};
const WORLD: Record<string, World> = { user: 'USER_SCRIPT', main: 'MAIN', page: 'MAIN', content: 'USER_SCRIPT' };

// Grants that work in any world: done in the page, no extension involved.
export const LOCAL_GRANTS = ['none', 'unsafeWindow', 'info', 'log', 'addStyle', 'addElement', 'setClipboard', 'getResourceText', 'getResourceURL', 'getResourceUrl'];
// Grants answered by the extension: the script gets its own world and a token, so the page and other scripts cannot use them.
// Any one of these lets a script read its stored values (gmRuntime's `hasValues` repeats them: it is injected and cannot import).
export const VALUE_GRANTS = ['getValue', 'setValue', 'deleteValue', 'listValues', 'addValueChangeListener', 'removeValueChangeListener'];
export const EXT_GRANTS = [...VALUE_GRANTS, 'openInTab', 'notification', 'registerMenuCommand', 'unregisterMenuCommand', 'xmlhttpRequest', 'xmlHttpRequest', 'download'];
export const needsExtension = (m: Pick<Meta, 'grants'>) => m.grants.some((g) => EXT_GRANTS.includes(g));
// Outside the page, unsafeWindow is the script's own window: the page's variables are out of its reach (docs/DECISIONS.md).
export const UNSAFE_WINDOW_NOTE = "unsafeWindow cannot see the page's own variables here (the script also uses extension features); parts that rely on them will not work";
export const blindUnsafeWindow = (m: Pick<Meta, 'grants' | 'world'>) => m.world === 'USER_SCRIPT' && m.grants.includes('unsafeWindow');
const grantName = (g: string) => g.replace(/^GM[._]/, '');

export const MAX_ASSETS = 50;
// `@require lib/<path>`: a file the script carries, stored with it in the extension.
export const isLocalRequire = (u: string) => /^lib(\/[\w.-]+)+$/.test(u) && !u.split('/').some((p) => p === '.' || p === '..');

export function parseHeader(code: string): ParseResult {
  const m = /^\s*\/\/ ==UserScript==[ \t]*\r?\n([\s\S]*?)^[ \t]*\/\/ ==\/UserScript==/m.exec(code);
  if (!m) return { ok: false, error: 'missing // ==UserScript== header' };
  const meta: Meta = {
    name: '', description: '', matches: [], excludeMatches: [], includeGlobs: [], excludeGlobs: [], includeRegexes: [], excludeRegexes: [], anyOf: false, runAt: 'document_idle', world: 'USER_SCRIPT', allFrames: false,
    version: '', namespace: '', grants: [], connects: [], requires: [], resources: [], updateURL: '', downloadURL: '',
  };
  let world: World | null = null;
  let frames: boolean | null = null;
  for (const line of m[1]!.split(/\r?\n/)) {
    const k = /^\s*\/\/\s*@(\S+)(?:\s+(.*?))?\s*$/.exec(line);
    if (!k) continue;
    const key = k[1]!;
    const val = k[2] ?? '';
    if (key === 'name') meta.name = val;
    else if (key === 'description') meta.description = val;
    else if (key === 'match') val && meta.matches.push(val);
    else if (key === 'exclude-match') val && meta.excludeMatches.push(val);
    else if (key === 'include' || key === 'exclude') {
      if (!val) continue;
      const re = /^\/(.*)\/([a-z]*)$/.exec(val);
      if (re) {
        try {
          new RegExp(re[1]!, re[2]);
        } catch {
          return { ok: false, error: `invalid regex in @${key}: ${val}` };
        }
      }
      (re ? (key === 'include' ? meta.includeRegexes : meta.excludeRegexes) : key === 'include' ? meta.includeGlobs : meta.excludeGlobs).push(val);
    } else if (key === 'all-frames') frames = val !== 'false';
    else if (key === 'noframes') frames = false;
    else if (key === 'run-at') {
      const r = val === 'document-body' ? 'document_end' : RUN_AT[val];
      if (!r) return { ok: false, error: `unknown @run-at value: ${val}` };
      meta.runAt = r;
    } else if (key === 'world' || key === 'inject-into') {
      if (val === 'auto') continue;
      const w = WORLD[val];
      if (!w) return { ok: false, error: `unknown @${key} value: ${val}` };
      world = w;
    } else if (key === 'grant') val && meta.grants.push(grantName(val));
    else if (key === 'connect') val && meta.connects.push(val.toLowerCase());
    else if (key === 'require') val && meta.requires.push(val);
    else if (key === 'resource') {
      const r = /^(\S+)\s+(\S+)$/.exec(val);
      if (!r) return { ok: false, error: `@resource needs a name and a URL: ${val}` };
      meta.resources.push({ name: r[1]!, url: r[2]! });
    } else if (key === 'version') meta.version = val;
    else if (key === 'namespace') meta.namespace = val;
    else if (key === 'updateURL') meta.updateURL = val;
    else if (key === 'downloadURL') meta.downloadURL = val;
  }
  // Regexes cannot be registered with Chrome: such scripts are registered broadly and decide in the wrapper.
  meta.anyOf = meta.includeRegexes.length > 0 || (meta.matches.length > 0 && meta.includeGlobs.length > 0);
  // @include globs without @match: every page, narrowed by the globs.
  if (!meta.matches.length && meta.includeGlobs.length && !meta.anyOf) meta.matches.push('*://*/*');
  if (!meta.matches.length && !meta.anyOf) return { ok: false, error: 'no @match given' };
  // A script with @grant is written for Tampermonkey: there it runs in every frame unless @noframes,
  // and in the page itself when it needs nothing from the extension.
  const tm = meta.grants.length > 0;
  const ext = needsExtension(meta);
  meta.allFrames = frames ?? tm;
  meta.world = world ?? (tm && !ext ? 'MAIN' : 'USER_SCRIPT');
  if (meta.world === 'MAIN' && ext) {
    const g = meta.grants.find((x) => EXT_GRANTS.includes(x));
    return { ok: false, error: `GM_${g} needs the user world: a script in the page cannot reach the extension safely (remove @world main)` };
  }
  if (meta.requires.length + meta.resources.length > MAX_ASSETS) return { ok: false, error: `a script can have at most ${MAX_ASSETS} @require and @resource entries in all` };
  for (const u of meta.requires) {
    if (!/^https:\/\//.test(u) && !isLocalRequire(u)) return { ok: false, error: `@require needs an https URL or a lib/ path: ${u}` };
  }
  for (const r of meta.resources) {
    if (!/^https:\/\//.test(r.url)) return { ok: false, error: `@resource needs an https URL: ${r.url}` };
  }
  return { ok: true, meta };
}

// Why `next` can do more than `old`: new sites, grants, connects, loaded URLs, the page world, or a dropped @exclude, a changed @updateURL/@downloadURL, frames, run-at, match mode. [] = no wider.
export function widens(old: Meta, next: Meta): string[] {
  const added = (k: string, a: string[], b: string[]) => b.filter((x) => !a.includes(x)).map((x) => `new @${k} ${x}`);
  const dropped = (k: string, a: string[], b: string[]) => a.filter((x) => !b.includes(x)).map((x) => `removed @${k} ${x}`);
  return [
    ...added('match', old.matches, next.matches),
    ...added('include', [...old.includeGlobs, ...old.includeRegexes], [...next.includeGlobs, ...next.includeRegexes]),
    ...dropped('exclude-match', old.excludeMatches, next.excludeMatches),
    ...dropped('exclude', [...old.excludeGlobs, ...old.excludeRegexes], [...next.excludeGlobs, ...next.excludeRegexes]),
    ...added('grant', old.grants, next.grants),
    ...added('connect', old.connects, next.connects),
    ...added('require', old.requires, next.requires),
    ...added('resource', old.resources.map((r) => r.url), next.resources.map((r) => r.url)),
    ...(['updateURL', 'downloadURL'] as const).filter((k) => next[k] !== old[k]).map((k) => `@${k} changed`), // where the script updates from
    ...(next.world !== old.world ? [`@world ${next.world === 'MAIN' ? 'main' : 'user'}`] : []),
    ...(next.allFrames && !old.allFrames ? ['now runs in frames'] : []),
    ...(next.runAt !== old.runAt ? [`@run-at ${old.runAt} → ${next.runAt}`] : []),
    ...(next.anyOf !== old.anyOf ? ['match rule changed (@include/@match combination)'] : []),
  ];
}
// widens() on source code; a header that does not parse on either side counts as wider (cannot be compared).
export function widensCode(oldCode: string, nextCode: string): string[] {
  const a = parseHeader(oldCode), b = parseHeader(nextCode);
  return a.ok && b.ok ? widens(a.meta, b.meta) : ['header does not parse'];
}

// Every URL a script pulls in at run time (@require, @resource), in header order.
export const loadedUrls = (m: Meta): string[] => [...m.requires, ...m.resources.map((r) => r.url)];
// What `now` lists that `was` did not.
export const added = (was: string[], now: string[]): string[] => now.filter((x) => !was.includes(x));

export function isValidId(id: string): boolean {
  return id.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(id);
}

// `gm`: an expression giving the script's GM_* names (see shared/gm.ts); scripts without @grant keep the plain, synchronous wrapper.
export function wrapScript(id: string, body: string, gm?: { runtime: string; names: string[] }, where?: Rules): string {
  const ID = JSON.stringify(id);
  // Before anything else, so a page it does not run on sees no GM call and no token use.
  const gate = where ? `if (!(${runsHere})(${JSON.stringify(where)}, location.href)) return;\n  ` : '';
  const head = `(() => { ${gate}const g = (globalThis.__da ??= { ac: {}, errors: {} });
  g.ac[${ID}]?.abort(); const signal = (g.ac[${ID}] = new AbortController()).signal;
  delete g.errors[${ID}];
  const fail = (e) => { g.errors[${ID}] = String(e?.stack ?? e); console.error('[da]', ${ID}, e); };`;
  if (!gm) return `${head}
  try {
${body}
  } catch (e) { fail(e); } })();`;
  return `${head}
  (async () => { const s = await ${gm.runtime};
  (function (signal, ${gm.names.join(', ')}) {
${body}
  }).call(globalThis, signal, ${gm.names.map((n) => `s.${n}`).join(', ')}); })().catch(fail); })();`;
}

// For `userScripts.execute` (install/update): the same per-frame gate as a gated registration, since execute reaches frames the
// script's @match never covered. One line, so the code's own lines (and its source map) keep their numbers.
// Only the Rules fields are embedded: callers pass a whole ScriptInfo, whose code and versions must not reach the page.
export const gateCode = (code: string, w: Rules) => {
  const where: Rules = { matches: w.matches, excludeMatches: w.excludeMatches, includeGlobs: w.includeGlobs, excludeGlobs: w.excludeGlobs, includeRegexes: w.includeRegexes, excludeRegexes: w.excludeRegexes, anyOf: w.anyOf };
  return `if ((${runsHere})(${JSON.stringify(where)}, location.href)) {${code}\n}`;
};

export function abortSnippet(id: string): string {
  return `globalThis.__da?.ac[${JSON.stringify(id)}]?.abort()`;
}

const HEADER = /^(\s*\/\/ ==UserScript==[ \t]*\r?\n)([\s\S]*?)(^[ \t]*\/\/ ==\/UserScript==)/m;
const line = (k: string, v: string) => `// @${k}`.padEnd(15) + ' ' + v;

// The @match / @exclude-match lines as written, even when the header is otherwise invalid; null without a header.
export function readSites(code: string): { matches: string[]; excludes: string[] } | null {
  const h = HEADER.exec(code);
  if (!h) return null;
  const get = (k: string) => [...h[2]!.matchAll(new RegExp(`^\\s*//\\s*@${k}\\s+(\\S+)`, 'gm'))].map((m) => m[1]!);
  return { matches: get('match'), excludes: get('exclude-match') };
}

// Rewrites @name, @description and/or the site lines in place (an empty description drops its line); the rest of the header and the body are untouched.
export function writeHeader(code: string, patch: { name?: string; description?: string; matches?: string[]; excludes?: string[]; downloadURL?: string; review?: string }): string {
  const h = HEADER.exec(code);
  if (!h) return code;
  const nl = h[1]!.endsWith('\r\n') ? '\r\n' : '\n';
  let lines = h[2]!.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const is = (k: string) => (l: string) => new RegExp(`^\\s*//\\s*@${k}(\\s|$)`).test(l);
  if (patch.name !== undefined) {
    const i = lines.findIndex(is('name'));
    if (i >= 0) lines[i] = line('name', patch.name);
    else lines.unshift(line('name', patch.name));
  }
  if (patch.description !== undefined) {
    const i = lines.findIndex(is('description'));
    const d = patch.description.replace(/[\r\n]+/g, ' ');
    if (i >= 0) d ? (lines[i] = line('description', d)) : lines.splice(i, 1);
    else if (d) lines.splice(lines.findIndex(is('name')) + 1, 0, line('description', d));
  }
  if (patch.matches || patch.excludes) {
    const cur = readSites(code)!;
    const sites = [
      ...(patch.matches ?? cur.matches).map((m) => line('match', m)),
      ...(patch.excludes ?? cur.excludes).map((m) => line('exclude-match', m)),
    ];
    const first = lines.findIndex((l) => is('match')(l) || is('exclude-match')(l));
    const at = first >= 0 ? first : lines.findIndex(is('name')) + 1;
    lines = lines.filter((l) => !is('match')(l) && !is('exclude-match')(l));
    lines.splice(Math.min(at, lines.length), 0, ...sites);
  }
  if (patch.downloadURL !== undefined) {
    const i = lines.findIndex(is('downloadURL'));
    if (i >= 0) lines[i] = line('downloadURL', patch.downloadURL);
    else lines.push(line('downloadURL', patch.downloadURL));
  }
  if (patch.review !== undefined) {
    lines = lines.filter((l) => !is('review')(l));
    const r = patch.review.replace(/[\r\n]+/g, ' ').trim();
    if (r) lines.push(line('review', r));
  }
  return code.slice(0, h.index) + h[1] + lines.map((l) => l + nl).join('') + h[3] + code.slice(h.index + h[0].length);
}

// The security verdict on a script installed from a link, written by `da review` after the agent reads it.
// Code from a link has its @review lines dropped on install, so its author cannot mark it safe.
export const VERDICTS = ['safe', 'caution', 'risky'] as const;
export type Review = { verdict: (typeof VERDICTS)[number]; note: string };
// Same lines as writeHeader and parseHeader: a lone \r or U+2028 does not start a line, so no line can be read here and missed when stripping.
const headerLines = (code: string) => HEADER.exec(code)?.[2]!.split(/\r?\n/) ?? [];
export function readReview(code: string): Review | null {
  for (const l of headerLines(code)) {
    const r = /^\s*\/\/\s*@review\s+(safe|caution|risky)\b\s*(.*?)\s*$/.exec(l);
    if (r) return { verdict: r[1] as Review['verdict'], note: r[2]! };
  }
  return null;
}
// Installed from a link: someone else wrote it.
export const fromLink = (code: string) => headerLines(code).some((l) => /^\s*\/\/\s*@(downloadURL|updateURL)\s+\S/.test(l));

// Is version `a` newer than `b`? Dotted parts compared as numbers where they are numbers ("1.10" > "1.9").
export function isNewer(a: string, b: string): boolean {
  const x = a.split(/[.-]/), y = b.split(/[.-]/);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? '0', q = y[i] ?? '0';
    const d = /^\d+$/.test(p) && /^\d+$/.test(q) ? Number(p) - Number(q) : p.localeCompare(q);
    if (d) return d > 0;
  }
  return false;
}
// Where the daily update check looks for a newer version, and where its code is. https only: a network attacker
// must not be able to offer code that runs on the user's pages.
export function updateSource(meta: Pick<Meta, 'updateURL' | 'downloadURL'>): { check: string; code: string } | null {
  const code = meta.downloadURL || meta.updateURL;
  const check = meta.updateURL || code;
  return check.startsWith('https://') && code.startsWith('https://') ? { check, code } : null;
}
export const headerVersion = (code: string) => /^\s*\/\/\s*@version\s+(\S+)/m.exec(code)?.[1] ?? '';

// "Hide the cookie banner!" -> "hide-the-cookie-banner"
export const slugify = (s: string) =>
  s.toLocaleLowerCase('en').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
