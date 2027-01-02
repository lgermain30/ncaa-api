import { describe, expect, test } from "bun:test";
import { buildPreseasonSchedule } from "../src/v1/preseason";
import { isPreviewId } from "../src/v1/preview";
import type { V1TeamSummary } from "../src/v1/teams";

const TEAMS: V1TeamSummary[] = [
	{
		id: "duke",
		name: "Duke",
		seoName: "duke",
		conference: "Atlantic Coast",
		wins: 0,
		losses: 0,
		rank: null,
	},
	{
		id: "richmond",
		name: "Richmond",
		seoName: "richmond",
		conference: "Atlantic 10",
		wins: 0,
		losses: 0,
		rank: null,
	},
	{
		id: "virginia",
		name: "Virginia",
		seoName: "virginia",
		conference: "Atlantic Coast",
		wins: 0,
		losses: 0,
		rank: null,
	},
];

describe("buildPreseasonSchedule", () => {
	test("deduplicates home and away views, preferring home team venue/time/tv", () => {
		const { byDate, days } = buildPreseasonSchedule(
			"lacrosse-men",
			"d1",
			"2027",
			TEAMS,
			[
				{
					teamId: "richmond",
					events: [
						{
							date: "2027-02-06",
							time: "12:00 AM",
							tv: "ACCNX",
							venue: null,
							city: "Durham, NC",
							at: "A",
							opponent: "Duke",
						},
					],
				},
				{
					teamId: "duke",
					events: [
						{
							date: "2027-02-06",
							time: "12:30 PM",
							tv: null,
							venue: "Koskinen Stadium",
							city: "Durham, NC",
							at: "H",
							opponent: "Richmond",
						},
					],
				},
			],
		);

		expect(days).toEqual({ "2027-02-06": 1 });
		const games = byDate.get("2027-02-06") ?? [];
		expect(games).toHaveLength(1);
		const g = games[0];
		expect(isPreviewId(g.id)).toBe(true);
		expect(g.id).toBe("preview:lacrosse-men:d1:2027-02-06:duke:richmond");
		expect(g.home.seoName).toBe("duke");
		expect(g.away.seoName).toBe("richmond");
		expect(g.startTime).toBe("12:30 PM");
		expect(g.venue).toEqual({
			name: "Koskinen Stadium",
			city: "Durham",
			state: "NC",
		});
		// TV filled from away schedule when home left it null
		expect(g.broadcast.network).toBe("ACCNX");
	});

	test("strips 12:00 AM to TBA, filters scrimmages, and sorts timed games before TBA", () => {
		const { byDate, days } = buildPreseasonSchedule(
			"lacrosse-men",
			"d1",
			"2027",
			TEAMS,
			[
				{
					teamId: "duke",
					events: [
						{
							date: "2027-01-24",
							time: "1:00 PM",
							tv: null,
							venue: null,
							at: "H",
							opponent: "Scrimmage vs. High Point",
						},
						{
							date: "2027-02-06",
							time: "12:00 AM",
							tv: null,
							venue: null,
							at: "H",
							opponent: "Richmond",
						},
					],
				},
				{
					teamId: "virginia",
					events: [
						{
							date: "2027-02-06",
							time: "11:00 AM",
							tv: "ESPN+",
							venue: "Klockner Stadium",
							city: "Charlottesville, VA",
							at: "H",
							opponent: "Non-D1 Club",
						},
					],
				},
			],
		);

		expect(days).toEqual({ "2027-02-06": 2 });
		const games = byDate.get("2027-02-06") ?? [];
		expect(games.map((g) => g.startTime)).toEqual(["11:00 AM", "TBA"]);
		expect(games[0].away.name).toBe("Non-D1 Club");
		expect(games[1].status.display).toBe("TBA");
	});
});
