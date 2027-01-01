import { env } from "cloudflare:workers";
import { DEFAULT_SPACE } from "../../shared/sync.ts";
import { isValidId } from "../../shared/userscript.ts";

const MAX_CODE = 256 * 1024;
const COLS = "id, code, enabled, deleted, rev, updated_at";
const json = (body: unknown, status = 200) => Response.json(body, { status });

let ready: Promise<unknown> | undefined;
const init = () =>
	(ready ??= env.DB.batch([
		env.DB.prepare("CREATE TABLE IF NOT EXISTS scripts (id TEXT PRIMARY KEY, code TEXT NOT NULL, enabled INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
		env.DB.prepare("CREATE TABLE IF NOT EXISTS space_scripts (space TEXT NOT NULL, id TEXT NOT NULL, code TEXT NOT NULL, enabled INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (space, id))"),
	]));
// A space is a store of its own. `default` is the table from before spaces, left as it is; the others share the second one.
const tableOf = (space: string) => (space === DEFAULT_SPACE ? { table: "scripts", keys: ["id"], at: [] } : { table: "space_scripts", keys: ["space", "id"], at: [space] });

async function authorized(req: Request): Promise<boolean> {
	if (!env.SYNC_TOKEN) return false; // same 401 as a wrong token: callers cannot probe whether it is configured
	const enc = new TextEncoder();
	const sha = (s: string) => crypto.subtle.digest("SHA-256", enc.encode(s));
	const [a, b] = await Promise.all([sha(req.headers.get("Authorization") ?? ""), sha(`Bearer ${env.SYNC_TOKEN}`)]);
	// timingSafeEqual compares fixed-length digests, so token length does not leak
	return crypto.subtle.timingSafeEqual(a, b);
}

async function put(space: string, id: string, req: Request): Promise<Response> {
	if (!isValidId(id)) return json({ error: "invalid id" }, 400);
	const text = await req.text();
	if (text.length > MAX_CODE + 1024) return json({ error: "body too large" }, 413);
	let b: any;
	try {
		b = JSON.parse(text);
	} catch {
		return json({ error: "invalid JSON" }, 400);
	}
	if (
		typeof b?.code !== "string" || b.code.length > MAX_CODE ||
		typeof b.enabled !== "boolean" || typeof b.deleted !== "boolean" ||
		!Number.isInteger(b.baseRev) || b.baseRev < 0
	) return json({ error: "expected { code: string (<=256 KiB), enabled: boolean, deleted: boolean, baseRev: integer >= 0 }" }, 400);
	const now = Date.now();
	const { table, keys, at } = tableOf(space);
	const where = keys.map((k) => `${k} = ?`).join(" AND ");
	const key = [...at, id];
	const vals = [b.code, +b.enabled, +b.deleted, b.baseRev + 1, now];
	const res = b.baseRev === 0
		? await env.DB.prepare(`INSERT OR IGNORE INTO ${table} (code, enabled, deleted, rev, updated_at, ${keys.join(", ")}) VALUES (?, ?, ?, ?, ?, ${keys.map(() => "?").join(", ")})`).bind(...vals, ...key).run()
		: await env.DB.prepare(`UPDATE ${table} SET code = ?, enabled = ?, deleted = ?, rev = ?, updated_at = ? WHERE ${where} AND rev = ?`).bind(...vals, ...key, b.baseRev).run();
	const script = await env.DB.prepare(`SELECT ${COLS} FROM ${table} WHERE ${where}`).bind(...key).first();
	return res.meta.changes === 1 ? json({ script }) : json({ script }, 409);
}

export default {
	async fetch(req: Request): Promise<Response> {
		if (!(await authorized(req))) return json({ error: "unauthorized" }, 401);
		await init();
		const { pathname } = new URL(req.url);
		if (pathname === "/spaces" && req.method === "GET") {
			const { results }: { results: unknown[] } = await env.DB.prepare(
				`SELECT ? AS name, SUM(NOT deleted) AS scripts FROM scripts HAVING COUNT(*) > 0 UNION ALL SELECT space, SUM(NOT deleted) FROM space_scripts GROUP BY space ORDER BY name`,
			).bind(DEFAULT_SPACE).all();
			return json({ spaces: results });
		}
		// /scripts is the space `default`, as clients from before spaces call it.
		const m = /^(?:\/spaces\/([^/]+))?\/scripts(?:\/([^/]+))?$/.exec(pathname);
		const [, space = DEFAULT_SPACE, id] = m ?? [];
		if (m && !isValidId(space)) return json({ error: "invalid space" }, 400);
		if (m && id === undefined && req.method === "GET") {
			const { table, keys, at } = tableOf(space);
			const { results }: { results: unknown[] } = await env.DB.prepare(`SELECT ${COLS} FROM ${table}${at.length ? ` WHERE ${keys[0]} = ?` : ""} ORDER BY id`).bind(...at).all();
			return json({ scripts: results });
		}
		if (m && id !== undefined && req.method === "PUT") return put(space, decodeURIComponent(id), req);
		return json({ error: "not found" }, 404);
	},
} satisfies ExportedHandler;
