import { parse, type Node, type Options } from 'acorn';

export type FunctionStart = { line: number; column: number; name: string };

type N = Node & Record<string, any>;
const opts: Options = { ecmaVersion: 'latest', locations: true, allowHashBang: true };

// name of a property key / assignment target; '' when computed or not a plain name
function keyName(k: N | undefined, computed?: boolean): string {
  if (!k) return '';
  if (k.type === 'Identifier') return computed ? '' : k.name;
  if (k.type === 'PrivateIdentifier') return '#' + k.name;
  if (k.type === 'Literal' && !computed) return String(k.value);
  if (k.type === 'MemberExpression') return keyName(k.property, k.computed);
  return '';
}

function bindingName(fn: N, parent: N | undefined): string {
  if (fn.id) return fn.id.name;
  if (!parent) return '';
  switch (parent.type) {
    case 'VariableDeclarator': return parent.init === fn ? keyName(parent.id) : '';
    case 'AssignmentExpression': return parent.right === fn ? keyName(parent.left) : '';
    case 'AssignmentPattern': return parent.right === fn ? keyName(parent.left) : '';
    case 'Property':
    case 'MethodDefinition':
    case 'PropertyDefinition': return parent.value === fn ? keyName(parent.key, parent.computed) : '';
    default: return '';
  }
}

// Body start of every function: 0-based line and UTF-16 column just inside `{` (or at a concise arrow's expression).
export function functionStarts(source: string, max: number): { starts: FunctionStart[]; truncated: boolean; error?: string } {
  let ast: N;
  try {
    ast = parse(source, { ...opts, sourceType: 'script' }) as N;
  } catch {
    try {
      ast = parse(source, { ...opts, sourceType: 'module' }) as N;
    } catch (e) {
      return { starts: [], truncated: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  const starts: FunctionStart[] = [];
  // iterative: minified code nests deep enough to overflow the call stack
  const stack: [N, N | undefined][] = [[ast, undefined]];
  while (stack.length) {
    const [n, parent] = stack.pop()!;
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') {
      if (starts.length >= max) return { starts, truncated: true };
      const b = n.body.loc.start;
      starts.push({ line: b.line - 1, column: n.body.type === 'BlockStatement' ? b.column + 1 : b.column, name: bindingName(n, parent) });
    }
    const kids: [N, N][] = [];
    for (const k in n) {
      if (k === 'loc') continue;
      const v = n[k];
      if (Array.isArray(v)) for (const c of v) { if (c && typeof c.type === 'string') kids.push([c, n]); }
      else if (v && typeof v.type === 'string') kids.push([v, n]);
    }
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return { starts, truncated: false };
}
