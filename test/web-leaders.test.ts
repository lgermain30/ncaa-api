import { describe, expect, test } from "bun:test";
import {
	boardsFromWeb,
	dedupePlayers,
	getWebLeaders,
	ingestWebLeaders,
	normalizeWebLeaders,
	type WebLeaderPlayer,
	type WebLeaders,
} from "../src/v1/webleaders";

const player = (over: Partial<WebLeaderPlayer>): WebLeaderPlayer => ({
	name: "A Player",
	team: "team",
	teamName: "Team",
	gamesPlayed: 10,
	goals: 0,
	assists: 0,
	shots: 0,
	groundBalls: 0,
	turnovers: 0,
	causedTurnovers: 0,
	drawControls: 0,
	faceoffsWon: 0,
	faceoffsTaken: 0,
	isGoalie: false,
	saves: 0,
	goalsAllowed: 0,
	source: "NCAA",
	...over,
});

const leaders = (
	players: WebLeaderPlayer[],
	sport: WebLeaders["sport"] = "lacrosse-men",
): WebLeaders => ({
	sport,
	division: "d1",
	season: "2026",
	builtAt: "2026-05-01T12:00:00Z",
	players,
});

describe("normalizeWebLeaders", () => {
	test("maps the website payload and drops rows without a name or team", () => {
		const w = normalizeWebLeaders({
			gender: "women",
			division: "d3",
			season: 2026,
			builtAt: "2026-04-01T10:00:00Z",
			players: [
				{
					name: "Jo Smith",
					team: "tufts",
					teamName: "Tufts",
					gamesPlayed: "12",
					goals: 30,
					drawControls: "41",
					isGoalie: 0,
				},
				{ name: "", team: "tufts" },
				{ name: "No Team" },
				"junk",
			],
		});
		expect(w?.sport).toBe("lacrosse-women");
		expect(w?.season).toBe("2026");
		expect(w?.players).toHaveLength(1);
		expect(w?.players[0]).toMatchObject({
			gamesPlayed: 12,
			goals: 30,
			drawControls: 41,
			isGoalie: false,
		});
	});

	test("rejects a bad gender, division or season", () => {
		expect(
			normalizeWebLeaders({
				gender: "x",
				division: "d1",
				season: 2026,
				players: [],
			}),
		).toBeNull();
		expect(
			normalizeWebLeaders({
				gender: "men",
				division: "d4",
				season: 2026,
				players: [],
			}),
		).toBeNull();
		expect(
			normalizeWebLeaders({
				gender: "men",
				division: "d1",
				season: "26",
				players: [],
			}),
		).toBeNull();
	});
});

describe("ingestWebLeaders", () => {
	test("stores a push and refuses an empty one so a live board is never blanked", async () => {
		const body = {
			gender: "men",
			division: "d2",
			season: "2026",
			players: [
				{
					name: "Max Power",
					team: "lemoyne",
					teamName: "Le Moyne",
					gamesPlayed: 15,
					goals: 40,
				},
			],
		};
		expect(await ingestWebLeaders(body)).toMatchObject({
			stored: true,
			players: 1,
		});
		expect(await ingestWebLeaders({ ...body, players: [] })).toMatchObject({
			stored: false,
		});
		const got = await getWebLeaders("lacrosse-men", "d2", "2026");
		expect(got?.data.players[0].name).toBe("Max Power");
	});
});

describe("boardsFromWeb", () => {
	test("builds lax.com-shaped boards with totals and per-game averages", () => {
		const b = boardsFromWeb(
			leaders([
				player({
					name: "Big Scorer",
					goals: 50,
					assists: 20,
					shots: 120,
					gamesPlayed: 10,
				}),
				player({
					name: "Feeder",
					goals: 10,
					assists: 45,
					shots: 40,
					gamesPlayed: 10,
				}),
			]),
		);
		expect(b.goals[0]).toMatchObject({
			name: "Big Scorer",
			goals: "50",
			avg: "5.0",
			url: "team",
			team_name: "Team",
		});
		expect(b.points.find((r) => r.name === "Feeder")).toMatchObject({
			points: "55",
			goals: "10",
			assists: "45",
			avg: "5.5",
		});
		expect(b.shot_pct[0]).toMatchObject({ name: "Big Scorer", avg: "0.42" });
		expect(b.draws).toBeUndefined();
		expect(b.faceoffs).toBeDefined();
	});

	test("per-game candidates need half the busiest player's games", () => {
		const regulars = Array.from({ length: 30 }, (_, i) =>
			player({ name: `Regular ${i}`, goals: 40 - i, gamesPlayed: 16 }),
		);
		const cameo = player({ name: "Cameo", goals: 6, gamesPlayed: 1 });
		const b = boardsFromWeb(leaders([...regulars, cameo]));
		expect(b.goals.some((r) => r.name === "Cameo")).toBe(false);
		const star = player({ name: "Short Star", goals: 45, gamesPlayed: 4 });
		const withStar = boardsFromWeb(leaders([...regulars, star]));
		const row = withStar.goals.find((r) => r.name === "Short Star");
		expect(row?.goals).toBe("45");
		expect(row?.avg).toBeUndefined();
	});

	test("save % only ranks goalies with 100+ shots faced, but saves totals list everyone", () => {
		const b = boardsFromWeb(
			leaders([
				player({
					name: "Starter",
					isGoalie: true,
					saves: 180,
					goalsAllowed: 120,
				}),
				player({
					name: "Backup",
					isGoalie: true,
					saves: 9,
					goalsAllowed: 1,
					gamesPlayed: 2,
				}),
			]),
		);
		const starter = b.saves.find((r) => r.name === "Starter");
		expect(starter).toMatchObject({
			shots_saved: "180",
			shots_faced: "300",
			avg: "0.600",
		});
		const backup = b.saves.find((r) => r.name === "Backup");
		expect(backup?.shots_saved).toBe("9");
		expect(backup?.avg).toBeUndefined();
	});

	test("women get draw controls instead of faceoffs", () => {
		const b = boardsFromWeb(
			leaders(
				[player({ name: "Draw Ace", drawControls: 120, gamesPlayed: 20 })],
				"lacrosse-women",
			),
		);
		expect(b.draws[0]).toMatchObject({
			name: "Draw Ace",
			draws: "120",
			avg: "6.0",
		});
		expect(b.faceoffs).toBeUndefined();
	});
});

describe("dedupePlayers", () => {
	const line = { gamesPlayed: 16, goals: 96, assists: 16, shots: 192 };
	test("collapses one player spelled two ways; keeps the NCAA spelling title-cased", () => {
		const out = dedupePlayers([
			player({ name: "Rylie Block", team: "lycoming", ...line, turnovers: 64 }),
			player({ name: "RILEY BLOCK", team: "lycoming", ...line }),
			player({
				name: "Kenzie Todd",
				team: "meredith",
				gamesPlayed: 18,
				goals: 94,
			}),
		]);
		expect(out.map((p) => [p.name, p.turnovers])).toEqual([
			["Riley Block", 64],
			["Kenzie Todd", 0],
		]);
	});
	test("keeps different players who happen to share a stat line", () => {
		const out = dedupePlayers([
			player({ name: "Aaron Toguri", team: "x", gamesPlayed: 12, goals: 20 }),
			player({ name: "Lucas Fraser", team: "x", gamesPlayed: 12, goals: 20 }),
			player({
				name: "AVIANA GONZALES",
				team: "lc",
				gamesPlayed: 12,
				goals: 20,
			}),
		]);
		expect(out).toHaveLength(3);
		expect(out[2].name).toBe("AVIANA GONZALES");
	});
	test("leaves players with an empty line alone", () => {
		expect(
			dedupePlayers([
				player({ name: "A Smith", gamesPlayed: 0 }),
				player({ name: "A Smyth", gamesPlayed: 0 }),
			]),
		).toHaveLength(2);
	});
	test("does not merge teammates with different surnames", () => {
		const line = { gamesPlayed: 12, goals: 20 };
		expect(
			dedupePlayers([
				player({ name: "JACK SMITH", team: "x", ...line }),
				player({ name: "Jake Smyth", team: "x", ...line }),
				player({ name: "Jack Jones", team: "x", ...line }),
			]).map((p) => p.name),
		).toEqual(["JACK SMITH", "Jake Smyth", "Jack Jones"]);
	});
});
