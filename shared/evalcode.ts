// chrome.userScripts.execute reports a page exception as a null result with no `error` (seen on Chrome). So `da eval`
// wraps the code as text, still a plain classic script (no eval, so a page CSP without unsafe-eval is no problem):
// a throw comes back as { [ERR]: message }, and the RAN flag tells "never parsed" from "returned null".
// The try block's completion value is the script's, so `1+1` still gives 2. Top-level let/const become block-scoped
// and no longer persist between evals.
// shortcut: a rejected promise cannot be caught from text, it stays as before; upgrade only with a way to await in the page.
export const RAN = '__doanything_eval_ran__';
export const ERR = '__doanything_eval_error__';

export const wrapEval = (code: string): string => `void (globalThis[${JSON.stringify(RAN)}] = 1);\ntry {\n${code}\n} catch (e) { ({ [${JSON.stringify(ERR)}]: String(e?.stack || e) }) }`;

// Runs after every eval in the same world: reads and removes the flag, so the page keeps no global.
export const RAN_CHECK = `(() => { const r = globalThis.${RAN} === 1; delete globalThis.${RAN}; return r; })()`;

export function unwrapEval(r: unknown): unknown {
  if (r && typeof r === 'object' && ERR in r) throw new Error(String((r as Record<string, unknown>)[ERR]));
  return r;
}
