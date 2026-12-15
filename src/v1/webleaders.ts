import { getLaxStats } from "../laxstats";
import { getLaxSeason, upsertLaxSeason } from "../store";
import { UpstreamError } from "../upstream";
import type { Served } from "./service";
import type { Division, Sport } from "./teams";

/**
 * Season leader boards built by the website (collegelacrossenews.com).
 *
 * The website combines NCAA box scores, NCAA official season stats,
 * stats.ncaa.org and school-site lines into its `player_season` table, which
 * is more complete than any one of those sources. After each rebuild it PUTs
 * every player row for a sport/division/season here, so the app shows the
 * same numbers as the website. Team boards still come from lax.com.
 *
 * Rollback: LEADERBOARD_SOURCE=laxcom serves lax.com for everything again.
 */

export interface WebLeaderPlayer {
	name: string;
	team: string;
	teamName: string;
	gamesPlayed: number;
	goals: number;
	assists: number;
	shots: number;
	groundBalls: number;
	turnovers: number;
	causedTurnovers: number;
	drawControls: number;
	faceoffsWon: number;
	faceoffsTaken: number;
	isGoalie: boolean;
	saves: number;
	goalsAllowed: number;
	source: string;
}

export interface WebLeaders {
	sport: Sport;
	division: Division;
	season: string;
	builtAt: string;
	players: WebLeaderPlayer[];
}

export type LeaderRow = Record<string, string>;
export type LeaderBoards = Record<string, LeaderRow[]>;
export type LeadersSource = "website" | "laxcom";

const BOARD_SIZE = 30;
const TEAM_BOARDS = ["offense", "defense", "goaldiff"];
const MIN_GOALIE_SHOTS = 100;
const MIN_FACEOFFS = 100;
const MIN_SHOTS = 30;

const key = (sport: string, division: string, season: string) =>
	`web-leaders:${sport}:${division}:${season}`;

const count = (v: unknown): number => {
	const n = typeof v === "string" ? Number.parseInt(v, 10) : Number(v);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function normalizeWebLeaders(raw: unknown): WebLeaders | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const sport: Sport | null =
		r.gender === "women"
			? "lacrosse-women"
			: r.gender === "men"
				? "lacrosse-men"
				: null;
	const division = text(r.division) as Division;
	const season = String(r.season ?? "");
	if (
		!sport ||
		!["d1", "d2", "d3"].includes(division) ||
		!/^\d{4}$/.test(season)
	) {
		return null;
	}
	if (!Array.isArray(r.players)) return null;
	const players: WebLeaderPlayer[] = [];
	for (const p of r.players) {
		if (!p || typeof p !== "object") continue;
		const o = p as Record<string, unknown>;
		const name = text(o.name);
		const team = text(o.team);
		if (!name || !team) continue;
		players.push({
			name,
			team,
			teamName: text(o.teamName) || team,
			gamesPlayed: count(o.gamesPlayed),
			goals: count(o.goals),
			assists: count(o.assists),
			shots: count(o.shots),
			groundBalls: count(o.groundBalls),
			turnovers: count(o.turnovers),
			causedTurnovers: count(o.causedTurnovers),
			drawControls: count(o.drawControls),
			faceoffsWon: count(o.faceoffsWon),
			faceoffsTaken: count(o.faceoffsTaken),
			isGoalie: o.isGoalie === true || o.isGoalie === 1 || o.isGoalie === "1",
			saves: count(o.saves),
			goalsAllowed: count(o.goalsAllowed),
			source: text(o.source),
		});
	}
	const builtAt = text(r.builtAt);
	return {
		sport,
		division,
		season,
		builtAt: Number.isNaN(Date.parse(builtAt))
			? new Date().toISOString()
			: builtAt,
		players,
	};
}

const boardsCache = new Map<
	string,
	{ at: number; served: Served<LeaderBoards>; source: LeadersSource }
>();
const BOARDS_TTL_MS = 60_000;

export async function ingestWebLeaders(
	body: unknown,
): Promise<{ stored: boolean; players: number; error?: string }> {
	const w = normalizeWebLeaders(body);
	if (!w) return { stored: false, players: 0, error: "invalid payload" };
	// An empty push would blank a live board; keep the previous copy instead.
	if (!w.players.length)
		return { stored: false, players: 0, error: "no players" };
	await upsertLaxSeason(key(w.sport, w.division, w.season), w);
	// The store logs write errors instead of throwing; confirm the copy landed
	// so the website records a failure and retries.
	const saved = await getWebLeaders(w.sport, w.division, w.season);
	if (
		saved?.data.builtAt !== w.builtAt ||
		saved.data.players.length !== w.players.length
	) {
		return { stored: false, players: 0, error: "store write failed" };
	}
	for (const k of boardsCache.keys()) {
		if (k.startsWith(`${key(w.sport, w.division, w.season)}:`))
			boardsCache.delete(k);
	}
	return { stored: true, players: w.players.length };
}

export async function getWebLeaders(
	sport: string,
	division: string,
	season: string,
): Promise<{ data: WebLeaders; updatedAt: string } | null> {
	const row = await getLaxSeason<WebLeaders>(key(sport, division, season));
	return row?.data?.players?.length
		? { data: row.data, updatedAt: row.updatedAt }
		: null;
}

const perGame = (n: number, gp: number) => (gp > 0 ? n / gp : 0);

function base(p: WebLeaderPlayer): LeaderRow {
	return { name: p.name, team_name: p.teamName, url: p.team, team_id: p.team };
}

/**
 * Top rows by total plus top qualified rows by average; the app re-ranks by the
 * column it shows, so only qualified rows carry an `avg`.
 */
function pick(
	players: WebLeaderPlayer[],
	total: (p: WebLeaderPlayer) => number,
	avg: (p: WebLeaderPlayer) => number,
	qualified: (p: WebLeaderPlayer) => boolean,
): WebLeaderPlayer[] {
	const byTotal = players
		.filter((p) => total(p) > 0)
		.sort((a, b) => total(b) - total(a) || a.gamesPlayed - b.gamesPlayed)
		.slice(0, BOARD_SIZE);
	const byAvg = players
		.filter((p) => total(p) > 0 && qualified(p))
		.sort((a, b) => avg(b) - avg(a) || total(b) - total(a))
		.slice(0, BOARD_SIZE);
	return [...new Set([...byTotal, ...byAvg])];
}

const nameKey = (n: string) => n.toLowerCase().replace(/[^a-z]/g, "");
const allCaps = (n: string) => n === n.toUpperCase() && /[A-Z]/.test(n);
const titleCase = (n: string) =>
	n
		.toLowerCase()
		.replace(/(^|[\s'-])([a-z])/g, (_, b, c) => b + c.toUpperCase());

function editDistance(a: string, b: string): number {
	const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
	for (let j = 1; j <= b.length; j++) d[0][j] = j;
	for (let i = 1; i <= a.length; i++)
		for (let j = 1; j <= b.length; j++)
			d[i][j] = Math.min(
				d[i - 1][j] + 1,
				d[i][j - 1] + 1,
				d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
	return d[a.length][b.length];
}

const lastName = (n: string) => nameKey(n.trim().split(/\s+/).pop() ?? "");
const firstName = (n: string) => nameKey(n.trim().split(/\s+/)[0] ?? "");

/**
 * Only the two-source pattern is treated as one player: one row in the NCAA
 * box-score spelling (all caps), the other mixed case, same surname, first
 * name within three edits (Riley/Rylie, Aviana/Avianna). Two mixed-case
 * teammates (Ava Smith / Mia Smith) are never merged.
 */
function sameSpelledPlayer(a: string, b: string): boolean {
	if (allCaps(a) === allCaps(b)) return false;
	return (
		lastName(a) === lastName(b) && editDistance(firstName(a), firstName(b)) <= 3
	);
}

/** Enough season to make an identical line between two teammates implausible. */
const substantial = (p: WebLeaderPlayer) =>
	p.gamesPlayed >= 3 && Math.max(p.goals, p.assists, p.shots, p.saves) >= 5;

/** The columns both sources (NCAA box scores, school stats) always carry. */
const coreLine = (p: WebLeaderPlayer) =>
	[p.gamesPlayed, p.goals, p.assists, p.shots, p.saves, p.goalsAllowed].join(
		"|",
	);

/** Columns only one source may carry; a merged pair keeps whichever row has them. */
const SUPPLEMENTAL = [
	"groundBalls",
	"turnovers",
	"causedTurnovers",
	"drawControls",
	"faceoffsWon",
	"faceoffsTaken",
] as const;

const filled = (p: WebLeaderPlayer) =>
	SUPPLEMENTAL.filter((k) => p[k] > 0).length;

/**
 * The website keeps one row per (team, name key), so a player whose name is
 * spelled two ways across sources (NCAA "RILEY BLOCK" vs school "Rylie Block")
 * arrives twice with the same season line. Collapse such pairs: same team,
 * same substantial games/goals/assists/shots/saves line, one all-caps and one mixed-case spelling of
 * the same surname with a first name a few letters off. The row
 * with the fuller line is kept under the NCAA box-score spelling (title-cased),
 * which matched the school roster in every case checked.
 */
export function dedupePlayers(players: WebLeaderPlayer[]): WebLeaderPlayer[] {
	const groups = new Map<string, WebLeaderPlayer[]>();
	for (const p of players) {
		if (!substantial(p)) continue;
		const k = `${p.team}|${coreLine(p)}`;
		groups.set(k, [...(groups.get(k) ?? []), p]);
	}
	const drop = new Set<WebLeaderPlayer>();
	const rename = new Map<WebLeaderPlayer, string>();
	const fillGaps = new Map<WebLeaderPlayer, WebLeaderPlayer>();
	for (const g of groups.values()) {
		if (g.length < 2) continue;
		for (let i = 0; i < g.length; i++) {
			for (let j = i + 1; j < g.length; j++) {
				const a = g[i];
				const b = g[j];
				if (drop.has(a) || drop.has(b)) continue;
				if (!sameSpelledPlayer(a.name, b.name)) continue;
				const [keep, lose] = filled(b) > filled(a) ? [b, a] : [a, b];
				const caps = allCaps(a.name) ? a : b;
				drop.add(lose);
				rename.set(keep, titleCase(caps.name));
				fillGaps.set(keep, lose);
			}
		}
	}
	return players
		.filter((p) => !drop.has(p))
		.map((p) => {
			const other = fillGaps.get(p);
			if (!other) return p;
			const merged = { ...p, name: rename.get(p) ?? p.name };
			for (const k of SUPPLEMENTAL)
				if (!merged[k] && other[k]) merged[k] = other[k];
			return merged;
		});
}

/** Player boards in lax.com's /lax-stats shape, so the app's screens work unchanged. */
export function boardsFromWeb(w: WebLeaders): LeaderBoards {
	const ps = dedupePlayers(w.players);
	const women = w.sport === "lacrosse-women";
	const maxGp = Math.max(0, ...ps.map((p) => p.gamesPlayed));
	const minGp = Math.max(1, Math.ceil(maxGp / 2));
	const regular = (p: WebLeaderPlayer) => p.gamesPlayed >= minGp;

	const counting = (
		board: string,
		field: string,
		stat: (p: WebLeaderPlayer) => number,
	): [string, LeaderRow[]] => [
		board,
		pick(ps, stat, (p) => perGame(stat(p), p.gamesPlayed), regular).map(
			(p) => ({
				...base(p),
				[field]: String(stat(p)),
				...(regular(p)
					? { avg: perGame(stat(p), p.gamesPlayed).toFixed(1) }
					: {}),
			}),
		),
	];

	const boards: LeaderBoards = Object.fromEntries([
		counting("goals", "goals", (p) => p.goals),
		counting("assists", "assists", (p) => p.assists),
		counting("shots", "shots", (p) => p.shots),
		counting("ground_balls", "ground_balls", (p) => p.groundBalls),
		counting("turnovers", "turnovers", (p) => p.turnovers),
		counting("caused_turnovers", "caused_turnovers", (p) => p.causedTurnovers),
	]);

	boards.points = pick(
		ps,
		(p) => p.goals + p.assists,
		(p) => perGame(p.goals + p.assists, p.gamesPlayed),
		regular,
	).map((p) => ({
		...base(p),
		points: String(p.goals + p.assists),
		goals: String(p.goals),
		assists: String(p.assists),
		...(regular(p)
			? { avg: perGame(p.goals + p.assists, p.gamesPlayed).toFixed(1) }
			: {}),
	}));

	const shotPct = (p: WebLeaderPlayer) => (p.shots > 0 ? p.goals / p.shots : 0);
	boards.shot_pct = pick(ps, shotPct, shotPct, (p) => p.shots >= MIN_SHOTS)
		.filter((p) => p.shots >= MIN_SHOTS)
		.map((p) => ({
			...base(p),
			goals: String(p.goals),
			shots: String(p.shots),
			avg: shotPct(p).toFixed(2),
		}));

	const faced = (p: WebLeaderPlayer) => p.saves + p.goalsAllowed;
	const savePct = (p: WebLeaderPlayer) =>
		faced(p) > 0 ? p.saves / faced(p) : 0;
	boards.saves = pick(
		ps.filter((p) => p.isGoalie || p.saves > 0),
		(p) => p.saves,
		savePct,
		(p) => faced(p) >= MIN_GOALIE_SHOTS,
	).map((p) => ({
		...base(p),
		shots_saved: String(p.saves),
		shots_faced: String(faced(p)),
		...(faced(p) >= MIN_GOALIE_SHOTS ? { avg: savePct(p).toFixed(3) } : {}),
	}));

	if (women) {
		Object.assign(
			boards,
			Object.fromEntries([counting("draws", "draws", (p) => p.drawControls)]),
		);
	} else {
		const foPct = (p: WebLeaderPlayer) =>
			p.faceoffsTaken > 0 ? p.faceoffsWon / p.faceoffsTaken : 0;
		boards.faceoffs = pick(
			ps,
			(p) => p.faceoffsWon,
			foPct,
			(p) => p.faceoffsTaken >= MIN_FACEOFFS,
		).map((p) => ({
			...base(p),
			faceoffs_won: String(p.faceoffsWon),
			faceoffs_taken: String(p.faceoffsTaken),
			...(p.faceoffsTaken >= MIN_FACEOFFS ? { avg: foPct(p).toFixed(3) } : {}),
		}));
	}
	return boards;
}

export function leadersSourceSetting(): LeadersSource {
	return process.env.LEADERBOARD_SOURCE === "laxcom" ? "laxcom" : "website";
}

async function laxBoards(
	sport: string,
	division: string,
	season: string,
): Promise<LeaderBoards> {
	try {
		const parsed = JSON.parse(await getLaxStats(sport, division, season));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: {};
	} catch {
		return {};
	}
}

/**
 * Leader boards for the app: website player boards plus lax.com team boards.
 * Falls back to lax.com entirely when the website hasn't pushed this season
 * or LEADERBOARD_SOURCE=laxcom.
 */
export async function getLeaderBoards(
	sport: string,
	division: string,
	season: string,
): Promise<{ served: Served<LeaderBoards>; source: LeadersSource }> {
	const setting = leadersSourceSetting();
	const k = `${key(sport, division, season)}:${setting}`;
	const hit = boardsCache.get(k);
	if (hit && Date.now() - hit.at < BOARDS_TTL_MS) return hit;

	const web =
		setting === "website" ? await getWebLeaders(sport, division, season) : null;
	const lax = await laxBoards(sport, division, season);
	let out: { served: Served<LeaderBoards>; source: LeadersSource };
	if (web) {
		const boards = boardsFromWeb(web.data);
		for (const t of TEAM_BOARDS) if (Array.isArray(lax[t])) boards[t] = lax[t];
		out = {
			served: { data: boards, updatedAt: web.updatedAt, stale: false },
			source: "website",
		};
	} else {
		// Nothing to serve: fail so the app falls back to /lax-stats (and its
		// own last copy) instead of caching an empty board.
		if (!Object.keys(lax).length) {
			throw new UpstreamError("leader boards unavailable", "lax.com", 502);
		}
		out = {
			served: { data: lax, updatedAt: new Date().toISOString(), stale: false },
			source: "laxcom",
		};
	}
	boardsCache.set(k, { at: Date.now(), ...out });
	return out;
}

/** Freshness of every pushed board, for /v1/status. */
export async function webLeadersStatus(
	sports: readonly string[],
	divisions: readonly string[],
	season: string,
): Promise<
	Record<string, { players: number; builtAt: string; pushedAt: string } | null>
> {
	const out: Record<
		string,
		{ players: number; builtAt: string; pushedAt: string } | null
	> = {};
	for (const s of sports) {
		for (const d of divisions) {
			const w = await getWebLeaders(s, d, season);
			out[`${s}/${d}`] = w
				? {
						players: w.data.players.length,
						builtAt: w.data.builtAt,
						pushedAt: w.updatedAt,
					}
				: null;
		}
	}
	return out;
}
