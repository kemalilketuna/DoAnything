import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

const TOKEN = "test-token";
const call = (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
	SELF.fetch(`https://x.test${path}`, { ...init, headers: token ? { Authorization: `Bearer ${token}` } : {} });
const put = (id: string, body: object, token: string | null = TOKEN) =>
	call(`/scripts/${id}`, { method: "PUT", body: JSON.stringify(body) }, token);
const body = (code: string, baseRev: number, extra = {}) => ({ code, enabled: true, deleted: false, baseRev, ...extra });

it("rejects missing or wrong token", async () => {
	expect((await call("/scripts", {}, null)).status).toBe(401);
	expect((await call("/scripts", {}, "nope")).status).toBe(401);
	expect((await put("a", body("x", 0), "nope")).status).toBe(401);
});

it("creates, then compare-and-swaps", async () => {
	const r = await put("cas", body("v1", 0));
	expect(r.status).toBe(200);
	expect(((await r.json()) as any).script).toMatchObject({ id: "cas", code: "v1", enabled: 1, deleted: 0, rev: 1 });

	const again = await put("cas", body("dup", 0)); // create over existing row
	expect(again.status).toBe(409);
	expect(((await again.json()) as any).script.code).toBe("v1");

	expect((await put("cas", body("v2", 1))).status).toBe(200);
	const stale = await put("cas", body("v3", 1));
	expect(stale.status).toBe(409);
	expect(((await stale.json()) as any).script).toMatchObject({ code: "v2", rev: 2 });

	const list = (await (await call("/scripts")).json()) as any;
	expect(list.scripts.find((s: any) => s.id === "cas")).toMatchObject({ code: "v2", rev: 2 });
});

it("keeps tombstones in the list", async () => {
	await put("gone", body("c", 0));
	expect((await put("gone", body("", 1, { deleted: true }))).status).toBe(200);
	const list = (await (await call("/scripts")).json()) as any;
	expect(list.scripts.find((s: any) => s.id === "gone")).toMatchObject({ deleted: 1, rev: 2, code: "" });
});

it("keeps spaces apart; default is the old /scripts", async () => {
	const at = (space: string, id: string, b: object) => call(`/spaces/${space}/scripts/${id}`, { method: "PUT", body: JSON.stringify(b) });
	const ids = async (path: string) => ((await (await call(path)).json()) as any).scripts.map((s: any) => s.id);
	await put("shared-id", body("old", 0));
	expect((await at("work", "shared-id", body("work", 0))).status).toBe(200);
	expect((await at("work", "shared-id", body("work2", 1))).status).toBe(200);
	expect((await at("work", "shared-id", body("stale", 1))).status).toBe(409);
	expect((await at("home", "h", body("h", 0))).status).toBe(200);
	expect((await at("home", "h", body("", 1, { deleted: true }))).status).toBe(200);
	expect(await ids("/spaces/work/scripts")).toEqual(["shared-id"]);
	expect(await ids("/spaces/none/scripts")).toEqual([]);
	expect(await ids("/spaces/default/scripts")).toEqual(await ids("/scripts"));
	const old = ((await (await call("/scripts")).json()) as any).scripts;
	expect(old.find((s: any) => s.id === "shared-id")).toMatchObject({ code: "old", rev: 1 });
	expect(old.some((s: any) => s.id === "h")).toBe(false);
	const { spaces } = (await (await call("/spaces")).json()) as any;
	expect(spaces).toContainEqual({ name: "work", scripts: 1 });
	expect(spaces).toContainEqual({ name: "home", scripts: 0 });
	expect(spaces.find((s: any) => s.name === "default").scripts).toBe(old.filter((s: any) => !s.deleted).length);
	expect((await at("Bad_Space", "a", body("x", 0))).status).toBe(400);
	expect((await call("/spaces", {}, null)).status).toBe(401);
	expect((await call("/spaces/work/scripts", {}, "nope")).status).toBe(401);
});

it("validates input", async () => {
	expect((await put("Bad_Id", body("x", 0))).status).toBe(400);
	expect((await put("ok", { code: 1 })).status).toBe(400);
	expect((await put("ok", body("x".repeat(256 * 1024 + 1), 0))).status).toBe(400);
	expect((await call("/scripts/ok", { method: "PUT", body: "{" })).status).toBe(400);
	expect((await call("/nope")).status).toBe(404);
});

it("answers 401, not 500, when SYNC_TOKEN is unset", async () => {
	const { default: worker } = await import("../src/index");
	const { env } = await import("cloudflare:workers");
	const saved = (env as any).SYNC_TOKEN;
	(env as any).SYNC_TOKEN = undefined;
	try {
		expect((await worker.fetch(new Request("https://x.test/scripts", { headers: { Authorization: "Bearer undefined" } }))).status).toBe(401);
	} finally {
		(env as any).SYNC_TOKEN = saved;
	}
});
