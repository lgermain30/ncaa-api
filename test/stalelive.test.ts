import { beforeEach, describe, expect, it } from "bun:test";
import { getGame, resetStore, upsertGame } from "../src/store";
import { listCurrentLiveGames, serviceStats } from "../src/v1/service";
import { demoteNeverStarted, liveVerdict } from "../src/v1/stalelive";
import type { V1Game } from "../src/v1/types";

const HOUR = 3600;
const NOW = Date.parse("2026-12-14T13:00:00Z");
const nowEpoch = Math.floor(NOW / 1000);

function game(over: {
	id?: string;
	startEpoch?: number | null;
	date?: string;
	score?: number | null;
	period?: string;
	clock?: string;
	state?: V1Game["status"]["state"];
}): V1Game {
	const team = (id: string) => ({
		id,
		name: id,
		shortName: id,
		seoName: id,
		char6: id,
		color: null,
		score: over.score ?? null,
		rank: 0,
		seed: null,
		record: "0-0",
		conference: null,
		isWinner: false,
	});
	return {
		id: over.id ?? "1",
		sport: "lacrosse-men",
		division: "d1",
		date: over.date ?? "2026-12-14",
		startEpoch: over.startEpoch === undefined ? nowEpoch : over.startEpoch,
		startTime: "12:00 PM ET",
		status: {
			state: over.state ?? "live",
			period: over.period ?? "",
			clock: over.clock ?? "",
			display: "",
			finalMessage: "",
		},
		home: team("h"),
		away: team("a"),
		linescore: [],
		linescoreSource: "ncaa",
		venue: null,
		broadcast: { network: null, liveVideo: false },
		attendance: null,
		bracket: null,
		links: { ncaa: null },
		detailed: true,
		updatedAt: new Date(NOW).toISOString(),
	} as unknown as V1Game;
}

describe("stale live games", () => {
	beforeEach(() => resetStore());

	it("demotes a years-old in-progress game with no sign of play (2013 NCAA leftovers)", () => {
		const g = game({ startEpoch: 1361034000, date: "2013-02-16" });
		expect(liveVerdict(g, NOW)).toBe("never-started");
		const d = demoteNeverStarted(g, NOW);
		expect(d.status.state).toBe("pre");
		expect(d.status.display).toBe("12:00 PM ET");
	});

	it("keeps a delayed start live (no score yet, a few hours past schedule)", () => {
		const g = game({ startEpoch: nowEpoch - 3 * HOUR });
		expect(liveVerdict(g, NOW)).toBe("live");
		expect(demoteNeverStarted(g, NOW)).toBe(g);
	});

	it("keeps a long weather-suspended game live the same day", () => {
		const g = game({ startEpoch: nowEpoch - 10 * HOUR, score: 4, period: "3" });
		expect(liveVerdict(g, NOW)).toBe("live");
	});

	it("keeps a suspended game with a score live into the next day", () => {
		const g = game({ startEpoch: nowEpoch - 30 * HOUR, score: 5, period: "2" });
		expect(liveVerdict(g, NOW)).toBe("live");
		expect(demoteNeverStarted(g, NOW)).toBe(g);
	});

	it("holds (does not rewrite) a started game still marked live days later", () => {
		const g = game({
			startEpoch: nowEpoch - 100 * HOUR,
			score: 0,
			period: "4",
		});
		expect(liveVerdict(g, NOW)).toBe("held");
		expect(demoteNeverStarted(g, NOW)).toBe(g);
	});

	it("treats a 0-0 score as a sign of play", () => {
		const g = game({ startEpoch: nowEpoch - 20 * HOUR, score: 0 });
		expect(liveVerdict(g, NOW)).toBe("live");
	});

	it("uses the game date when there is no start time", () => {
		expect(
			liveVerdict(game({ startEpoch: null, date: "2013-03-02" }), NOW),
		).toBe("never-started");
		expect(
			liveVerdict(game({ startEpoch: null, date: "2026-12-14" }), NOW),
		).toBe("live");
	});

	it("never touches games that are not live", () => {
		const g = game({ startEpoch: 1361034000, state: "final", score: 9 });
		expect(liveVerdict(g, NOW)).toBe("live");
		expect(demoteNeverStarted(g, NOW)).toBe(g);
	});

	it("live list drops leftovers, re-stores never-started ones as pre, and keeps held ones as stored", async () => {
		await upsertGame(
			game({ id: "real", startEpoch: nowEpoch - HOUR, score: 3, period: "2" }),
		);
		await upsertGame(
			game({ id: "old", startEpoch: 1361034000, date: "2013-02-16" }),
		);
		await upsertGame(
			game({
				id: "held",
				startEpoch: nowEpoch - 100 * HOUR,
				score: 6,
				period: "3",
			}),
		);

		const live = await listCurrentLiveGames(NOW);
		expect(live.map((s) => s.game.id)).toEqual(["real"]);
		expect((await getGame("old"))?.game.status.state).toBe("pre");
		expect((await getGame("held"))?.game.status.state).toBe("live");
		expect(serviceStats.staleLiveHeld).toEqual(["held"]);
	});
});
