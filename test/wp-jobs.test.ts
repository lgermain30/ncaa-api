import { beforeEach, describe, expect, it } from "bun:test";
import { resetMemWpJobs } from "../src/store";
import { v1 } from "../src/v1/routes";

const call = (
	path: string,
	method: string,
	headers: Record<string, string>,
	body?: unknown,
) =>
	v1.handle(
		new Request(`http://localhost/v1${path}`, {
			method,
			headers: { "content-type": "application/json", ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
const admin = { "x-admin-key": "admin" };
const site = { "x-news-key": "news" };

describe("/v1/admin/wp-jobs", () => {
	beforeEach(() => {
		delete Bun.env.NCAA_HEADER_KEY;
		Bun.env.ADMIN_KEY = "admin";
		Bun.env.NEWS_PUSH_KEY = "news";
		resetMemWpJobs();
	});

	it("only the admin key can queue jobs", async () => {
		expect(
			(await call("/admin/wp-jobs", "POST", site, { kind: "hero" })).status,
		).toBe(403);
		expect(
			(await call("/admin/wp-jobs", "POST", admin, { kind: "nope" })).status,
		).not.toBe(201);
		const res = await call("/admin/wp-jobs", "POST", admin, {
			kind: "hero",
			payload: { post_id: 5 },
		});
		expect(res.status).toBe(201);
		const { job } = await res.json();
		expect(job).toMatchObject({ id: 1, kind: "hero", status: "pending" });
		expect(job.payload).toBeUndefined();
	});

	it("the site claims jobs once, with payloads, and reports results", async () => {
		await call("/admin/wp-jobs", "POST", admin, {
			kind: "post",
			payload: { title: "A" },
		});
		await call("/admin/wp-jobs", "POST", admin, {
			kind: "hero",
			payload: { post_id: 9 },
		});
		expect((await call("/admin/wp-jobs/claim", "POST", {})).status).toBe(403);

		const claimed = (
			await (await call("/admin/wp-jobs/claim?limit=5", "POST", site)).json()
		).jobs;
		expect(claimed.map((j: { kind: string }) => j.kind)).toEqual([
			"post",
			"hero",
		]);
		expect(claimed[0].payload).toEqual({ title: "A" });
		expect(
			(await (await call("/admin/wp-jobs/claim", "POST", site)).json()).jobs,
		).toEqual([]);

		const done = await call(
			`/admin/wp-jobs/${claimed[0].id}/done`,
			"POST",
			site,
			{ ok: true, result: { id: 77 } },
		);
		expect((await done.json()).job).toMatchObject({
			status: "done",
			result: { id: 77 },
		});
		await call(`/admin/wp-jobs/${claimed[1].id}/done`, "POST", site, {
			ok: false,
			result: { error: "x" },
		});
		expect(
			(await call("/admin/wp-jobs/99/done", "POST", site, { ok: true })).status,
		).toBe(404);

		const one = (
			await (
				await call(`/admin/wp-jobs?id=${claimed[0].id}`, "GET", admin)
			).json()
		).jobs;
		expect(one).toHaveLength(1);
		expect(one[0].result).toEqual({ id: 77 });
		const all = (await (await call("/admin/wp-jobs", "GET", admin)).json())
			.jobs;
		expect(all.map((j: { status: string }) => j.status)).toEqual([
			"failed",
			"done",
		]);
		expect((await call("/admin/wp-jobs", "GET", site)).status).toBe(403);
	});
});
