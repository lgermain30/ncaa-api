import type { V1Game } from "./types";

/*
 * NCAA occasionally leaves a game marked in progress forever (e.g. 2013 men's
 * D1 games that never got a result: gameState "I", no score, no period). Left
 * alone they show as live and keep the poller on its 20s live cadence.
 *
 * - No sign of play (no score, period, clock or linescore) and scheduled more
 *   than NO_EVIDENCE_HOURS ago: it never started as far as NCAA's data shows,
 *   so it is stored as "pre" like the other unplayed games on old boards.
 * - Signs of play but started more than HELD_HOURS ago: likely suspended or
 *   abandoned. The stored record is kept as NCAA has it (flagged for review),
 *   but it is left out of the live list and live polling.
 *
 * Delayed starts, weather holds and long overtimes stay live: both windows are
 * measured from the scheduled start and are far longer than any game day.
 */
export const NO_EVIDENCE_HOURS =
	Number(process.env.STALE_LIVE_NO_EVIDENCE_HOURS) || 12;
export const HELD_HOURS = Number(process.env.STALE_LIVE_HELD_HOURS) || 72;

const HOUR_MS = 60 * 60_000;

function present(v: unknown): boolean {
	return v !== null && v !== undefined && v !== "";
}

export function hasPlayEvidence(game: V1Game): boolean {
	return (
		present(game.home.score) ||
		present(game.away.score) ||
		present(game.status.period) ||
		present(game.status.clock) ||
		game.linescore.length > 0
	);
}

function hoursSinceStart(game: V1Game, now: number): number | null {
	if (game.startEpoch) return (now - game.startEpoch * 1000) / HOUR_MS;
	if (!game.date) return null;
	// Date only: count from the end of that day (ET is within 5h of UTC).
	const endOfDay = Date.parse(`${game.date}T23:59:59-05:00`);
	return Number.isNaN(endOfDay) ? null : (now - endOfDay) / HOUR_MS;
}

export type LiveVerdict = "live" | "never-started" | "held";

export function liveVerdict(game: V1Game, now = Date.now()): LiveVerdict {
	if (game.status.state !== "live") return "live";
	const hours = hoursSinceStart(game, now);
	if (hours === null) return "live";
	if (!hasPlayEvidence(game) && hours > NO_EVIDENCE_HOURS)
		return "never-started";
	if (hours > HELD_HOURS) return "held";
	return "live";
}

/** A "live" game with no sign of play long after its start becomes "pre". */
export function demoteNeverStarted(game: V1Game, now = Date.now()): V1Game {
	if (liveVerdict(game, now) !== "never-started") return game;
	return {
		...game,
		status: {
			...game.status,
			state: "pre",
			clock: "",
			display: game.startTime || "TBA",
		},
	};
}
