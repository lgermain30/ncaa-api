import { Elysia } from "elysia";
import * as v from "valibot";
import { pollerStats } from "../poller";
import {
	claimWpJobs,
	enqueueWpJob,
	finishWpJob,
	getDetail,
	listMissingGbToGameIds,
	listWpJobs,
	upsertDetail,
} from "../store";
import { UpstreamError } from "../upstream";
import { backfillProgress, startBackfill, stopBackfill } from "./backfill";
import {
	eventStats,
	eventsSince,
	type GameEvent,
	lastEventId,
	matches,
	matchesGame,
	type StreamFilter,
	subscribe,
} from "./events";
import { getMatchup } from "./matchup";
import { getNews, ingestNews } from "./news";
import { withOdds } from "./odds";
import { fillMissingGbTo } from "./pbpbox";
import { getPreseasonGames } from "./preseason";
import { isPreviewId } from "./preview";
import { replayStatus, startReplay, stopReplay } from "./replay";
import { rosterBioStats } from "./rosterbio";
import { rosterBioWalk, walkRosterBios } from "./rosterbiowalk";
import { withSchoolSchedule, withSchoolScheduleBoard } from "./schoolschedule";
import {
	getBoard,
	getBoxscore,
	getGameById,
	getLive,
	getPlays,
	LACROSSE_DIVISIONS,
	LACROSSE_SPORTS,
	type Served,
	serviceStats,
	todayEt,
} from "./service";
import { getTeam, getTeams, lookupTeam } from "./teams";
import { getTeamStats } from "./teamstats";
import type { V1Boxscore, V1Plays } from "./types";
import { recordUsage, usageReport, usageStats } from "./usage";
import {
	applyCorrection,
	hasCorrectionIssue,
	latestVerification,
	reviewIssue,
	startVerification,
	swapSides,
	verificationHistory,
	verifyStats,
} from "./verify";
import {
	getLeaderBoards,
	ingestWebLeaders,
	webLeadersStatus,
} from "./webleaders";
import { ingestWebSeasons } from "./webseasons";

/*
 * /v1 — the normalized, versioned API shared by collegelacrossenews.com and
 * the mobile app. Every response is
 *
 *   { data, meta: { updatedAt, stale } }
 *
 * with an ETag (304 on If-None-Match), short public Cache-Control tuned to the
 * game state, and the same X-CLN-Stale headers as the legacy routes when NCAA
 * is unreachable and we serve the stored copy.
 */

const sportParam = v.picklist([...LACROSSE_SPORTS]);
const divisionParam = v.picklist([...LACROSSE_DIVISIONS]);
const dateParam = v.pipe(
	v.string(),
	v.regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
);
const idParam = v.pipe(
	v.string(),
	v.check(
		(id) => /^\d+$/.test(id) || isPreviewId(id),
		"id must be numeric or a preview id",
	),
);

/** Key-order-independent serialization: Postgres jsonb reorders object keys. */
function canonical(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v) ?? "null";
}

function etagFor(payload: unknown): string {
	return `W/"${Bun.hash(canonical(payload)).toString(16)}"`;
}

function maxAgeFor(payload: unknown): number {
	const games = Array.isArray(payload) ? payload : [payload];
	const live = games.some(
		(g) =>
			g &&
			typeof g === "object" &&
			"status" in g &&
			(g as { status?: { state?: string } }).status?.state === "live",
	);
	return live ? 10 : 60;
}

interface Ctx {
	request: Request;
	set: { status?: number | string; headers: Record<string, string | number> };
}

function respond<T>(
	{ request, set }: Ctx,
	served: Served<T>,
): string | Response {
	const payload = {
		data: served.data,
		meta: { updatedAt: served.updatedAt, stale: served.stale },
	};
	const body = JSON.stringify(payload);
	const etag = etagFor(payload);
	set.headers.ETag = etag;
	set.headers["Content-Type"] = "application/json";
	set.headers["Cache-Control"] =
		`public, max-age=${maxAgeFor(served.data)}, stale-while-revalidate=30`;
	set.headers.Vary = "Accept-Encoding";
	set.headers["X-CLN-Generated-At"] = new Date().toISOString();
	if (served.stale) {
		set.headers["X-CLN-Stale"] = "true";
		set.headers["X-CLN-Data-Age"] = String(
			Math.max(
				0,
				Math.round((Date.now() - Date.parse(served.updatedAt)) / 1000),
			),
		);
		set.headers.Warning = '110 - "Response is Stale"';
	}
	if (request.headers.get("if-none-match") === etag) {
		const headers = new Headers();
		for (const [k, val] of Object.entries(set.headers))
			headers.set(k, String(val));
		headers.delete("Content-Type");
		return new Response(null, { status: 304, headers });
	}
	return body;
}

const HEARTBEAT_MS = Number(process.env.STREAM_HEARTBEAT_MS) || 15_000;

function sseFrame(event: GameEvent): string {
	return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Server-Sent Events feed of game changes. Optional filters narrow it to one
 * board or game; Last-Event-ID (header or ?lastEventId=) replays anything the
 * client missed while reconnecting. Sends a `hello` frame with the current
 * live games first, then a comment heartbeat every HEARTBEAT_MS so proxies
 * keep the connection open.
 */
async function stream(
	request: Request,
	filter: StreamFilter,
): Promise<Response> {
	const encoder = new TextEncoder();
	const lastIdRaw =
		request.headers.get("last-event-id") ??
		new URL(request.url).searchParams.get("lastEventId");
	const lastId =
		lastIdRaw && /^\d+$/.test(lastIdRaw) ? Number(lastIdRaw) : null;
	const live = await getLive();

	let unsubscribe: (() => void) | null = null;
	let heartbeat: ReturnType<typeof setInterval> | null = null;
	const cleanup = () => {
		unsubscribe?.();
		unsubscribe = null;
		if (heartbeat) clearInterval(heartbeat);
		heartbeat = null;
	};

	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const send = (text: string) => {
				try {
					controller.enqueue(encoder.encode(text));
				} catch {
					cleanup();
				}
			};
			send("retry: 3000\n\n");
			send(
				`event: hello\ndata: ${JSON.stringify({
					filter,
					lastEventId: lastEventId(),
					live: live.data.filter((g) => matchesGame(g, filter)),
					heartbeatMs: HEARTBEAT_MS,
				})}\n\n`,
			);
			if (lastId !== null) {
				for (const e of eventsSince(lastId, filter)) send(sseFrame(e));
			}
			unsubscribe = subscribe((e) => {
				if (matches(e, filter)) send(sseFrame(e));
			});
			heartbeat = setInterval(
				() => send(`: ping ${Date.now()}\n\n`),
				HEARTBEAT_MS,
			);
		},
		cancel() {
			cleanup();
		},
	});
	request.signal.addEventListener("abort", cleanup);

	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-store, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		},
	});
}

/** Admin routes need ADMIN_KEY set on the server and sent as x-admin-key. */
function adminAuthorized(request: Request) {
	const key = process.env.ADMIN_KEY;
	return Boolean(key) && request.headers.get("x-admin-key") === key;
}

/** News pushes accept the WordPress-only NEWS_PUSH_KEY (x-news-key) or the admin key. */
function newsPushAuthorized(request: Request) {
	const key = process.env.NEWS_PUSH_KEY;
	return (
		adminAuthorized(request) ||
		(Boolean(key) && request.headers.get("x-news-key") === key)
	);
}

/** What cln-publisher knows how to run on the site. */
export const WP_JOB_KINDS = [
	"post",
	"update_post",
	"posts",
	"hero",
	"sync_recruits",
	"versions",
	"plugin",
	"check",
] as const;

/**
 * Ask the site to run its queue now instead of at its next 5-minute cron.
 * Best effort: the cron picks the job up anyway if this doesn't get through.
 */
function kickWpJobs() {
	const key = process.env.NEWS_PUSH_KEY;
	const site = process.env.CLN_SITE_URL ?? "https://collegelacrossenews.com";
	if (!key || process.env.NODE_ENV === "test") return;
	fetch(`${site}/wp-json/cln-publisher/v1/tick`, {
		method: "POST",
		headers: { "x-news-key": key },
		signal: AbortSignal.timeout(90_000),
	}).catch(() => {});
}

function forbidden(set: Ctx["set"]) {
	set.status = 403;
	set.headers["Cache-Control"] = "no-store";
	return { error: "forbidden" };
}

function notFound(set: Ctx["set"], what: string) {
	set.status = 404;
	set.headers["Content-Type"] = "application/json";
	set.headers["Cache-Control"] = "public, max-age=30";
	return JSON.stringify({ error: `${what} not found` });
}

export const v1 = new Elysia({ prefix: "/v1" })
	.onError(({ code, error, set }) => {
		if (code === "NOT_FOUND" || code === "VALIDATION") return;
		if (error instanceof UpstreamError) {
			set.status = 502;
			return {
				error: "Upstream data source unavailable",
				upstreamStatus: error.status ?? null,
			};
		}
	})
	.onBeforeHandle(({ request, path, status }) => {
		if (
			process.env.NCAA_HEADER_KEY &&
			request.headers.get("x-ncaa-key") !== process.env.NCAA_HEADER_KEY
		) {
			return status(401);
		}
		recordUsage(request, path);
	})
	.get("/", ({ set }) => {
		set.headers["Cache-Control"] = "public, max-age=3600";
		return {
			version: 1,
			sports: LACROSSE_SPORTS,
			divisions: LACROSSE_DIVISIONS,
			routes: [
				"GET /v1/games/:sport/:division            today's games (ET)",
				"GET /v1/games/:sport/:division/:date      games for YYYY-MM-DD",
				"GET /v1/live                              all live lacrosse games",
				"GET /v1/game/:id                          game header: teams, status, linescore, venue, broadcast, attendance",
				"GET /v1/game/:id/boxscore                 team + player lines (goals, assists, shots, GB, TO, CT, faceoffs, saves)",
				"GET /v1/game/:id/plays                    play-by-play, typed",
				"GET /v1/matchup/:id                       tale of the tape: records, per-game stats, roster averages, head-to-head since 2014",
				"GET /v1/stream                            SSE: game.new/state/score/clock/linescore/details events; ?sport=&division=&date=&game= filters",
				"GET /v1/news                              latest collegelacrossenews.com headlines",
				"GET /v1/leaderboards/:sport/:division     season leader boards (website stats, lax.com team boards); ?season=YYYY",
				"GET /v1/status                            poller / store health",
			],
		};
	})
	.get("/status", async ({ set }) => {
		set.headers["Cache-Control"] = "no-store";
		return {
			leaderboards: await webLeadersStatus(
				LACROSSE_SPORTS,
				LACROSSE_DIVISIONS,
				todayEt().slice(0, 4),
			),
			poller: pollerStats,
			service: serviceStats,
			stream: { ...eventStats, lastEventId: lastEventId() },
			backfill: backfillProgress,
			rosterBios: { ...rosterBioStats, walk: rosterBioWalk },
			replay: replayStatus(),
			usage: usageStats,
			verify: verifyStats,
			todayEt: todayEt(),
		};
	})
	// App usage summary for the CLN Teams admin (WordPress key or admin key).
	.get("/admin/usage", async ({ request, query, set }) => {
		if (!newsPushAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		const days = Math.min(365, Math.max(1, Number(query.days) || 30));
		return usageReport(days);
	})
	.post("/admin/roster-bios", ({ request, set }) => {
		if (!adminAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		if (rosterBioWalk.running) {
			set.status = 409;
			return { error: "walk already running", walk: rosterBioWalk };
		}
		void walkRosterBios();
		set.status = 202;
		return { walk: rosterBioWalk };
	})
	.post(
		"/admin/backfill",
		({ request, body, set }) => {
			if (!adminAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			if (backfillProgress.running) {
				set.status = 409;
				return {
					error: "backfill already running",
					backfill: backfillProgress,
				};
			}
			set.status = 202;
			return { backfill: startBackfill(body) };
		},
		{
			body: v.object({
				fromSeason: v.pipe(v.number(), v.integer(), v.minValue(2000)),
				toSeason: v.pipe(v.number(), v.integer(), v.minValue(2000)),
				from: v.optional(v.pipe(v.string(), v.regex(/^\d{2}-\d{2}$/))),
				to: v.optional(v.pipe(v.string(), v.regex(/^\d{2}-\d{2}$/))),
				sports: v.optional(v.array(sportParam)),
				divisions: v.optional(v.array(divisionParam)),
				details: v.optional(v.boolean()),
				skipStored: v.optional(v.boolean()),
			}),
		},
	)
	// Non-destructive PBP GB/TO backfill from already-stored Postgres boxscore+plays.
	// Only touches games where derived.groundBalls === "none" or derived.turnovers === "none".
	.post(
		"/admin/backfill-gb-to",
		async ({ request, body, set }) => {
			if (!adminAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			const ids = body.gameIds?.length
				? body.gameIds
				: await listMissingGbToGameIds({
						fromSeason: body.fromSeason ?? 2025,
						toSeason: body.toSeason ?? 2026,
						sports: body.sports ?? ["lacrosse-women"],
						limit: body.limit ?? 2000,
					});
			let updated = 0;
			let unchanged = 0;
			let gbFilled = 0;
			let toFilled = 0;
			const dryRun = body.dryRun ?? false;
			for (const id of ids) {
				const [b, p] = await Promise.all([
					getDetail<V1Boxscore>(id, "boxscore"),
					getDetail<V1Plays>(id, "plays"),
				]);
				if (!b?.data || !p?.data?.plays?.length) {
					unchanged++;
					continue;
				}
				const filled = fillMissingGbTo(b.data, p.data.plays);
				if (filled === b.data) {
					unchanged++;
					continue;
				}
				if (
					b.data.derived.groundBalls === "none" &&
					filled.derived.groundBalls === "pbp"
				) {
					gbFilled++;
				}
				if (
					b.data.derived.turnovers === "none" &&
					filled.derived.turnovers === "pbp"
				) {
					toFilled++;
				}
				if (!dryRun) {
					await upsertDetail(id, "boxscore", filled);
				}
				updated++;
			}
			return {
				dryRun,
				scanned: ids.length,
				updated,
				unchanged,
				gbFilled,
				toFilled,
			};
		},
		{
			body: v.object({
				fromSeason: v.optional(
					v.pipe(v.number(), v.integer(), v.minValue(2000)),
				),
				toSeason: v.optional(v.pipe(v.number(), v.integer(), v.minValue(2000))),
				sports: v.optional(v.array(sportParam)),
				gameIds: v.optional(v.array(v.string())),
				limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
				dryRun: v.optional(v.boolean()),
			}),
		},
	)
	.put(
		"/admin/news",
		async ({ request, body, set }) => {
			if (!newsPushAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			return await ingestNews(body);
		},
		{
			body: v.object({
				posts: v.optional(v.array(v.unknown())),
				remove: v.optional(v.array(v.unknown())),
			}),
		},
	)
	.put(
		"/admin/web-seasons",
		async ({ request, body, set }) => {
			if (!newsPushAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			return await ingestWebSeasons(body);
		},
		{ body: v.object({ seasons: v.optional(v.array(v.unknown())) }) },
	)
	// Website season leader boards (player_season rows) for the app.
	.put(
		"/admin/web-leaders",
		async ({ request, body, set }) => {
			if (!newsPushAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			return await ingestWebLeaders(body);
		},
		{ body: v.looseObject({ players: v.array(v.unknown()) }) },
	)
	.get("/admin/replay", ({ request, set }) => {
		if (!adminAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		return { replay: replayStatus() };
	})
	.post(
		"/admin/replay",
		async ({ request, body, set }) => {
			if (!adminAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			try {
				const replay = await startReplay(
					body,
					LACROSSE_SPORTS,
					LACROSSE_DIVISIONS,
				);
				set.status = 202;
				return { replay };
			} catch (err) {
				set.status = 404;
				return { error: err instanceof Error ? err.message : String(err) };
			}
		},
		{
			body: v.object({
				date: dateParam,
				sports: v.optional(v.array(sportParam)),
				divisions: v.optional(v.array(divisionParam)),
				games: v.optional(v.array(idParam)),
				speed: v.optional(v.pipe(v.number(), v.minValue(0.1), v.maxValue(600))),
				leadSec: v.optional(v.pipe(v.number(), v.minValue(0))),
				staggerSec: v.optional(v.pipe(v.number(), v.minValue(0))),
				limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
			}),
		},
	)
	.delete("/admin/replay", ({ request, set }) => {
		if (!adminAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		return { replay: stopReplay() };
	})
	.delete("/admin/backfill", ({ request, set }) => {
		if (!adminAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		return { backfill: stopBackfill() };
	})
	// Nightly NCAA accuracy check: latest report (WordPress key or admin key).
	// Work queue for collegelacrossenews.com: Devin queues posts / hero / plugin
	// updates (admin key); the site's cln-publisher plugin claims and runs them
	// (news key), so nothing has to get through the site's firewall.
	.post(
		"/admin/wp-jobs",
		async ({ request, body, set }) => {
			if (!adminAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			const job = await enqueueWpJob(body.kind, body.payload ?? {});
			kickWpJobs();
			set.status = 201;
			return { job };
		},
		{
			body: v.object({
				kind: v.picklist(WP_JOB_KINDS),
				payload: v.optional(v.record(v.string(), v.unknown())),
			}),
		},
	)
	.get("/admin/wp-jobs", async ({ request, set }) => {
		if (!adminAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		const params = new URL(request.url).searchParams;
		const id = Number(params.get("id")) || undefined;
		const limit = Math.min(200, Math.max(1, Number(params.get("limit")) || 20));
		return { jobs: await listWpJobs(limit, id) };
	})
	.post("/admin/wp-jobs/claim", async ({ request, set }) => {
		if (!newsPushAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		const params = new URL(request.url).searchParams;
		const limit = Math.min(10, Math.max(1, Number(params.get("limit")) || 3));
		return { jobs: await claimWpJobs(limit) };
	})
	.post(
		"/admin/wp-jobs/:id/done",
		async ({ request, params, body, set }) => {
			if (!newsPushAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			const job = await finishWpJob(
				Number(params.id),
				body.ok,
				body.result ?? null,
			);
			if (!job) return notFound(set, "job");
			return { job };
		},
		{ body: v.object({ ok: v.boolean(), result: v.optional(v.unknown()) }) },
	)
	.get("/admin/verify", async ({ request, set }) => {
		if (!newsPushAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		// Read the URL directly: the root app's resolve() destructures only page/season,
		// so Elysia's inferred `query` leaves other keys undefined once v1 is mounted.
		const params = new URL(request.url).searchParams;
		if (params.get("history")) return { history: await verificationHistory() };
		const run = await latestVerification();
		// ?summary=1: the run without its issue list, for cheap "is there a new run?" polls
		if (params.get("summary") && run) {
			const { issues: _issues, ...head } = run;
			return { status: verifyStats, run: head };
		}
		return { status: verifyStats, run };
	})
	.post(
		"/admin/verify",
		({ request, body, set }) => {
			if (!adminAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			if (verifyStats.running) return { started: false, status: verifyStats };
			startVerification({
				season: body?.season,
				recheckDays: body?.recheckDays,
				teams: body?.teams,
				teamDays: body?.teamDays,
			}).catch(() => {});
			return { started: true, status: verifyStats };
		},
		{
			body: v.optional(
				v.object({
					season: v.optional(v.pipe(v.string(), v.regex(/^\d{4}$/))),
					recheckDays: v.optional(v.number()),
					teams: v.optional(v.picklist(["recent", "all", "none"])),
					teamDays: v.optional(v.number()),
				}),
			),
		},
	)
	.post(
		"/admin/verify/review",
		async ({ request, body, set }) => {
			if (!newsPushAuthorized(request)) return forbidden(set);
			set.headers["Cache-Control"] = "no-store";
			return {
				review: await reviewIssue(body.key, body.status ?? null, body.note),
			};
		},
		{
			body: v.object({
				key: v.string(),
				status: v.optional(
					v.nullable(v.picklist(["accepted", "ignored", "fixed"])),
				),
				note: v.optional(v.string()),
			}),
		},
	)
	// Reviewed fix (admin key only): NCAA filed each team's box-score lines under the opponent.
	.post("/admin/verify/swap-sides/:id", async ({ request, params, set }) => {
		if (!adminAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		const result = await swapSides(params.id);
		if (!result)
			return notFound(set, "two-team box score reversed against the final");
		return { swapped: true, ...result };
	})
	// Accept NCAA's corrected box score for a game flagged as ncaa-correction (WordPress Data Checks or admin key).
	.post("/admin/verify/apply/:id", async ({ request, params, set }) => {
		if (!newsPushAuthorized(request)) return forbidden(set);
		set.headers["Cache-Control"] = "no-store";
		// The WordPress key may only apply corrections the nightly check flagged.
		if (!adminAuthorized(request) && !(await hasCorrectionIssue(params.id)))
			return notFound(set, "ncaa-correction issue");
		const updatedAt = await applyCorrection(params.id);
		if (!updatedAt) return notFound(set, "box score");
		return { applied: true, updatedAt };
	})
	.get(
		"/stream",
		({ request, query }) =>
			stream(request, {
				sport: query.sport,
				division: query.division,
				date: query.date,
				gameId: query.game,
			}),
		{
			query: v.object({
				sport: v.optional(sportParam),
				division: v.optional(divisionParam),
				date: v.optional(dateParam),
				game: v.optional(idParam),
			}),
		},
	)
	.get(
		"/games/:sport/:division",
		async (ctx) => {
			const today = todayEt();
			const served = await getBoard(
				ctx.params.sport,
				ctx.params.division,
				today,
			);
			if (!served.data.length) {
				const pre = await getPreseasonGames(
					ctx.params.sport,
					ctx.params.division,
					today,
				).catch(() => ({ games: [], updatedAt: served.updatedAt }));
				if (pre.games.length) {
					return respond(ctx, {
						data: pre.games.map(withOdds),
						updatedAt: pre.updatedAt,
						stale: false,
					});
				}
			}
			return respond(ctx, {
				...served,
				data: (await withSchoolScheduleBoard(served.data)).map(withOdds),
			});
		},
		{ params: v.object({ sport: sportParam, division: divisionParam }) },
	)
	.get(
		"/games/:sport/:division/:date",
		async (ctx) => {
			const served = await getBoard(
				ctx.params.sport,
				ctx.params.division,
				ctx.params.date,
			);
			if (!served.data.length && ctx.params.date >= todayEt()) {
				const pre = await getPreseasonGames(
					ctx.params.sport,
					ctx.params.division,
					ctx.params.date,
				).catch(() => ({ games: [], updatedAt: served.updatedAt }));
				if (pre.games.length) {
					return respond(ctx, {
						data: pre.games.map(withOdds),
						updatedAt: pre.updatedAt,
						stale: false,
					});
				}
			}
			return respond(ctx, {
				...served,
				data: (await withSchoolScheduleBoard(served.data)).map(withOdds),
			});
		},
		{
			params: v.object({
				sport: sportParam,
				division: divisionParam,
				date: dateParam,
			}),
		},
	)
	.get("/live", async (ctx) => respond(ctx, await getLive()))
	.get(
		"/game/:id",
		async (ctx) => {
			const served = await getGameById(ctx.params.id);
			return served
				? respond(ctx, {
						...served,
						data: withOdds(await withSchoolSchedule(served.data)),
					})
				: notFound(ctx.set, "game");
		},
		{ params: v.object({ id: idParam }) },
	)
	.get(
		"/matchup/:id",
		async (ctx) => {
			const served = await getMatchup(ctx.params.id);
			return served ? respond(ctx, served) : notFound(ctx.set, "game");
		},
		{ params: v.object({ id: idParam }) },
	)
	.get(
		"/game/:id/boxscore",
		async (ctx) => {
			if (isPreviewId(ctx.params.id)) return notFound(ctx.set, "boxscore");
			const served = await getBoxscore(ctx.params.id);
			return served ? respond(ctx, served) : notFound(ctx.set, "boxscore");
		},
		{ params: v.object({ id: idParam }) },
	)
	.get(
		"/game/:id/plays",
		async (ctx) => {
			if (isPreviewId(ctx.params.id)) return notFound(ctx.set, "play-by-play");
			const served = await getPlays(ctx.params.id);
			return served ? respond(ctx, served) : notFound(ctx.set, "play-by-play");
		},
		{ params: v.object({ id: idParam }) },
	)
	.get("/news", async (ctx) => respond(ctx, await getNews()))
	.get(
		"/teams/:sport/:division",
		async (ctx) => {
			// lax.com still lists closed/dropped programs with no conference and no games.
			const served = await getTeams(ctx.params.sport, ctx.params.division);
			return respond(ctx, {
				...served,
				data: served.data.filter((t) => t.conference || t.wins || t.losses),
			});
		},
		{ params: v.object({ sport: sportParam, division: divisionParam }) },
	)
	.get(
		"/team-stats/:sport/:division",
		async (ctx) =>
			respond(
				ctx,
				await getTeamStats(
					ctx.params.sport,
					ctx.params.division,
					ctx.query.season ?? todayEt().slice(0, 4),
				),
			),
		{
			params: v.object({ sport: sportParam, division: divisionParam }),
			query: v.object({
				season: v.optional(
					v.pipe(v.string(), v.regex(/^\d{4}$/, "season must be YYYY")),
				),
			}),
		},
	)
	.get(
		"/leaderboards/:sport/:division",
		async (ctx) => {
			const { served, source } = await getLeaderBoards(
				ctx.params.sport,
				ctx.params.division,
				ctx.query.season ?? todayEt().slice(0, 4),
			);
			ctx.set.headers["X-CLN-Leaders-Source"] = source;
			return respond(ctx, served);
		},
		{
			params: v.object({ sport: sportParam, division: divisionParam }),
			query: v.object({
				season: v.optional(
					v.pipe(v.string(), v.regex(/^\d{4}$/, "season must be YYYY")),
				),
			}),
		},
	)
	.get(
		"/teams/:sport/:division/:id",
		async (ctx) => {
			const { sport, division } = ctx.params;
			const id = await lookupTeam(sport, division, ctx.params.id);
			if (!id) return notFound(ctx.set, "team");
			const served = await getTeam(sport, division, id, ctx.query.season);
			return served.data
				? respond(ctx, served)
				: notFound(ctx.set, "team season");
		},
		{
			params: v.object({
				sport: sportParam,
				division: divisionParam,
				id: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
			}),
			query: v.object({
				season: v.optional(
					v.pipe(v.string(), v.regex(/^\d{4}$/, "season must be YYYY")),
				),
			}),
		},
	);
