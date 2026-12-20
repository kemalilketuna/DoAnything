// Chrome match patterns -> URL test. Used to find open tabs for a script and to filter excludes.
export type Rules = {
  matches: string[]; excludeMatches?: string[]; includeGlobs?: string[]; excludeGlobs?: string[];
  includeRegexes?: string[]; excludeRegexes?: string[];
  anyOf?: boolean; // Tampermonkey: a match OR an include runs it; otherwise Chrome's rule: a match AND the include globs
};

// Does a script run on this URL? Self-contained: wrapScript stringifies it into the page's wrapper.
export function runsHere(r: Rules, url: string): boolean {
  // Linear-time wildcard match (no RegExp backtracking): `*` any run, and `?` one char when q.
  const wild = (p: string, s: string, q: boolean): boolean => {
    let i = 0, j = 0, star = -1, mark = 0;
    while (j < s.length) {
      if (i < p.length && p[i] === '*') star = i++, mark = j;
      else if (i < p.length && (p[i] === s[j] || (q && p[i] === '?'))) i++, j++;
      else if (star >= 0) i = star + 1, j = ++mark;
      else return false;
    }
    while (p[i] === '*') i++;
    return i === p.length;
  };
  const pat = (pattern: string): boolean => {
    if (pattern === '<all_urls>') return /^(https?|file|ftp|wss?):/i.test(url);
    const m = /^(\*|https?|file|ftp|wss?):\/\/([^/]*)(\/.*)$/.exec(pattern);
    if (!m) return false;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    const [, scheme, hostPort, path] = m as unknown as [string, string, string, string];
    // A pattern port (`bank.com:8443`, `:*`) must match; without one any port matches (Chrome). The default port counts when the URL omits it.
    const pm = /^(.*):(\d+|\*)$/.exec(hostPort);
    const host = pm ? pm[1]! : hostPort;
    if (pm && pm[2] !== '*' && pm[2] !== (u.port || ({ 'http:': '80', 'https:': '443', 'ftp:': '21', 'ws:': '80', 'wss:': '443' } as Record<string, string>)[u.protocol])) return false;
    const s = u.protocol.slice(0, -1);
    if (scheme === '*' ? s !== 'http' && s !== 'https' : s !== scheme) return false;
    if (scheme !== 'file' && host !== '*') {
      const h = u.hostname;
      if (host.startsWith('*.')) {
        const base = host.slice(2);
        if (h !== base && !h.endsWith('.' + base)) return false;
      } else if (h !== host) return false;
    }
    return wild(path, u.pathname + u.search, false);
  };
  // Chrome's include/exclude globs: `*` is any run of characters, `?` one, against the whole URL.
  const glob = (g: string) => wild(g, url, true);
  const re = (x: string) => {
    const i = x.lastIndexOf('/');
    try {
      return new RegExp(x.slice(1, i), x.slice(i + 1).replace(/[gy]/g, '')).test(url);
    } catch {
      return false;
    }
  };
  if (r.excludeMatches?.some(pat) || r.excludeGlobs?.some(glob) || r.excludeRegexes?.some(re)) return false;
  if (r.anyOf) return r.matches.some(pat) || !!r.includeGlobs?.some(glob) || !!r.includeRegexes?.some(re);
  return r.matches.some(pat) && (!r.includeGlobs?.length || r.includeGlobs.some(glob));
}

// UI code calls runsHere/runsOn for every script, even off ones; a hostile regex would hang the page, so it never gets to run there.
export const noRegexes = <T extends Rules>(r: T): T => ({ ...r, includeRegexes: undefined, excludeRegexes: undefined });

export const matchPattern = (pattern: string, url: string): boolean => runsHere({ matches: [pattern] }, url);

type Where = Rules & { excludeMatches: string[] };
// ---- site scoping (manager and popup) ----
// The sites a person reads: a script narrowed by @include globs shows the globs, not "every site"; regexes show verbatim.
export const shownSites = <T extends Where>(s: T): T =>
  s.anyOf ? { ...s, matches: [...s.matches, ...(s.includeGlobs ?? []), ...(s.includeRegexes ?? [])] } : s.includeGlobs?.length ? { ...s, matches: s.includeGlobs } : s;
export const ALL_SITES = '*://*/*';
export const isValidPattern = (p: string) => parts(p) !== null;

type Parts = { scheme: string; host: string; path: string };
function parts(p: string): Parts | null {
  if (p === '<all_urls>') return { scheme: '<all>', host: '*', path: '/*' };
  const m = /^(\*|https?|file|ftp|wss?):\/\/([^/]*)(\/.*)$/.exec(p);
  return m ? { scheme: m[1]!, host: m[2]!, path: m[3]! } : null;
}

// "news.site.com", "https://news.site.com/a" or a full pattern -> a match pattern, or null.
export function toPattern(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  // A pasted URL means its site; only text with a wildcard is taken as a pattern.
  if (s === '<all_urls>' || (s.includes('://') && s.includes('*'))) return isValidPattern(s) ? s : null;
  let host: string;
  try {
    host = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`).hostname;
  } catch {
    return null;
  }
  return /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(host) && host.includes('.') ? `*://${host}/*` : null;
}

export const isEverySite = (p: string) => parts(p)?.host === '*';

// What a person reads: "every site", "news.site.com", "*.site.com/watch*".
export function siteLabel(p: string): string {
  const x = parts(p);
  if (!x) return p;
  if (x.host === '*' || x.scheme === 'file') return x.scheme === 'file' ? 'local files' : 'every site';
  return x.path === '/*' ? x.host : x.host + x.path;
}

// Does host pattern `a` cover every host `b` can match?
function hostCovers(a: string, b: string): boolean {
  if (a === '*') return true;
  if (b === '*') return false;
  const base = (h: string) => (h.startsWith('*.') ? h.slice(2) : h);
  if (!a.startsWith('*.')) return a === b;
  return base(b) === base(a) || base(b).endsWith('.' + base(a));
}
const schemesMeet = (a: string, b: string) =>
  a === '<all>' || b === '<all>' || a === b || (a === '*' && /^https?$/.test(b)) || (b === '*' && /^https?$/.test(a));

// shortcut: paths are treated as always overlapping; fine for site-level conflicts, upgrade if scripts split one site by path.
export function patternsOverlap(a: string, b: string): boolean {
  const x = parts(a), y = parts(b);
  if (!x || !y || !schemesMeet(x.scheme, y.scheme)) return false;
  return x.scheme === 'file' || y.scheme === 'file' || hostCovers(x.host, y.host) || hostCovers(y.host, x.host);
}

// Would a script with these rules run somewhere inside `pattern`? An exclude only counts when it covers the whole site.
// shortcut: include regexes/globs of an anyOf script are tried on one sample URL of the site, upgrade if a regex splits a site by path.
export function runsOn(s: Where, pattern: string): boolean {
  const p = parts(pattern);
  if (!p) return false;
  const sample = `${p.scheme === '*' || p.scheme === '<all>' ? 'https' : p.scheme}://${p.host.replace(/^\*\.?/, 'www.').replace(/^www\.$/, 'example.com')}${p.path.replace(/\*/g, '')}`;
  const incl = s.matches.some((m) => patternsOverlap(m, pattern)) || (!!s.anyOf && runsHere({ matches: [], anyOf: true, includeGlobs: s.includeGlobs, includeRegexes: s.includeRegexes }, sample));
  if (!incl) return false;
  return !s.excludeMatches.some((e) => {
    const x = parts(e);
    return !!x && x.path === '/*' && hostCovers(x.host, p.host) && schemesMeet(x.scheme, p.scheme);
  });
}

// The sites two scripts both run on: for each overlapping pair, the narrower pattern.
export function sharedSites(a: Where, b: Where): string[] {
  const out = new Set<string>();
  for (const x of a.matches)
    for (const y of b.matches) {
      if (!patternsOverlap(x, y)) continue;
      const narrow = hostCovers(parts(x)!.host, parts(y)!.host) ? y : x;
      if (runsOn(a, narrow) && runsOn(b, narrow)) out.add(narrow);
    }
  return [...out];
}
