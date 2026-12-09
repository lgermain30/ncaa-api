import type { SchoolEvent } from "./schoolschedule";
import type { Sport } from "./teams";

/*
 * Schedules a school has announced (release graphic, press release) before
 * its Sidearm schedule page lists every game. Games on the school's page win
 * on the same date, so these entries fade out once the site catches up.
 */
const POSTED: Record<string, SchoolEvent[]> = {};

export function withPostedSchedule(
	sport: Sport,
	teamId: string,
	season: string,
	events: SchoolEvent[],
	table: Record<string, SchoolEvent[]> = POSTED,
): SchoolEvent[] {
	const posted = table[`${sport}:${teamId}:${season}`] ?? [];
	const dates = new Set(events.map((e) => e.date));
	return [...events, ...posted.filter((e) => !dates.has(e.date))];
}
