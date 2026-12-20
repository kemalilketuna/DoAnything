import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { resolvedTheme, setTheme } from './theme.ts';
import { send } from './api.ts';
import type { Status } from '../../shared/registry.ts';
import { isEverySite, isValidPattern, siteLabel } from '../../shared/matchPattern.ts';
import { fromLink, readReview } from '../../shared/userscript.ts';

// The mark: the `*` wildcard of a match pattern on a sticker. Same drawing as assets/logo.svg and public/icon-*.png.
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 128 128" aria-hidden className="shrink-0">
      <g transform="rotate(-8 64 64)">
        <rect x="10" y="16" width="108" height="104" rx="34" className="fill-logo-edge" />
        <rect x="10" y="8" width="108" height="104" rx="34" className="fill-logo" />
        <path d="M64 30V90M38 45 90 75M38 75 90 45" className="stroke-logo-ink" strokeWidth="15" strokeLinecap="round" />
      </g>
    </svg>
  );
}

// `compact`: the wordmark gives way on a phone-width page, the mark stays.
export function Brand({ compact }: { compact?: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Logo />
      <span className={`text-md font-medium tracking-[-0.01em] ${compact ? 'hidden sm:inline' : ''}`}>DoAnything</span>
    </span>
  );
}

export function Icon({ d, size = 16, className = '' }: { d: string; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`}>
      <path d={d} />
    </svg>
  );
}
const faviconUrl = (page: string) => chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(page)}&size=32`);
const bytes = (u: string) => fetch(u).then(async (r) => new Uint8Array(await r.arrayBuffer()));
// Chrome answers a site it holds no icon for with its own grey globe: fetch that once, and show our globe in its place.
let chromeDefault: Promise<Uint8Array> | undefined;
const hasIcon = new Map<string, Promise<boolean>>(); // one entry per site the scripts name
function realFavicon(url: string): Promise<boolean> {
  chromeDefault ??= bytes(faviconUrl('https://favicon.invalid/'));
  if (!hasIcon.has(url)) hasIcon.set(url, Promise.all([bytes(url), chromeDefault]).then(([a, b]) => a.length !== b.length || a.some((x, i) => x !== b[i])).catch(() => false));
  return hasIcon.get(url)!;
}

// A site's own icon from Chrome's favicon cache, so no request leaves the browser; Gecko has no such API and keeps the globe.
export function SiteIcon({ p, size = 16 }: { p: string; size?: number }) {
  const url = !isValidPattern(p) || isEverySite(p) || p.startsWith('file:') || import.meta.env.FIREFOX ? null : faviconUrl(`https://${siteLabel(p).split('/')[0]!.replace(/^\*\./, '')}/`);
  const [real, setReal] = useState(false);
  useEffect(() => {
    let live = true;
    setReal(false);
    if (url) void realFavicon(url).then((r) => live && setReal(r));
    return () => void (live = false);
  }, [url]);
  return url && real ? <img src={url} alt="" width={size} height={size} className="shrink-0" /> : <Icon d={isEverySite(p) ? ICON.layers : ICON.globe} size={size} className="text-muted" />;
}
export const ICON = {
  alert: 'M8 2.2c.5 0 .9.3 1.2.8l5 9c.5.9-.1 2-1.2 2H3c-1 0-1.7-1.1-1.2-2l5-9c.3-.5.7-.8 1.2-.8zM8 6.5v3M8 11.6v.1',
  plug: 'M6 1.5v3M10 1.5v3M4 4.5h8v3a4 4 0 0 1-8 0zM8 11.5v3',
  back: 'M10 3 5 8l5 5',
  chevron: 'M4 6l4 4 4-4',
  close: 'M4 4l8 8M12 4l-8 8',
  plus: 'M8 3v10M3 8h10',
  globe: 'M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8zM1.8 8h12.4M8 1.8c1.7 1.8 2.5 3.9 2.5 6.2S9.7 12.4 8 14.2C6.3 12.4 5.5 10.3 5.5 8S6.3 3.6 8 1.8z',
  sun: 'M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6zM8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9',
  moon: 'M13.5 9.6A5.6 5.6 0 0 1 6.4 2.5a5.6 5.6 0 1 0 7.1 7.1z',
  layers: 'M8 2 14 5.2 8 8.4 2 5.2zM2 8.2l6 3.2 6-3.2M2 11l6 3.2 6-3.2',
  target: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  ban: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM4.1 4.1l7.8 7.8',
  code: 'M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5',
  play: 'M5 3.5v9l7-4.5z',
  check: 'M3 8.5 6.5 12 13 4.5',
};

// Host connection as text with one icon; trouble is the bad colour, health stays quiet.
export function Connection({ connected }: { connected: boolean }) {
  return (
    <span className={`flex shrink-0 items-center gap-1.5 text-sm ${connected ? 'text-muted' : 'text-bad'}`}>
      <Icon d={connected ? ICON.plug : ICON.alert} />
      {connected ? 'Host connected' : 'Host not connected'}
    </span>
  );
}

// One icon button: shows where a click takes you. Until it is pressed the page follows the system.
// Follows <html data-theme>, which theme.ts also changes on a system switch or a choice made in another page.
const onThemeChange = (f: () => void) => {
  const mo = new MutationObserver(f);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => mo.disconnect();
};
export function ThemeToggle() {
  const theme = useSyncExternalStore(onThemeChange, resolvedTheme);
  const next = theme === 'light' ? 'dark' : 'light';
  const label = `Switch to ${next} theme`;
  return (
    <button type="button" aria-label={label} title={label} onClick={() => setTheme(next)} className="btn btn--quiet btn--icon">
      <Icon d={next === 'dark' ? ICON.moon : ICON.sun} />
    </button>
  );
}

export function Toggle({ checked, label, onChange, disabled }: { checked: boolean; label: string; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} className="switch" />;
}

export function ErrorBadge({ error }: { error: string }) {
  return (
    <span title={error} className="flex max-w-full items-start gap-1.5 text-sm text-bad">
      <Icon d={ICON.alert} className="mt-0.5" />
      <span className="line-clamp-2 min-w-0 break-words">{error}</span>
    </span>
  );
}

// Security triage of a script from a link: "Not reviewed" until `da review` records the agent's verdict.
export function ReviewChip({ code, note, className = '' }: { code: string; note?: boolean; className?: string }) {
  const r = readReview(code);
  if (!r && !fromLink(code)) return null;
  const chip = !r ? 'chip--amber' : r.verdict === 'risky' ? 'chip--bad' : r.verdict === 'caution' ? 'chip--amber' : '';
  return (
    <span className={`flex min-w-0 items-start gap-2 text-sm ${className}`}>
      <span className={`chip shrink-0 ${chip}`} title={r?.note}>
        {r ? `Reviewed: ${r.verdict}` : 'Not reviewed'}
      </span>
      {note && r?.note && <span className="min-w-0 break-words text-ink-2">{r.note}</span>}
    </span>
  );
}

export function Button({ primary, quiet, danger, className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean; quiet?: boolean; danger?: boolean }) {
  return <button type="button" {...p} className={`btn ${primary ? 'btn--primary' : ''} ${quiet ? 'btn--quiet' : ''} ${danger ? 'btn--danger' : ''} ${className}`} />;
}

// Where a script runs, as the sites a person reads, in the measured face.
export function Sites({ matches, excludes = [], max = 3 }: { matches: string[]; excludes?: string[]; max?: number }) {
  if (!matches.length) return <span className="text-sm text-bad">no site set</span>;
  return (
    <span className="measured flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-sm text-ink-2">
      {matches.slice(0, max).map((p, i) => (
        <span key={i} className="flex min-w-0 items-center gap-1.5">
          <SiteIcon p={p} size={14} />
          <span className="truncate">{siteLabel(p)}</span>
        </span>
      ))}
      {matches.length > max && <span className="text-muted">+{matches.length - max} more</span>}
      {excludes.length > 0 && <span className="text-muted">except {excludes.length === 1 ? siteLabel(excludes[0]!) : `${excludes.length} sites`}</span>}
    </span>
  );
}

const code = 'rounded-chip border border-rule bg-paper-3 px-1.5 py-0.5 text-ink';

function Alert({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return (
    <div role="alert" className="@container rounded-card border border-bad/50 bg-bad-soft p-4 text-sm text-ink-2">
      <div className="flex flex-col gap-3 @2xl:flex-row @2xl:items-center @2xl:gap-6">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex items-center gap-2 text-md font-medium text-ink">
          <Icon d={ICON.alert} className="text-bad" />
          {title}
        </p>
        {children}
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>
      </div>
    </div>
  );
}

// Connection + "Allow User Scripts" problems with the exact fix. Renders nothing when healthy.
export function Problems({ status }: { status: Status }) {
  return (
    <>
      {!status.connected && (
        <Alert title="Host not connected" actions={<Button onClick={() => send({ op: 'reconnect' })}>Retry</Button>}>
          {status.lastError && <p className="measured break-words text-sm text-muted">{status.lastError}</p>}
          <p>
            Run <code className={code}>./install.sh</code> in the DoAnything repo, then <code className={code}>da doctor</code>.
          </p>
        </Alert>
      )}
      {status.connected && !status.userScriptsAvailable && (
        <Alert
          title="User scripts are turned off"
          actions={
            import.meta.env.FIREFOX ? (
              <Button id="grant-permissions" onClick={() => void chrome.permissions.request({ permissions: ['userScripts'] }).then(() => send({ op: 'reconnect' }))}>Grant permissions</Button>
            ) : (
              <>
                <Button onClick={() => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id })}>Open extension settings</Button>
                <Button onClick={() => send({ op: 'reconnect' })}>Re-check</Button>
              </>
            )
          }
        >
          {import.meta.env.FIREFOX ? (
            <p>DoAnything needs the user scripts permission to run your scripts. Click Grant permissions and accept the prompt.</p>
          ) : (
            <p>
              Open chrome://extensions, then DoAnything, then Details, and turn on <b className="font-medium text-ink">Allow User Scripts</b>.
            </p>
          )}
        </Alert>
      )}
    </>
  );
}
