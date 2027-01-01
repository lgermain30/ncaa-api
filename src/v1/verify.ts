import {
	getDetail,
	getGame,
	getVerify,
	listFinalsWithBoxscores,
	type StoredFinalBox,
	upsertDetail,
	upsertVerify,
} from "../store";
import {
	fixBoxSides,
	linescoreAddsUp,
	reversedParts,
	swapPlaySides,
} from "./normalize";
import { boxscoreIsBlank } from "./pbpbox";
import {
	fetchDetails,
	LACROSSE_DIVISIONS,
	LACROSSE_SPORTS,
	refreshDetails,
	serviceStats,
	todayEt,
} from "./service";
import {
	type Division,
	defaultTeamSeason,
	getTeam,
	getTeams,
	nameKey,
	type Sport,
	type V1TeamDetail,
} from "./teams";
import type {
	V1Boxscore,
	V1Game,
	V1Play,
	V1PlayerLine,
	V1Plays,
} from "./types";

/*
 * Nightly accuracy check against NCAA. Nothing here overwrites data: every
 * difference is recorded as an issue for review, and an NCAA box-score
 * correction is only applied when an admin accepts it (applyCorrection).
 *
 * - every final in the season: box score present, box-score goals and player
 *   goals add up to the final score, linescore adds up
 * - recent finals: re-pulled from NCAA and compared line by line with the
 *   stored copy (NCAA posts stat corrections days later)
 * - teams that just played: the season lines the app shows (lax.com or the
 *   school's site) against the sum of the season's NCAA box scores
 * - games still "live" days after they started (held out of live polling)
 */

export type IssueKind =
	| "missing-boxscore"
	| "box-score-mismatch"
	| "player-goals-mismatch"
	| "linescore-mismatch"
	| "linescore-missing"
	| "ncaa-correction"
	| "season-line-mismatch"
	| "held-live";

export interface VerifyIssue {
	key: string;
	kind: IssueKind;
	sport: string;
	division: string;
	season: string;
	gameId: string | null;
	date: string | null;
	team: string | null;
	player: string | null;
	field: string | null;
	/** NCAA's number (official final score, NCAA box score or box-score sum) */
	expected: number | null;
	/** what we hold or show */
	found: number | null;
	/** where `found` comes from */
	source: string;
	detail: string;
}

export interface VerifyReview {
	status: "accepted" | "ignored" | "fixed";
	note: string;
	at: string;
}

export interface ReportedIssue extends VerifyIssue {
	firstSeen: string;
	review: VerifyReview | null;
}

export interface VerifyOptions {
	season?: string;
	/** finals started within this many days are re-pulled from NCAA */
	recheckDays?: number;
	/** which teams get their season lines compared */
	teams?: "recent" | "all" | "none";
	/** "recent" = a final within this many days */
	teamDays?: number;
	now?: number;
}

export interface VerifySummary {
	finals: number;
	boxscores: number;
	rechecked: number;
	teamsChecked: number;
	teamsSkipped: number;
	playersCompared: number;
	/** Players skipped because their stats source counts more games than NCAA has box scores for. */
	playersGamesGap: number;
	issues: number;
	open: number;
	newIssues: number;
	byKind: Record<string, number>;
	byDivision: Record<string, number>;
	errors: string[];
}

export interface VerifyRun {
	id: string;
	startedAt: string;
	finishedAt: string;
	season: string;
	options: Required<Omit<VerifyOptions, "now">>;
	summary: VerifySummary;
	issues: ReportedIssue[];
}

export const verifyStats = {
	running: false,
	lastRunAt: null as string | null,
	lastOpen: null as number | null,
	lastNew: null as number | null,
	lastError: null as string | null,
};

const HOUR_MS = 60 * 60_000;
/** A final needs its box score this long after the start. */
const BOX_GRACE_HOURS = 6;

type IssueInput = Omit<VerifyIssue, "key">;

function issue(i: IssueInput): VerifyIssue {
	const key = [
		i.kind,
		i.sport,
		i.division,
		i.season,
		i.gameId ?? "",
		i.team ?? "",
		i.player ?? "",
		i.field ?? "",
	].join("|");
	return { key, ...i };
}

const matchup = (g: V1Game) => `${g.away.shortName} at ${g.home.shortName}`;

/** Goals NCAA's play-by-play credits to "TEAM" rather than a player, by teamId. */
export function teamCreditedGoals(plays: V1Play[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const p of plays)
		if (
			p.type === "goal" &&
			p.teamId &&
			/(^|\s)team$/i.test(p.scorer?.trim() ?? "")
		)
			out.set(p.teamId, (out.get(p.teamId) ?? 0) + 1);
	return out;
}

/** Integrity of one stored final against its own NCAA final score. */
export function gameIssues(
	game: V1Game,
	saved: V1Boxscore | null,
	season: string,
	now = Date.now(),
	teamGoals: Map<string, number> = new Map(),
): VerifyIssue[] {
	// A saved box with no stats is hidden from users, so it counts as missing.
	const box = saved && !boxscoreIsBlank(saved) ? saved : null;
	const base = {
		sport: game.sport,
		division: game.division,
		season,
		gameId: game.id,
		date: game.date,
		player: null,
	};
	const out: VerifyIssue[] = [];
	const started = game.startEpoch
		? game.startEpoch * 1000
		: Date.parse(`${game.date}T23:59:59-05:00`);
	if (!box) {
		if (now - started > BOX_GRACE_HOURS * HOUR_MS)
			out.push(
				issue({
					...base,
					kind: "missing-boxscore",
					team: null,
					field: null,
					expected: null,
					found: null,
					source: "ncaa-api",
					detail: `${matchup(game)}: ${saved ? "box score is blank" : "final with no box score"}`,
				}),
			);
	}
	const sides = [game.home, game.away];
	// NCAA sends zeros (or nulls) for every quarter when it never filled them in.
	const blank =
		game.linescore.every((l) => !l.home && !l.away) &&
		(game.home.score ?? 0) + (game.away.score ?? 0) > 0;
	if (game.linescore.length && blank)
		out.push(
			issue({
				...base,
				kind: "linescore-missing",
				team: null,
				field: null,
				expected: null,
				found: null,
				source: "linescore",
				detail: `${matchup(game)}: NCAA published no quarter scores`,
			}),
		);
	else if (game.linescore.length && !linescoreAddsUp(game)) {
		for (const side of sides) {
			const key = side === game.home ? "home" : "away";
			const sum = game.linescore.reduce((a, l) => a + (l[key] ?? 0), 0);
			if (sum !== (side.score ?? 0))
				out.push(
					issue({
						...base,
						kind: "linescore-mismatch",
						team: side.shortName,
						field: "goals",
						expected: side.score,
						found: sum,
						source: "linescore",
						detail: `${matchup(game)}: ${side.shortName} quarters add to ${sum}, final is ${side.score}`,
					}),
				);
		}
	}
	if (!box) return out;
	for (const side of sides) {
		const line = box.teamStats.find((t) => t.teamId === side.id);
		if (line && side.score !== null && line.goals !== side.score)
			out.push(
				issue({
					...base,
					kind: "box-score-mismatch",
					team: side.shortName,
					field: "goals",
					expected: side.score,
					found: line.goals,
					source: "box-score team line",
					detail: `${matchup(game)}: ${side.shortName} box score has ${line.goals} goals, final is ${side.score}`,
				}),
			);
		const players = box.players.filter((p) => p.teamId === side.id);
		const goals = players.reduce((a, p) => a + (p.goals ?? 0), 0);
		const credited =
			goals === side.score
				? goals
				: goals + ((side.id && teamGoals.get(side.id)) || 0);
		if (players.length && side.score !== null && credited !== side.score)
			out.push(
				issue({
					...base,
					kind: "player-goals-mismatch",
					team: side.shortName,
					field: "goals",
					expected: side.score,
					found: goals,
					source: "box-score player lines",
					detail: `${matchup(game)}: ${side.shortName} player goals add to ${goals}, final is ${side.score}`,
				}),
			);
	}
	return out;
}

const LINE_FIELDS = [
	"goals",
	"assists",
	"shots",
	"shotsOnGoal",
	"groundBalls",
	"turnovers",
	"causedTurnovers",
	"drawControls",
	"saves",
	"faceoffsWon",
] as const;

function lineKey(p: V1PlayerLine): string {
	const name =
		(p.firstName && p.lastName
			? nameKey(`${p.firstName} ${p.lastName}`)
			: nameKey(p.name)) ?? p.name.toLowerCase();
	return `${p.teamId}|${name}|${p.number ?? ""}`;
}

/** Player-by-player differences between our stored box score and a fresh NCAA pull. */
export function boxCorrections(
	game: V1Game,
	stored: V1Boxscore,
	fresh: V1Boxscore,
	season: string,
): VerifyIssue[] {
	if (!fresh.players.length) return [];
	const teamName = (id: string) =>
		[game.home, game.away].find((t) => t.id === id)?.shortName ?? id;
	const ours = new Map(stored.players.map((p) => [lineKey(p), p]));
	const out: VerifyIssue[] = [];
	const base = {
		kind: "ncaa-correction" as const,
		sport: game.sport,
		division: game.division,
		season,
		gameId: game.id,
		date: game.date,
		source: "stored box score",
	};
	for (const p of fresh.players) {
		const mine = ours.get(lineKey(p));
		if (!mine) {
			if (LINE_FIELDS.some((f) => (p[f] ?? 0) !== 0))
				out.push(
					issue({
						...base,
						team: teamName(p.teamId),
						player: p.name,
						field: "line",
						expected: 1,
						found: 0,
						detail: `${matchup(game)}: NCAA now lists ${p.name} (${teamName(p.teamId)}), our box score doesn't`,
					}),
				);
			continue;
		}
		for (const f of LINE_FIELDS) {
			// Don't let NCAA's all-zero box scores overwrite PBP-derived GB/TO.
			if (
				(f === "groundBalls" || f === "turnovers") &&
				stored.derived?.[f] === "pbp" &&
				fresh.derived?.[f] === "none"
			) {
				continue;
			}
			const a = p[f] ?? null;
			const b = mine[f] ?? null;
			if (a === null || a === b) continue;
			out.push(
				issue({
					...base,
					team: teamName(p.teamId),
					player: p.name,
					field: f,
					expected: a,
					found: b,
					detail: `${matchup(game)}: NCAA now has ${p.name} at ${a} ${f}, we have ${b ?? "none"}`,
				}),
			);
		}
	}
	return out;
}

type SeasonFields =
	| "goals"
	| "assists"
	| "shots"
	| "groundBalls"
	| "turnovers"
	| "causedTurnovers";

export interface SeasonCheck {
	issues: VerifyIssue[];
	compared: number;
	gamesGap: number;
	skipped: string | null;
}

/**
 * The season lines the app shows for a team against the sum of the season's
 * NCAA box scores. Only runs when we hold a box score for every final on the
 * team's schedule; otherwise the sums would be short and every line would flag.
 */
const fullName = (n: string) =>
	n
		.toLowerCase()
		.replace(/#39(?:3a|;)?/g, "")
		.replace(/[^a-z]/g, "");

export function seasonLineIssues(
	team: V1TeamDetail,
	finals: StoredFinalBox[],
): SeasonCheck {
	const empty = (skipped: string): SeasonCheck => ({
		issues: [],
		compared: 0,
		gamesGap: 0,
		skipped,
	});
	const seo = team.seoName;
	if (!seo) return empty("no NCAA name");
	const mine = finals.filter(
		(f) => f.game.home.seoName === seo || f.game.away.seoName === seo,
	);
	const played = team.schedule.filter((g) => g.final).length;
	const sideOf = (f: StoredFinalBox) =>
		f.game.home.seoName === seo ? f.game.home : f.game.away;
	const boxes = mine.filter((f) =>
		f.box?.players.some((p) => p.teamId === sideOf(f).id),
	);
	if (!played || boxes.length < played)
		return empty(`${boxes.length} NCAA box scores for ${played} finals`);
	const fields: SeasonFields[] = [
		"goals",
		"assists",
		"shots",
		"causedTurnovers",
	];
	const all = (k: "groundBalls" | "turnovers") =>
		boxes.every((f) => f.box?.derived?.[k] === "box");
	if (all("groundBalls")) fields.push("groundBalls");
	if (all("turnovers")) fields.push("turnovers");

	const sums = new Map<
		string,
		{
			name: string;
			number: number | null;
			games: Set<string>;
			totals: Record<string, number>;
		}[]
	>();
	for (const f of boxes) {
		const side = sideOf(f);
		for (const p of f.box?.players ?? []) {
			if (p.teamId !== side.id) continue;
			const k =
				(p.firstName && p.lastName
					? nameKey(`${p.firstName} ${p.lastName}`)
					: nameKey(p.name)) ?? null;
			if (!k) continue;
			const list = sums.get(k) ?? [];
			// Same name, different jersey: one player unless both played in one game.
			let row =
				list.find(
					(r) =>
						r.number === null || p.number === null || r.number === p.number,
				) ??
				list.find(
					(r) =>
						!r.games.has(f.game.id) && fullName(r.name) === fullName(p.name),
				);
			if (!row) {
				row = { name: p.name, number: p.number, games: new Set(), totals: {} };
				list.push(row);
			}
			row.number ??= p.number;
			row.games.add(f.game.id);
			for (const fld of fields)
				row.totals[fld] = (row.totals[fld] ?? 0) + (p[fld] ?? 0);
			sums.set(k, list);
		}
	}
	const source = team.statsSource ?? "lax";
	const issues: VerifyIssue[] = [];
	let compared = 0;
	let gamesGap = 0;
	for (const p of team.roster) {
		const k = nameKey(p.name);
		const list = k ? sums.get(k) : undefined;
		if (!list?.length) continue;
		const n = p.number === null ? null : Number(p.number);
		const row = list.length === 1 ? list[0] : list.find((r) => r.number === n);
		if (!row) continue;
		// The source counts games NCAA has no box score for: only a box-score
		// subtotal already above the shown total is still a sure mismatch.
		const gap = p.gamesPlayed !== null && p.gamesPlayed > row.games.size;
		if (gap) gamesGap++;
		else compared++;
		for (const fld of fields) {
			const expected = row.totals[fld] ?? 0;
			const found = p.stats[fld] ?? 0;
			if (expected === found || (gap && expected < found)) continue;
			issues.push(
				issue({
					kind: "season-line-mismatch",
					sport: team.sport,
					division: team.division,
					season: team.season,
					gameId: null,
					date: null,
					team: team.name,
					player: p.name,
					field: fld,
					expected,
					found,
					source,
					detail: `${team.name} ${p.name}: ${found} ${fld} shown (${source}), NCAA box scores add to ${expected}`,
				}),
			);
		}
	}
	return { issues, compared, gamesGap, skipped: null };
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
	const queue = [...items];
	await Promise.all(
		Array.from({ length: Math.min(n, queue.length) }, async () => {
			for (let t = queue.shift(); t !== undefined; t = queue.shift())
				await fn(t);
		}),
	);
}

const startedMs = (g: V1Game) =>
	g.startEpoch ? g.startEpoch * 1000 : Date.parse(`${g.date}T12:00:00-05:00`);

export async function runVerification(
	opts: VerifyOptions = {},
): Promise<VerifyRun> {
	const now = opts.now ?? Date.now();
	const options = {
		season: opts.season ?? defaultTeamSeason(new Date(now)),
		recheckDays: opts.recheckDays ?? 3,
		teams: opts.teams ?? "recent",
		teamDays: opts.teamDays ?? 2,
	};
	const { season } = options;
	const startedAt = new Date(now).toISOString();
	const summary: VerifySummary = {
		finals: 0,
		boxscores: 0,
		rechecked: 0,
		teamsChecked: 0,
		teamsSkipped: 0,
		playersCompared: 0,
		playersGamesGap: 0,
		issues: 0,
		open: 0,
		newIssues: 0,
		byKind: {},
		byDivision: {},
		errors: [],
	};
	const issues: VerifyIssue[] = [];
	const note = (where: string, err: unknown) =>
		summary.errors.length < 50 &&
		summary.errors.push(
			`${where}: ${err instanceof Error ? err.message : String(err)}`,
		);

	for (const sport of LACROSSE_SPORTS) {
		const byDivision = new Map<string, StoredFinalBox[]>();
		for (const division of LACROSSE_DIVISIONS)
			byDivision.set(
				division,
				await listFinalsWithBoxscores(
					sport,
					division,
					`${season}-01-01`,
					`${season}-12-31`,
				),
			);
		// a team's season line includes its games against other divisions
		const sportFinals = [
			...new Map(
				[...byDivision.values()].flat().map((f) => [f.game.id, f]),
			).values(),
		];
		for (const division of LACROSSE_DIVISIONS) {
			const finals = byDivision.get(division) ?? [];
			summary.finals += finals.length;
			for (const { game, box } of finals) {
				if (box && !boxscoreIsBlank(box)) summary.boxscores++;
				let found = gameIssues(game, box, season, Date.now());
				if (found.some((i) => i.kind === "player-goals-mismatch")) {
					const plays = await getDetail<V1Plays>(game.id, "plays").catch(
						() => null,
					);
					if (plays?.data?.plays?.length)
						found = gameIssues(
							game,
							box,
							season,
							Date.now(),
							teamCreditedGoals(plays.data.plays),
						);
				}
				issues.push(...found);
			}
			const recent = finals.filter(
				(f) => now - startedMs(f.game) <= options.recheckDays * 24 * HOUR_MS,
			);
			await pool(recent, 2, async ({ game, box }) => {
				if (!box) return;
				try {
					const fresh = await fetchDetails(game.id, {
						game,
						updatedAt: game.updatedAt,
					});
					summary.rechecked++;
					const freshBox =
						fresh && box.sidesSwapped
							? (fixBoxSides(fresh.boxscore, game) ?? fresh.boxscore)
							: fresh?.boxscore;
					if (freshBox)
						issues.push(...boxCorrections(game, box, freshBox, season));
				} catch (err) {
					note(`recheck ${game.id}`, err);
				}
			});
			if (options.teams === "none") continue;
			const seos = new Set(
				finals
					.filter(
						(f) =>
							options.teams === "all" ||
							now - startedMs(f.game) <= options.teamDays * 24 * HOUR_MS,
					)
					.flatMap((f) => [f.game.home.seoName, f.game.away.seoName]),
			);
			if (!seos.size) continue;
			let teams: { id: string; seoName: string | null }[] = [];
			try {
				teams = (await getTeams(sport as Sport, division as Division)).data;
			} catch (err) {
				note(`teams ${sport}/${division}`, err);
			}
			const todo = teams.filter((t) => t.seoName && seos.has(t.seoName));
			await pool(todo, 3, async (t) => {
				try {
					const team = (
						await getTeam(sport as Sport, division as Division, t.id, season)
					).data;
					if (!team) return;
					const check = seasonLineIssues(team, sportFinals);
					if (check.skipped) summary.teamsSkipped++;
					else summary.teamsChecked++;
					summary.playersCompared += check.compared;
					summary.playersGamesGap += check.gamesGap;
					issues.push(...check.issues);
				} catch (err) {
					note(`team ${t.id}`, err);
				}
			});
		}
	}

	for (const id of serviceStats.staleLiveHeld) {
		const stored = await getGame(id);
		if (!stored) continue;
		const g = stored.game;
		issues.push(
			issue({
				kind: "held-live",
				sport: g.sport,
				division: g.division,
				season: g.date.slice(0, 4),
				gameId: g.id,
				date: g.date,
				team: null,
				player: null,
				field: null,
				expected: null,
				found: null,
				source: "NCAA scoreboard",
				detail: `${matchup(g)}: NCAA still shows this game live days after it started`,
			}),
		);
	}

	const previous = (await getVerify<VerifyRun>("latest"))?.data;
	const firstSeen = new Map(
		(previous?.issues ?? []).map((i) => [i.key, i.firstSeen]),
	);
	const reviews =
		(await getVerify<Record<string, VerifyReview>>("reviews"))?.data ?? {};
	const unique = new Map(issues.map((i) => [i.key, i]));
	const reported: ReportedIssue[] = [...unique.values()].map((i) => ({
		...i,
		firstSeen: firstSeen.get(i.key) ?? startedAt,
		review: reviews[i.key] ?? null,
	}));
	for (const i of reported) {
		summary.byKind[i.kind] = (summary.byKind[i.kind] ?? 0) + 1;
		const div = `${i.sport}/${i.division}`;
		summary.byDivision[div] = (summary.byDivision[div] ?? 0) + 1;
		if (!i.review) summary.open++;
		if (!firstSeen.has(i.key)) summary.newIssues++;
	}
	summary.issues = reported.length;

	const run: VerifyRun = {
		id: startedAt,
		startedAt,
		finishedAt: new Date().toISOString(),
		season,
		options,
		summary,
		issues: reported,
	};
	await upsertVerify("latest", run);
	const history =
		(await getVerify<Omit<VerifyRun, "issues">[]>("history"))?.data ?? [];
	const { issues: _omit, ...head } = run;
	await upsertVerify("history", [head, ...history].slice(0, 90));
	return run;
}

/** One run at a time; a second request while one runs gets the running one's result. */
let inFlight: Promise<VerifyRun> | null = null;

export function startVerification(opts: VerifyOptions = {}) {
	if (inFlight) return inFlight;
	verifyStats.running = true;
	inFlight = runVerification(opts)
		.then((run) => {
			verifyStats.lastRunAt = run.startedAt;
			verifyStats.lastOpen = run.summary.open;
			verifyStats.lastNew = run.summary.newIssues;
			verifyStats.lastError = null;
			return run;
		})
		.catch((err) => {
			verifyStats.lastError = err instanceof Error ? err.message : String(err);
			throw err;
		})
		.finally(() => {
			verifyStats.running = false;
			inFlight = null;
		});
	return inFlight;
}

/** The latest report with current reviews applied (reviews are stored on their own). */
export async function latestVerification(): Promise<VerifyRun | null> {
	const latest = (await getVerify<VerifyRun>("latest"))?.data ?? null;
	if (!latest) return null;
	const reviews =
		(await getVerify<Record<string, VerifyReview>>("reviews"))?.data ?? {};
	const issues = latest.issues.map((i) => ({
		...i,
		review: reviews[i.key] ?? null,
	}));
	return {
		...latest,
		issues,
		summary: {
			...latest.summary,
			open: issues.filter((i) => !i.review).length,
		},
	};
}

export async function verificationHistory() {
	return (await getVerify<Omit<VerifyRun, "issues">[]>("history"))?.data ?? [];
}

/** Mark an issue reviewed (or clear the review with status null). */
export async function reviewIssue(
	key: string,
	status: VerifyReview["status"] | null,
	note = "",
): Promise<VerifyReview | null> {
	const reviews =
		(await getVerify<Record<string, VerifyReview>>("reviews"))?.data ?? {};
	const review = status ? { status, note, at: new Date().toISOString() } : null;
	if (review) reviews[key] = review;
	else delete reviews[key];
	await upsertVerify("reviews", reviews);
	return review;
}

/** Whether the latest report flags this game as an ncaa-correction. */
export async function hasCorrectionIssue(gameId: string): Promise<boolean> {
	const latest = (await getVerify<VerifyRun>("latest"))?.data;
	return (latest?.issues ?? []).some(
		(i) => i.kind === "ncaa-correction" && i.gameId === gameId,
	);
}

/** Accept NCAA's current box score for a game (the reviewed fix for an ncaa-correction). */
export async function applyCorrection(gameId: string) {
	const details = await refreshDetails(gameId);
	return details ? details.boxscore.updatedAt : null;
}

/**
 * Reviewed fix for a game whose NCAA box score files each team's players under
 * the opponent (the stored final and both schools' official boxes agree on the
 * score). Moves the reversed parts (player lines + play-by-play, team lines)
 * back; refreshes keep the fix only while NCAA's copy is still reversed.
 */
export async function swapSides(gameId: string) {
	const updatedAt = new Date().toISOString();
	const [box, stored] = await Promise.all([
		getDetail<V1Boxscore>(gameId, "boxscore"),
		getGame(gameId),
	]);
	if (!box?.data || !stored) return null;
	// Only parts of the box that contradict the final this way are moved.
	const swappedBox = fixBoxSides(box.data, stored.game);
	if (!swappedBox) return null;
	const playersReversed = reversedParts(box.data, stored.game).players;
	const plays = playersReversed
		? await getDetail<V1Plays>(gameId, "plays").catch(() => null)
		: null;
	const swappedPlays = plays?.data ? swapPlaySides(plays.data) : null;
	if (plays?.data && !swappedPlays) return null;
	await upsertDetail(gameId, "boxscore", { ...swappedBox, updatedAt });
	if (swappedPlays)
		await upsertDetail(gameId, "plays", { ...swappedPlays, updatedAt });
	const [savedBox, savedPlays] = await Promise.all([
		getDetail(gameId, "boxscore"),
		swappedPlays ? getDetail(gameId, "plays") : null,
	]);
	if (
		savedBox?.updatedAt !== updatedAt ||
		(swappedPlays && savedPlays?.updatedAt !== updatedAt)
	)
		throw new Error(
			`swap-sides ${gameId}: stored details were not both updated`,
		);
	return {
		updatedAt,
		players: playersReversed,
		teamStats: swappedBox.teamStats !== box.data.teamStats,
	};
}

function etHour(now: Date): number {
	return Number(
		new Intl.DateTimeFormat("en-US", {
			timeZone: "America/New_York",
			hour: "numeric",
			hourCycle: "h23",
		}).format(now),
	);
}

/** Runs once a night at VERIFY_HOUR_ET (default 5 AM ET), surviving restarts. */
export function startVerifySchedule() {
	const hour = Number(process.env.VERIFY_HOUR_ET ?? 5);
	const tick = async () => {
		const now = new Date();
		if (etHour(now) !== hour || verifyStats.running) return;
		const last = await latestVerification().catch(() => null);
		if (last && todayEt(new Date(last.startedAt)) === todayEt(now)) return;
		startVerification().catch(() => {});
	};
	setInterval(() => void tick(), 10 * 60_000);
	void tick();
}
