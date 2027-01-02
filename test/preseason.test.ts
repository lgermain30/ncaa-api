import { describe, expect, test } from "bun:test";
import { buildPreseasonSchedule } from "../src/v1/preseason";
import { isPreviewId } from "../src/v1/preview";
import {
	parseClassicSchedule,
	parseNuxtSchedule,
} from "../src/v1/schoolschedule";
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

	test("suppresses a matchup when either team flags it as a scrimmage or before contest window", () => {
		const { days } = buildPreseasonSchedule("lacrosse-men", "d1", "2027", TEAMS, [
			{
				teamId: "duke",
				events: [
					// Pre-window scrimmage without label
					{
						date: "2027-01-16",
						time: "1:00 PM",
						tv: null,
						venue: null,
						at: "H",
						opponent: "Richmond",
					},
					// Jan 30 scrimmage tagged only on Duke's side
					{
						date: "2027-01-30",
						time: "12:00 PM",
						tv: null,
						venue: null,
						at: "H",
						opponent: "Virginia",
						exhibition: true,
					},
				],
			},
			{
				teamId: "virginia",
				events: [
					// Opponent forgot the scrimmage tag
					{
						date: "2027-01-30",
						time: "12:00 PM",
						tv: null,
						venue: null,
						at: "A",
						opponent: "Duke",
					},
					// Official opener
					{
						date: "2027-02-06",
						time: "12:00 PM",
						tv: null,
						venue: null,
						at: "H",
						opponent: "Richmond",
					},
					// Cross-division untagged scrimmage (only D2 opponent tagged it)
					{
						date: "2027-01-30",
						time: "2:00 PM",
						tv: null,
						venue: null,
						at: "H",
						opponent: "Lenoir-Rhyne",
					},
				],
			},
			{
				// Cross-division D2 team not in TEAMS, using prefixed label
				teamId: "lenoir-rhyne",
				events: [
					{
						date: "2027-01-30",
						time: "2:00 PM",
						tv: null,
						venue: null,
						at: "A",
						opponent: "Scrimmage vs. Virginia",
					},
				],
			},
		]);

		expect(days).toEqual({ "2027-02-06": 1 });
	});

	test("parsers flag Sidearm Nuxt type=S/promotion=Scrimmage and Classic SCRIMMAGE, keeping Alumni Day", () => {
		const nuxtHtml = `<script id="__NUXT_DATA__">${JSON.stringify([
			{
				date: 1,
				time: 2,
				tbd: 3,
				opponent: 4,
				media: 6,
				facility: 7,
				location: 8,
				location_indicator: 9,
				type: 10,
				promotion: 11,
				event_name: 12,
			},
			"2027-01-30T12:00:00",
			"12:00 PM",
			false,
			{ title: 5 },
			"High Point",
			{ tv: 12 },
			{ title: 12 },
			"Durham, NC",
			"H",
			"S",
			"Scrimmage",
			null,
		])}</script>`;
		const nuxtEvents = parseNuxtSchedule(nuxtHtml);
		expect(nuxtEvents).toHaveLength(1);
		expect(nuxtEvents?.[0]?.exhibition).toBe(true);

		const classicHtml = `<ul>
			<li class="sidearm-schedule-game sidearm-schedule-home-game">
				<div class="sidearm-schedule-game-opponent-date"><span>Jan 30 (Sat)</span><span>12:00 PM</span></div>
				<div class="sidearm-schedule-game-promotion-name">SCRIMMAGE</div>
				<div class="sidearm-schedule-game-opponent-name">Duke</div>
			</li>
			<li class="sidearm-schedule-game sidearm-schedule-home-game">
				<div class="sidearm-schedule-game-opponent-date"><span>Apr 3 (Sat)</span><span>1:00 PM</span></div>
				<div class="sidearm-schedule-game-promotion-name">Alumni Day</div>
				<div class="sidearm-schedule-game-opponent-name">Richmond</div>
			</li>
		</ul>`;
		const classicEvents = parseClassicSchedule(classicHtml, "2027");
		expect(classicEvents).toHaveLength(2);
		expect(classicEvents?.[0]?.exhibition).toBe(true);
		expect(classicEvents?.[1]?.exhibition).toBeUndefined();
	});
});
