import type { ScriptFile, Versions } from './protocol.ts';
import { GM_NAMES, gmRuntime } from './gm.ts';
import { isLocalRequire, needsExtension, parseHeader, wrapScript } from './userscript.ts';
import type { RunAt, World } from './userscript.ts';

export type Reg = {
  id: string;
  matches: string[];
  excludeMatches: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
  runAt: RunAt;
  world: World;
  allFrames: boolean;
  worldId?: string;
  js: { code: string }[];
};
export type ScriptInfo = {
  id: string; name: string; description?: string; enabled: boolean; code: string;
  matches: string[]; excludeMatches: string[]; includeGlobs?: string[]; excludeGlobs?: string[]; includeRegexes?: string[]; excludeRegexes?: string[]; anyOf?: boolean; grants?: string[]; error?: string; versions?: Versions;
  files?: { name: string; code: string }[]; // its `@require lib/...` files, for the manager to show
};
export type Status = { connected: boolean; lastError: string | null; userScriptsAvailable: boolean; scripts: ScriptInfo[] };

// `@require *.css`: a stylesheet, added to the page as a <style> where the script runs (like a manifest's `css` list) and
// taken off when the script stops. A template literal keeps its lines, so the source map still lines up.
const asStyle = (css: string) =>
  `{ const style = document.createElement('style'); style.textContent = \`${css.replace(/\\|`|\$\{/g, (c) => '\\' + c)}\`;
(document.head ?? document.documentElement).append(style); signal.addEventListener('abort', () => style.remove()); }`;

// `token(id)`: the secret a granted script proves itself with (background.ts). Only scripts with @grant get the GM runtime.
export function buildState(files: ScriptFile[], token: (id: string) => string = () => ''): { regs: Reg[]; infos: ScriptInfo[] } {
  const regs: Reg[] = [];
  const infos: ScriptInfo[] = [];
  for (const f of files) {
    const p = parseHeader(f.code);
    if (!p.ok || f.error) {
      const m = p.ok ? p.meta : null;
      infos.push({ id: f.id, name: m?.name || f.id, enabled: f.enabled, code: f.code, matches: m?.matches ?? [], excludeMatches: m?.excludeMatches ?? [], error: f.error ?? (p.ok ? undefined : p.error), versions: f.versions }); // f.error: the host's (a script too large has no code)
      continue;
    }
    const m = p.meta;
    const ext = needsExtension(m);
    const gm = m.grants.length
      ? {
          names: GM_NAMES,
          runtime: `(${gmRuntime})(${JSON.stringify({
            id: f.id,
            token: ext ? token(f.id) : '',
            grants: m.grants,
            resources: f.resources ?? {},
            page: m.world === 'MAIN',
            info: {
              scriptHandler: 'DoAnything',
              script: { name: m.name, namespace: m.namespace, version: m.version, description: m.description, matches: m.matches, includes: [...m.includeGlobs, ...m.includeRegexes], excludes: [...m.excludeGlobs, ...m.excludeRegexes], grant: m.grants, resources: m.resources },
            },
          })}, signal)`,
        }
      : undefined;
    infos.push({
      id: f.id, name: m.name || f.id, description: m.description || undefined, enabled: f.enabled, code: f.code,
      matches: m.matches, excludeMatches: m.excludeMatches, includeGlobs: m.includeGlobs, excludeGlobs: m.excludeGlobs, includeRegexes: m.includeRegexes, excludeRegexes: m.excludeRegexes, anyOf: m.anyOf, grants: m.grants, versions: f.versions,
      ...(m.requires.some(isLocalRequire) ? { files: m.requires.flatMap((u, i) => (isLocalRequire(u) && f.requires?.[i] != null ? [{ name: u, code: f.requires[i]! }] : [])) } : {}),
    });
    if (f.enabled) {
      // Regexes and @match-or-@include cannot be narrowed by Chrome: the wrapper decides (anyOf also registers broadly).
      const gated = m.anyOf || m.excludeRegexes.length > 0;
      const reqs = (f.requires ?? []).map((c, i) => (/\.css$/.test(m.requires[i] ?? '') ? asStyle(c) : c));
      const where = gated ? { matches: m.matches, excludeMatches: m.excludeMatches, includeGlobs: m.includeGlobs, excludeGlobs: m.excludeGlobs, includeRegexes: m.includeRegexes, excludeRegexes: m.excludeRegexes, anyOf: m.anyOf } : undefined;
      regs.push({
        id: f.id,
        matches: m.anyOf ? ['*://*/*'] : m.matches,
        excludeMatches: m.excludeMatches,
        includeGlobs: m.anyOf ? [] : m.includeGlobs,
        excludeGlobs: m.anyOf ? [] : m.excludeGlobs,
        runAt: m.runAt,
        world: m.world,
        allFrames: m.allFrames,
        // Its own world: other scripts cannot patch its chrome.runtime or read its token.
        ...(ext ? { worldId: f.id } : {}),
        // @require code sits in the wrapper, in the body's scope like Tampermonkey: it sees `signal` and GM_*, adds no
        // globals to the page, and never runs where the gate says no.
        js: [{ code: withSourceMap(f.id, wrapScript(f.id, [...reqs, f.code].join('\n;\n'), gm, where), [...m.requires.map((name, i) => ({ name, code: reqs[i] ?? '' })), { name: `${f.id}.user.js`, code: f.code }]) }],
      });
    }
  }
  return { regs, infos };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const vlq = (n: number) => {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let s = '';
  do {
    const d = v & 31;
    v >>>= 5;
    s += B64[v ? d | 32 : d];
  } while (v);
  return s;
};

// With @require files, DevTools would show one long script: a line-level source map gives each file its own name
// and line numbers (doanything://lib/... like webpack://). `parts` are joined by '\n;\n' as the wrapper's body.
export function withSourceMap(id: string, code: string, parts: { name: string; code: string }[]): string {
  if (parts.length < 2) return code;
  const mappings: string[] = Array(code.split('\n').length).fill('');
  let line = code.slice(0, code.lastIndexOf(parts.map((p) => p.code).join('\n;\n'))).split('\n').length - 1;
  let prevSrc = 0;
  let prevLine = 0;
  parts.forEach((p, k) => {
    const n = p.code.split('\n').length;
    for (let j = 0; j < n; j++, line++) {
      mappings[line] = 'A' + vlq(k - prevSrc) + vlq(j - prevLine) + 'A';
      prevSrc = k;
      prevLine = j;
    }
    line++; // the ';' between parts
  });
  const map = {
    version: 3,
    sources: parts.map((p) => (/^https:/.test(p.name) ? p.name : `doanything://${p.name}`)),
    sourcesContent: parts.map((p) => p.code),
    names: [],
    mappings: mappings.join(';'),
  };
  return `${code}\n//# sourceURL=doanything://${id}.bundle.js\n//# sourceMappingURL=data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(map))}`;
}

const key = (r: Reg) =>
  JSON.stringify([r.matches, r.excludeMatches ?? [], r.includeGlobs ?? [], r.excludeGlobs ?? [], r.runAt ?? 'document_idle', r.world ?? 'USER_SCRIPT', r.worldId ?? '', !!r.allFrames, r.js?.map((j) => j.code)]);

// chrome.userScripts.getScripts() omits empty/default fields (e.g. excludeMatches, allFrames).
const normalize = (r: Reg): Reg => ({ ...r, excludeMatches: r.excludeMatches ?? [], includeGlobs: r.includeGlobs ?? [], excludeGlobs: r.excludeGlobs ?? [], allFrames: !!r.allFrames, runAt: r.runAt ?? 'document_idle', world: r.world ?? 'USER_SCRIPT' });

export function diffRegs(desired: Reg[], rawCurrent: Reg[]) {
  const current = rawCurrent.map(normalize);
  const cur = new Map(current.map((r) => [r.id, r]));
  const want = new Set(desired.map((r) => r.id));
  const add: Reg[] = [];
  const update: { old: Reg; next: Reg }[] = [];
  for (const r of desired) {
    const old = cur.get(r.id);
    if (!old) add.push(r);
    else if (key(old) !== key(r)) update.push({ old, next: r });
  }
  const remove = current.filter((r) => !want.has(r.id));
  return { add, update, remove };
}
