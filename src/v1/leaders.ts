import { parseHTML } from "linkedom";
import { TieredCache } from "../cache";
import { listFinalsWithBoxscores, type StoredFinalBox } from "../store";
import { UpstreamError, upstreamFetch } from "../upstream";
import { boxscoreIsBlank } from "./pbpbox";
import type { Served } from "./service";
import { nameKey } from "./teams";
import type { V1PlayerLine } from "./types";

/**
 * Season player leaderboards built NCAA-first, the same way the website's
 * cln-teams plugin builds them: NCAA's official season totals from ncaa.com
 * where NCAA ranks the player, our stored NCAA box scores for everyone else.
 * ncaa.com totals lag ("Through games <date>"), so box-score lines from games
 * after that date are added on top, which keeps leaders current within minutes
 * of a final instead of waiting for NCAA's next update.
 */

type OfficialField =
	| "goals"
	| "assists"
	| "shots"
	| "groundBalls"
	| "causedTurnovers"
	| "drawControls"
	| "faceoffsWon"
	| "faceoffsTaken"
	| "saves"
	| "goalsAllowed"
	| "minutes";

interface Category {
	seq: number;
	/** ncaa.com column key (see headerKey) → our field */
	map: Record<string, OfficialField>;
}

const GOALIE: Category["map"] = {
	saves: "saves",
	goals_allowed: "goalsAllowed",
	min_played: "minutes",
};

export const CATEGORIES: Record<string, Category[]> = {
	"lacrosse-men": [
		{ seq: 221, map: { goals: "goals", assists: "assists" } },
		{ seq: 562, map: { shots: "shots" } },
		{ seq: 227, map: { ground_balls: "groundBalls" } },
		{ seq: 560, map: { ct: "causedTurnovers" } },
		{ seq: 410, map: { fos_won: "faceoffsWon", fos_taken: "faceoffsTaken" } },
		{ seq: 224, map: GOALIE },
	],
	"lacrosse-women": [
		{ seq: 334, map: { goals: "goals", assists: "assists" } },
		{ seq: 1161, map: { shots: "shots" } },
		{ seq: 263, map: { ground_balls: "groundBalls" } },
		{ seq: 261, map: { caused_tos: "causedTurnovers" } },
		{ seq: 260, map: { draw_controls: "drawControls" } },
		{ seq: 242, map: GOALIE },
	],
};

/** Box-score line field that extends each official field past its date. */
const LINE_FIELD: Record<OfficialField, keyof V1PlayerLine | null> = {
	goals: "goals",
	assists: "assists",
	shots: "shots",
	groundBalls: "groundBalls",
	causedTurnovers: "causedTurnovers",
	drawControls: "drawControls",
	faceoffsWon: "faceoffsWon",
	faceoffsTaken: "faceoffsTaken",
	saves: "saves",
	goalsAllowed: "goalsAllowed",
	minutes: null,
};

export interface OfficialRow {
	name: string;
	seoName: string;
	team: string;
	position: string;
	games: number | null;
	gamesThrough: string | null;
	stats: Partial<Record<OfficialField, number>>;
	/** ncaa.com "Through games" date (YYYY-MM-DD) of each field's category */
	through: Partial<Record<OfficialField, string>>;
}

export interface OfficialStats {
	through: string | null;
	categories: number;
	rows: OfficialRow[];
}

export interface StatPage {
	through: string | null;
	rows: {
		name: string;
		seoName: string;
		team: string;
		position: string;
		cells: Record<string, string>;
	}[];
}

const MONTHS = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
];

function isoDate(text: string): string | null {
	const m = text.match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
	const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
	if (!m || month < 0) return null;
	return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

export function headerKey(label: string): string {
	return label
		.toLowerCase()
		.replace(/\.$/, "")
		.trim()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_|_$/g, "");
}

export function parseStatPage(html: string): StatPage {
	const { document } = parseHTML(html);
	const desc =
		document.querySelector(".stats-header__lower__desc")?.textContent ?? "";
	const throughText = desc.split(/Through games/i)[1];
	const through = throughText ? isoDate(throughText) : null;
	const table =
		document.querySelector("main table") ?? document.querySelector("table");
	if (!table) return { through, rows: [] };
	const keys = [...table.querySelectorAll("thead th")].map((th) =>
		headerKey(th.textContent ?? ""),
	);
	const rows: StatPage["rows"] = [];
	for (const tr of table.querySelectorAll("tbody tr")) {
		const tds = [...tr.querySelectorAll("td")];
		const cells: Record<string, string> = {};
		keys.forEach((k, i) => {
			cells[k] = tds[i]?.textContent?.trim() ?? "";
		});
		const teamCell = tds[keys.indexOf("team")];
		const href = teamCell?.querySelector("a")?.getAttribute("href") ?? "";
		const seoName = href.match(/\/schools\/([^/?#]+)/)?.[1] ?? "";
		if (!cells.name || !seoName) continue;
		rows.push({
			name: cells.name,
			seoName,
			team: cells.team ?? "",
			position: cells.position ?? "",
			cells,
		});
	}
	return { through, rows };
}

const num = (s: string | undefined) => {
	const n = Number((s ?? "").replace(/,/g, ""));
	return s && Number.isFinite(n) ? n : null;
};

const UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const MAX_PAGES = 20;

async function fetchCategory(
	sport: string,
	division: string,
	season: string,
	seq: number,
): Promise<StatPage> {
	// ncaa.com labels a spring season by the year it starts in.
	const base = `https://www.ncaa.com/stats/${sport}/${division}/${Number(season) - 1}/individual/${seq}`;
	const out: StatPage = { through: null, rows: [] };
	let firstOfLast = "";
	for (let page = 1; page <= MAX_PAGES; page++) {
		const url = page === 1 ? base : `${base}/p${page}`;
		const res = await upstreamFetch(url, { headers: { "user-agent": UA } });
		if (res.status === 404) break;
		if (!res.ok)
			throw new UpstreamError(
				`ncaa.com stats HTTP ${res.status}`,
				url,
				res.status,
			);
		const parsed = parseStatPage(await res.text());
		if (page === 1) out.through = parsed.through;
		const first = parsed.rows[0];
		const firstKey = first ? `${first.name}|${first.seoName}` : "";
		if (!first || firstKey === firstOfLast) break;
		firstOfLast = firstKey;
		out.rows.push(...parsed.rows);
	}
	return out;
}

/** Full-name key: siblings on one roster often share a first initial. */
function playerKey(seoName: string, name: string): string {
	return `${seoName}|${letters(name)}`;
}

/** Merge category tables into one official row per player. */
export function mergeOfficial(
	sport: string,
	pages: { seq: number; page: StatPage }[],
): OfficialStats {
	const cats = CATEGORIES[sport] ?? [];
	const byKey = new Map<string, OfficialRow>();
	let through: string | null = null;
	for (const { seq, page } of pages) {
		const cat = cats.find((c) => c.seq === seq);
		if (!cat) continue;
		if (page.through && (!through || page.through < through))
			through = page.through;
		for (const r of page.rows) {
			const key = playerKey(r.seoName, r.name);
			let row = byKey.get(key);
			if (!row) {
				row = {
					name: r.name,
					seoName: r.seoName,
					team: r.team,
					position: r.position,
					games: null,
					gamesThrough: null,
					stats: {},
					through: {},
				};
				byKey.set(key, row);
			}
			const games = num(r.cells.games);
			if (games !== null && (row.games === null || games > row.games)) {
				row.games = games;
				row.gamesThrough = page.through;
			}
			for (const [col, field] of Object.entries(cat.map)) {
				const v = num(r.cells[col]);
				if (v === null) continue;
				row.stats[field] = v;
				if (page.through) row.through[field] = page.through;
			}
		}
	}
	return { through, categories: pages.length, rows: [...byKey.values()] };
}

export interface V1LeaderRow {
	seoName: string;
	teamId: string | null;
	team: string;
	name: string;
	firstName: string;
	lastName: string;
	number: number | null;
	position: string;
	gamesPlayed: number;
	gamesStarted: number;
	goals: number;
	assists: number;
	points: number;
	shots: number;
	shotsOnGoal: number;
	groundBalls: number;
	turnovers: number;
	causedTurnovers: number;
	drawControls: number;
	faceoffsWon: number | null;
	faceoffsTaken: number | null;
	isGoalie: boolean;
	saves: number | null;
	goalsAllowed: number | null;
	minutes: number | null;
	/** "ncaa-official" when any total comes from ncaa.com, else "box-scores" */
	source: "ncaa-official" | "box-scores";
	/** box-score games added on top of the official totals */
	addedGames: number;
}

export interface V1Leaders {
	sport: string;
	division: string;
	season: string;
	officialThrough: string | null;
	officialError: string | null;
	finals: number;
	boxScores: number;
	players: V1LeaderRow[];
}

interface Acc {
	row: V1LeaderRow;
	games: { date: string; line: V1PlayerLine; played: boolean }[];
}

const add = (a: number | null, b: number | null | undefined) =>
	b == null ? a : (a ?? 0) + b;

function letters(name: string): string {
	return name
		.toLowerCase()
		.replace(/\([^)]*\)/g, "")
		.replace(/[^a-z0-9]/g, "");
}

function levenshtein(a: string, b: string): number {
	const d = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let prev = d[0];
		d[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const tmp = d[j];
			d[j] = Math.min(
				d[j] + 1,
				d[j - 1] + 1,
				prev + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			prev = tmp;
		}
	}
	return d[b.length];
}

/**
 * Pure: season leaderboard rows from stored finals + official ncaa.com totals.
 */
export function buildLeaders(
	finals: StoredFinalBox[],
	official: OfficialStats | null,
): { players: V1LeaderRow[]; boxScores: number } {
	const accs = new Map<string, Acc>();
	let boxScores = 0;
	for (const { game, box } of finals) {
		if (!box || boxscoreIsBlank(box)) continue;
		boxScores++;
		for (const side of [game.home, game.away]) {
			for (const p of box.players) {
				if (!side.id || p.teamId !== side.id) continue;
				const key = playerKey(side.seoName, p.name);
				let acc = accs.get(key);
				if (!acc) {
					acc = {
						row: {
							seoName: side.seoName,
							teamId: side.id,
							team: side.shortName || side.name,
							name: p.name,
							firstName: p.firstName,
							lastName: p.lastName,
							number: p.number,
							position: p.position,
							gamesPlayed: 0,
							gamesStarted: 0,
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
							isGoalie: false,
							saves: null,
							goalsAllowed: null,
							minutes: null,
							source: "box-scores",
							addedGames: 0,
						},
						games: [],
					};
					accs.set(key, acc);
				}
				const r = acc.row;
				// some stored boxes flag a starter as not participating
				const played = p.played !== false || p.starter === true;
				if (played) r.gamesPlayed++;
				if (p.starter) r.gamesStarted++;
				r.goals += p.goals;
				r.assists += p.assists;
				r.shots += p.shots;
				r.shotsOnGoal += p.shotsOnGoal;
				r.groundBalls += p.groundBalls;
				r.turnovers += p.turnovers;
				r.causedTurnovers += p.causedTurnovers;
				r.drawControls += p.drawControls;
				r.faceoffsWon = add(r.faceoffsWon, p.faceoffsWon);
				r.faceoffsTaken = add(r.faceoffsTaken, p.faceoffsTaken);
				r.saves = add(r.saves, p.saves);
				r.goalsAllowed = add(r.goalsAllowed, p.goalsAllowed);
				if (p.isGoalie) r.isGoalie = true;
				if (p.number != null) r.number = p.number;
				if (p.position) r.position = p.position;
				acc.games.push({ date: game.date, line: p, played });
			}
		}
	}

	const byTeam = new Map<string, Acc[]>();
	for (const acc of accs.values()) {
		const list = byTeam.get(acc.row.seoName) ?? [];
		list.push(acc);
		byTeam.set(acc.row.seoName, list);
	}

	for (const o of official?.rows ?? []) {
		let acc = accs.get(playerKey(o.seoName, o.name));
		if (!acc) {
			const team = byTeam.get(o.seoName) ?? [];
			const unique = (list: Acc[]) => (list.length === 1 ? list[0] : undefined);
			// nicknames (Joe/Joey) when only one player fits; then spelling
			// variants (transposed letters, punctuation)
			const want = letters(o.name);
			const key = nameKey(o.name);
			acc =
				(key
					? unique(team.filter((a) => nameKey(a.row.name) === key))
					: undefined) ??
				unique(
					team.filter((a) => {
						const have = letters(a.row.name);
						return have[0] === want[0] && levenshtein(have, want) <= 2;
					}),
				);
		}
		if (!acc) {
			const [first = "", ...rest] = o.name.trim().split(/\s+/);
			acc = {
				row: {
					seoName: o.seoName,
					teamId: null,
					team: o.team,
					name: o.name,
					firstName: first,
					lastName: rest.join(" "),
					number: null,
					position: o.position,
					gamesPlayed: 0,
					gamesStarted: 0,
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
					isGoalie: false,
					saves: null,
					goalsAllowed: null,
					minutes: null,
					source: "box-scores",
					addedGames: 0,
				},
				games: [],
			};
			accs.set(playerKey(o.seoName, o.name), acc);
		}
		const r = acc.row;
		// NCAA's stats pages carry the properly cased name
		if (r.teamId && r.name !== o.name) {
			const [first = "", ...rest] = o.name.trim().split(/\s+/);
			r.name = o.name;
			r.firstName = first;
			r.lastName = rest.join(" ");
		}
		for (const [f, value] of Object.entries(o.stats) as [
			OfficialField,
			number,
		][]) {
			const through = o.through[f];
			const lineField = LINE_FIELD[f];
			let total = value;
			if (through && lineField)
				for (const g of acc.games)
					if (g.date > through) total += Number(g.line[lineField] ?? 0);
			(r as unknown as Record<string, number>)[f] = total;
			r.source = "ncaa-official";
		}
		if (o.games !== null) {
			const through = o.gamesThrough;
			const after = through
				? acc.games.filter((g) => g.played && g.date > through)
				: [];
			r.gamesPlayed = o.games + after.length;
			r.addedGames = after.length;
		}
		if (o.stats.saves !== undefined) r.isGoalie = true;
	}

	const players = [...accs.values()].map(({ row }) => ({
		...row,
		points: row.goals + row.assists,
	}));
	players.sort(
		(a, b) => b.points - a.points || a.lastName.localeCompare(b.lastName),
	);
	return { players, boxScores };
}

const officialCache = new TieredCache(
	"ncaa-official-stats",
	6 * 60 * 60 * 1000,
);
const leadersCache = new TieredCache("ncaa-leaders", 10 * 60 * 1000);

async function getOfficial(
	sport: string,
	division: string,
	season: string,
): Promise<{ stats: OfficialStats | null; error: string | null }> {
	const key = `${sport}/${division}/${season}`;
	const cached = (officialCache.get(key) ??
		(await officialCache.getShared(key))) as OfficialStats | undefined;
	if (cached) return { stats: cached, error: null };
	const pages: { seq: number; page: StatPage }[] = [];
	const errors: string[] = [];
	for (const cat of CATEGORIES[sport] ?? []) {
		try {
			pages.push({
				seq: cat.seq,
				page: await fetchCategory(sport, division, season, cat.seq),
			});
		} catch (err) {
			errors.push(`${cat.seq}: ${String(err)}`);
		}
	}
	if (errors.length) {
		// Never mix a partial official set with box totals; fall back to the
		// last complete copy, else box scores only.
		const stale = (await officialCache.getStale(key))?.value as
			| OfficialStats
			| undefined;
		return { stats: stale ?? null, error: errors.join("; ") };
	}
	const stats = mergeOfficial(sport, pages);
	officialCache.set(key, stats);
	return { stats, error: null };
}

export async function getLeaders(
	sport: string,
	division: string,
	season: string,
): Promise<Served<V1Leaders>> {
	const key = `${sport}/${division}/${season}`;
	const fresh = (leadersCache.get(key) ??
		(await leadersCache.getShared(key))) as V1Leaders | undefined;
	if (fresh)
		return { data: fresh, updatedAt: new Date().toISOString(), stale: false };
	const [finals, official] = await Promise.all([
		listFinalsWithBoxscores(
			sport,
			division,
			`${season}-01-01`,
			`${season}-12-31`,
		),
		getOfficial(sport, division, season),
	]);
	const { players, boxScores } = buildLeaders(finals, official.stats);
	const data: V1Leaders = {
		sport,
		division,
		season,
		officialThrough: official.stats?.through ?? null,
		officialError: official.error,
		finals: finals.length,
		boxScores,
		players,
	};
	leadersCache.set(key, data);
	return { data, updatedAt: new Date().toISOString(), stale: false };
}
