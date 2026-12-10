/**
 * Corrections for lax.com program data that lags the real world.
 *
 * Defunct programs: lax.com keeps a current-season row (0-0, last roster) for
 * teams that no longer exist, so they would otherwise show up in the Teams
 * tab with a "coming soon" next season. Sources: lindenwoodlions.com lists
 * "Men's Lacrosse (Discontinued)" (dropped after 2024); Cabrini University
 * closed after the 2023-24 year (cabriniathletics.com now redirects to
 * Villanova). The College of Saint Rose closed June 2024 (last commencement
 * May 11, 2024); Wells College ceased operations June 30, 2024 (men's team
 * last played 2023); Keystone College still operates but gokcgiants.com no
 * longer lists lacrosse among its sports (men last played 2024, women 2023).
 *
 * Head coaches: lax.com keeps the previous coach after a change. Sources:
 * virginiasports.com 2026-27 staff lists Kevin Cassese as Head Coach;
 * suseagulls.com "Axel promoted to Head Men's Lacrosse Coach" after Jim
 * Berkman's retirement.
 */

/** lax.com team id -> last season the program played. */
export const DEFUNCT_PROGRAMS: Record<string, number> = {
	lindenwood: 2024,
	cabrini: 2024,
	"cabrini-w": 2024,
	"saint-rose": 2024,
	"saint-rose-w": 2024,
	wells: 2023,
	"wells-w": 2024,
	keystone: 2024,
	"keystone-w": 2023,
};

export function programActive(id: string, season: number): boolean {
	const last = DEFUNCT_PROGRAMS[id];
	return last == null || season <= last;
}

type CoachFix = { coach: string; from: number };

/** lax.com team id -> head coach from the given season on. */
export const HEAD_COACH_FIXES: Record<string, CoachFix> = {
	virginia: { coach: "Kevin Cassese", from: 2027 },
	salisbury: { coach: "Justin Axel", from: 2027 },
};

export function headCoach(
	id: string,
	season: number,
	fallback: string | null | undefined,
): string | null {
	const fix = HEAD_COACH_FIXES[id];
	return fix && season >= fix.from ? fix.coach : fallback || null;
}
