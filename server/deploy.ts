// One-command deploy of your own sync server: `pnpm run sync:deploy [--rotate]`.
// Deploys the Worker (cf provisions D1), sets SYNC_TOKEN, writes ~/.doanything/sync.json.
// Rerun = redeploy code only and keep the token already in sync.json, unless --rotate.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { homeDir, writePrivate } from "../shared/home.ts";

const serverDir = import.meta.dirname;
const rootDir = path.dirname(serverDir);
const isWin = process.platform === "win32";
const cfBin = path.join(serverDir, "node_modules", ".bin", isWin ? "cf.cmd" : "cf");
// Windows runs the .cmd through cmd.exe (shell), which joins argv unquoted: a path with a space would split.
const q = (s: string) => (isWin ? `"${s}"` : s);

if (!fs.existsSync(cfBin)) {
	// ./install.sh skips the server package (workerd etc.), so install it on demand.
	const r = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: rootDir, stdio: "inherit", shell: isWin });
	if (r.status !== 0) throw new Error("pnpm install failed");
}

let existing: { url?: string; token?: string } = {};
try {
	existing = JSON.parse(fs.readFileSync(path.join(homeDir(), "sync.json"), "utf8"));
} catch {}
const reuse = !process.argv.includes("--rotate") && !!existing.token;
const token = reuse ? existing.token! : crypto.randomBytes(32).toString("base64url");

// cf has no stdin option for secrets (--text is argv), so pass SYNC_TOKEN via --secrets-file in a 0700 dir.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "da-deploy-"));
try {
	const args = ["deploy"];
	if (!reuse) {
		const file = path.join(tmp, "secrets.json");
		fs.writeFileSync(file, JSON.stringify({ SYNC_TOKEN: token }), { mode: 0o600 });
		args.push("--secrets-file", file);
	}
	const r = spawnSync(q(cfBin), args.map(q), { cwd: serverDir, encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], shell: isWin });
	process.stdout.write(r.stdout + r.stderr);
	if (r.status !== 0) throw new Error(`cf deploy failed (exit ${r.status})`);
	const url = (r.stdout + r.stderr).match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0] ?? existing.url;
	if (!url) throw new Error("deployed, but could not find the workers.dev URL in the cf output; run `da sync setup <url>` yourself");
	if (!reuse || url !== existing.url) writePrivate(path.join(homeDir(), "sync.json"), JSON.stringify({ url, token }, null, 2));
	console.log(`\nSync server: ${url}\n${reuse ? "Kept the existing token in" : "New token written to"} ${path.join(homeDir(), "sync.json")} (0600).`);
	console.log("Give it to a browser: `da sync setup <url>` with the token from that file on stdin (once per browser; a browser importing its old scripts from the host for the first time also takes this file).");
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
