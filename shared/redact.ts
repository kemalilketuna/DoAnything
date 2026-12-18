export type Headers = Record<string, string>;

const EXACT = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'api-key', 'apikey', 'x-goog-api-key', 'ocp-apim-subscription-key', 'x-functions-key', 'x-rapidapi-key', 'sec-websocket-protocol']);
// no 'credential'/'key': they hit access-control-allow-credentials, keep-alive-style public headers
const SUBSTR = ['token', 'secret', 'session', 'auth', 'password', 'signature', 'jwt', 'api-key', 'api_key', 'apikey'];

export function isSensitiveHeader(name: string): boolean {
  const n = name.toLowerCase();
  return EXACT.has(n) || SUBSTR.some((s) => n.includes(s));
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
const PARAM_SUBSTR = ['token', 'secret', 'session', 'auth', 'password', 'signature', 'credential', 'jwt', 'api-key', 'api_key', 'apikey'];
export const isSensitiveParam = (name: string) => {
  const n = name.toLowerCase();
  return PARAM_EXACT.has(n) || /[_-]key$/.test(n) || PARAM_SUBSTR.some((s) => n.includes(s));
};

export function redactAccessTokenPath(value: string): string {
  return value.replace(/(\/access[-_]token\/)[^/?#\s"'`<>]+/gi, '$1<redacted>');
}

// Masks sensitive query/fragment params, URL userinfo, and explicit access-token path segments.
// A value that embeds a URL/query (`?next=https://y/%3Ftoken%3Dabc`) is masked whole when its decoded form holds a secret.
export function redactUrl(url: string, raw = false): string {
  if (raw || !url) return url;
  return redactAccessTokenPath(String(url)).replace(/^([a-z][a-z0-9+.-]*:)?\/\/[^/?#\s]*@/i, (_, s = '') => `${s}//<redacted>@`).replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g, (m, sep: string, name: string, val: string) => {
    let n = name, d = val;
    try { n = decodeURIComponent(name); } catch {}
    try { d = decodeURIComponent(val); } catch {}
    return isSensitiveParam(n) || (/[?&#;@]|\/access[-_]token\//i.test(d) && redactUrl(d) !== d) ? `${sep}${name}=<redacted ${val.length} chars>` : m;
  });
}
