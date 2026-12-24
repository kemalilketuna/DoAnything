// Compiles host/bin.ts with Bun into dist/bin/<target>/da[.exe]: `node host/compile.ts <target>...`, e.g. darwin-arm64.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function compile(outfile: string, target?: string): void {
  const dir = path.dirname(path.resolve(outfile));
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync('bun', [
    'build', '--compile',
    // Without these the binary runs a bunfig.toml preload and reads .env from whatever folder `da` is called in.
    '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig',
    '--define', 'DA_COMPILED=true', // layout.ts
    // No --minify: gecko/device.ts sends a function's source to the browser.
    ...(target ? [`--target=bun-${target}`] : []),
    path.join(import.meta.dirname, 'bin.ts'), '--outfile', path.resolve(outfile),
  ], { cwd: dir, encoding: 'utf8' }); // cwd: Bun leaves its temp files there
  if (r.status !== 0) throw new Error(`bun build failed: ${r.error?.message ?? r.stderr}`);
}

if (process.argv[1] === import.meta.filename) {
  for (const t of process.argv.slice(2)) {
    const out = path.join(import.meta.dirname, '..', 'dist', 'bin', t, t.startsWith('windows') ? 'da.exe' : 'da');
    compile(out, t);
    console.log(out);
  }
}
