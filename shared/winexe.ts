import path from 'node:path';

// Windows looks for a bare "reg.exe" in the current directory before PATH, so a file planted in the folder the user
// runs da or the installer from would run instead: system tools go by absolute path.
const sys32 = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
export const REG_EXE = path.win32.join(sys32, 'reg.exe');
export const POWERSHELL_EXE = path.win32.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
