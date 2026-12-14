export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// Our own programming mistakes. Fail, plain Error (store/sync validation) and SyntaxError (bad user JSON) are user-facing, not bugs.
export const isBug = (e: unknown): boolean => e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError;
