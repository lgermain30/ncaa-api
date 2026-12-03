import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetStore } from "../src/store";
import { classify, flushUsage, recordUsage, usageReport } from "../src/v1/usage";

const req = (device: string, app = "ios/1.2.0") =>
	new Request("http://x/", { headers: { "x-cln-device": device, "x-cln-app": app } });

describe("v1 app usage", () => {
	beforeEach(() => resetStore());
	afterEach(() => resetStore());

	test("classify maps /v1 paths to screens", () => {
		expect(classify("/v1/team/lacrosse-men/d1/syracuse")).toEqual({ kind: "team", target: "lacrosse-men/d1/syracuse" });
		expect(classify("/v1/teams/lacrosse-men/d1/duke%00x")).toEqual({ kind: "team", target: "lacrosse-men/d1/dukex" });
		expect(classify("/v1/teams/lacrosse-men/d1/st.%20john's?season=2027")).toEqual({ kind: "team", target: "lacrosse-men/d1/st. john's" });
		expect(classify("/v1/game/123/boxscore")).toEqual({ kind: "boxscore", target: "123" });
		expect(classify("/v1/games/lacrosse-women/d3/2026-03-01")).toEqual({ kind: "games", target: "lacrosse-women/d3" });
		expect(classify("/v1/status")).toBeNull();
	});

	test("counts devices per day and ranks teams; website requests are ignored", async () => {
		const now = new Date("2026-03-01T18:00:00Z");
		recordUsage(req("a"), "/v1/team/lacrosse-men/d1/syracuse", now);
		recordUsage(req("a"), "/v1/team/lacrosse-men/d1/syracuse", now);
		recordUsage(req("b", "android/1.2.0"), "/v1/team/lacrosse-men/d1/duke", now);
		recordUsage(req("b", "android/1.2.0"), "/v1/game/55", now);
		recordUsage(new Request("http://x/"), "/v1/live", now);
		await flushUsage();
		const r = await usageReport(7, now);
		expect(r.totals).toEqual({ devices: 2, requests: 4 });
		expect(r.daily).toEqual([{ day: "2026-03-01", devices: 2, requests: 4 }]);
		expect(r.topTeams[0]).toEqual({ target: "lacrosse-men/d1/syracuse", devices: 1, requests: 2 });
		expect(r.platforms.map((p) => p.platform).sort()).toEqual(["android", "ios"]);
		expect(r.topGames).toEqual([{ target: "55", devices: 1, requests: 1 }]);
		expect(r.hourly).toEqual([{ hour: 13, devices: 2, requests: 4 }]);
	});
});
