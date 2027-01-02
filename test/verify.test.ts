import { beforeEach, describe, expect, it } from "bun:test";
import { resetStore } from "../src/store";
import type { V1TeamDetail } from "../src/v1/teams";
import type { V1Boxscore, V1Game, V1PlayerLine } from "../src/v1/types";
import {
	boxCorrections,
	gameIssues,
	hasCorrectionIssue,
	latestVerification,
	reviewIssue,
	runVerification,
	seasonLineIssues,
	teamCreditedGoals,
} from "../src/v1/verify";

const NOW = Date.parse("2026-04-12T12:00:00Z");
const START = Math.floor(Date.parse("2026-04-11T17:00:00Z") / 1000);

function team(id: string, score: number | null) {
	return {
		id,
		name: id,
		shortName: id,
		seoName: id,
		char6: id,
		color: null,
		score,
		rank: 0,
		seed: null,
		record: "0-0",
		conference: null,
		isWinner: false,
	};
}

function game(home = 10, away = 8, over: Partial<V1Game> = {}): V1Game {
	return {
		id: "1",
		sport: "lacrosse-men",
		division: "d1",
		date: "2026-04-11",
		startEpoch: START,
		startTime: "1:00 PM ET",
		status: {
			state: "final",
			period: "FINAL",
			clock: "",
			display: "FINAL",
			finalMessage: "FINAL",
		},
		home: team("duke", home),
		away: team("unc", away),
		linescore: [
			{ period: "1", home: 5, away: 4 },
			{ period: "2", home: home - 5, away: away - 4 },
		],
		linescoreSource: "ncaa",
		updatedAt: "2026-04-11T20:00:00Z",
		...over,
	} as unknown as V1Game;
}

function player(
	teamId: string,
	name: string,
	goals: number,
	over: Partial<V1PlayerLine> = {},
): V1PlayerLine {
	const [firstName, lastName] = name.split(" ");
	return {
		teamId,
		name,
		firstName,
		lastName,
		number: null,
		position: "A",
		starter: true,
		played: true,
		goals,
		assists: 0,
		points: goals,
		shots: goals,
		shotsOnGoal: goals,
		groundBalls: 0,
		turnovers: 0,
		causedTurnovers: 0,
		drawControls: 0,
		faceoffsWon: null,
		faceoffsTaken: null,
		saves: null,
		goalsAllowed: null,
		isGoalie: false,
		penalties: null,
		...over,
	};
}

function box(
	players: V1PlayerLine[],
	goals = { duke: 10, unc: 8 },
): V1Boxscore {
	return {
		gameId: "1",
		status: { state: "final", period: "FINAL", clock: "" },
		teams: [],
		teamStats: Object.entries(goals).map(([teamId, g]) => ({
			teamId,
			goals: g,
		})) as V1Boxscore["teamStats"],
		players,
		derived: {
			faceoffs: "pbp",
			saves: "pbp",
			clears: "none",
			groundBalls: "box",
			turnovers: "box",
		},
		updatedAt: "2026-04-11T20:00:00Z",
	};
}

const fullBox = () =>
	box([
		player("duke", "Max Smith", 6),
		player("duke", "Joe Brown", 4),
		player("unc", "Sam Lee", 8),
	]);

describe("gameIssues", () => {
	it("passes a final whose box score, player goals and quarters add up", () => {
		expect(gameIssues(game(), fullBox(), "2026", NOW)).toEqual([]);
	});

	it("flags box-score team goals and player goals that miss the final", () => {
		const b = box(
			[player("duke", "Max Smith", 6), player("unc", "Sam Lee", 8)],
			{ duke: 14, unc: 8 },
		);
		const kinds = gameIssues(game(), b, "2026", NOW).map(
			(i) => `${i.kind}:${i.team}:${i.expected}/${i.found}`,
		);
		expect(kinds).toEqual([
			"box-score-mismatch:duke:10/14",
			"player-goals-mismatch:duke:10/6",
		]);
	});

	it("counts goals the play-by-play credits to TEAM toward player goals", () => {
		const b = box(
			[
				player("duke", "Max Smith", 6),
				player("duke", "Joe Brown", 3),
				player("unc", "Sam Lee", 8),
			],
			{ duke: 10, unc: 8 },
		);
		const plays = [
			{ type: "goal", teamId: "duke", scorer: "TEAM" },
			{ type: "goal", teamId: "duke", scorer: "Max Smith" },
			{ type: "goal", teamId: "unc", scorer: "WESLEYAN TEAM" },
			{ type: "shot", teamId: "unc", scorer: "TEAM" },
		] as unknown as Parameters<typeof teamCreditedGoals>[0];
		const credited = teamCreditedGoals(plays);
		expect([...credited]).toEqual([
			["duke", 1],
			["unc", 1],
		]);
		expect(gameIssues(game(), b, "2026", NOW).map((i) => i.kind)).toEqual([
			"player-goals-mismatch",
		]);
		expect(gameIssues(game(), b, "2026", NOW, credited)).toEqual([]);
	});

	it("flags a missing box score only after the grace period", () => {
		expect(gameIssues(game(), null, "2026", NOW)[0]?.kind).toBe(
			"missing-boxscore",
		);
		const blank = box([], { duke: 0, unc: 0 });
		expect(gameIssues(game(), blank, "2026", NOW)[0]?.detail).toContain(
			"box score is blank",
		);
		const soon = (START + 3 * 3600) * 1000;
		expect(gameIssues(game(), null, "2026", soon)).toEqual([]);
	});

	it("reports all-zero quarters once as missing, wrong quarters per team", () => {
		const zero = game(10, 8, {
			linescore: [{ period: "1", home: 0, away: 0 }],
		} as Partial<V1Game>);
		expect(gameIssues(zero, fullBox(), "2026", NOW).map((i) => i.kind)).toEqual(
			["linescore-missing"],
		);
		const off = game(10, 8, {
			linescore: [
				{ period: "1", home: 5, away: 4 },
				{ period: "2", home: 4, away: 4 },
			],
		} as Partial<V1Game>);
		const issues = gameIssues(off, fullBox(), "2026", NOW);
		expect(issues.map((i) => `${i.kind}:${i.team}`)).toEqual([
			"linescore-mismatch:duke",
		]);
	});
});

describe("boxCorrections", () => {
	it("lists changed stats and newly credited players, nothing when equal", () => {
		const stored = fullBox();
		expect(boxCorrections(game(), stored, fullBox(), "2026")).toEqual([]);
		const fresh = box([
			player("duke", "Max Smith", 5, { assists: 1 }),
			player("duke", "Joe Brown", 4),
			player("duke", "Tim New", 1),
			player("unc", "Sam Lee", 8),
		]);
		const out = boxCorrections(game(), stored, fresh, "2026").map(
			(i) => `${i.player}:${i.field}:${i.expected}/${i.found}`,
		);
		expect(out).toContain("Max Smith:goals:5/6");
		expect(out).toContain("Max Smith:assists:1/0");
		expect(out).toContain("Tim New:line:1/0");
	});

	it("ignores an empty NCAA re-pull", () => {
		expect(boxCorrections(game(), fullBox(), box([]), "2026")).toEqual([]);
	});
});

function teamDetail(
	stats: Record<string, number>,
	finals = 2,
	statsSource: "lax" | "school" = "school",
): V1TeamDetail {
	const line = (name: string, goals: number) => ({
		id: name,
		number: null,
		name,
		position: "A",
		year: null,
		hometown: null,
		height: null,
		weight: null,
		highSchool: null,
		previousSchool: null,
		gamesPlayed: null,
		gamesStarted: null,
		stats: {
			goals,
			assists: 0,
			shots: goals,
			groundBalls: 0,
			turnovers: 0,
			causedTurnovers: 0,
			faceoffsWon: 0,
			faceoffsTaken: 0,
			saves: 0,
			shotsFaced: 0,
		},
	});
	return {
		id: "duke",
		name: "Duke",
		seoName: "duke",
		sport: "lacrosse-men",
		division: "d1",
		season: "2026",
		schedule: Array.from({ length: finals }, () => ({ final: true })),
		roster: Object.entries(stats).map(([n, g]) => line(n, g)),
		statsSource,
	} as unknown as V1TeamDetail;
}

describe("seasonLineIssues", () => {
	const finals = [
		{ game: game(), box: fullBox() },
		{ game: { ...game(), id: "2" }, box: fullBox() },
	];

	it("matches season lines to the NCAA box-score sums", () => {
		const check = seasonLineIssues(
			teamDetail({ "Max Smith": 12, "Joe Brown": 8 }),
			finals,
		);
		expect(check.skipped).toBeNull();
		expect(check.compared).toBe(2);
		expect(check.issues).toEqual([]);
	});

	it("flags a season line that differs, naming the source", () => {
		const check = seasonLineIssues(
			teamDetail({ "Max Smith": 13, "Joe Brown": 8 }, 2, "lax"),
			finals,
		);
		const goals = check.issues.find((i) => i.field === "goals");
		expect(goals).toMatchObject({
			player: "Max Smith",
			expected: 12,
			found: 13,
			source: "lax",
		});
	});

	it("adds up a player whose jersey number or apostrophe varies by game", () => {
		const check = seasonLineIssues(
			teamDetail({ "Max Smith": 12, "Joe O'Brien": 8 }),
			[
				{
					game: game(),
					box: box([
						player("duke", "Max Smith", 6, { number: 43 }),
						player("duke", "Joe O'#393aBrien", 4),
					]),
				},
				{
					game: { ...game(), id: "2" },
					box: box([
						player("duke", "Max Smith", 6, { number: 32 }),
						player("duke", "Joe O'Brien", 4),
					]),
				},
			],
		);
		expect(check.compared).toBe(2);
		expect(check.issues).toEqual([]);
	});

	it("skips a player whose source counts games NCAA has no box score for", () => {
		const team = teamDetail({ "Max Smith": 15 });
		team.roster[0].gamesPlayed = 3;
		const check = seasonLineIssues(team, [
			{ game: game(), box: box([player("duke", "Max Smith", 6)]) },
			{
				game: { ...game(), id: "2" },
				box: box([player("duke", "Max Smith", 6)]),
			},
		]);
		expect(check).toMatchObject({ compared: 0, gamesGap: 1, issues: [] });
		team.roster[0].stats.goals = 10;
		team.roster[0].stats.shots = 10;
		const over = seasonLineIssues(team, [
			{ game: game(), box: box([player("duke", "Max Smith", 6)]) },
			{
				game: { ...game(), id: "2" },
				box: box([player("duke", "Max Smith", 6)]),
			},
		]);
		expect(over.issues.map((i) => i.field)).toEqual(["goals", "shots"]);
		team.roster[0].gamesPlayed = 2;
		expect(
			seasonLineIssues(team, [
				{ game: game(), box: box([player("duke", "Max Smith", 6)]) },
				{
					game: { ...game(), id: "2" },
					box: box([player("duke", "Max Smith", 6)]),
				},
			]),
		).toMatchObject({ compared: 1, gamesGap: 0 });
	});

	it("keeps teammates who share a first initial and surname apart", () => {
		const check = seasonLineIssues(
			teamDetail({ "Joe Smith": 6, "Jack Smith": 4 }),
			[
				{
					game: game(),
					box: box([player("duke", "Joe Smith", 6, { number: 3 })]),
				},
				{
					game: { ...game(), id: "2" },
					box: box([player("duke", "Jack Smith", 4, { number: 7 })]),
				},
			],
		);
		expect(check.issues).toEqual([]);
	});

	it("skips a team whose finals aren't all covered by box scores", () => {
		const check = seasonLineIssues(teamDetail({ "Max Smith": 99 }, 3), finals);
		expect(check.skipped).toContain("2 NCAA box scores for 3 finals");
		expect(check.issues).toEqual([]);
	});

	it("doesn't count a box score that only has the opponent's players", () => {
		const opponentOnly = {
			game: { ...game(), id: "3" },
			box: box([player("unc", "Sam Lee", 8)]),
		};
		const check = seasonLineIssues(teamDetail({ "Max Smith": 12 }, 3), [
			...finals,
			opponentOnly,
		]);
		expect(check.skipped).toContain("2 NCAA box scores for 3 finals");
	});
});

describe("runVerification", () => {
	beforeEach(() => resetStore());

	it("stores the report, keeps first-seen dates and reviews across runs", async () => {
		const { upsertGame, upsertDetail } = await import("../src/store");
		const g = game();
		await upsertGame(g);
		await upsertDetail(
			"1",
			"boxscore",
			box([player("duke", "Max Smith", 6), player("unc", "Sam Lee", 8)]),
		);
		const first = await runVerification({
			season: "2026",
			teams: "none",
			recheckDays: 0,
			now: NOW,
		});
		expect(first.summary.finals).toBe(1);
		expect(first.issues.map((i) => i.kind)).toEqual(["player-goals-mismatch"]);
		expect(first.summary.newIssues).toBe(1);

		const key = first.issues[0]?.key ?? "";
		await reviewIssue(key, "accepted", "unattributed goals in NCAA box");
		expect((await latestVerification())?.summary.open).toBe(0);

		const second = await runVerification({
			season: "2026",
			teams: "none",
			recheckDays: 0,
			now: NOW + 86_400_000,
		});
		expect(second.summary.newIssues).toBe(0);
		expect(second.summary.open).toBe(0);
		expect(second.issues[0]?.firstSeen).toBe(first.startedAt);
		expect(second.issues[0]?.review?.status).toBe("accepted");
	});
});

describe("hasCorrectionIssue", () => {
	beforeEach(() => resetStore());

	it("is true only for games the latest report flags as ncaa-correction", async () => {
		const { upsertVerify } = await import("../src/store");
		expect(await hasCorrectionIssue("7")).toBe(false);
		await upsertVerify("latest", {
			issues: [
				{ kind: "ncaa-correction", gameId: "7" },
				{ kind: "missing-boxscore", gameId: "8" },
			],
		});
		expect(await hasCorrectionIssue("7")).toBe(true);
		expect(await hasCorrectionIssue("8")).toBe(false);
		expect(await hasCorrectionIssue("9")).toBe(false);
	});
});

describe("GET /v1/admin/verify", () => {
	beforeEach(() => resetStore());

	it("?summary=1 returns the run without its issues; the default keeps them; ?history=1 lists runs", async () => {
		// Other test files may leave NCAA_HEADER_KEY set in this process.
		const saved = {
			NEWS_PUSH_KEY: process.env.NEWS_PUSH_KEY,
			NCAA_HEADER_KEY: process.env.NCAA_HEADER_KEY,
		};
		process.env.NEWS_PUSH_KEY = "test-news-key";
		delete process.env.NCAA_HEADER_KEY;
		const { upsertGame, upsertDetail } = await import("../src/store");
		// The full app, not v1 alone: the root app's hooks change how query is parsed.
		const { app } = await import("../src/index");
		await upsertGame(game());
		await upsertDetail("1", "boxscore", box([player("duke", "Max Smith", 6)]));
		const run = await runVerification({
			season: "2026",
			teams: "none",
			recheckDays: 0,
			now: NOW,
		});
		const get = async (q: string) =>
			(await (
				await app.handle(
					new Request(`http://localhost/v1/admin/verify${q}`, {
						headers: { "x-news-key": "test-news-key" },
					}),
				)
			).json()) as { run: Record<string, unknown> };
		const head = (await get("?summary=1")).run;
		expect(head.id).toBe(run.id);
		expect(head.summary).toEqual(run.summary);
		expect("issues" in head).toBe(false);
		expect(((await get("")).run.issues as unknown[]).length).toBe(
			run.issues.length,
		);
		expect(
			((await get("?history=1")) as unknown as { history: unknown[] }).history
				.length,
		).toBeGreaterThan(0);
		for (const [k, val] of Object.entries(saved)) {
			if (val === undefined) delete process.env[k];
			else process.env[k] = val;
		}
	});
});

describe("fixBoxSides / swapPlaySides", () => {
	const teams = [
		{ teamId: "h", isHome: true, name: "Hamilton", shortName: "Hamilton" },
		{ teamId: "s", isHome: false, name: "St. Lawrence", shortName: "SLU" },
	];
	const final = {
		home: { id: "h", score: 10 },
		away: { id: "s", score: 14 },
	} as never;
	const lines = (h: number, s: number) => [
		{ teamId: "h", goals: h },
		{ teamId: "s", goals: s },
	];

	it("moves reversed player and team lines back, keeping the teams", async () => {
		const { fixBoxSides, swapPlaySides } = await import("../src/v1/normalize");
		const box = fixBoxSides(
			{ teams, teamStats: lines(14, 10), players: lines(13, 10) } as never,
			final,
		);
		expect(box?.teams).toEqual(teams);
		expect(box?.teamStats.map((t) => [t.teamId, t.goals])).toEqual([
			["s", 14],
			["h", 10],
		]);
		expect(box?.players.map((p) => [p.teamId, p.goals])).toEqual([
			["s", 13],
			["h", 10],
		]);
		expect(box?.sidesSwapped).toBe(true);
		expect(fixBoxSides(box as never, final)).toBeNull();
		const plays = swapPlaySides(
			{
				teams,
				plays: [
					{ type: "goal", teamId: "h", homeScore: 1, awayScore: 0 },
					{ type: "period", teamId: null, homeScore: null, awayScore: null },
				],
			} as never,
			final,
		);
		expect(plays?.plays.map((p) => p.teamId)).toEqual(["s", null]);
		expect(plays?.plays[0].homeScore).toBe(1);
	});

	it("flips the running score when it ends reversed against the final", async () => {
		const { swapPlaySides, linescoreFromPlays } = await import(
			"../src/v1/normalize"
		);
		const goals = [
			...Array.from({ length: 14 }, (_, i) => ({
				type: "goal",
				teamId: "h",
				period: 1 + (i % 4),
			})),
			...Array.from({ length: 10 }, (_, i) => ({
				type: "goal",
				teamId: "s",
				period: 1 + (i % 4),
			})),
		].sort((x, y) => x.period - y.period);
		let home = 0;
		let away = 0;
		const running = goals.map((g) => {
			if (g.teamId === "h") home++;
			else away++;
			return { ...g, homeScore: home, awayScore: away };
		});
		const plays = swapPlaySides({ teams, plays: running } as never, final);
		const lines = linescoreFromPlays(plays?.plays ?? []);
		expect(lines.reduce((n, l) => n + (l.home ?? 0), 0)).toBe(10);
		expect(lines.reduce((n, l) => n + (l.away ?? 0), 0)).toBe(14);
	});

	it("refuses mixed, inflated or empty boxes", async () => {
		const { fixBoxSides } = await import("../src/v1/normalize");
		const fix = (teamStats: unknown, players: unknown) =>
			fixBoxSides({ teams, teamStats, players } as never, final);
		expect(fix(lines(10, 14), lines(14, 10))).toBeNull();
		expect(fix(lines(14, 10), lines(16, 15))).toBeNull();
		expect(fix([], [])).toBeNull();
		expect(fix([], lines(14, 9))?.sidesSwapped).toBe(true);
		expect(fix(lines(14, 9), lines(14, 9))?.sidesSwapped).toBe(true);
	});

	it("moves plays only when their own goals are reversed", async () => {
		const { playsReversed } = await import("../src/v1/normalize");
		const goals = (h: number, s: number) => ({
			teams,
			plays: [
				...Array(h).fill({ type: "goal", teamId: "h" }),
				...Array(s).fill({ type: "goal", teamId: "s" }),
			],
		});
		expect(playsReversed(goals(14, 10) as never, final)).toBe(true);
		expect(playsReversed(goals(10, 14) as never, final)).toBe(false);
		expect(playsReversed(goals(0, 0) as never, final)).toBe(false);
	});
});

describe("withBoxTotals", () => {
	const finals = [
		{ game: game(), box: fullBox() },
		{ game: { ...game(), id: "2" }, box: fullBox() },
	];

	it("shows NCAA box-score sums for a lax.com team when every final has a box", async () => {
		const { withBoxTotals } = await import("../src/v1/teams");
		const team = withBoxTotals(
			teamDetail({ "Max Smith": 13, "Joe Brown": 8 }, 2, "lax"),
			finals,
		);
		expect(team.statsSource).toBe("ncaa");
		expect(team.roster.find((p) => p.name === "Max Smith")?.stats.goals).toBe(
			12,
		);
		expect(seasonLineIssues(team, finals).issues).toEqual([]);
	});

	it("keeps school stats, and lax.com when a final has no box score", async () => {
		const { withBoxTotals } = await import("../src/v1/teams");
		const school = teamDetail({ "Max Smith": 13, "Joe Brown": 8 });
		expect(withBoxTotals(school, finals)).toBe(school);
		const short = teamDetail({ "Max Smith": 13, "Joe Brown": 8 }, 3, "lax");
		expect(withBoxTotals(short, finals)).toBe(short);
		const lax = teamDetail({ "Max Smith": 13, "Joe Brown": 8 }, 2, "lax");
		const noBox = [...finals, { game: { ...game(), id: "3" }, box: null }];
		expect(withBoxTotals(lax, noBox)).toBe(lax);
		const blank = [finals[0], { game: { ...game(), id: "2" }, box: box([]) }];
		expect(withBoxTotals(lax, blank)).toBe(lax);
	});
});
