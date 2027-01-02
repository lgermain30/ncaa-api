import { SQL } from "bun";
import type { V1Boxscore, V1Game, V1TeamLine } from "./v1/types";

/**
 * Durable game state. Postgres when DATABASE_URL is set (Railway), otherwise
 * an in-process Map so dev/test and a fresh deploy work with no database.
 *
 *   games         one row per contest: normalized V1Game + sport/division/date
 *   game_details  (game_id, kind) -> jsonb   kind = boxscore | plays
 *   news_posts    CLN WordPress posts pushed by the cln-teams plugin
 *   roster_bios   key -> jsonb  player height/weight/HS scraped from school sites
 *   lax_seasons   key -> jsonb  past-season team pages (lax.com) kept as our own
 *                 copy once their results agree with the NCAA games we store
 *   wp_jobs       work queued for collegelacrossenews.com (posts, hero, plugin
 *                 updates); the site pulls and runs it, so nothing has to reach
 *                 the site through its firewall
 */

export type DetailKind = "boxscore" | "plays";

export interface StoredGame {
	game: V1Game;
	updatedAt: string;
}

export interface StoredDetail<T = unknown> {
	data: T;
	updatedAt: string;
}

export const storeStats = {
	backend: "memory" as "memory" | "postgres",
	ready: false,
	errors: 0,
	lastError: null as string | null,
	writes: 0,
	/** Queries answered with another board's rows (retried). */
	mismatchedResults: 0,
};

const memGames = new Map<string, { game: V1Game; updatedAt: string }>();
const memDetails = new Map<string, StoredDetail>();
const memNews = new Map<number, StoredNewsPost>();
const memBios = new Map<string, StoredDetail>();
const memLax = new Map<string, StoredDetail>();

export interface StoredNewsPost {
	id: number;
	publishedAt: string;
	data: unknown;
}

let sql: SQL | null = null;
let ready: Promise<void> | null = null;

function recordError(err: unknown) {
	storeStats.errors++;
	storeStats.lastError = err instanceof Error ? err.message : String(err);
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS games (
		id text PRIMARY KEY,
		sport text NOT NULL,
		division text NOT NULL,
		game_date date NOT NULL,
		state text NOT NULL,
		data jsonb NOT NULL,
		updated_at timestamptz NOT NULL DEFAULT now()
	)`,
	`CREATE INDEX IF NOT EXISTS games_sport_division_date_idx ON games (sport, division, game_date)`,
	`CREATE INDEX IF NOT EXISTS games_state_idx ON games (state) WHERE state = 'live'`,
	`CREATE TABLE IF NOT EXISTS game_details (
		game_id text NOT NULL,
		kind text NOT NULL,
		data jsonb NOT NULL,
		updated_at timestamptz NOT NULL DEFAULT now(),
		PRIMARY KEY (game_id, kind)
	)`,
	`CREATE TABLE IF NOT EXISTS news_posts (
		id integer PRIMARY KEY,
		published_at timestamptz NOT NULL,
		data jsonb NOT NULL,
		updated_at timestamptz NOT NULL DEFAULT now()
	)`,
	`CREATE INDEX IF NOT EXISTS news_posts_published_idx ON news_posts (published_at DESC)`,
	`CREATE TABLE IF NOT EXISTS roster_bios (
		key text PRIMARY KEY,
		data jsonb NOT NULL,
		updated_at timestamptz NOT NULL DEFAULT now()
	)`,
	`CREATE TABLE IF NOT EXISTS app_usage (
		day date NOT NULL,
		hour smallint NOT NULL,
		device text NOT NULL,
		platform text NOT NULL,
		version text NOT NULL,
		kind text NOT NULL,
		target text NOT NULL,
		hits integer NOT NULL DEFAULT 0,
		PRIMARY KEY (day, hour, device, kind, target)
	)`,
	`CREATE TABLE IF NOT EXISTS lax_seasons (
		key text PRIMARY KEY,
		data jsonb NOT NULL,
		updated_at timestamptz NOT NULL DEFAULT now()
	)`,
	`CREATE TABLE IF NOT EXISTS verify_kv (
		key text PRIMARY KEY,
		data jsonb NOT NULL,
		updated_at timestamptz NOT NULL DEFAULT now()
	)`,
	`CREATE TABLE IF NOT EXISTS wp_jobs (
		id serial PRIMARY KEY,
		kind text NOT NULL,
		payload jsonb NOT NULL,
		status text NOT NULL DEFAULT 'pending',
		attempts integer NOT NULL DEFAULT 0,
		result jsonb,
		created_at timestamptz NOT NULL DEFAULT now(),
		claimed_at timestamptz,
		done_at timestamptz
	)`,
	`CREATE INDEX IF NOT EXISTS wp_jobs_open_idx ON wp_jobs (id) WHERE done_at IS NULL`,
];

/** Connects and applies the schema once; safe to call repeatedly. */
/**
 * Early rows were saved as a JSON string inside jsonb, which every
 * `data->'field'` query silently skips (team logos, records). Unwrap them once.
 */
async function unwrapStringJson(client: SQL) {
	for (const table of ["games", "game_details"]) {
		try {
			await client.unsafe(
				`UPDATE ${table} SET data = (data #>> '{}')::jsonb WHERE jsonb_typeof(data) = 'string'`,
			);
		} catch (err) {
			recordError(err);
		}
	}
}

export function initStore(): Promise<void> {
	if (ready) return ready;
	const url = process.env.DATABASE_URL;
	if (!url) {
		storeStats.ready = true;
		ready = Promise.resolve();
		return ready;
	}
	storeStats.backend = "postgres";
	sql = new SQL(url);
	const client = sql;
	ready = (async () => {
		try {
			for (const stmt of SCHEMA) {
				await client.unsafe(stmt);
			}
			await unwrapStringJson(client);
			storeStats.ready = true;
		} catch (err) {
			recordError(err);
			// Keep serving from memory rather than crash the API.
			sql = null;
			storeStats.backend = "memory";
			storeStats.ready = true;
		}
	})();
	return ready;
}

/** Test hook: drop any connection and forget memory state. */
export function resetStore() {
	memGames.clear();
	memDetails.clear();
	memNews.clear();
	memBios.clear();
	memLax.clear();
	memVerify.clear();
	memUsage.length = 0;
	sql = null;
	ready = null;
	storeStats.backend = "memory";
	storeStats.ready = false;
}

export async function upsertGame(game: V1Game): Promise<void> {
	await initStore();
	const updatedAt = new Date().toISOString();
	storeStats.writes++;
	if (!sql) {
		memGames.set(game.id, { game, updatedAt });
		return;
	}
	try {
		await sql`
			INSERT INTO games (id, sport, division, game_date, state, data, updated_at)
			VALUES (${game.id}, ${game.sport}, ${game.division}, ${game.date}, ${game.status.state}, ${JSON.stringify(game)}::text::jsonb, ${updatedAt})
			ON CONFLICT (id) DO UPDATE SET
				sport = EXCLUDED.sport,
				division = EXCLUDED.division,
				game_date = EXCLUDED.game_date,
				state = EXCLUDED.state,
				data = EXCLUDED.data,
				updated_at = EXCLUDED.updated_at`;
	} catch (err) {
		recordError(err);
	}
}

export async function upsertGames(games: V1Game[]): Promise<void> {
	for (const g of games) {
		await upsertGame(g);
	}
}

interface GameRow {
	data: V1Game;
	updated_at: string | Date;
}

/** Bun's SQL returns jsonb as text on some drivers; accept both. */
function parseJson<T>(v: T | string): T {
	return typeof v === "string" ? (JSON.parse(v) as T) : v;
}

function rowToStored(row: GameRow): StoredGame {
	return {
		game: parseJson(row.data),
		updatedAt: new Date(row.updated_at).toISOString(),
	};
}

export async function getGame(id: string): Promise<StoredGame | null> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<
				GameRow[]
			>`SELECT data, updated_at FROM games WHERE id = ${id}`;
			if (rows[0]) return rowToStored(rows[0]);
		} catch (err) {
			recordError(err);
		}
	}
	return memGames.get(id) ?? null;
}

export async function listGames(
	sport: string,
	division: string,
	date: string,
): Promise<StoredGame[]> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<GameRow[]>`
				SELECT data, updated_at FROM games
				WHERE sport = ${sport} AND division = ${division} AND game_date = ${date}
				ORDER BY (data->>'startEpoch')::bigint NULLS LAST, id`;
			return rows.map(rowToStored);
		} catch (err) {
			recordError(err);
		}
	}
	return [...memGames.values()]
		.filter(
			(g) =>
				g.game.sport === sport &&
				g.game.division === division &&
				g.game.date === date,
		)
		.sort((a, b) => (a.game.startEpoch ?? 0) - (b.game.startEpoch ?? 0));
}

export async function listLiveGames(): Promise<StoredGame[]> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<GameRow[]>`
				SELECT data, updated_at FROM games WHERE state = 'live'
				ORDER BY sport, division, (data->>'startEpoch')::bigint NULLS LAST`;
			return rows.map(rowToStored);
		} catch (err) {
			recordError(err);
		}
	}
	return [...memGames.values()].filter((g) => g.game.status.state === "live");
}

export interface StoredTeamIdentity {
	seoName: string;
	name: string;
	shortName: string;
}

/** Distinct NCAA team identities seen on a board in a season (for logo/name lookups). */
export async function listBoardTeams(
	sport: string,
	division: string,
	season: string,
): Promise<StoredTeamIdentity[]> {
	await initStore();
	const from = `${season}-01-01`;
	const to = `${season}-12-31`;
	if (sql) {
		try {
			// Rows echo sport/division: under load prod has handed this query
			// another board's rows (men's D1 got D2's teams), wiping logos.
			for (let attempt = 0; attempt < 3; attempt++) {
				const rows = await sql<
					(StoredTeamIdentity & { sport: string; division: string })[]
				>`
					SELECT DISTINCT ON (t->>'seoName')
						t->>'seoName' AS "seoName", t->>'name' AS name, t->>'shortName' AS "shortName",
						sport, division
					FROM games, LATERAL (VALUES (data->'home'), (data->'away')) AS s(t)
					WHERE sport = ${sport} AND division = ${division}
						AND game_date BETWEEN ${from} AND ${to}
						AND t->>'seoName' IS NOT NULL AND t->>'seoName' <> ''`;
				if (rows.every((r) => r.sport === sport && r.division === division))
					return rows.map(({ seoName, name, shortName }) => ({
						seoName,
						name,
						shortName,
					}));
				storeStats.mismatchedResults++;
			}
			throw new Error(`listBoardTeams ${sport}/${division}: mismatched rows`);
		} catch (err) {
			recordError(err);
		}
	}
	const seen = new Map<string, StoredTeamIdentity>();
	for (const { game } of memGames.values()) {
		if (game.sport !== sport || game.division !== division) continue;
		if (game.date < from || game.date > to) continue;
		for (const t of [game.home, game.away])
			if (t.seoName && !seen.has(t.seoName))
				seen.set(t.seoName, {
					seoName: t.seoName,
					name: t.name,
					shortName: t.shortName,
				});
	}
	return [...seen.values()];
}

export interface StoredTeamTotals {
	teamId: string;
	seoName: string;
	name: string;
	shortName: string;
	games: number;
	shots: number;
	shotsOnGoal: number;
	groundBalls: number;
	turnovers: number;
	causedTurnovers: number;
	saves: number;
	penalties: number;
	penaltyMinutes: number;
	faceoffsWon: number;
	faceoffsLost: number;
	clears: number;
	clearAttempts: number;
	extraManGoals: number;
	extraManOpportunities: number;
}

/**
 * Season totals per team summed from stored final box scores
 * (game_details.kind = 'boxscore' → teamStats[]). Only games whose box score
 * we hold count toward `games`.
 */
export async function aggregateTeamTotals(
	sport: string,
	division: string,
	season: string,
): Promise<StoredTeamTotals[]> {
	await initStore();
	const from = `${season}-01-01`;
	const to = `${season}-12-31`;
	if (sql) {
		try {
			const rows = await sql<StoredTeamTotals[]>`
				WITH lines AS (
					SELECT g.data AS game, ts
					FROM games g
					JOIN game_details d ON d.game_id = g.id AND d.kind = 'boxscore'
					CROSS JOIN LATERAL jsonb_array_elements(d.data->'teamStats') AS ts
					WHERE g.sport = ${sport} AND g.division = ${division}
						AND g.game_date BETWEEN ${from} AND ${to}
						AND g.state = 'final'
				),
				named AS (
					SELECT ts,
						ts->>'teamId' AS team_id,
						CASE WHEN game->'home'->>'id' = ts->>'teamId' THEN game->'home' ELSE game->'away' END AS team
					FROM lines
				)
				SELECT team_id AS "teamId",
					max(team->>'seoName') AS "seoName",
					max(team->>'name') AS name,
					max(team->>'shortName') AS "shortName",
					count(*)::int AS games,
					coalesce(round(sum((ts->>'shots')::numeric)), 0)::int AS shots,
					coalesce(round(sum((ts->>'shotsOnGoal')::numeric)), 0)::int AS "shotsOnGoal",
					coalesce(round(sum((ts->>'groundBalls')::numeric)), 0)::int AS "groundBalls",
					coalesce(round(sum((ts->>'turnovers')::numeric)), 0)::int AS turnovers,
					coalesce(round(sum((ts->>'causedTurnovers')::numeric)), 0)::int AS "causedTurnovers",
					coalesce(round(sum((ts->>'saves')::numeric)), 0)::int AS saves,
					coalesce(round(sum((ts->'penalties'->>'count')::numeric)), 0)::int AS penalties,
					coalesce(round(sum((ts->'penalties'->>'minutes')::numeric)), 0)::int AS "penaltyMinutes",
					coalesce(round(sum((ts->>'faceoffsWon')::numeric)), 0)::int AS "faceoffsWon",
					coalesce(round(sum((ts->>'faceoffsLost')::numeric)), 0)::int AS "faceoffsLost",
					coalesce(round(sum((ts->>'clears')::numeric)), 0)::int AS clears,
					coalesce(round(sum((ts->>'clearAttempts')::numeric)), 0)::int AS "clearAttempts",
					coalesce(round(sum((ts->'extraMan'->>'goals')::numeric)), 0)::int AS "extraManGoals",
					coalesce(round(sum((ts->'extraMan'->>'opportunities')::numeric)), 0)::int AS "extraManOpportunities"
				FROM named
				WHERE team->>'id' = team_id
				GROUP BY team_id`;
			return rows;
		} catch (err) {
			recordError(err);
		}
	}
	const acc = new Map<string, StoredTeamTotals>();
	for (const { game } of memGames.values()) {
		if (game.sport !== sport || game.division !== division) continue;
		if (game.date < from || game.date > to) continue;
		if (game.status.state !== "final") continue;
		const box = memDetails.get(`${game.id}:boxscore`)?.data as
			| { teamStats?: TeamLineLike[] }
			| undefined;
		for (const ts of box?.teamStats ?? []) {
			const team = [game.home, game.away].find((t) => t.id === ts.teamId);
			if (!team) continue;
			const cur = acc.get(ts.teamId) ?? {
				teamId: ts.teamId,
				seoName: team.seoName,
				name: team.name,
				shortName: team.shortName,
				games: 0,
				shots: 0,
				shotsOnGoal: 0,
				groundBalls: 0,
				turnovers: 0,
				causedTurnovers: 0,
				saves: 0,
				penalties: 0,
				penaltyMinutes: 0,
				faceoffsWon: 0,
				faceoffsLost: 0,
				clears: 0,
				clearAttempts: 0,
				extraManGoals: 0,
				extraManOpportunities: 0,
			};
			cur.games++;
			cur.shots += ts.shots ?? 0;
			cur.shotsOnGoal += ts.shotsOnGoal ?? 0;
			cur.groundBalls += ts.groundBalls ?? 0;
			cur.turnovers += ts.turnovers ?? 0;
			cur.causedTurnovers += ts.causedTurnovers ?? 0;
			cur.saves += ts.saves ?? 0;
			cur.penalties += ts.penalties?.count ?? 0;
			cur.penaltyMinutes += ts.penalties?.minutes ?? 0;
			cur.faceoffsWon += ts.faceoffsWon ?? 0;
			cur.faceoffsLost += ts.faceoffsLost ?? 0;
			cur.clears += ts.clears ?? 0;
			cur.clearAttempts += ts.clearAttempts ?? 0;
			cur.extraManGoals += ts.extraMan?.goals ?? 0;
			cur.extraManOpportunities += ts.extraMan?.opportunities ?? 0;
			acc.set(ts.teamId, cur);
		}
	}
	return [...acc.values()];
}

export interface StoredFinalBox {
	game: V1Game;
	/** null when we hold no box score for the final */
	box: V1Boxscore | null;
}

/** Every stored final for a sport/division between two dates, with its box score. */
export async function listFinalsWithBoxscores(
	sport: string,
	division: string,
	from: string,
	to: string,
): Promise<StoredFinalBox[]> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<{ game: unknown; box: unknown }[]>`
				SELECT g.data AS game, d.data AS box
				FROM games g
				LEFT JOIN game_details d ON d.game_id = g.id AND d.kind = 'boxscore'
				WHERE g.sport = ${sport} AND g.division = ${division}
					AND g.game_date BETWEEN ${from} AND ${to}
					AND g.state = 'final'
				ORDER BY g.game_date, g.id`;
			return rows.map((r) => ({
				game: parseJson(r.game) as V1Game,
				box: r.box ? (parseJson(r.box) as V1Boxscore) : null,
			}));
		} catch (err) {
			recordError(err);
		}
	}
	return [...memGames.values()]
		.filter(
			({ game }) =>
				game.sport === sport &&
				game.division === division &&
				game.date >= from &&
				game.date <= to &&
				game.status.state === "final",
		)
		.sort(
			(a, b) =>
				a.game.date.localeCompare(b.game.date) ||
				a.game.id.localeCompare(b.game.id),
		)
		.map(({ game }) => ({
			game,
			box: (memDetails.get(`${game.id}:boxscore`)?.data as V1Boxscore) ?? null,
		}));
}

/** A team's finals in a season (any division) with the stored box score, by NCAA seoName. */
export async function listTeamFinalBoxes(
	sport: string,
	seoName: string,
	from: string,
	to: string,
): Promise<StoredFinalBox[]> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<{ game: unknown; box: unknown }[]>`
				SELECT g.data AS game, d.data AS box
				FROM games g
				LEFT JOIN game_details d ON d.game_id = g.id AND d.kind = 'boxscore'
				WHERE g.sport = ${sport} AND g.state = 'final'
					AND g.game_date BETWEEN ${from} AND ${to}
					AND (g.data->'home'->>'seoName' = ${seoName}
						OR g.data->'away'->>'seoName' = ${seoName})
				ORDER BY g.game_date, g.id`;
			return rows.map((r) => ({
				game: parseJson(r.game) as V1Game,
				box: r.box ? (parseJson(r.box) as V1Boxscore) : null,
			}));
		} catch (err) {
			recordError(err);
		}
	}
	return [...memGames.values()]
		.filter(
			({ game }) =>
				game.sport === sport &&
				game.status.state === "final" &&
				game.date >= from &&
				game.date <= to &&
				(game.home.seoName === seoName || game.away.seoName === seoName),
		)
		.sort(
			(a, b) =>
				a.game.date.localeCompare(b.game.date) ||
				a.game.id.localeCompare(b.game.id),
		)
		.map(({ game }) => ({
			game,
			box: (memDetails.get(`${game.id}:boxscore`)?.data as V1Boxscore) ?? null,
		}));
}

export interface StoredTeamFinal {
	game: V1Game;
	/** box score team lines; null when we hold no box score */
	teamStats: V1TeamLine[] | null;
}

/** A team's finals (by NCAA seoName, any division) between two dates, oldest first. */
export async function listTeamFinals(
	sport: string,
	seoName: string,
	from: string,
	to: string,
): Promise<StoredTeamFinal[]> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<{ data: V1Game | string; team_stats: unknown }[]>`
				SELECT g.data, d.data->'teamStats' AS team_stats
				FROM games g
				LEFT JOIN game_details d ON d.game_id = g.id AND d.kind = 'boxscore'
				WHERE g.sport = ${sport} AND g.state = 'final'
					AND g.game_date BETWEEN ${from} AND ${to}
					AND (g.data->'home'->>'seoName' = ${seoName}
						OR g.data->'away'->>'seoName' = ${seoName})
				ORDER BY g.game_date, g.id`;
			return rows.map((r) => ({
				game: parseJson(r.data),
				teamStats:
					r.team_stats == null
						? null
						: parseJson(r.team_stats as V1TeamLine[] | string),
			}));
		} catch (err) {
			recordError(err);
		}
	}
	return [...memGames.values()]
		.filter(
			({ game }) =>
				game.sport === sport &&
				game.status.state === "final" &&
				game.date >= from &&
				game.date <= to &&
				(game.home.seoName === seoName || game.away.seoName === seoName),
		)
		.sort((a, b) => a.game.date.localeCompare(b.game.date))
		.map(({ game }) => ({
			game,
			teamStats:
				(
					memDetails.get(`${game.id}:boxscore`)?.data as
						| { teamStats?: V1TeamLine[] }
						| undefined
				)?.teamStats ?? null,
		}));
}

export interface StoredPlayerGameLine {
	gameId: string;
	name: string;
	firstName: string | null;
	lastName: string | null;
	number: number | null;
	played: boolean;
	starter: boolean;
}

/**
 * One row per player per stored final box score for a team (by NCAA seoName)
 * in a season, plus how many box scores there were — the basis for games
 * played / started, which lax.com doesn't publish.
 */
export async function listPlayerGameLines(
	sport: string,
	division: string,
	season: string,
	seoName: string,
): Promise<{ games: number; lines: StoredPlayerGameLine[] }> {
	await initStore();
	const from = `${season}-01-01`;
	const to = `${season}-12-31`;
	if (sql) {
		try {
			const rows = await sql<
				{ id: string; team_id: string | null; players: unknown }[]
			>`
				SELECT g.id,
					CASE WHEN g.data->'home'->>'seoName' = ${seoName}
						THEN g.data->'home'->>'id' ELSE g.data->'away'->>'id' END AS team_id,
					d.data->'players' AS players
				FROM games g
				JOIN game_details d ON d.game_id = g.id AND d.kind = 'boxscore'
				WHERE g.sport = ${sport} AND g.division = ${division}
					AND g.game_date BETWEEN ${from} AND ${to}
					AND g.state = 'final'
					AND (g.data->'home'->>'seoName' = ${seoName}
						OR g.data->'away'->>'seoName' = ${seoName})`;
			return playerGameLines(
				rows.map((r) => ({
					gameId: r.id,
					teamId: r.team_id,
					players: parseJson(r.players) as PlayerLineLike[] | null,
				})),
			);
		} catch (err) {
			recordError(err);
		}
	}
	const boxes: {
		gameId: string;
		teamId: string | null;
		players: PlayerLineLike[] | null;
	}[] = [];
	for (const { game } of memGames.values()) {
		if (game.sport !== sport || game.division !== division) continue;
		if (game.date < from || game.date > to) continue;
		if (game.status.state !== "final") continue;
		const team = [game.home, game.away].find((t) => t.seoName === seoName);
		if (!team) continue;
		const box = memDetails.get(`${game.id}:boxscore`)?.data as
			| { players?: PlayerLineLike[] }
			| undefined;
		if (!box) continue;
		boxes.push({
			gameId: game.id,
			teamId: team.id,
			players: box.players ?? null,
		});
	}
	return playerGameLines(boxes);
}

interface PlayerLineLike {
	teamId: string;
	name: string;
	firstName?: string | null;
	lastName?: string | null;
	number?: number | null;
	played?: boolean | null;
	starter?: boolean | null;
}

function playerGameLines(
	boxes: {
		gameId: string;
		teamId: string | null;
		players: PlayerLineLike[] | null;
	}[],
): { games: number; lines: StoredPlayerGameLine[] } {
	const lines: StoredPlayerGameLine[] = [];
	for (const b of boxes)
		for (const p of b.players ?? [])
			if (p.teamId === b.teamId)
				lines.push({
					gameId: b.gameId,
					name: p.name,
					firstName: p.firstName || null,
					lastName: p.lastName || null,
					number: p.number ?? null,
					// some stored boxes flag a starter as not participating
					played: p.played !== false || p.starter === true,
					starter: p.starter === true,
				});
	return { games: boxes.length, lines };
}

interface TeamLineLike {
	teamId: string;
	shots?: number | null;
	shotsOnGoal?: number | null;
	groundBalls?: number | null;
	turnovers?: number | null;
	causedTurnovers?: number | null;
	saves?: number | null;
	penalties?: { count: number; minutes: number } | null;
	faceoffsWon?: number | null;
	faceoffsLost?: number | null;
	clears?: number | null;
	clearAttempts?: number | null;
	extraMan?: { goals: number; opportunities: number } | null;
}

export async function upsertDetail(
	gameId: string,
	kind: DetailKind,
	data: { updatedAt: string },
): Promise<void> {
	await initStore();
	const updatedAt = data.updatedAt;
	storeStats.writes++;
	if (!sql) {
		memDetails.set(`${gameId}:${kind}`, { data, updatedAt });
		return;
	}
	try {
		await sql`
			INSERT INTO game_details (game_id, kind, data, updated_at)
			VALUES (${gameId}, ${kind}, ${JSON.stringify(data)}::text::jsonb, ${updatedAt})
			ON CONFLICT (game_id, kind) DO UPDATE SET
				data = EXCLUDED.data,
				updated_at = EXCLUDED.updated_at`;
	} catch (err) {
		recordError(err);
	}
}

export async function getDetail<T = unknown>(
	gameId: string,
	kind: DetailKind,
): Promise<StoredDetail<T> | null> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<{ data: T; updated_at: string | Date }[]>`
				SELECT data, updated_at FROM game_details WHERE game_id = ${gameId} AND kind = ${kind}`;
			const row = rows[0];
			if (row) {
				return {
					data: parseJson(row.data),
					updatedAt: new Date(row.updated_at).toISOString(),
				};
			}
		} catch (err) {
			recordError(err);
		}
	}
	return (
		(memDetails.get(`${gameId}:${kind}`) as StoredDetail<T> | undefined) ?? null
	);
}

type KvTable = "roster_bios" | "lax_seasons" | "verify_kv";
const memVerify = new Map<string, StoredDetail>();
const memKv: Record<KvTable, Map<string, StoredDetail>> = {
	roster_bios: memBios,
	lax_seasons: memLax,
	verify_kv: memVerify,
};

async function upsertKv(
	table: KvTable,
	key: string,
	data: unknown,
): Promise<void> {
	await initStore();
	const updatedAt = new Date().toISOString();
	storeStats.writes++;
	if (!sql) {
		memKv[table].set(key, { data, updatedAt });
		return;
	}
	const json = JSON.stringify(data);
	try {
		if (table === "roster_bios")
			await sql`
				INSERT INTO roster_bios (key, data, updated_at)
				VALUES (${key}, ${json}::text::jsonb, ${updatedAt})
				ON CONFLICT (key) DO UPDATE SET
					data = EXCLUDED.data,
					updated_at = EXCLUDED.updated_at`;
		else if (table === "verify_kv")
			await sql`
				INSERT INTO verify_kv (key, data, updated_at)
				VALUES (${key}, ${json}::text::jsonb, ${updatedAt})
				ON CONFLICT (key) DO UPDATE SET
					data = EXCLUDED.data,
					updated_at = EXCLUDED.updated_at`;
		else
			await sql`
				INSERT INTO lax_seasons (key, data, updated_at)
				VALUES (${key}, ${json}::text::jsonb, ${updatedAt})
				ON CONFLICT (key) DO UPDATE SET
					data = EXCLUDED.data,
					updated_at = EXCLUDED.updated_at`;
	} catch (err) {
		recordError(err);
	}
}

async function getKv<T>(
	table: KvTable,
	key: string,
): Promise<StoredDetail<T> | null> {
	await initStore();
	if (sql) {
		try {
			type Row = { data: T; updated_at: string | Date };
			const rows =
				table === "roster_bios"
					? await sql<Row[]>`
						SELECT data, updated_at FROM roster_bios WHERE key = ${key}`
					: table === "verify_kv"
						? await sql<Row[]>`
							SELECT data, updated_at FROM verify_kv WHERE key = ${key}`
						: await sql<Row[]>`
							SELECT data, updated_at FROM lax_seasons WHERE key = ${key}`;
			const row = rows[0];
			if (row) {
				return {
					data: parseJson(row.data),
					updatedAt: new Date(row.updated_at).toISOString(),
				};
			}
		} catch (err) {
			recordError(err);
		}
		return null;
	}
	return (memKv[table].get(key) as StoredDetail<T> | undefined) ?? null;
}

export const upsertBio = (key: string, data: unknown) =>
	upsertKv("roster_bios", key, data);
export const getBio = <T = unknown>(key: string) =>
	getKv<T>("roster_bios", key);

export async function listBiosByPrefix<T = unknown>(
	prefix: string,
): Promise<Array<{ key: string; data: T; updatedAt: string }>> {
	await initStore();
	if (sql) {
		try {
			type Row = { key: string; data: T; updated_at: string | Date };
			const rows = await sql<Row[]>`
				SELECT key, data, updated_at FROM roster_bios
				WHERE key LIKE ${`${prefix}%`}
				  AND data IS NOT NULL
				  AND data <> 'null'::jsonb`;
			return rows.map((row) => ({
				key: row.key,
				data: parseJson(row.data),
				updatedAt: new Date(row.updated_at).toISOString(),
			}));
		} catch (err) {
			recordError(err);
			return [];
		}
	}
	const out: Array<{ key: string; data: T; updatedAt: string }> = [];
	for (const [key, val] of memBios.entries()) {
		if (key.startsWith(prefix) && val.data !== null && val.data !== undefined) {
			out.push({ key, data: val.data as T, updatedAt: val.updatedAt });
		}
	}
	return out;
}
export const upsertLaxSeason = (key: string, data: unknown) =>
	upsertKv("lax_seasons", key, data);
export const getLaxSeason = <T = unknown>(key: string) =>
	getKv<T>("lax_seasons", key);
export const upsertVerify = (key: string, data: unknown) =>
	upsertKv("verify_kv", key, data);
export const getVerify = <T = unknown>(key: string) =>
	getKv<T>("verify_kv", key);

export async function upsertNewsPosts(posts: StoredNewsPost[]): Promise<void> {
	await initStore();
	storeStats.writes++;
	if (!sql) {
		for (const p of posts) memNews.set(p.id, p);
		return;
	}
	try {
		for (const p of posts) {
			await sql`
				INSERT INTO news_posts (id, published_at, data, updated_at)
				VALUES (${p.id}, ${p.publishedAt}, ${JSON.stringify(p.data)}::text::jsonb, now())
				ON CONFLICT (id) DO UPDATE SET
					published_at = EXCLUDED.published_at,
					data = EXCLUDED.data,
					updated_at = now()`;
		}
	} catch (err) {
		recordError(err);
	}
}

export async function deleteNewsPosts(ids: number[]): Promise<void> {
	await initStore();
	if (ids.length === 0) return;
	if (!sql) {
		for (const id of ids) memNews.delete(id);
		return;
	}
	try {
		await sql`DELETE FROM news_posts WHERE id = ANY(${ids}::int[])`;
	} catch (err) {
		recordError(err);
	}
}

export async function listNewsPosts(limit: number): Promise<StoredNewsPost[]> {
	await initStore();
	if (sql) {
		try {
			const rows = await sql<
				{ id: number; published_at: string | Date; data: unknown }[]
			>`
				SELECT id, published_at, data FROM news_posts
				ORDER BY published_at DESC LIMIT ${limit}`;
			return rows.map((r) => ({
				id: r.id,
				publishedAt: new Date(r.published_at).toISOString(),
				data: parseJson(r.data),
			}));
		} catch (err) {
			recordError(err);
		}
	}
	return [...memNews.values()]
		.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
		.slice(0, limit);
}

export interface UsageRow {
	day: string;
	hour: number;
	device: string;
	platform: string;
	version: string;
	kind: string;
	target: string;
	hits: number;
}

const memUsage: UsageRow[] = [];

/** Adds the per-minute usage counters into app_usage (memory when no database). */
export async function addUsage(rows: UsageRow[]): Promise<void> {
	if (!rows.length) return;
	await initStore();
	storeStats.writes++;
	if (!sql) {
		for (const r of rows) {
			const hit = memUsage.find(
				(m) =>
					m.day === r.day &&
					m.hour === r.hour &&
					m.device === r.device &&
					m.kind === r.kind &&
					m.target === r.target,
			);
			if (hit) hit.hits += r.hits;
			else memUsage.push({ ...r });
		}
		return;
	}
	try {
		// One transaction: either the whole batch lands or none of it, so a retry never double-counts.
		await sql.begin(async (tx) => {
			for (const r of rows) {
				await tx`
					INSERT INTO app_usage (day, hour, device, platform, version, kind, target, hits)
					VALUES (${r.day}, ${r.hour}, ${r.device}, ${r.platform}, ${r.version}, ${r.kind}, ${r.target}, ${r.hits})
					ON CONFLICT (day, hour, device, kind, target) DO UPDATE SET
						hits = app_usage.hits + EXCLUDED.hits,
						platform = EXCLUDED.platform,
						version = EXCLUDED.version`;
			}
		});
	} catch (err) {
		recordError(err);
		throw err;
	}
}

/** All usage rows on or after `sinceDay` (YYYY-MM-DD). */
export async function listUsage(sinceDay: string): Promise<UsageRow[]> {
	await initStore();
	if (!sql)
		return memUsage.filter((r) => r.day >= sinceDay).map((r) => ({ ...r }));
	try {
		const rows = (await sql`
			SELECT to_char(day, 'YYYY-MM-DD') AS day, hour, device, platform, version, kind, target, hits
			FROM app_usage WHERE day >= ${sinceDay}::date`) as UsageRow[];
		return rows.map((r) => ({
			...r,
			hour: Number(r.hour),
			hits: Number(r.hits),
		}));
	} catch (err) {
		recordError(err);
		return [];
	}
}

/**
 * Game IDs in [fromSeason..toSeason] for `sports` whose stored boxscore has
 * derived.groundBalls === "none" or derived.turnovers === "none" AND also
 * have stored play-by-play. Used for non-destructive PBP GB/TO backfill.
 */
export async function listMissingGbToGameIds(opts: {
	fromSeason: number;
	toSeason: number;
	sports: string[];
	limit?: number;
}): Promise<string[]> {
	await initStore();
	const fromDate = `${opts.fromSeason}-01-01`;
	const toDate = `${opts.toSeason}-12-31`;
	const cap = Math.max(1, Math.min(opts.limit ?? 20000, 50000));
	if (!sql) {
		const out: string[] = [];
		for (const [id, entry] of memGames) {
			const g = entry.game;
			if (!opts.sports.includes(g.sport)) continue;
			if (g.date < fromDate || g.date > toDate) continue;
			const b = memDetails.get(`${id}:boxscore`)?.data as
				| V1Boxscore
				| undefined;
			const p = memDetails.get(`${id}:plays`);
			if (!b || !p) continue;
			if (
				b.derived?.groundBalls === "none" ||
				b.derived?.turnovers === "none"
			) {
				out.push(id);
				if (out.length >= cap) break;
			}
		}
		return out;
	}
	try {
		const rows = (await sql`
			SELECT g.id
			FROM games g
			JOIN game_details b ON b.game_id = g.id AND b.kind = 'boxscore'
			JOIN game_details p ON p.game_id = g.id AND p.kind = 'plays'
			WHERE g.sport IN ${sql(opts.sports)}
			  AND g.game_date >= ${fromDate}::date
			  AND g.game_date <= ${toDate}::date
			  AND (
			    b.data->'derived'->>'groundBalls' = 'none'
			    OR b.data->'derived'->>'turnovers' = 'none'
			  )
			ORDER BY g.game_date ASC, g.id ASC
			LIMIT ${cap}`) as Array<{ id: string }>;
		return rows.map((r) => String(r.id));
	} catch (err) {
		recordError(err);
		return [];
	}
}

export async function pingStore(): Promise<boolean> {
	await initStore();
	if (!sql) return false;
	try {
		await sql`SELECT 1`;
		return true;
	} catch (err) {
		recordError(err);
		return false;
	}
}

export type WpJobStatus = "pending" | "claimed" | "done" | "failed";
export interface WpJob {
	id: number;
	kind: string;
	status: WpJobStatus;
	attempts: number;
	result: unknown;
	createdAt: string;
	claimedAt: string | null;
	doneAt: string | null;
	payload?: unknown;
}
/** A claimed job not finished within this window is handed out again. */
export const WP_JOB_RECLAIM_MS = 15 * 60 * 1000;
export const WP_JOB_MAX_ATTEMPTS = 3;
const memJobs: WpJob[] = [];

type WpJobRow = {
	id: number;
	kind: string;
	status: WpJobStatus;
	attempts: number;
	result: unknown;
	payload?: unknown;
	created_at: string | Date;
	claimed_at: string | Date | null;
	done_at: string | Date | null;
};
const iso = (d: string | Date | null) => (d ? new Date(d).toISOString() : null);
function rowToJob(r: WpJobRow): WpJob {
	const job: WpJob = {
		id: Number(r.id),
		kind: r.kind,
		status: r.status,
		attempts: Number(r.attempts),
		result: r.result ?? null,
		createdAt: iso(r.created_at) as string,
		claimedAt: iso(r.claimed_at),
		doneAt: iso(r.done_at),
	};
	if (r.payload !== undefined) job.payload = r.payload;
	return job;
}
const withoutPayload = ({ payload: _p, ...j }: WpJob): WpJob => ({ ...j });

export async function enqueueWpJob(
	kind: string,
	payload: unknown,
): Promise<WpJob> {
	await initStore();
	if (!sql && process.env.DATABASE_URL)
		throw new Error("job store unavailable (Postgres not connected)");
	storeStats.writes++;
	if (!sql) {
		const job: WpJob = {
			id: memJobs.length + 1,
			kind,
			status: "pending",
			attempts: 0,
			result: null,
			createdAt: new Date().toISOString(),
			claimedAt: null,
			doneAt: null,
			payload,
		};
		memJobs.push(job);
		return withoutPayload(job);
	}
	const json = JSON.stringify(payload ?? {});
	const rows = await sql<WpJobRow[]>`
		INSERT INTO wp_jobs (kind, payload) VALUES (${kind}, ${json}::text::jsonb)
		RETURNING id, kind, status, attempts, result, created_at, claimed_at, done_at`;
	return rowToJob(rows[0] as WpJobRow);
}

/**
 * Hand the site its next jobs (oldest first), with payloads. A job claimed
 * more than WP_JOB_RECLAIM_MS ago without a result is retried, up to
 * WP_JOB_MAX_ATTEMPTS, then marked failed.
 */
export async function claimWpJobs(limit: number): Promise<WpJob[]> {
	await initStore();
	const cutoff = new Date(Date.now() - WP_JOB_RECLAIM_MS);
	if (!sql) {
		const out: WpJob[] = [];
		for (const j of memJobs) {
			if (out.length >= limit) break;
			const stale =
				j.status === "claimed" && j.claimedAt && new Date(j.claimedAt) < cutoff;
			if (j.status !== "pending" && !stale) continue;
			if (j.attempts >= WP_JOB_MAX_ATTEMPTS) {
				j.status = "failed";
				j.doneAt = new Date().toISOString();
				j.result = { error: "no result after retries" };
				continue;
			}
			j.status = "claimed";
			j.attempts++;
			j.claimedAt = new Date().toISOString();
			out.push({ ...j });
		}
		return out;
	}
	await sql`
		UPDATE wp_jobs SET status = 'failed', done_at = now(),
			result = '{"error":"no result after retries"}'::jsonb
		WHERE status = 'claimed' AND claimed_at < ${cutoff}
			AND attempts >= ${WP_JOB_MAX_ATTEMPTS}`;
	const rows = await sql<WpJobRow[]>`
		UPDATE wp_jobs SET status = 'claimed', claimed_at = now(), attempts = attempts + 1
		WHERE id IN (
			SELECT id FROM wp_jobs
			WHERE done_at IS NULL
				AND (status = 'pending' OR (status = 'claimed' AND claimed_at < ${cutoff}))
			ORDER BY id LIMIT ${limit}
			FOR UPDATE SKIP LOCKED)
		RETURNING id, kind, status, attempts, result, payload, created_at, claimed_at, done_at`;
	return rows.map(rowToJob).sort((a, b) => a.id - b.id);
}

export async function finishWpJob(
	id: number,
	ok: boolean,
	result: unknown,
): Promise<WpJob | null> {
	if (!Number.isInteger(id) || id < 1) return null;
	await initStore();
	storeStats.writes++;
	const status: WpJobStatus = ok ? "done" : "failed";
	if (!sql) {
		const j = memJobs.find((x) => x.id === id);
		if (!j) return null;
		if (!j.doneAt)
			Object.assign(j, { status, result, doneAt: new Date().toISOString() });
		return withoutPayload(j);
	}
	const json = JSON.stringify(result ?? null);
	const rows = await sql<WpJobRow[]>`
		UPDATE wp_jobs SET status = ${status}, result = ${json}::text::jsonb, done_at = now()
		WHERE id = ${id} AND done_at IS NULL
		RETURNING id, kind, status, attempts, result, created_at, claimed_at, done_at`;
	if (rows[0]) return rowToJob(rows[0]);
	return (await listWpJobs(1, id))[0] ?? null;
}

/** Recent jobs, newest first, without payloads (or one job by id). */
export async function listWpJobs(limit: number, id?: number): Promise<WpJob[]> {
	await initStore();
	if (!sql) {
		const all = id
			? memJobs.filter((j) => j.id === id)
			: [...memJobs].reverse();
		return all.slice(0, limit).map(withoutPayload);
	}
	const rows = id
		? await sql<WpJobRow[]>`
			SELECT id, kind, status, attempts, result, created_at, claimed_at, done_at
			FROM wp_jobs WHERE id = ${id}`
		: await sql<WpJobRow[]>`
			SELECT id, kind, status, attempts, result, created_at, claimed_at, done_at
			FROM wp_jobs ORDER BY id DESC LIMIT ${limit}`;
	return rows.map(rowToJob);
}

/** Test hook: forget in-memory jobs. */
export function resetMemWpJobs() {
	memJobs.length = 0;
}
