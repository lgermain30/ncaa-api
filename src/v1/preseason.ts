import { listBiosByPrefix } from "../store";
import { withPostedSchedule } from "./postedschedules";
import { parsePreviewId, previewId } from "./preview";
import {
	matchByStateSlug,
	NOT_OFFICIAL,
	officialEvents,
	opponentName,
	type SchoolEvent,
	type StoredSchoolSchedule,
	stateHint,
} from "./schoolschedule";
import {
	type Division,
	getTeams,
	indexTeams,
	knownTime,
	resolve,
	type Sport,
	type V1TeamSummary,
} from "./teams";
import type { V1Game, V1Team } from "./types";

const PRESEASON_TTL_MS = 5 * 60 * 1000;

interface CachedSeason {
	byDate: Map<string, V1Game[]>;
	days: Record<string, number>;
	updatedAt: string;
	expiresAt: number;
}

const seasonCache = new Map<string, CachedSeason>();

export function clearPreseasonCache() {
	seasonCache.clear();
}

function slugify(name: string): string {
	return name
		.toLowerCase()
		.replace(/['’]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

function teamSide(team: V1TeamSummary | null, fallbackName: string): V1Team {
	if (team) {
		return {
			id: null,
			name: team.name,
			shortName: team.name,
			seoName: team.seoName ?? "",
			char6: "",
			color: null,
			score: null,
			rank: null,
			seed: null,
			record: null,
			conference: team.conference,
			isWinner: false,
		};
	}
	return {
		id: null,
		name: fallbackName,
		shortName: fallbackName,
		seoName: "",
		char6: "",
		color: null,
		score: null,
		rank: null,
		seed: null,
		record: null,
		conference: null,
		isWinner: false,
	};
}

function timeSortMinutes(t: string): number {
	const m = t.match(/^(\d{1,2}):(\d{2})\s*([AP])M\b/i);
	if (!m) return 24 * 60 + 1;
	let h = Number(m[1]) % 12;
	if (m[3].toUpperCase() === "P") h += 12;
	return h * 60 + Number(m[2]);
}

function venueFrom(
	venue: string | null | undefined,
	cityState: string | null | undefined,
): V1Game["venue"] {
	if (!venue && !cityState) return null;
	const [city = "", state = ""] = (cityState ?? "").split(", ");
	return { name: venue ?? "", city, state };
}

interface DraftGame {
	date: string;
	homeKey: string;
	awayKey: string;
	home: V1Team;
	away: V1Team;
	time: string | null;
	venue: string | null;
	city: string | null;
	tv: string | null;
	fromHome: boolean;
}

function resolveOpponent(
	teams: V1TeamSummary[],
	indexed: ReturnType<typeof indexTeams>,
	cleanName: string,
	rawOpponent: string,
	awayCity?: string | null,
): V1TeamSummary | null {
	const state = stateHint(rawOpponent, awayCity);
	const words = cleanName.split(" ");
	if (state) {
		for (let n = words.length; n > 0; n--) {
			const hit = matchByStateSlug(teams, words.slice(0, n).join(" "), state);
			if (hit) return teams.find((t) => t.id === hit) ?? null;
		}
	}
	for (let n = words.length; n > 0; n--) {
		const id = resolve(indexed, words.slice(0, n).join(" "));
		if (id) return teams.find((t) => t.id === id) ?? null;
	}
	return null;
}

export interface StoredScheduleRow {
	teamId: string;
	events: SchoolEvent[];
}

/**
 * Pure builder: merges stored school schedules for a sport/division/season into
 * deduplicated V1Game boards keyed by YYYY-MM-DD.
 */
/** Earliest date official NCAA regular-season contests begin (pre-window games are scrimmages). */
function earliestOfficialDate(
	sport: Sport,
	division: Division,
	season: string,
): string {
	if (sport === "lacrosse-women" && (division === "d1" || division === "d3")) {
		return `${season}-02-04`;
	}
	return `${season}-01-28`;
}

export function buildPreseasonSchedule(
	sport: Sport,
	division: Division,
	season: string,
	teams: V1TeamSummary[],
	rows: StoredScheduleRow[],
	nowIso = new Date().toISOString(),
): { byDate: Map<string, V1Game[]>; days: Record<string, number> } {
	const byId = new Map(teams.map((t) => [t.id, t]));
	const indexed = indexTeams(teams);
	const minDate = earliestOfficialDate(sport, division, season);

	// First pass: if EITHER school (including a cross-division opponent) flags a
	// date/matchup as a scrimmage or exhibition, suppress it from the board even
	// if the other school omitted the tag.
	const excluded = new Set<string>();
	for (const row of rows) {
		const all = withPostedSchedule(sport, row.teamId, season, row.events);
		for (const e of all) {
			if (!e.exhibition && !NOT_OFFICIAL.test(e.opponent)) continue;
			const stripped = e.opponent
				.replace(
					/^\s*(?:scrimmage|exhibition|play day)\s*(?:vs\.?|at|[-–—:])\s*/i,
					"",
				)
				.replace(/\s*[-–—:]\s*(?:scrimmage|exhibition|play day)\s*$/i, "");
			const oppClean = opponentName(stripped);
			if (!oppClean) continue;
			const oppTeam = resolveOpponent(
				teams,
				indexed,
				oppClean,
				stripped,
				e.at === "A" ? e.city : null,
			);
			const oppKey = oppTeam?.id ?? slugify(oppClean);
			if (!oppKey || oppKey === row.teamId) continue;
			excluded.add(`${e.date}|${[row.teamId, oppKey].sort().join("|")}`);
		}
	}

	const drafts = new Map<string, DraftGame>();

	for (const row of rows) {
		const me = byId.get(row.teamId);
		if (!me) continue;
		const events = officialEvents(
			withPostedSchedule(sport, row.teamId, season, row.events),
			season,
		);
		for (const e of events) {
			if (e.date < minDate) continue;
			const oppClean = opponentName(e.opponent);
			if (!oppClean) continue;
			const oppTeam = resolveOpponent(
				teams,
				indexed,
				oppClean,
				e.opponent,
				e.at === "A" ? e.city : null,
			);
			const oppKey = oppTeam?.id ?? slugify(oppClean);
			if (!oppKey || oppKey === me.id) continue;

			const isAway = e.at === "A";
			const fromHome = e.at === "H";
			const homeKey = isAway ? oppKey : me.id;
			const awayKey = isAway ? me.id : oppKey;
			const home = isAway ? teamSide(oppTeam, oppClean) : teamSide(me, me.name);
			const away = isAway ? teamSide(me, me.name) : teamSide(oppTeam, oppClean);
			const time = knownTime(e.time);
			const venue = e.venue ?? null;
			const city = e.city ?? null;
			const tv = e.tv ?? null;

			const dedupKey = `${e.date}|${[homeKey, awayKey].sort().join("|")}`;
			if (excluded.has(dedupKey)) continue;
			const existing = drafts.get(dedupKey);
			if (!existing) {
				drafts.set(dedupKey, {
					date: e.date,
					homeKey,
					awayKey,
					home,
					away,
					time,
					venue,
					city,
					tv,
					fromHome,
				});
			} else if (fromHome && !existing.fromHome) {
				// Home school's schedule is authoritative for orientation, venue, time, TV.
				drafts.set(dedupKey, {
					date: e.date,
					homeKey,
					awayKey,
					home: home.seoName ? home : existing.home,
					away: away.seoName ? away : existing.away,
					time: time ?? existing.time,
					venue: venue ?? existing.venue,
					city: city ?? existing.city,
					tv: tv ?? existing.tv,
					fromHome: true,
				});
			} else {
				existing.time = existing.time ?? time;
				existing.venue = existing.venue ?? venue;
				existing.city = existing.city ?? city;
				existing.tv = existing.tv ?? tv;
			}
		}
	}

	const byDate = new Map<string, V1Game[]>();
	for (const d of drafts.values()) {
		const startTime = d.time ?? "TBA";
		const game: V1Game = {
			id: previewId(sport, division, d.date, d.homeKey, d.awayKey),
			sport,
			division,
			date: d.date,
			startEpoch: null,
			startTime,
			status: {
				state: "pre",
				period: "",
				clock: "",
				display: startTime,
				finalMessage: "",
			},
			home: d.home,
			away: d.away,
			linescore: [],
			linescoreSource: "ncaa",
			venue: venueFrom(d.venue, d.city),
			broadcast: { network: d.tv, liveVideo: false },
			attendance: null,
			bracket: null,
			links: { ncaa: null },
			detailed: false,
			updatedAt: nowIso,
		};
		const list = byDate.get(d.date);
		if (list) list.push(game);
		else byDate.set(d.date, [game]);
	}

	const days: Record<string, number> = {};
	for (const [date, list] of byDate.entries()) {
		list.sort((a, b) => {
			const diff = timeSortMinutes(a.startTime) - timeSortMinutes(b.startTime);
			return diff !== 0 ? diff : a.home.name.localeCompare(b.home.name);
		});
		days[date] = list.length;
	}
	return { byDate, days };
}

async function getPreseasonSeason(
	sport: Sport,
	division: Division,
	season: string,
): Promise<CachedSeason> {
	const cacheKey = `${sport}:${division}:${season}`;
	const now = Date.now();
	const cached = seasonCache.get(cacheKey);
	if (cached && now < cached.expiresAt) return cached;

	const prefix = `sched:${sport}:`;
	const suffix = `:${season}`;
	const [{ data: teams }, bioRows] = await Promise.all([
		getTeams(sport, division),
		listBiosByPrefix<StoredSchoolSchedule>(prefix),
	]);
	const rows: StoredScheduleRow[] = [];
	for (const row of bioRows) {
		if (!row.key.endsWith(suffix) || !row.data?.events?.length) continue;
		const teamId = row.key.slice(prefix.length, row.key.length - suffix.length);
		if (teamId) rows.push({ teamId, events: row.data.events });
	}
	const updatedAt = new Date(now).toISOString();
	const { byDate, days } = buildPreseasonSchedule(
		sport,
		division,
		season,
		teams,
		rows,
		updatedAt,
	);
	const entry: CachedSeason = {
		byDate,
		days,
		updatedAt,
		expiresAt: now + PRESEASON_TTL_MS,
	};
	seasonCache.set(cacheKey, entry);
	return entry;
}

export async function getPreseasonGames(
	sport: Sport,
	division: Division,
	date: string,
): Promise<{ games: V1Game[]; updatedAt: string }> {
	const season = date.slice(0, 4);
	const s = await getPreseasonSeason(sport, division, season);
	return { games: s.byDate.get(date) ?? [], updatedAt: s.updatedAt };
}

export async function getPreseasonDays(
	sport: Sport,
	division: Division,
	season: string,
): Promise<Record<string, number>> {
	const s = await getPreseasonSeason(sport, division, season);
	return s.days;
}

export async function getPreseasonGameById(id: string): Promise<V1Game | null> {
	const parsed = parsePreviewId(id);
	if (!parsed) return null;
	const { games } = await getPreseasonGames(
		parsed.sport,
		parsed.division,
		parsed.date,
	);
	return (
		games.find((g) => g.id === id) ??
		games.find((g) => {
			const p = parsePreviewId(g.id);
			return (
				p !== null &&
				((p.homeId === parsed.homeId && p.awayId === parsed.awayId) ||
					(p.homeId === parsed.awayId && p.awayId === parsed.homeId))
			);
		}) ??
		null
	);
}
