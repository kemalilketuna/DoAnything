export type Headers = Record<string, string>;

const EXACT = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'api-key', 'apikey', 'x-goog-api-key', 'ocp-apim-subscription-key', 'x-functions-key', 'x-rapidapi-key', 'sec-websocket-protocol']);
// no 'credential'/'key': they hit access-control-allow-credentials, keep-alive-style public headers
const SUBSTR = ['token', 'secret', 'session', 'auth', 'password', 'passcode', 'signature', 'jwt', 'csrf', 'xsrf', 'api-key', 'api_key', 'apikey'];

// Lowercased, `_`/`-` stripped: accessKey, access_key and Access-Key are one name.
const norm = (s: string) => s.toLowerCase().replace(/[_-]/g, '');
// `...key` only after a known secret word: a bare `key$` would hit monkey, turkey, hotkey, donkey.
const KEY_SUFFIX = /(access|license|licence|api|secret|private|signing|encryption|master|service|client|app)key$/;

export function isSensitiveHeader(name: string): boolean {
  const n = name.toLowerCase();
  return EXACT.has(n) || SUBSTR.some((s) => n.includes(s)) || KEY_SUFFIX.test(norm(n));
}

const URL_HEADERS = new Set(['location', 'referer', 'content-location', 'refresh']);

// `raw` disables redaction (da --raw).
export function redactHeaders(headers: Headers | undefined, raw = false): Headers {
  const out: Headers = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k] = raw ? String(v) : isSensitiveHeader(k) ? `<redacted ${String(v).length} chars>` : URL_HEADERS.has(k.toLowerCase()) ? redactUrl(String(v)) : String(v);
  }
  return out;
}

const PARAM_EXACT = new Set(['code', 'key', 'sig', 'sid', 'otp', 'pwd', 'passwd', 'assertion', 'pass', 'pin', 'ticket', 'access', 'totp', 'refresh', 'x-goog-api-key']);
const PARAM_SUBSTR = ['token', 'secret', 'session', 'auth', 'password', 'passcode', 'signature', 'credential', 'jwt', 'csrf', 'xsrf', 'api-key', 'api_key', 'apikey'];
export const isSensitiveParam = (name: string) => {
  const n = name.toLowerCase();
  return PARAM_EXACT.has(n) || /[_-]key$/.test(n) || KEY_SUFFIX.test(norm(n)) || PARAM_SUBSTR.some((s) => n.includes(s));
};

export const mask = (v: string) => `<redacted ${v.length} chars>`;
// A token that is a part of the path: /access-token/<value>/… (`\\/` as JSON may write it).
const TOKEN_PATH = /(\/access[-_]?token\\?\/)([^/?#\s"'`<>\\]+)/gi;
// Last of all masks: the blank in its own would end a value the others look for.
const maskPath = (t: string) => t.replace(TOKEN_PATH, (_, at: string, v: string) => at + mask(v));
// The headers of one field of a multipart form, with its name. Every run is bounded: a page writes this text, and must not be able
// to keep the host busy with it. No header line starts with `--`: that is a delimiter, and the next field's headers come after it.
const PART = /content-disposition:[^\r\n]{0,200}?;[ \t]{0,4}name=(?:"([^"\r\n]{1,64})"|([^"\s;]{1,64}))[^\r\n]{0,1000}(?:\r?\n(?!--)[^\r\n]{1,1000}){0,5}\r?\n\r?\n/gi;
// A secret field is masked up to the form's own delimiter, the `--` line before its headers: a value may have `--` lines too (a key
// in PEM form). Without one, or with one far over the 70 characters of the standard, to the end.
function maskParts(t: string): string {
  let out = '', at = 0;
  for (const m of t.matchAll(PART)) {
    const from = m.index + m[0].length;
    if (m.index < at || !isSensitiveParam(m[1] ?? m[2]!)) continue;
    const line = `\n${t.slice(at, m.index)}`.lastIndexOf('\n--') + at; // where that line starts in `t`
    const mark = line < at ? undefined : /^[^\r\n]{2,400}(?![^\r\n])/.exec(t.slice(line, m.index))?.[0].trimEnd();
    const next = mark === undefined ? -1 : t.indexOf(`\n${mark}`, from - 1);
    const end = next < 0 ? t.length : Math.max(from, t[next - 1] === '\r' ? next - 1 : next);
    out += t.slice(at, from) + (end > from ? mask(t.slice(from, end)) : '');
    at = end < t.length ? t.indexOf('--', end) : end; // the delimiter opens the next field
    out += t.slice(end, at);
  }
  return out + t.slice(at);
}
// Masks values of sensitive keys in JSON (`"k": "v"`), multipart and form/query/console (`k=v`) text, whole or truncated. `raw` leaves it as is.
export function redactPairs(text: string, raw = false): string {
  if (raw || !text) return text;
  return maskPath(maskParts(text)
    .replace(/("(?:[^"\\\n]{1,64})")(\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]{["]+)/g, (m, k: string, c: string, v: string) => (isSensitiveParam(k.slice(1, -1)) ? `${k}${c}"${mask(v)}"` : m))
    .replace(/(^|[?&;\s,(])([\w.[\]%-]{1,64})=([^&\s"']*)/g, (m, sep: string, k: string, v: string) => (v && !v.startsWith('<redacted') && isSensitiveParam(k) ? `${sep}${k}=${mask(v)}` : m)));
}

// Masks values of sensitive query/fragment params, URL userinfo and access tokens in the path, keeps the rest of the URL as is. Text-based so relative/odd URLs never throw.
// A value that embeds a URL/query (`?next=https://y/%3Ftoken%3Dabc`) is masked whole when its decoded form holds a secret.
export function redactUrl(url: string, raw = false): string {
  if (raw || !url) return url;
  return maskPath(String(url).replace(/^([a-z][a-z0-9+.-]*:)?\/\/[^/?#\s]*@/i, (_, s = '') => `${s}//<redacted>@`).replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g, (m, sep: string, name: string, val: string, at: number, whole: string) => {
    let n = name, d = val;
    try { n = decodeURIComponent(name); } catch {}
    try { d = decodeURIComponent(val); } catch {}
    return isSensitiveParam(n) || (n.toLowerCase() === 'state' && whole.lastIndexOf('#', at) >= 0) || (/[?&#;@]|\/access[-_]?token\//i.test(d) && redactUrl(d) !== d) ? `${sep}${name}=<redacted ${val.length} chars>` : m;
  }));
}
