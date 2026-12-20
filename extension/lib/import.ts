import { importId } from '../../shared/store.ts';
import type { makeStore } from '../../shared/store.ts';
import type { HostRequest, ImportReply, Without } from '../../shared/protocol.ts';
import { errMsg } from '../../shared/error.ts';

// The one-time import of the host's ~/.doanything scripts, one request (and one storage write) per script.
// A script that cannot be had or stored is skipped and named in the returned problems; the others still come in.
// A failing host request (link down, timeout) throws instead: the import is then not done, and a rerun skips what
// already came in (a store script with the same code counts as imported).
export async function importFromHost(
  request: (m: Without<HostRequest, 'id'>) => Promise<unknown>,
  store: Pick<ReturnType<typeof makeStore>, 'list' | 'putRecord'>,
  write: (fn: () => Promise<unknown>) => Promise<unknown>, // the writes queue
): Promise<string[]> {
  const ids = (await request({ op: 'import' })) as string[];
  const problems: string[] = [];
  const have = new Map((await store.list()).map((s) => [s.id, s.code]));
  for (const id of ids) {
    const r = (await request({ op: 'import', scriptId: id })) as ImportReply;
    if ('skipped' in r) {
      problems.push(`${id}: skipped, ${r.skipped}`);
      continue;
    }
    for (const w of r.warnings ?? []) problems.push(`${id}: ${w}`);
    let into: string | null = id;
    if (have.has(id)) {
      if (have.get(id) === r.code) continue; // already imported by an earlier, interrupted run
      into = importId(id, new Set(have.keys()));
      if (!into) {
        problems.push(`${id}: skipped, no free id for it`);
        continue;
      }
    }
    try {
      await write(() => store.putRecord(into, { code: r.code, enabled: r.enabled, files: r.files, ...(r.versions ? { versions: r.versions } : {}) }));
      have.set(into, r.code);
    } catch (e) {
      problems.push(`${id}: skipped, ${errMsg(e)}`);
    }
  }
  return problems;
}
