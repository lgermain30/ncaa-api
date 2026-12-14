import { describe, expect, it } from "bun:test";
import type { StoredFinalBox } from "../src/store";
import {
	buildLeaders,
	mergeOfficial,
	type OfficialStats,
	parseStatPage,
} from "../src/v1/leaders";
import type { V1Boxscore, V1Game, V1PlayerLine } from "../src/v1/types";

const read = (name: string) =>
	Bun.file(`${import.meta.dir}/fixtures/${name}`).text();

function team(id: string, seoName: string) {
	return {
		id,
		name: seoName,
		shortName: seoName,
		seoName,
		char6: seoName.toUpperCase(),
		color: null,
		score: 10,
		rank: null,
		seed: null,
		record: null,
		conference: null,
		isWinner: false,
	};
}

function game(id: string, date: string): V1Game {
	return {
		id,
		sport: "lacrosse-men",
		division: "d1",
		date,
		home: team("1", "duke"),
		away: team("2", "unc"),
		status: { state: "final" },
		linescore: [],
	} as unknown as V1Game;
}

function line(
	teamId: string,
	name: string,
	stats: Partial<V1PlayerLine> = {},
): V1PlayerLine {
	const [firstName, lastName] = name.split(" ");
	return {
		teamId,
		name,
		firstName,
		lastName,
		number: 7,
		position: "A",
		starter: true,
		played: true,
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
		isGoalie: false,
		penalties: null,
		...stats,
	};
}

function final(
	id: string,
	date: string,
	players: V1PlayerLine[],
	shots = 5,
): StoredFinalBox {
	return {
		game: game(id, date),
		box: {
			gameId: id,
			players,
			teamStats: [
				{ teamId: "1", goals: shots && 1, shots },
				{ teamId: "2", goals: shots && 1, shots },
			],
		} as unknown as V1Boxscore,
	};
}

const finals = [
	final("1", "2026-03-01", [
		line("1", "Max Smith", { goals: 3, assists: 1, shots: 6, turnovers: 2 }),
		line("2", "Sam Lee", { goals: 2, groundBalls: 4 }),
	]),
	final("2", "2026-03-08", [
		line("1", "Max Smith", { goals: 1, assists: 2, shots: 4, turnovers: 1 }),
		line("1", "Joe Bench", { played: false, starter: false }),
	]),
];

describe("ncaa leaders", () => {
	it("parses an ncaa.com stats page: through date, team seoName, cells", async () => {
		const page = parseStatPage(await read("ncaa-stats-221.html"));
		expect(page.through).toBe("2026-05-25");
		expect(page.rows.length).toBeGreaterThan(3);
		expect(page.rows[0]).toMatchObject({
			name: "Timothy Shannehan",
			seoName: "boston-u",
		});
		expect(page.rows[0].cells).toMatchObject({
			games: "14",
			goals: "34",
			assists: "42",
		});
		const goalies = parseStatPage(await read("ncaa-stats-224.html"));
		expect(goalies.rows[0].cells).toMatchObject({
			min_played: "984",
			goals_allowed: "134",
			saves: "216",
		});
	});

	it("sums box scores per team, counting only games played", () => {
		const { players, boxScores } = buildLeaders(finals, null);
		expect(boxScores).toBe(2);
		const max = players.find((p) => p.name === "Max Smith");
		expect(max).toMatchObject({
			seoName: "duke",
			gamesPlayed: 2,
			goals: 4,
			assists: 3,
			points: 7,
			shots: 10,
			turnovers: 3,
			source: "box-scores",
		});
		expect(players.find((p) => p.name === "Sam Lee")?.seoName).toBe("unc");
		expect(players.find((p) => p.name === "Joe Bench")?.gamesPlayed).toBe(0);
	});

	it("skips blank box scores", () => {
		const blank = final("3", "2026-03-15", [line("1", "Max Smith")], 0);
		expect(buildLeaders([...finals, blank], null).boxScores).toBe(2);
	});

	const official: OfficialStats = mergeOfficial("lacrosse-men", [
		{
			seq: 221,
			page: {
				through: "2026-03-05",
				rows: [
					{
						name: "Max Smith",
						seoName: "duke",
						team: "Duke",
						position: "A",
						cells: { games: "1", goals: "4", assists: "1" },
					},
					{
						name: "Tom Ranked",
						seoName: "duke",
						team: "Duke",
						position: "M",
						cells: { games: "2", goals: "9", assists: "0" },
					},
				],
			},
		},
	]);

	it("uses NCAA official totals and adds box games after the through date", () => {
		const { players } = buildLeaders(finals, official);
		const max = players.find((p) => p.name === "Max Smith");
		// official 4 G / 1 A through 3/5, plus the 3/8 box line (1 G, 2 A)
		expect(max).toMatchObject({
			goals: 5,
			assists: 3,
			points: 8,
			gamesPlayed: 2,
			addedGames: 1,
			shots: 10,
			turnovers: 3,
			source: "ncaa-official",
		});
	});

	it("adds players NCAA ranks that we have no box lines for", () => {
		const { players } = buildLeaders(finals, official);
		expect(players.find((p) => p.name === "Tom Ranked")).toMatchObject({
			seoName: "duke",
			goals: 9,
			points: 9,
			gamesPlayed: 2,
			source: "ncaa-official",
		});
	});

	it("matches NCAA spelling variants on the same team", () => {
		const variant = mergeOfficial("lacrosse-men", [
			{
				seq: 221,
				page: {
					through: "2026-03-10",
					rows: [
						{
							name: "Max Smtih",
							seoName: "duke",
							team: "Duke",
							position: "A",
							cells: { games: "2", goals: "6", assists: "3" },
						},
					],
				},
			},
		]);
		const { players } = buildLeaders(finals, variant);
		expect(
			players.filter((p) => p.seoName === "duke" && p.goals > 0),
		).toHaveLength(1);
		expect(players.find((p) => p.name === "Max Smtih")?.goals).toBe(6);
	});

	it("keeps siblings with the same first initial apart", () => {
		const siblings = [
			final("4", "2026-03-01", [
				line("1", "Joey Spallina", { goals: 4, groundBalls: 1 }),
				line("1", "Jake Spallina", { groundBalls: 3 }),
			]),
		];
		const ncaa = mergeOfficial("lacrosse-men", [
			{
				seq: 221,
				page: {
					through: "2026-03-05",
					rows: [
						{
							name: "Joey Spallina",
							seoName: "duke",
							team: "Duke",
							position: "A",
							cells: { games: "1", goals: "4", assists: "0" },
						},
					],
				},
			},
		]);
		const { players } = buildLeaders(siblings, ncaa);
		expect(players.find((p) => p.name === "Joey Spallina")).toMatchObject({
			goals: 4,
			groundBalls: 1,
		});
		expect(players.find((p) => p.name === "Jake Spallina")?.groundBalls).toBe(
			3,
		);
	});
});
