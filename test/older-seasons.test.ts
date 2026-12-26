import { describe, expect, test } from "bun:test";
import type { StoredTeamFinal } from "../src/store";
import {
	mergeOtherDivisionFinals,
	olderSeasons,
	scheduleFromFinals,
	wentToOvertime,
} from "../src/v1/teams";
import type { V1Game } from "../src/v1/types";

const side = (seoName: string, score: number | null) =>
	({
		seoName,
		name: seoName,
		shortName: seoName.toUpperCase(),
		score,
		rank: null,
	}) as V1Game["home"];
const final = (
	id: string,
	date: string,
	home: V1Game["home"],
	away: V1Game["home"],
): StoredTeamFinal => ({
	game: {
		id,
		date,
		home,
		away,
		bracket: null,
		status: { state: "final" },
	} as unknown as V1Game,
	teamStats: null,
});

describe("scheduleFromFinals", () => {
	test("orients each final to the team and links opponents on the board", () => {
		const rows = scheduleFromFinals(
			"utica",
			[
				final("1", "2019-03-02", side("utica", 12), side("alfred", 7)),
				final("2", "2019-03-09", side("ithaca", 15), side("utica", 9)),
				final("3", "2019-03-16", side("nazareth", null), side("utica", null)),
			],
			(seo) => (seo === "alfred" ? "alfred-w" : null),
		);
		expect(rows).toEqual([
			{
				date: "2019-03-02",
				time: null,
				opponent: {
					id: "alfred-w",
					name: "ALFRED",
					seoName: "alfred",
					rank: null,
				},
				home: true,
				final: true,
				score: { us: 12, them: 7 },
				result: "W",
				playoff: null,
				gameId: "1",
			},
			{
				date: "2019-03-09",
				time: null,
				opponent: { id: null, name: "ITHACA", seoName: "ithaca", rank: null },
				home: false,
				final: true,
				score: { us: 9, them: 15 },
				result: "L",
				playoff: null,
				gameId: "2",
			},
		]);
	});
});

describe("olderSeasons", () => {
	test("adds only years before lax.com's first season that have NCAA finals", () => {
		expect(
			olderSeasons(
				["2023", "2024", "2025", "2026"],
				["2014-04-05", "2016-03-01", "2016-04-02", "2023-03-01"],
			),
		).toEqual(["2014", "2016", "2023", "2024", "2025", "2026"]);
	});
});

describe("schedule venues", () => {
	const g = (venue: V1Game["venue"]) =>
		({ venue }) as unknown as Pick<V1Game, "venue">;
	test("gameLocation gives the NCAA venue name and City, ST", async () => {
		const { gameLocation } = await import("../src/v1/teams");
		expect(
			gameLocation(
				g({ name: "Dorrance Field", city: "Chapel Hill", state: "NC" }),
			),
		).toEqual({ venue: "Dorrance Field", city: "Chapel Hill, NC" });
		expect(gameLocation(g({ name: "", city: "Ithaca", state: "" }))).toEqual({
			venue: null,
			city: "Ithaca",
		});
		expect(gameLocation(g(null))).toEqual({});
	});

	test("scheduleFromFinals carries the venue of a stored final", () => {
		const f = final("1", "2019-03-02", side("utica", 12), side("alfred", 7));
		f.game = {
			...f.game,
			venue: { name: "Gaetano Stadium", city: "Utica", state: "NY" },
		};
		expect(scheduleFromFinals("utica", [f], () => null)[0]).toMatchObject({
			venue: "Gaetano Stadium",
			city: "Utica, NY",
		});
	});

	test("withSchoolDetails adds venue/TV/time to a lax.com row without moving it", async () => {
		const { withSchoolDetails } = await import("../src/v1/teams");
		const row = (o: Partial<import("../src/v1/teams").V1TeamGame>) =>
			({
				date: "2027-02-06",
				time: "12:00 AM",
				opponent: {
					id: "penn-state",
					name: "Penn State",
					seoName: null,
					rank: null,
				},
				home: false,
				final: false,
				score: null,
				result: null,
				playoff: null,
				...o,
			}) as import("../src/v1/teams").V1TeamGame;
		const same = (
			a: typeof row extends (...a: never) => infer R ? R : never,
			b: typeof a,
		) => a.date === b.date;
		const [out] = withSchoolDetails(
			[row({})],
			[
				row({
					time: "1:00 PM",
					venue: "Panzer Stadium",
					tv: "B1G+",
					neutral: false,
				}),
			],
			same,
		);
		expect(out).toMatchObject({
			time: "1:00 PM",
			venue: "Panzer Stadium",
			tv: "B1G+",
			neutral: false,
			home: false,
		});
		// a known lax.com time wins; an unmatched row is untouched
		expect(
			withSchoolDetails(
				[row({ time: "3:00 PM" })],
				[row({ time: "1:00 PM" })],
				same,
			)[0].time,
		).toBe("3:00 PM");
		expect(withSchoolDetails([row({})], [], same)[0]).toEqual(row({}));
	});
});

describe("wentToOvertime", () => {
	const at = (
		state: "final" | "live",
		period: string,
	): Pick<V1Game, "status"> => ({
		status: { state, period, clock: "", display: "", finalMessage: "" },
	});
	test("reads the OT period NCAA leaves on a final", () => {
		expect(wentToOvertime(at("final", "OT"))).toBe(true);
		expect(wentToOvertime(at("final", "2OT"))).toBe(true);
		expect(wentToOvertime(at("final", "4th"))).toBe(false);
		expect(wentToOvertime(at("live", "OT"))).toBe(false);
		const col = { period: "", home: 0, away: 0 } as V1Game["linescore"][number];
		expect(
			wentToOvertime({
				...at("final", "FINAL"),
				linescore: Array(5).fill(col),
			}),
		).toBe(true);
		expect(
			wentToOvertime({
				...at("final", "FINAL"),
				linescore: Array(4).fill(col),
			}),
		).toBe(false);
		expect(wentToOvertime({})).toBe(false);
	});
});

describe("mergeOtherDivisionFinals", () => {
	const row = (date: string, name: string, extra = {}) => ({
		date,
		time: null,
		opponent: { id: null, name, seoName: null, rank: null },
		home: true,
		final: false,
		score: null,
		result: null,
		playoff: null,
		...extra,
	});
	test("adds a cross-division final lax.com left out, in date order", () => {
		const out = mergeOtherDivisionFinals(
			[
				row("2026-02-14", "Pomona", { gameId: "a" }),
				row("2026-03-01", "Ithaca"),
			],
			"colorado-col",
			[final("x", "2026-02-21", side("adams-st", 14), side("colorado-col", 9))],
			(seo) => (seo === "adams-st" ? "adams-m" : null),
		);
		expect(out.map((g) => [g.date, g.gameId ?? null, g.result])).toEqual([
			["2026-02-14", "a", null],
			["2026-02-21", "x", "L"],
			["2026-03-01", null, null],
		]);
		expect(out[1].opponent.id).toBe("adams-m");
	});
	test("fills lax.com's unmatched row instead of adding a second one", () => {
		const out = mergeOtherDivisionFinals(
			[row("2026-02-22", "ADAMS-ST")],
			"colorado-col",
			[final("x", "2026-02-21", side("colorado-col", 11), side("adams-st", 8))],
			() => null,
		);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({
			date: "2026-02-22",
			gameId: "x",
			final: true,
			score: { us: 11, them: 8 },
			result: "W",
			opponent: { seoName: "adams-st" },
		});
	});
});
