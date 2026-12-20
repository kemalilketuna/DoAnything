import { useId, useRef, useState } from 'react';
import { Button, Icon, ICON, SiteIcon } from '~/components/ui';
import { ALL_SITES, isEverySite, noRegexes, sharedSites, shownSites, siteLabel, toPattern } from '../../../shared/matchPattern.ts';
import type { ScriptInfo } from '../../../shared/registry.ts';
import { parseHeader } from '../../../shared/userscript.ts';
import { readSites, writeHeader } from '../../../shared/userscript.ts';

type Props = { code: string; setCode: (c: string) => void; selfId: string | null; scripts: ScriptInfo[]; disabled?: boolean };

// The sites a script runs on, edited as a list; it writes the @match / @exclude-match lines of the header in the draft.
export function RunsOn({ code, setCode, selfId, scripts, disabled }: Props) {
  const ids = useId();
  const [draft, setDraft] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const memory = useRef<{ only?: string[]; every?: string[] }>({});
  const sites = readSites(code);
  const p = parseHeader(code);
  // @include globs/regexes are not editable here; show them so the editor never looks narrower than the script is.
  const includes = sites && p.ok ? shownSites(p.meta).matches.filter((x) => !sites.matches.includes(x)) : [];

  if (!sites)
    return (
      <section aria-label="Runs on" className="panel px-5 py-4 text-sm text-muted">
        Add a <code>// ==UserScript==</code> header to the code to choose its sites.
      </section>
    );

  const every = sites.matches.length === 1 && isEverySite(sites.matches[0]!);
  const list = every ? sites.excludes : sites.matches;
  const write = (matches: string[], excludes: string[]) => setCode(writeHeader(code, { matches, excludes }));
  const setMode = (toEvery: boolean) => {
    if (toEvery === every) return;
    if (toEvery) {
      memory.current.only = sites.matches;
      write([ALL_SITES], memory.current.every ?? sites.excludes);
    } else {
      memory.current.every = sites.excludes;
      write(memory.current.only ?? [], []);
    }
  };
  const add = () => {
    const p = toPattern(draft);
    if (!p) return setInputError('Not a site. Try news.example.com, a full URL, or a match pattern such as https://*.example.com/*.');
    if (!list.includes(p)) every ? write(sites.matches, [...sites.excludes, p]) : write([...sites.matches, p], sites.excludes);
    setDraft('');
    setInputError(null);
  };
  const remove = (p: string, fromExcludes: boolean) =>
    fromExcludes ? write(sites.matches, sites.excludes.filter((x) => x !== p)) : write(sites.matches.filter((x) => x !== p), sites.excludes);

  // Other scripts that are on and share a site with this draft, with the sites they share.
  const me = { matches: sites.matches, excludeMatches: sites.excludes };
  const shared = scripts
    .filter((o) => o.id !== selfId && o.enabled)
    .map((o) => ({ o, where: sharedSites(me, noRegexes(o)).map(siteLabel) }))
    .filter((x) => x.where.length > 0);

  return (
    <section aria-labelledby={`${ids}-h`} className="panel grid grid-cols-[minmax(0,1fr)] overflow-hidden md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <div className="flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id={`${ids}-h`} className="text-lg">
            Runs on
          </h2>
          <fieldset className="seg" disabled={disabled}>
            <legend className="sr-only">Which sites</legend>
            <input type="radio" name={`${ids}-mode`} id={`${ids}-only`} checked={!every} onChange={() => setMode(false)} />
            <label htmlFor={`${ids}-only`}>Only these sites</label>
            <input type="radio" name={`${ids}-mode`} id={`${ids}-every`} checked={every} onChange={() => setMode(true)} />
            <label htmlFor={`${ids}-every`}>Every site except</label>
          </fieldset>
        </div>

        <ul aria-label={every ? 'Sites it skips' : 'Sites it runs on'} className="flex flex-wrap gap-2">
          {list.map((p) => (
            <li key={p} className="chip measured gap-1 pr-0.5 text-ink" title={p}>
              <SiteIcon p={p} size={14} />
              {siteLabel(p)}
              <button type="button" aria-label={`Remove ${siteLabel(p)}`} disabled={disabled} onClick={() => remove(p, every)} className="grid size-6 cursor-pointer place-items-center rounded-chip text-muted hover:bg-paper-3 hover:text-ink disabled:cursor-not-allowed">
                <Icon d={ICON.close} size={12} />
              </button>
            </li>
          ))}
          {!every &&
            sites.excludes.map((p) => (
              <li key={'x' + p} className="chip measured gap-1 pr-0.5 text-muted" title={p}>
                <SiteIcon p={p} size={14} />
                except {siteLabel(p)}
                <button type="button" aria-label={`Stop skipping ${siteLabel(p)}`} disabled={disabled} onClick={() => remove(p, true)} className="grid size-6 cursor-pointer place-items-center rounded-chip hover:bg-paper-3 hover:text-ink disabled:cursor-not-allowed">
                  <Icon d={ICON.close} size={12} />
                </button>
              </li>
            ))}
          {list.length === 0 && <li className="text-sm text-muted">{every ? 'Runs on every site. Add one to skip it.' : 'No site yet. Add at least one.'}</li>}
        </ul>

        {includes.length > 0 && (
          <p className="text-sm text-muted">
            Also set by @include rules in the code (edit them there): <span className="measured break-all text-ink">{includes.join(', ')}</span>
          </p>
        )}

        <form
          className="flex flex-col gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <label htmlFor={`${ids}-add`} className="text-sm text-muted">
            {every ? 'Skip a site' : 'Add a site'}
          </label>
          <div className="flex gap-2">
            <input
              id={`${ids}-add`}
              name="site"
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="example.com or a full URL"
              value={draft}
              disabled={disabled}
              aria-invalid={!!inputError}
              aria-describedby={`${ids}-err`}
              onChange={(e) => (setDraft(e.target.value), setInputError(null))}
              className="input measured flex-1"
            />
            <Button type="submit" disabled={disabled || !draft.trim()}>
              {every ? 'Skip' : 'Add'}
            </Button>
          </div>
          <p id={`${ids}-err`} className="min-h-[1lh] text-sm text-bad">
            {inputError}
          </p>
        </form>
      </div>

      <div className="flex flex-col gap-3 border-t border-rule bg-paper p-5 md:border-t-0 md:border-l">
        <h3 className="flex items-center gap-2 text-md">
          Also on these sites
          {shared.length > 0 && <span className="chip chip--amber">{shared.length + 1} on together</span>}
        </h3>
        {shared.length === 0 ? (
          <p className="text-sm text-muted">No other script that is on runs here.</p>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {shared.map(({ o, where }) => (
              <li key={o.id} className="min-w-0">
                <a href={'#/s/' + encodeURIComponent(o.id)} className="link block truncate">
                  {o.name}
                </a>
                <span className="measured block text-sm break-all text-accent">{where.join(', ')}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
