import { errMsg } from '../../shared/error.ts';
import { GM_MAX_BODY } from '../../shared/protocol.ts';

// GM_download files are fetched in a document (Chrome: the offscreen page, Gecko: the event page) with no redirect
// followed, as GM_xmlhttpRequest does, and handed to downloads as a blob URL: downloads would follow a redirect to
// a host @connect never allowed, and a service worker cannot make a blob URL.

// The Chrome worker awaits this call, and Chrome stops a worker that waits over 5 minutes on one call.
// shortcut: a file that takes longer to arrive fails with a clear error; hand the download off without awaiting if big slow files matter.
const FETCH_MS = 4 * 60_000;
// Freed when the download ends; this is only for a worker that died before it could ask.
const ORPHAN_MS = 60 * 60_000;

// filename*=UTF-8''a%20b.zip or filename="a b.zip"
export function dispositionName(h: string | null): string {
  const m = /filename\*\s*=\s*(?:[\w-]+'[^']*')?([^;]+)|filename\s*=\s*"?([^";]+)"?/i.exec(h ?? '');
  if (!m) return '';
  try {
    return m[1] ? decodeURIComponent(m[1].trim()) : m[2]!.trim();
  } catch {
    return m[2]?.trim() ?? '';
  }
}

// The content-disposition name out of a raw "Name: value\r\n" header block (what the host's gmfetch returns).
export const dispositionFromHeaders = (h: string) => dispositionName(/^content-disposition:[ \t]*(.*)$/im.exec(h)?.[1] ?? null);

const DOWNLOAD_MIME = 'application/octet-stream';

// Bytes the native host fetched (@connect * downloads), as a blob URL the downloads API can take.
// Download blobs are always octet-stream: Chrome derives the saved extension from the blob type, which would bypass our launchableName check.
export function blobUrlFromB64(b64: string): string {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: DOWNLOAD_MIME }));
  setTimeout(() => URL.revokeObjectURL(url), ORPHAN_MS);
  return url;
}

export async function fetchBlobUrl(href: string): Promise<{ url: string; name: string }> {
  const r = await fetch(href, { credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(FETCH_MS) }).catch((e) => {
    throw new Error(e?.name === 'TimeoutError' ? `took over ${FETCH_MS / 60_000} minutes` : `request failed (redirects are not followed): ${errMsg(e)}`);
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  // The same cap as GM_xmlhttpRequest and the host's fetch: a bigger file is refused before it sits in memory.
  if (Number(r.headers.get('content-length')) > GM_MAX_BODY) throw new Error(`file is over ${GM_MAX_BODY} bytes`);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let n = 0;
  for (const rd = r.body?.getReader(); rd; ) {
    const { done, value } = await rd.read();
    if (done) break;
    if ((n += value.length) > GM_MAX_BODY) {
      void rd.cancel().catch(() => {});
      throw new Error(`file is over ${GM_MAX_BODY} bytes`);
    }
    parts.push(value);
  }
  const url = URL.createObjectURL(new Blob(parts, { type: DOWNLOAD_MIME }));
  setTimeout(() => URL.revokeObjectURL(url), ORPHAN_MS);
  return { url, name: dispositionName(r.headers.get('content-disposition')) };
}

// First `cap` bytes of a response as text; the rest is never read.
export async function readCapped(r: Response, cap: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for (const rd = r.body?.getReader(); rd && n < cap; ) {
    const { done, value } = await rd.read();
    if (done) break;
    parts.push(value);
    n += value.length;
    if (n >= cap) void rd.cancel().catch(() => {});
  }
  return new TextDecoder().decode(await new Blob(parts as BlobPart[]).slice(0, cap).arrayBuffer());
}

// Files a double click (or the OS) would run or install: GM_download refuses them.
const LAUNCHABLE = /\.(command|sh|bash|zsh|bat|cmd|exe|com|msi|app|pkg|dmg|scr|ps1|vbs|vbe|wsf|js|jse|jar|terminal|tool|workflow|desktop|deb|rpm|appimage|lnk|reg|hta|url|webloc|inetloc|scpt|action|py|pl|rb|mobileconfig|jnlp|cpl|msix|msixbundle|appx|appxbundle|pif|wsh|dll|iso|img|vhd|vhdx|html|htm|xhtml|svg|mht|mhtml|docm|xlsm|pptm|application|gadget|msp|diagcab|settingcontent-ms|applescript|scptd|kext|prefpane|plugin|service|rdp|chm|inf|xll|msc|pyw|fileloc|ocx|sys|apk|ipa|crx|xpi|ps1xml|mst|appref-ms|library-ms|scf)$/i;
export const launchableName = (name: string) => LAUNCHABLE.test(name.trim().replace(/[. ]+$/, ''));
