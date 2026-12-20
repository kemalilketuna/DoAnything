// What the extension's own pages (manager, popup) ask the background; background.ts answers each op.
export type Action =
  | { op: 'write'; scriptId: string; code: string; startOff?: boolean }
  | { op: 'setEnabled'; scriptId: string; enabled: boolean }
  | { op: 'remove'; scriptId: string }
  | { op: 'useVersion'; scriptId: string; version: number }
  | { op: 'writeFile'; scriptId: string; name: string; code: string }
  | { op: 'reconnect' }
  | { op: 'menus'; tabId: number; scriptId: string }
  | { op: 'runMenu'; tabId: number; scriptId: string; cmd: number };
