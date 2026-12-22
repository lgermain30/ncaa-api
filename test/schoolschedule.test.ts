import { describe, expect, test } from "bun:test";
import {
	matchByStateSlug,
	matchEvent,
	normalizeTime,
	officialEvents,
	opponentName,
	parseClassicSchedule,
	splitStoredLocation,
	parseJsonLdSchedule,
	parseNuxtSchedule,
	patchFrom,
	stateHint,
} from "../src/v1/schoolschedule";
import type { V1Game, V1Team } from "../src/v1/types";

const nuxt = (arr: unknown[]) =>
	`<script type="application/json" id="__NUXT_DATA__">${JSON.stringify(arr)}</script>`;

describe("school schedule", () => {
	test("normalizes published times", () => {
		expect(normalizeTime("1 p.m.")).toBe("1:00 PM");
		expect(normalizeTime("4:00 PM ET")).toBe("4:00 PM ET");
		expect(normalizeTime("Noon")).toBe("12:00 PM");
		expect(normalizeTime("TBA")).toBeNull();
	});

	test("parses Sidearm nuxt events", () => {
		const html = nuxt([
			{
				date: 1,
				time: 2,
				tbd: 3,
				location_indicator: 4,
				opponent: 5,
				media: 7,
				facility: 9,
				location: 10,
			},
			"2026-02-27T16:00:00",
			"4 p.m.",
			false,
			"A",
			{ title: 6 },
			"#10/#7 Princeton",
			{ tv: 8 },
			"ESPN+",
			null,
			"Princeton, N.J.",
		]);
		expect(parseNuxtSchedule(html)).toEqual([
			{
				date: "2026-02-27",
				time: "4:00 PM",
				tv: "ESPN+",
				venue: null,
				city: "Princeton, NJ",
				at: "A",
				opponent: "#10/#7 Princeton",
			},
		]);
	});

	test("parses classic Sidearm rows", () => {
		const html = `<li class="sidearm-schedule-game sidearm-schedule-home-game">
			<div class="sidearm-schedule-game-opponent-date"><span>Feb 25 (Wed)</span><span>3:00 PM</span></div>
			<div class="sidearm-schedule-game-opponent-name"><a>Temple </a></div>
			<div class="sidearm-schedule-game-location"><span>Franklin Field</span></div>
			<span class="sidearm-schedule-game-coverage-tv-content"> ESPN+ </span></li>`;
		expect(parseClassicSchedule(html, "2026")).toEqual([
			{
				date: "2026-02-25",
				time: "3:00 PM",
				tv: "ESPN+",
				venue: "Franklin Field",
				at: "H",
				opponent: "Temple",
			},
		]);
	});

	test("fills only what NCAA left blank", () => {
		const team = (name: string) => ({ name, shortName: name }) as V1Team;
		const ev = (opponent: string, extra = {}) => ({
			date: "2026-02-27",
			time: "4:00 PM",
			tv: null,
			venue: "Sherrerd Field",
			at: "H" as const,
			opponent,
			...extra,
		});
		expect(
			matchEvent([ev("Syracuse"), ev("Yale")], "2026-02-27", team("Syracuse"))
				?.opponent,
		).toBe("Syracuse");
		const game = {
			startTime: "TBA",
			venue: null,
			broadcast: { network: null, liveVideo: false },
		} as unknown as V1Game;
		expect(
			patchFrom(
				game,
				ev("Syracuse"),
				ev("Princeton", { at: "A", tv: "ESPN+" }),
			),
		).toEqual({
			network: "ESPN+",
			startTime: "4:00 PM",
			venue: { name: "Sherrerd Field", city: "", state: "" },
		});
	});

	test("dates fall ball on the season page to the year before", () => {
		const row = (d: string, opp: string) =>
			`<li class="sidearm-schedule-game sidearm-schedule-home-game"><div class="sidearm-schedule-game-opponent-date"><span>${d}</span></div><span class="sidearm-schedule-game-opponent-name">${opp}</span></li>`;
		const events = parseClassicSchedule(
			row("Oct 3 (Sat)", "Alumni Game") + row("Feb 6 (Sat)", "Drexel"),
			"2027",
		);
		expect(events?.map((e) => e.date)).toEqual(["2026-10-03", "2027-02-06"]);
		// 2026's page served for 2027: Feb 2 was a Monday in 2026, not 2027.
		expect(
			parseClassicSchedule(row("Feb 2 (Mon)", "Robert Morris"), "2027"),
		).toBeNull();
	});

	test("keeps only the season's official games", () => {
		const ev = (date: string, opponent: string) => ({
			date,
			time: null,
			tv: null,
			venue: null,
			at: "H" as const,
			opponent,
		});
		const kept = officialEvents(
			[
				ev("2027-02-13", "Georgetown"),
				ev("2026-10-10", "Delaware (Scrimmage)"),
				ev("2027-01-30", "Saint Joseph's (Scrimmage)"),
				ev("2027-02-06", "Drexel"),
				ev("2027-02-01", "Exhibition vs. Team USA"),
				ev("2027-05-02", "Patriot League - Quarterfinals"),
				ev("2027-05-06", "Big Ten Tournament"),
				ev("2027-05-07", "Ivy League"),
				ev("2027-05-13", "NCAA - First Round"),
				ev("2027-05-04", "TBA"),
				ev("2027-05-06", "TBD"),
				ev("2027-05-09", "Fairfield (First Round)"),
			],
			"2027",
		);
		expect(kept.map((e) => e.opponent)).toEqual([
			"Drexel",
			"Georgetown",
			"Fairfield (First Round)",
		]);
		expect(opponentName("#10/#7 Ohio State (Homecoming)")).toBe("Ohio State");
		expect(opponentName("No. 3 Duke *")).toBe("Duke");
		expect(opponentName("RV University at Albany")).toBe(
			"University at Albany",
		);
	});

	test("parses JSON-LD schedules from Sidearm Vue arrays and WMT @graph", () => {
		const sidearmVue = `<script type="application/ld+json">${JSON.stringify([
			{
				"@type": "SportsEvent",
				name: "George Mason University Vs Longwood",
				startDate: "2027-02-07T14:00:00",
				location: { name: "George Mason Stadium" },
			},
			{
				"@type": "SportsEvent",
				name: "George Mason University At Howard",
				startDate: "2027-02-28T00:00:00",
				location: { name: "Washington, D.C." },
			},
		])}</script>`;
		expect(parseJsonLdSchedule(sidearmVue, "2027")).toEqual([
			{
				date: "2027-02-07",
				time: "2:00 PM",
				tv: null,
				venue: "George Mason Stadium",
				at: "H",
				opponent: "Longwood",
			},
			{
				date: "2027-02-28",
				time: null,
				tv: null,
				venue: "Washington, D.C.",
				at: "A",
				opponent: "Howard",
			},
		]);
		expect(parseJsonLdSchedule(sidearmVue, "2026")).toBeNull();

		const wmtGraph = `<script type="application/ld+json">${JSON.stringify({
			"@graph": [
				{
					"@type": "SportsEvent",
					name: "Clemson vs. Florida State",
					startDate: "2027-04-22T23:00:00.000000Z",
					eventSchedule: {
						startDate: "2027-04-22",
						startTime: "19:00:00",
						scheduleTimezone: "America/New_York",
					},
					location: { name: "Clemson, S.C." },
				},
				{
					"@type": "Event",
					name: "Clemson at Florida",
					startDate: "2027-02-10T18:00:00.000000Z",
					eventSchedule: {
						startDate: "2027-02-10",
						startTime: "13:00:00",
						scheduleTimezone: "America/New_York",
					},
					location: { name: "Gainesville, Fla." },
				},
				{
					"@type": "Event",
					name: "Clemson vs. Florida State",
					startDate: "2027-04-22T23:00:00.000000Z",
					eventSchedule: {
						startDate: "2027-04-22",
						startTime: "19:00:00",
						scheduleTimezone: "America/New_York",
					},
					location: { name: "Clemson, S.C." },
				},
			],
		})}</script>`;
		expect(parseJsonLdSchedule(wmtGraph)).toEqual([
			{
				date: "2027-04-22",
				time: "7:00 PM",
				tv: null,
				venue: "Clemson, S.C.",
				at: "H",
				opponent: "Florida State",
			},
			{
				date: "2027-02-10",
				time: "1:00 PM",
				tv: null,
				venue: "Gainesville, Fla.",
				at: "A",
				opponent: "Florida",
			},
		]);
	});
});

describe("posted schedules", () => {
	test("fill games the school's page doesn't list yet", async () => {
		const { withPostedSchedule } = await import("../src/v1/postedschedules");
		const table = {
			"lacrosse-men:sample:2027": [
				{
					date: "2027-02-06",
					time: null,
					tv: null,
					venue: null,
					at: "H" as const,
					opponent: "Bryant",
				},
				{
					date: "2027-03-20",
					time: null,
					tv: null,
					venue: "St. Anne's-Belfield",
					at: "N" as const,
					opponent: "North Carolina",
				},
				{
					date: "2027-03-27",
					time: null,
					tv: null,
					venue: null,
					at: "H" as const,
					opponent: "Rutgers",
				},
			],
		};
		const site = [
			{
				date: "2027-03-27",
				time: "1:00 PM",
				tv: "BTN+",
				venue: "Ohio State Lacrosse Stadium",
				at: "H" as const,
				opponent: "Rutgers",
			},
		];
		const all = officialEvents(
			withPostedSchedule("lacrosse-men", "sample", "2027", site, table),
			"2027",
		);
		expect(all.length).toBe(3);
		expect(all[0].opponent).toBe("Bryant");
		expect(all.find((e) => e.date === "2027-03-27")?.tv).toBe("BTN+");
		expect(all.find((e) => e.date === "2027-03-20")?.at).toBe("N");
		expect(
			withPostedSchedule("lacrosse-men", "syracuse", "2027", [], table),
		).toEqual([]);
	});
});

describe("parseClassicSchedule location", () => {
	const row = (loc: string) => `<li class="sidearm-schedule-game sidearm-schedule-home-game">
		<div class="sidearm-schedule-game-opponent-date"><span>Feb 13 (Sat)</span><span>1:00 PM</span></div>
		<div class="sidearm-schedule-game-opponent-name"><a>Dickinson</a></div>
		<div class="sidearm-schedule-game-location">${loc}<div class="sidearm-schedule-game-opponent-promotion"><span>Promo</span></div></div></li>`;
	test("city first, facility second", () => {
		expect(parseClassicSchedule(row('<span>Gettysburg, PA</span> <span><a href="/f">Shirk Field at Musselman Stadium</a></span>'), "2027")?.[0]).toMatchObject({
			venue: "Shirk Field at Musselman Stadium",
			city: "Gettysburg, PA",
		});
	});
	test("a lone City, ST is the city, not the venue", () => {
		const e = parseClassicSchedule(row("<span>Owings Mills, MD</span>"), "2027")?.[0];
		expect(e?.venue).toBeNull();
		expect(e?.city).toBe("Owings Mills, MD");
	});
	test("a lone facility stays the venue", () => {
		const e = parseClassicSchedule(row("<span>Franklin Field</span>"), "2027")?.[0];
		expect(e?.venue).toBe("Franklin Field");
		expect(e?.city).toBeUndefined();
	});
});

describe("splitStoredLocation", () => {
	const base = { date: "2027-02-13", time: null, tv: null, at: "A" as const, opponent: "Binghamton" };
	test("a stored City, St. venue becomes the city", () => {
		expect(splitStoredLocation({ ...base, venue: "Vestal, N.Y." })).toMatchObject({ venue: null, city: "Vestal, NY" });
	});
	test("a facility and an existing city are untouched", () => {
		expect(splitStoredLocation({ ...base, venue: "UMBC Stadium" }).venue).toBe("UMBC Stadium");
		expect(splitStoredLocation({ ...base, venue: "Garber Field, Turf 2" }).venue).toBe("Garber Field, Turf 2");
		const both = { ...base, venue: "Wilson Field", city: "Lexington, VA" };
		expect(splitStoredLocation(both)).toBe(both);
	});
	test("a stored venue that repeats the city is dropped", () => {
		expect(splitStoredLocation({ ...base, venue: "Gettysburg, Pa.", city: "Gettysburg, PA" })).toMatchObject({ venue: null, city: "Gettysburg, PA" });
	});
});

describe("stateHint", () => {
	test("extracts state from parenthetical, full state name, or away city", () => {
		expect(stateHint("St. Mary's (Md.)")).toBe("MD");
		expect(stateHint("St. Mary's College of Maryland")).toBe("MD");
		expect(stateHint("St. Mary's", "St. Mary's City, MD")).toBe("MD");
		expect(stateHint("St. Mary's", null)).toBeNull();
	});
	test("matchByStateSlug picks st-marys-md-w over st-marys-in-w", () => {
		const teams = [{ id: "st-marys-in-w" }, { id: "st-marys-md-w" }];
		expect(matchByStateSlug(teams, "St. Mary's", "MD")).toBe("st-marys-md-w");
		expect(matchByStateSlug(teams, "St. Mary's", "IN")).toBe("st-marys-in-w");
		expect(matchByStateSlug(teams, "Hartwick", "NY")).toBeNull();
	});
});
