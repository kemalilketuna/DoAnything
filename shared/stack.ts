import { redactUrl } from './redact.ts';
// CDP Runtime.StackTrace / Network.Initiator shapes (line/column are 0-based on the wire).
export type CallFrame = { functionName: string; url: string; lineNumber: number; columnNumber: number };
export type StackTrace = { description?: string; callFrames: CallFrame[]; parent?: StackTrace };
export type Initiator = { type: string; stack?: StackTrace; url?: string; lineNumber?: number; columnNumber?: number };

const frameText = (f: CallFrame, raw?: boolean) => `${f.functionName || '(anonymous)'} ${redactUrl(f.url, raw) || '(inline)'}:${f.lineNumber + 1}:${f.columnNumber + 1}`;

// Top `max` frames across the stack and its async parents; a parent starts with `-- description --`.
export function formatStack(stack: StackTrace | undefined, max = 10, raw = false): string[] {
  const out: string[] = [];
  let first = true;
  for (let s = stack; s && out.length < max; s = s.parent) {
    if (!first) out.push(`-- ${s.description || 'async'} --`);
    first = false;
    for (const f of s.callFrames) {
      if (out.filter((l) => !l.startsWith('-- ')).length >= max) break;
      out.push(frameText(f, raw));
    }
  }
  return out;
}

// "fn url:line:column" for the one-line net summary: in a minified bundle the line alone names nothing.
export function topFrame(i: Initiator | undefined, raw = false): string | undefined {
  const f = i?.stack?.callFrames[0] ?? i?.stack?.parent?.callFrames[0];
  if (f) return frameText(f, raw);
  if (i?.url) return `${redactUrl(i.url, raw)}${i.lineNumber !== undefined ? `:${i.lineNumber + 1}` : ''}`;
  return undefined;
}
