import { describe, expect, test } from "bun:test";
import { fillMissingGbTo } from "../src/v1/pbpbox";
import type { V1Boxscore, V1Game, V1Play, V1PlayerLine } from "../src/v1/types";
import { boxCorrections } from "../src/v1/verify";

function player(
	teamId: string,
	firstName: string,
	lastName: string,
	extra: Partial<V1PlayerLine> = {},
): V1PlayerLine {
	return {
		teamId,
		name: `${firstName} ${lastName}`,
		firstName,
		lastName,
		number: 17,
		position: "",
		starter: true,
		played: true,
		isGoalie: false,
		goals: 0,
		assists: 0,
		points: 0,
		shots: 0,
		shotsOnGoal: 0,
		groundBalls: 0,
		turnovers: 0,
		causedTurnovers: 0,
		drawControls: 0,
		faceoffsWon: null,
		faceoffsTaken: null,
		saves: null,
		goalsAllowed: null,
		penalties: { count: 0, minutes: 0 },
		...extra,
	};
}

function makeBox(
	players: V1PlayerLine[],
	derived: Partial<V1Boxscore["derived"]> = {},
): V1Boxscore {
	return {
		gameId: "6539184",
		status: { state: "final", period: 4, clock: "", detail: "FINAL" },
		teams: [
			{
				teamId: "51176",
				name: "Campbell",
				shortName: "Campbell",
				isHome: false,
			},
			{
				teamId: "44304",
				name: "Jacksonville",
				shortName: "Jacksonville",
				isHome: true,
			},
		],
		teamStats: [
			{
				teamId: "51176",
				goals: 8,
				assists: 5,
				shots: 27,
				shotsOnGoal: 17,
				groundBalls: 0,
				turnovers: 0,
				causedTurnovers: 10,
				drawControls: 11,
				faceoffsWon: null,
				faceoffsLost: null,
				clears: 14,
				clearAttempts: 18,
				saves: 10,
				goalsAllowed: 14,
				penalties: null,
				extraMan: null,
			},
			{
				teamId: "44304",
				goals: 14,
				assists: 8,
				shots: 31,
				shotsOnGoal: 24,
				groundBalls: 0,
				turnovers: 0,
				causedTurnovers: 8,
				drawControls: 13,
				faceoffsWon: null,
				faceoffsLost: null,
				clears: 16,
				clearAttempts: 19,
				saves: 9,
				goalsAllowed: 8,
				penalties: null,
				extraMan: null,
			},
		],
		players,
		derived: {
			faceoffs: "none",
			saves: "pbp",
			clears: "pbp",
			groundBalls: "none",
			turnovers: "none",
			...derived,
		},
		updatedAt: "2026-02-08T00:00:00.000Z",
	};
}

const play = (
	id: number,
	teamId: string,
	type: V1Play["type"],
	text: string,
): V1Play => ({
	id: String(id),
	period: 1,
	clock: "10:00",
	teamId,
	type,
	text,
	score: null,
});

describe("fillMissingGbTo", () => {
	test("fills Feb. 7 Campbell @ Jacksonville (Emily Wilson: 3 GB, 0 TO) from PBP without altering other box stats", () => {
		const box = makeBox([
			player("51176", "EMILY", "WILSON", {
				goals: 1,
				assists: 2,
				points: 3,
				shots: 4,
				causedTurnovers: 1,
				drawControls: 5,
			}),
			player("51176", "KENDALL", "WILSON", { number: 14, causedTurnovers: 4 }),
			player("44304", "MAGGIE", "CUDDY", { number: 5, goals: 2 }),
		]);
		const plays: V1Play[] = [
			play(1, "51176", "groundball", "Ground ball pickup by CAMPBELL Wilson, Emily."),
			play(2, "51176", "groundball", "Ground ball pickup by CAMPBELL Wilson, Emily."),
			play(3, "51176", "groundball", "Ground ball pickup by CAMPBELL Wilson, Kendall."),
			play(4, "51176", "groundball", "Ground ball pickup by CAMPBELL Wilson, Emily."),
			play(5, "44304", "turnover", "Turnover by JACKSONV Maggie Cuddy (caused by Wilson, Emily)."),
		];
		const out = fillMissingGbTo(box, plays);
		expect(out.derived.groundBalls).toBe("pbp");
		expect(out.derived.turnovers).toBe("pbp");
		const emily = out.players[0];
		expect(emily.groundBalls).toBe(3);
		expect(emily.turnovers).toBe(0);
		// Existing NCAA box stats stay untouched.
		expect(emily.goals).toBe(1);
		expect(emily.assists).toBe(2);
		expect(emily.causedTurnovers).toBe(1);
		expect(emily.drawControls).toBe(5);
		expect(out.players[1].groundBalls).toBe(1);
		expect(out.players[2].turnovers).toBe(1);
		expect(out.teamStats[0].groundBalls).toBe(4);
		expect(out.teamStats[1].turnovers).toBe(1);
	});

	test("fills Feb. 18 Campbell @ Winthrop (Emily Wilson: 0 GB, 1 TO) from PBP", () => {
		const box = makeBox([
			player("51176", "EMILY", "WILSON", { goals: 3, assists: 2, points: 5 }),
			player("51176", "KENDALL", "WILSON", { number: 14 }),
			player("44304", "ASHLEE", "GENSITS", { number: 8 }),
		]);
		const plays: V1Play[] = [
			play(1, "51176", "groundball", "Ground ball pickup by CAMPBELL Wilson, Kendall."),
			play(2, "51176", "turnover", "Turnover by CAMPBELL Wilson, Emily (caused by Christina Warren)."),
			play(3, "44304", "turnover", "Turnover by WINTHROP Ashlee Gensits (caused by Wilson, Emily)."),
		];
		const out = fillMissingGbTo(box, plays);
		expect(out.derived.groundBalls).toBe("pbp");
		expect(out.derived.turnovers).toBe("pbp");
		expect(out.players[0].groundBalls).toBe(0);
		expect(out.players[0].turnovers).toBe(1);
		expect(out.players[1].groundBalls).toBe(1);
	});

	test("never overwrites verified box-score GB/TO", () => {
		const box = makeBox(
			[player("51176", "EMILY", "WILSON", { groundBalls: 5, turnovers: 2 })],
			{ groundBalls: "box", turnovers: "box" },
		);
		const plays: V1Play[] = [
			play(1, "51176", "groundball", "Ground ball pickup by CAMPBELL Wilson, Emily."),
		];
		const out = fillMissingGbTo(box, plays);
		expect(out).toBe(box);
		expect(out.players[0].groundBalls).toBe(5);
		expect(out.players[0].turnovers).toBe(2);
	});

	test("keeps derived as 'none' when play-by-play is empty", () => {
		const box = makeBox([player("51176", "EMILY", "WILSON")]);
		const out = fillMissingGbTo(box, []);
		expect(out).toBe(box);
		expect(out.derived.groundBalls).toBe("none");
		expect(out.derived.turnovers).toBe("none");
	});

	test("boxCorrections does not let NCAA all-zero box scores overwrite PBP-derived GB/TO", () => {
		const stored = makeBox(
			[player("51176", "EMILY", "WILSON", { groundBalls: 3, turnovers: 1 })],
			{ groundBalls: "pbp", turnovers: "pbp" },
		);
		const fresh = makeBox(
			[player("51176", "EMILY", "WILSON", { groundBalls: 0, turnovers: 0 })],
			{ groundBalls: "none", turnovers: "none" },
		);
		const game = {
			id: "6539184",
			sport: "lacrosse-women",
			division: "d1",
			date: "2026-02-07",
			home: { id: "44304", shortName: "Jacksonville" },
			away: { id: "51176", shortName: "Campbell" },
		} as unknown as V1Game;
		expect(boxCorrections(game, stored, fresh, "2026")).toEqual([]);
	});
});
