import { TieredCache } from "../cache";
import {
	getBio,
	getLaxSeason,
	listBoardTeams,
	listGames,
	listPlayerGameLines,
	listTeamFinalBoxes,
	listTeamFinals,
	type StoredFinalBox,
	type StoredTeamFinal,
	type StoredTeamIdentity,
	upsertLaxSeason,
} from "../store";
import { upstreamJson } from "../upstream";
import {
	conferenceFix,
	displayConference,
	fixedConferenceRecord,
} from "./conferenceFixes";
import { formatHometown } from "./hometown";
import { boxscoreIsBlank } from "./pbpbox";
import {
	bioKey,
	getRosterBio,
	matchBio,
	refreshRosterBio,
	type StoredRosterBio,
} from "./rosterbio";
import {
	storedHomeVenues,
	teamSchoolSchedule,
	withOpponentVenues,
} from "./schoolschedule";
import {
	getSchoolStats,
	refreshSchoolStats,
	type StoredSchoolStats,
} from "./schoolstats";
import type { Served } from "./service";
import { DEFUNCT_PROGRAMS, headCoach, programActive } from "./teamFixes";
import type { V1Game } from "./types";
import {
	getWebSeason,
	mergeWebSchedule,
	rosterFromWeb,
	webSeasonYears,
} from "./webseasons";

/*
 * Team directory, season schedule/results and rosters. NCAA publishes none of
 * these for lacrosse, so they come from lax.com's public stats API (the same
 * source the CLN WordPress plugin uses for rosters). Teams are addressed by
 * lax.com's url_name, but `lookupTeam` also accepts an NCAA seoName or display
 * name so a game row can link straight to the team page.
 */

export type Sport = "lacrosse-men" | "lacrosse-women";
export type Division = "d1" | "d2" | "d3";

const LAX_API = "https://www.laxshop.com/shopify_stats.php";
const cache = new TieredCache("lax-teams-v3", 30 * 60 * 1000);

export interface V1TeamSummary {
	/** lax.com url_name, the id used by /v1/teams/.../:id */
	id: string;
	name: string;
	/** NCAA seoName when we could match it (drives /logo), else null */
	seoName: string | null;
	conference: string | null;
	rank: number | null;
	wins: number;
	losses: number;
}

export interface V1TeamGame {
	date: string;
	/** "01:00 PM" local as published, null when unknown */
	time: string | null;
	opponent: {
		id: string | null;
		name: string;
		seoName: string | null;
		rank: number | null;
	};
	/** true = we hosted, false = away; neutral sites are reported as home by the source */
	home: boolean;
	final: boolean;
	score: { us: number; them: number } | null;
	result: "W" | "L" | "T" | null;
	playoff: string | null;
	/** NCAA game id when the game is in our stored NCAA results */
	gameId?: string | null;
	/** Set on schedules read from the school's site (next season) */
	neutral?: boolean;
	/** Venue name, from the school's schedule page or the stored NCAA game */
	venue?: string | null;
	/** "Oxford, OH" from the stored NCAA game; null when unknown */
	city?: string | null;
	/** Final decided in overtime */
	ot?: boolean;
	tv?: string | null;
}

export interface V1RosterPlayer {
	id: string;
	number: string | null;
	name: string;
	position: string | null;
	year: string | null;
	hometown: string | null;
	/** `6'1"` from the school's athletics site, null when unpublished */
	height: string | null;
	/** pounds, null when unpublished */
	weight: number | null;
	highSchool: string | null;
	/** school the player last played for before this one (transfers), when the school site lists one */
	previousSchool: string | null;
	/** From the NCAA box scores we store; null when we hold none for the season or can't match the player */
	gamesPlayed: number | null;
	gamesStarted: number | null;
	stats: {
		goals: number;
		assists: number;
		shots: number;
		groundBalls: number;
		turnovers: number;
		causedTurnovers: number;
		faceoffsWon: number;
		faceoffsTaken: number;
		saves: number;
		shotsFaced: number;
	};
}

export interface V1TeamDetail {
	id: string;
	name: string;
	seoName: string | null;
	sport: Sport;
	division: Division;
	season: string;
	coach: string | null;
	conference: string | null;
	rank: number | null;
	overall: { wins: number; losses: number };
	conferenceRecord: { wins: number; losses: number } | null;
	website: string | null;
	seasons: string[];
	schedule: V1TeamGame[];
	roster: V1RosterPlayer[];
	/** "school" = scraped from the athletics site (current roster), "lax" = lax.com */
	rosterSource: "school" | "lax";
	/** roster year when the roster comes from the school site */
	rosterSeason: string | null;
	/**
	 * "school" when season totals come from the school's official stats page,
	 * "ncaa" when they're summed from NCAA box scores (no school page, and NCAA
	 * has a box score for every final), otherwise lax.com.
	 */
	statsSource?: "school" | "ncaa" | "lax";
	/** "school" when the schedule comes from the school's site (lax.com hasn't posted it) */
	scheduleSource?: "school";
	/**
	 * Players with a line on the season's official stats page who aren't on the
	 * listed roster (it's already next season's: graduates, departures).
	 */
	formerPlayers?: V1RosterPlayer[];
	/** where this season page came from and whether its results matched our NCAA games */
	provenance: TeamProvenance | null;
}

export interface TeamProvenance {
	source: "lax.com" | "cln-store";
	/** results agreed with every stored NCAA final we could line up */
	verified: boolean;
	checked: number;
	disagreed: number;
	fetchedAt: string;
}

export interface ScheduleVerification {
	/** finals we could line up with a stored NCAA game */
	checked: number;
	agreed: number;
	disagreed: {
		date: string;
		opponent: string;
		lax: { us: number; them: number };
		ncaa: { us: number; them: number };
	}[];
	/** finals with no stored NCAA game that day (NCAA never listed it, or name mismatch) */
	unmatched: number;
	verified: boolean;
}

interface LaxSeasonSnapshot {
	team: V1TeamDetail;
	fetchedAt: string;
	verification: ScheduleVerification;
}

/* lax.com payload shapes (strings for most numbers) */
interface LaxTeam {
	label?: string;
	name?: string;
	url_name: string;
	wins?: string | number;
	losses?: string | number;
	rank?: string | number;
	conference?: { label: string }[];
}
interface LaxTeamFull {
	team: {
		name: string;
		url_name: string;
		wins?: string | number;
		losses?: string | number;
		coach?: string;
		rank?: string | number;
		conference_name?: string;
		website?: string;
		years?: string[];
	}[];
	conference: {
		teams?: {
			url: string;
			conf_wins?: number | string;
			conf_losses?: number | string;
		}[];
	} | null;
	schedule:
		| {
				date: string;
				time?: string;
				playoff_name?: string;
				is_final?: string | number;
				opponent_name?: string;
				opponent_url_name?: string;
				opponent_rank?: string | number;
				our_goals?: string | number | null;
				opponent_goals?: string | number | null;
				where?: string;
				result?: string;
		  }[]
		| null;
	players:
		| {
				player_id: string;
				number?: string;
				name: string;
				position?: string;
				year?: string;
				town?: string;
				state?: string;
				goals?: string | number;
				assists?: string | number;
				shots?: string | number;
				ground_balls?: string | number;
				turnovers?: string | number;
				caused_turnovers?: string | number;
				faceoffs_won?: string | number;
				faceoffs_taken?: string | number;
				saves?: string | number;
				shots_faced?: string | number;
		  }[]
		| null;
}

export function laxDivision(sport: Sport, division: Division): number {
	const n = Number(division.slice(1));
	return sport === "lacrosse-women" ? n + 3 : n;
}

export function defaultTeamSeason(now = new Date()): string {
	return String(now.getFullYear());
}

/**
 * Once the season is over (July onward) every team gets a next-season tab,
 * shown as "coming soon" until the school posts a schedule or roster.
 */
export function offseasonNextSeason(now = new Date()): string | null {
	return now.getMonth() >= 6 ? String(now.getFullYear() + 1) : null;
}

/**
 * lax.com keeps last season's final poll on the team directory all offseason;
 * the next season's polls start in the new year, so no rank is shown until then.
 */
export function directoryRank(v: unknown, now = new Date()): number | null {
	return offseasonNextSeason(now) ? null : rankOf(v);
}

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const rankOf = (v: unknown): number | null => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : null;
};

const ACRONYMS: Record<string, string> = {
	njit: "NJIT",
	umbc: "UMBC",
	umass: "UMass",
	liu: "LIU",
	vmi: "VMI",
	iupui: "IUPUI",
	suny: "SUNY",
	rpi: "RPI",
	mit: "MIT",
	rit: "RIT",
	wpi: "WPI",
	tcnj: "TCNJ",
	ncaa: "NCAA",
	uc: "UC",
	usc: "USC",
	ucla: "UCLA",
	unc: "UNC",
	smu: "SMU",
	byu: "BYU",
	nyu: "NYU",
	cuny: "CUNY",
	upenn: "UPenn",
	lsu: "LSU",
	uconn: "UConn",
	umd: "UMD",
	unh: "UNH",
	uri: "URI",
	uva: "UVA",
	usf: "USF",
	fdu: "FDU",
	pfw: "PFW",
	depaul: "DePaul",
	desales: "DeSales",
	lemoyne: "Le Moyne",
	mcdaniel: "McDaniel",
	mckendree: "McKendree",
	mcmurry: "McMurry",
};

const POSITION_WORDS =
	/^(a|m|d|g|lsm|ssdm|fo|fogo|f|c|attack|attackman|midfield|midfielder|midi|middie|defense|defence|defenseman|defender|goalie|goalkeeper|goaltender|face-?off|faceoffs?|close|long-?stick|long-?pole|short-?stick|specialist|utility|dm|om|sm|ld|ls|fs|off|def)$/i;

/**
 * Clean lax.com player names for older seasons, which sometimes carry the
 * position in the name ("austin blumbergs a /", "brandon ramirez face-off",
 * "will whitney defense/long-stick") or are stored "Last, First".
 */
export function playerName(raw: string): string {
	let name = raw.replace(/\s+/g, " ").trim();
	const comma = name.match(/^([^,]+),\s*(.+)$/);
	if (comma) name = `${comma[2]} ${comma[1]}`.trim();
	const words = name.split(" ");
	while (words.length > 2) {
		const last = words[words.length - 1];
		if (
			last === "/" ||
			last.split("/").every((part) => part === "" || POSITION_WORDS.test(part))
		) {
			words.pop();
			continue;
		}
		break;
	}
	return words.join(" ");
}

/** Title-case lax.com's lowercase school names ("johns hopkins" -> "Johns Hopkins"). */
export function titleCase(name: string): string {
	return name
		.split(/(\s+|-|\()/)
		.map((w) => ACRONYMS[w.toLowerCase()] ?? w)
		.join("")
		.split(/(\s+|-|\()/)
		.map((w) =>
			/^[a-z]/.test(w)
				? w.length <= 3 && w === w.toUpperCase()
					? w
					: w.charAt(0).toUpperCase() + w.slice(1)
				: w,
		)
		.join("")
		.replace(/\bSt\b\.?/g, "St.")
		.replace(/\((\w)/g, (_, c: string) => `(${c.toUpperCase()}`);
}

const STATE_SUFFIX =
	/\b(ny|nj|md|ga|fl|ma|wi|nc|pa|ct|ca|dc|mo|in|il|tx|va|oh|mn|wp|women|w|m)$/;

/**
 * Match keys for an NCAA team name/seoName or lax.com id. NCAA and lax.com
 * abbreviate differently ("st-johns-ny" vs "saint-johns", "loyola-maryland" vs
 * "loyola"), so each name yields a few progressively looser keys and two teams
 * match when they share any key. Keys are ordered strict → loose.
 */
export function matchKeys(s: string): string[] {
	let base = s
		.toLowerCase()
		.replace(/\(.*?\)/g, " ")
		.replace(/&/g, " and ")
		.replace(/[_.'’]/g, "")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
	base = base.replace(STATE_SUFFIX, "").trim();
	base = base
		.replace(/\bsaint\b/g, "st")
		.replace(/\bmount\b/g, "mt")
		.replace(/\bstate university of new york( at)?\b/g, "suny")
		.replace(/\bstate university of new york\b/g, "suny")
		.replace(/\binstitute of technology\b|\btech\b/g, "tech")
		.replace(/\buniv\b/g, "university")
		.replace(/\bthe\b|\bof\b|\bat\b|\bin\b/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	const keys: string[] = [];
	const push = (k: string) => {
		const key = k.replace(/[^a-z0-9]/g, "");
		if (key && !keys.includes(key)) keys.push(key);
	};
	push(base);
	push(base.replace(/\bstate\b/g, "st"));
	push(base.replace(/\bst\b/g, "state"));
	push(base.replace(/\bcollege\b|\buniversity\b/g, ""));
	return keys;
}

/** Hand overrides where the names simply differ (NCAA seoName → lax id). */
const ALIASES: Record<string, string | string[]> = {
	"loyola-maryland": "loyola",
	"army-west-point": ["army", "armywp"],
	army: ["army", "armywp"],
	"albany-ny": "albany",
	"st-johns-ny": "saint-johns",
	"mt-st-marys": "mount-saint-marys",
	"queens-nc": "queens",
	charlotte: "unccharlotte",
	fdu: "fairleigh-dickinson",
	"st-bonaventure": "st-bonaventure",
	"southern-nh": ["southern-new-hampshire", "so-new-hampshire"],
	"rochester-inst": "rit",
	rensselaer: "rpi",
	"adams-st": "adams-state",
	"suny-potsdam": ["potsdam-state", "potsdam"],
	"eastern-conn-st": "eastern-connecticut",
	"st-josephs-li": ["st.-joseph's-college-ny", "st-josephs-ny"],
	"dominican-ca": "dominicanca",
	"wis-river-falls": "uwriver-falls",
	"wis-la-crosse": "uwlacrosse",
	"emmanuel-ga": "emmanuel-georgia",
	"embry-riddle-fl": "embryriddle",
	"colorado-mesa": "mesa",
	"ala-huntsville": "alabama-huntsville",
	"dist-columbia": "district-of-columbia",
	"suny-maritime": "new-york-maritime",
	"st-john-fisher": "saint-john-fisher",
	"st-marys-md": "saint-marys-md",
	"penn-tech": "penn_college",
	wentworth: "wentworth-tech",
	stevens: "stevens-tech",
	castleton: "castleton-state",
	"merchant-marine": "us-merchant-marine",
	"farmingdale-st": "farmingdale",
	"western-conn-st": "western-connecticut",
	"southern-conn-st": "southern-connecticut",
	"central-conn-st": "centralconnecticut",
	"concordia-wi": "concordia-wi",
	"va-wesleyan": "virginia-wesleyan",
	"plattsburgh-st": "plattsburgh",
	"mt-st-mary-ny": "mount-st-mary",
	"sage-colleges": "sage",
	sunyit: "suny-poly",
	"morrisville-st": "morrisville",
	"purchase-st": "purchase",
	"st-lawrence": "saint-lawrence",
	"philadelphia-u": "jefferson",
	"dominican-ny": "dominican-college",
	"alfred-st": "alfred-state",
	catholic: "catholic-dc",
	"mt-st-vincent": "mount-saint-vincent",
	msoe: "milwaukee-engineering",
	"claremont-m-s": "claremontmuddscripps",
	"maryville-mo": "maryville",
	penn: "pennsylvania",
	indianapolis: "uindy",
	"southern-california": "usc",
	"florida-tech": "florida-tech",
};

async function laxJson<T>(params: Record<string, string | number>): Promise<T> {
	const qs = new URLSearchParams(
		Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
	);
	return upstreamJson<T>(`${LAX_API}?${qs}`, {
		headers: {
			"User-Agent": "Mozilla/5.0",
			Referer: "https://www.lax.com/",
			Accept: "application/json",
		},
	});
}

async function cached<T>(
	key: string,
	load: () => Promise<T>,
): Promise<Served<T>> {
	const fresh = (cache.get(key) ?? (await cache.getShared(key))) as
		| T
		| undefined;
	if (fresh !== undefined)
		return { data: fresh, updatedAt: new Date().toISOString(), stale: false };
	try {
		const data = await load();
		cache.set(key, data);
		return { data, updatedAt: new Date().toISOString(), stale: false };
	} catch (err) {
		const stale = await cache.getStale(key);
		if (!stale) throw err;
		return {
			data: stale.value as T,
			updatedAt: new Date(Date.now() - stale.ageSeconds * 1000).toISOString(),
			stale: true,
		};
	}
}

interface IndexedTeam {
	id: string;
	seoName: string | null;
	idKeys: string[];
	nameKeys: string[];
}

export function indexTeams(
	teams: { id: string; name: string; seoName?: string | null }[],
): IndexedTeam[] {
	return teams.map((t) => ({
		id: t.id,
		seoName: t.seoName ?? null,
		idKeys: matchKeys(t.id),
		nameKeys: matchKeys(t.name),
	}));
}

export function resolve(
	indexed: IndexedTeam[],
	idOrName: string,
): string | null {
	const exact = indexed.find((t) => t.id === idOrName);
	if (exact) return exact.id;
	// NCAA seoNames abbreviate ("fla-southern", "southern-nh"), so match them as-is first.
	const bySeo = indexed.find((t) => t.seoName === idOrName);
	if (bySeo) return bySeo.id;
	const alias = ALIASES[idOrName.toLowerCase()];
	const candidates = alias ? [alias, idOrName].flat() : [idOrName];
	for (const candidate of candidates) {
		const byId = indexed.find(
			(t) =>
				t.id === candidate ||
				t.id.replace(/-(w|m|women|womens)$/, "") === candidate,
		);
		if (byId) return byId.id;
		for (const key of matchKeys(candidate)) {
			const hit =
				indexed.find((t) => t.idKeys[0] === key) ??
				indexed.find((t) => t.nameKeys[0] === key) ??
				indexed.find((t) => t.idKeys.includes(key) || t.nameKeys.includes(key));
			if (hit) return hit.id;
		}
	}
	return null;
}

/**
 * lax.com id -> NCAA seoName for a board, from the teams we have seen in stored
 * games this season. Lets the app show NCAA logos for lax.com-sourced teams.
 */
async function seoNamesFor(
	sport: Sport,
	division: Division,
	indexed: IndexedTeam[],
	season: string,
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const ncaa: StoredTeamIdentity[] = [];
	for (const s of [season, String(Number(season) - 1)])
		ncaa.push(...(await listBoardTeams(sport, division, s)));
	for (const t of ncaa) {
		const id = resolve(indexed, t.seoName) ?? resolve(indexed, t.shortName);
		if (id && !out.has(id)) out.set(id, t.seoName);
	}
	return out;
}

/** lax.com id → athletics site for teams lax.com lists without one. */
const WEBSITE_FALLBACK: Record<string, string> = {
	"fairleigh-dickinson-w": "https://fduknights.com/sports/wlax",
	// lax.com's team page 500s on the apostrophe in this id; the site is framed from sjcgoldeneagles.com
	"st.-joseph's-college-ny": "https://sjliathletics.com/sports/mens-lacrosse",
};

/** lax.com's team page, or an empty answer when lax.com itself errors on the team. */
function getTeamRawSafe(
	sport: Sport,
	division: Division,
	id: string,
	season: string,
): Promise<Served<V1TeamDetail | null>> {
	return getTeamRaw(sport, division, id, season).catch(() => ({
		data: null,
		updatedAt: new Date().toISOString(),
		stale: false,
	}));
}

/**
 * lax.com id (gender suffix stripped) → NCAA seoName for teams that never show
 * up in stored NCAA games (or whose names differ too much to match), so they
 * still get a crest via /logo. Every seoName here was verified against
 * ncaa.com's logo library.
 */
const SEO_FALLBACK: Record<string, string> = {
	"uc-colorado-springs": "uc-colo-springs",
	"adams-state": "adams-st",
	albion: "albion",
	"alderson-broaddus": "alderson-broaddus",
	aldersonbroaddus: "alderson-broaddus",
	allegheny: "allegheny",
	alliance: "nyack",
	"american-international": "american-intl",
	anderson: "anderson-in",
	asbury: "asbury",
	averett: "averett",
	bard: "bard",
	becker: "becker",
	beloit: "beloit",
	benedictine: "benedictine-il",
	"birmingham-southern": "birmingham-so",
	birminghamsouthern: "birmingham-so",
	boston: "boston-u",
	"bryn-athyn": "bryn-athyn",
	cabrini: "cabrini",
	cairn: "cairn",
	"carroll-wisc": "carroll-wi",
	cazenovia: "cazenovia",
	centenary: "centenary-nj",
	centralmichigan: "central-mich",
	chowan: "chowan",
	"christopher-newport": "chris-newport",
	"coast-guard": "coast-guard",
	"college-of-new-jersey": "tcnj",
	"colorado-college": "colorado-col",
	"concordia-chicago": "concordia-chicago",
	"concordia-wi": "concordia-wi",
	"connecticut-college": "connecticut-col",
	"cornell-college": "cornell-college",
	"csu-pueblo": "colorado-st-pueblo",
	curry: "curry",
	dallas: "dallas",
	earlham: "earlham",
	"eastern-mennonite": "east-mennonite",
	"eastern-michigan": "eastern-mich",
	"eastern-nazarene": "eastern-nazarene",
	elms: "elms",
	erskine: "erskine",
	ferrum: "ferrum",
	fit: "florida-tech",
	"florida-southern": "fla-southern",
	fontbonne: "fontbonne",
	franciscan: "franciscan",
	franklin: "franklin",
	fresnostate: "fresno-st",
	geneseo: "suny-geneseo",
	"green-mountain": "green-mountain",
	hamline: "hamline",
	heidelberg: "heidelberg",
	hendrix: "hendrix",
	hollins: "hollins",
	houghton: "houghton",
	huntingdon: "huntingdon",
	husson: "husson",
	"illinois-wesleyan": "ill-wesleyan",
	"johnson--wales-providence": "johnson-wales-ri",
	"johnson-and-wales": "johnson-wales-ri",
	"johnson-state": "johnson-st",
	"jwu-denver": "johnson-wales-co",
	keystone: "keystone",
	"la-roche": "la-roche",
	"lancaster-bible": "lancaster-bible",
	limestone: "limestone",
	lindenwood: "lindenwood",
	"liu-post": "liu-post",
	"lyndon-state": "lyndon-st",
	mainefarmington: "me-farmington",
	manhattanville: "manhattanville",
	"maritime-college": "suny-maritime",
	"mary-washington": "mary-washington",
	"massachusetts-cla": "mcla",
	mcla: "mcla",
	medaille: "medaille",
	michigan: "michigan",
	"monmouth-il": "monmouth-il",
	"monmouth-illinois": "monmouth-il",
	"mount-ida": "mount-ida",
	"mount-st-joseph": "mt-st-joseph",
	"new-england-college": "new-england-col",
	"new-paltz": "suny-new-paltz",
	newbury: "newbury",
	"north-central": "north-central-il",
	"north-central-univ.-(mn)": "north-central-mn",
	"northern-michigan": "northern-mich",
	northland: "northland",
	"northwestern-mn": "northwestern-st-paul",
	"northwestern-st-paul": "northwestern-st-paul",
	"notre-dame-de-namur": "notre-dame-de-namur",
	"notre-dame-md": "notre-dame-md",
	"notre-dame-oh": "notre-dame-oh",
	notredamemd: "notre-dame-md",
	nvulyndon: "lyndon-st",
	nyack: "nyack",
	nyit: "nyit",
	"ohio-valley": "ohio-valley",
	olivet: "olivet",
	oneonta: "oneonta-st",
	oswego: "oswego-st",
	"palm-beach-atlantic": "palm-beach-atl",
	palmbeachatlantic: "palm-beach-atl",
	"penn-stateabington": "penn-st-abington",
	"plattsburg-state": "plattsburgh-st",
	"rhode-island-college": "rhode-island-col",
	rhodes: "rhodes",
	rosemont: "rosemont",
	rutgerscamden: "rutgers-camden",
	"saint-rose": "saint-rose",
	saintfrancis: "st-francis-pa",
	simmons: "simmons",
	"southern-maine": "southern-me",
	"southern-virginia": "southern-va",
	southflorida: "south-fla",
	southwestern: "southwestern-tx",
	"st-marys-md": "st-marys-md",
	stonybrook: "stony-brook",
	"suny-cobleskill": "cobleskill-st",
	swarthmore: "swarthmore",
	"trinity-dc": "trinity-washington",
	"umass-dartmouth": "umass-dartmouth",
	"univ-of-dc": "dist-columbia",
	"univ-of-new-england": "u-new-england",
	"university-of-dallas": "dallas",
	"university-of-new-england": "u-new-england",
	"upper-iowa": "upper-iowa",
	"uw-stout": "wis-stout",
	uwstevenspoint: "wis-stevens-point",
	wartburg: "wartburg",
	"washington--jefferson": "wash-jeff",
	"washington--lee": "wash-lee",
	"washington-and-jefferson": "wash-jeff",
	"washington-and-lee": "wash-lee",
	"washington-college": "washington-col",
	waynesburg: "waynesburg",
	wells: "wells",
	wesley: "wesley",
	"west-virginia-wesleyan": "west-va-wesleyan",
	"western-new-england": "western-new-eng",
	whittier: "whittier",
	"william-smith": "william-smith",
	"wisconsin-eau-claire": "wis-eau-claire",
	wooster: "wooster",
};

const stripGender = (id: string) => id.replace(/-(w|m|womens|women)$/, "");

/** lax.com sometimes repeats a team (e.g. Trinity-DC ×12); keep its row with a conference and the most games. */
export function dedupeTeams<
	T extends Pick<V1TeamSummary, "id" | "conference" | "wins" | "losses">,
>(teams: T[]): T[] {
	const score = (t: T) =>
		(t.conference ? 1e6 : 0) + (t.wins ?? 0) + (t.losses ?? 0);
	const best = new Map<string, T>();
	for (const t of teams) {
		const prev = best.get(t.id);
		if (!prev || score(t) > score(prev)) best.set(t.id, t);
	}
	return teams.filter((t) => best.get(t.id) === t);
}

export function getTeams(
	sport: Sport,
	division: Division,
): Promise<Served<V1TeamSummary[]>> {
	const div = laxDivision(sport, division);
	// Keyed on the offseason flag so a stored directory never carries a
	// rank across July 1 or hides one past January 1.
	const offseason = offseasonNextSeason() !== null;
	const keyFor = (off: boolean) =>
		`teams:${div}:${off ? "offseason" : "season"}`;
	return cached(keyFor(offseason), async () => {
		const raw = await laxJson<LaxTeam[]>({ action: "getTeams", division: div });
		const teams = dedupeTeams(
			raw
				.filter(
					(t) =>
						t?.url_name &&
						programActive(t.url_name, Number(defaultTeamSeason())),
				)
				.map((t) => ({
					id: t.url_name,
					name: titleCase(t.label || t.name || t.url_name),
					seoName: null as string | null,
					conference: displayConference(
						conferenceFix(t.url_name) ?? t.conference?.[0]?.label,
					),
					rank: directoryRank(t.rank),
					wins: num(t.wins),
					losses: num(t.losses),
				})),
		).sort((a, b) => a.name.localeCompare(b.name));
		const seo = await seoNamesFor(
			sport,
			division,
			indexTeams(teams),
			defaultTeamSeason(),
		);
		for (const t of teams)
			t.seoName = SEO_FALLBACK[stripGender(t.id)] ?? seo.get(t.id) ?? null;
		// A logo once matched never disappears because one lookup came back short.
		const last = (
			(await cache.getStale(keyFor(offseason))) ??
			(await cache.getStale(keyFor(!offseason)))
		)?.value as V1TeamSummary[] | undefined;
		const before = new Map(last?.map((t) => [t.id, t.seoName]) ?? []);
		for (const t of teams) t.seoName ??= before.get(t.id) ?? null;
		return teams;
	});
}

/** Resolve a lax url_name, NCAA seoName or display name to a team id. */
export async function lookupTeam(
	sport: Sport,
	division: Division,
	idOrName: string,
): Promise<string | null> {
	const { data: teams } = await getTeams(sport, division);
	// Discontinued programs are off the list but their past seasons still load.
	return resolve(indexTeams(teams), idOrName) ?? defunctId(sport, idOrName);
}

/** lax.com id of a discontinued program, from its id or NCAA seoName. */
function defunctId(sport: Sport, idOrName: string): string | null {
	const women = sport === "lacrosse-women";
	const candidates = women ? [idOrName, `${idOrName}-w`] : [idOrName];
	return (
		candidates.find(
			(c) => c in DEFUNCT_PROGRAMS && c.endsWith("-w") === women,
		) ?? null
	);
}

/** NCAA seoName for a team no longer on the lax.com list (discontinued programs). */
function seoNameOf(teams: V1TeamSummary[], id: string): string | null {
	return (
		teams.find((t) => t.id === id)?.seoName ??
		(id in DEFUNCT_PROGRAMS ? id.replace(/-w$/, "") : null)
	);
}

const EMPTY_STATS: V1RosterPlayer["stats"] = {
	goals: 0,
	assists: 0,
	shots: 0,
	groundBalls: 0,
	turnovers: 0,
	causedTurnovers: 0,
	faceoffsWon: 0,
	faceoffsTaken: 0,
	saves: 0,
	shotsFaced: 0,
};

const CLASS_YEARS: Record<string, string> = {
	freshman: "Fr",
	sophomore: "So",
	junior: "Jr",
	senior: "Sr",
	graduate: "Gr",
	"graduate student": "Gr",
	"redshirt freshman": "R-Fr",
	"redshirt sophomore": "R-So",
	"redshirt junior": "R-Jr",
	"redshirt senior": "R-Sr",
	"1st year": "Fr",
	"2nd year": "So",
	"3rd year": "Jr",
	"4th year": "Sr",
	"5th year": "Gr",
};

const classYear = (y: string | null) => {
	if (!y) return null;
	const long = CLASS_YEARS[y.trim().toLowerCase()];
	if (long) return long;
	return y.replace(/\.$/, "").replace(/^(\w)/, (c) => c.toUpperCase());
};

const POSITION_CODES: Record<string, string> = {
	attack: "A",
	attackman: "A",
	attacker: "A",
	att: "A",
	midfield: "M",
	midfielder: "M",
	mid: "M",
	midi: "M",
	middie: "M",
	defense: "D",
	defence: "D",
	defenseman: "D",
	defender: "D",
	def: "D",
	goalie: "G",
	goalkeeper: "G",
	goaltender: "G",
	gk: "G",
	faceoff: "FO",
	"face-off": "FO",
	fogo: "FO",
	"faceoff specialist": "FO",
	"face-off specialist": "FO",
	"long stick midfielder": "LSM",
	"long-stick midfielder": "LSM",
	"longstick midfielder": "LSM",
	"long stick midfield": "LSM",
	"long-stick midfield": "LSM",
	"longstick midfield": "LSM",
	"long stick": "LSM",
	"long-stick": "LSM",
	longstick: "LSM",
	"defensive midfielder": "SSDM",
	"defensive midfield": "SSDM",
	"short stick defensive midfielder": "SSDM",
	"short-stick defensive midfielder": "SSDM",
	"short stick defensive midfield": "SSDM",
	"short-stick defensive midfield": "SSDM",
};

/** School sites spell positions out ("Attackman/Midfielder"); shorten to A/M. */
export function positionCode(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const code = raw
		.split("/")
		.map((part) => part.trim().toLowerCase().replace(/\s+/g, " "))
		.filter(Boolean)
		.map((part) => POSITION_CODES[part] ?? part.toUpperCase())
		.join("/");
	return code || null;
}

/** Student assistants / managers some schools list among the players. */
const NON_PLAYER_ROLE =
	/\b(student\s+(assistant|manager|coach)|manager|assistant\s+coach|head\s+coach|trainer|staff)\b/i;

export function isNonPlayerRole(position: string | null | undefined): boolean {
	return !!position && NON_PLAYER_ROLE.test(position);
}

const SCHOOL_NAME = /\b(high\s+school|h\.?s\.?|academy|prep|school)$/i;
const CITY_STATE = /^[^,]+,\s*[A-Za-z. ]{2,}$/;

/**
 * Some rosters are entered with the columns crossed ("Comsewogue High
 * School" as hometown, "Port Jefferson Station, N.Y." as high school);
 * put each value back where it belongs.
 */
export function fixHometownSchool<
	T extends { hometown: string | null; highSchool: string | null },
>(p: T): T {
	const { hometown, highSchool } = p;
	if (
		hometown &&
		highSchool &&
		SCHOOL_NAME.test(hometown) &&
		!SCHOOL_NAME.test(highSchool) &&
		CITY_STATE.test(highSchool)
	)
		return { ...p, hometown: highSchool, highSchool: hometown };
	return p;
}

/**
 * Current-season roster straight from the school's site (the source of truth
 * as new rosters are posted), with each player's lax.com line matched in by
 * number/name for stats and ids. Returners keep their stats; newcomers get 0s.
 */
function schoolRoster(
	bio: StoredRosterBio,
	lax: V1RosterPlayer[],
): V1RosterPlayer[] {
	return bio.players
		.filter((sp) => !isNonPlayerRole(sp.position))
		.map(fixHometownSchool)
		.map((sp, i) => {
			const lp = sameNamePlayer(lax, sp);
			return {
				id: lp?.id ?? `school-${sp.number ?? i}-${sp.name}`,
				number: sp.number,
				name: sp.name,
				position: positionCode(sp.position) ?? lp?.position ?? null,
				year: classYear(sp.year) ?? lp?.year ?? null,
				hometown: formatHometown(sp.hometown ?? lp?.hometown),
				height: sp.height,
				weight: sp.weight,
				highSchool: sp.highSchool,
				previousSchool: sp.previousSchool ?? null,
				gamesPlayed: null,
				gamesStarted: null,
				stats: lp?.stats ?? EMPTY_STATS,
			};
		})
		.sort(
			(a, b) => num(a.number) - num(b.number) || a.name.localeCompare(b.name),
		);
}

/**
 * The lax.com line for a school-roster player: same last name and first
 * initial (rosters roll over between seasons, so a jersey number alone must
 * never match), jersey number breaking ties between siblings/namesakes.
 */
function sameNamePlayer<T extends { number: string | null; name: string }>(
	lax: T[],
	sp: { number: string | null; name: string },
): T | undefined {
	const key = nameKey(sp.name);
	if (!key) return undefined;
	const byName = lax.filter((p) => nameKey(p.name) === key);
	if (byName.length === 1) return byName[0];
	if (!byName.length || !sp.number) return undefined;
	const n = String(Number(sp.number));
	const byNumber = byName.filter(
		(p) => p.number && String(Number(p.number)) === n,
	);
	return byNumber.length === 1 ? byNumber[0] : undefined;
}

/** "José Núñez Jr." -> "j|nunez" */
export function nameKey(name: string): string | null {
	const parts = name
		.toLowerCase()
		.replace(/#39(?:3a|;)?/g, "")
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z ]/g, "")
		.split(" ")
		.filter((w) => w && !/^(jr|sr|ii|iii|iv)$/.test(w));
	if (parts.length < 2) return null;
	return `${parts[0][0]}|${parts[parts.length - 1]}`;
}

/**
 * Compare a lax.com season schedule with the NCAA games we store for those
 * days. A season is verified only when every final we can line up agrees;
 * games NCAA never listed are counted but don't block verification.
 */
export function verifySchedule(
	schedule: V1TeamGame[],
	seoName: string | null,
	gamesByDate: Map<string, V1Game[]>,
): ScheduleVerification {
	const out: ScheduleVerification = {
		checked: 0,
		agreed: 0,
		disagreed: [],
		unmatched: 0,
		verified: false,
	};
	if (!seoName) return out;
	for (const g of schedule) {
		if (!g.final || !g.score) continue;
		const match = findNcaaGame(g, seoName, gamesByDate);
		if (!match) {
			out.unmatched++;
			continue;
		}
		const us = match.home.seoName === seoName ? match.home : match.away;
		const them = us === match.home ? match.away : match.home;
		if (us.score === null || them.score === null) continue;
		if (us.score === 0 && them.score === 0) continue;
		out.checked++;
		if (us.score === g.score.us && them.score === g.score.them) out.agreed++;
		else
			out.disagreed.push({
				date: g.date,
				opponent: g.opponent.name,
				lax: g.score,
				ncaa: { us: us.score, them: them.score },
			});
	}
	out.verified = out.checked > 0 && out.disagreed.length === 0;
	return out;
}

/**
 * lax.com dates can sit a day off NCAA's (older seasons were entered in a
 * different timezone), so when the opponent is known we also look at the
 * neighbouring days and require the opponent to match.
 */
function findNcaaGame(
	g: V1TeamGame,
	seoName: string,
	gamesByDate: Map<string, V1Game[]>,
): V1Game | undefined {
	const opp = g.opponent.seoName;
	const sameDay = (gamesByDate.get(g.date) ?? []).find((x) =>
		opp
			? (x.home.seoName === seoName && x.away.seoName === opp) ||
				(x.away.seoName === seoName && x.home.seoName === opp)
			: x.home.seoName === seoName || x.away.seoName === seoName,
	);
	if (sameDay || !opp) return sameDay;
	for (const date of adjacentDates(g.date))
		for (const x of gamesByDate.get(date) ?? [])
			if (
				(x.home.seoName === seoName && x.away.seoName === opp) ||
				(x.away.seoName === seoName && x.home.seoName === opp)
			)
				return x;
	return undefined;
}

export function adjacentDates(date: string): string[] {
	const d = new Date(`${date}T12:00:00Z`);
	return [-1, 1].map((off) => {
		const n = new Date(d);
		n.setUTCDate(d.getUTCDate() + off);
		return n.toISOString().slice(0, 10);
	});
}

const snapshotKey = (
	sport: Sport,
	division: Division,
	id: string,
	season: string,
) => `${laxDivision(sport, division)}:${id}:${season}`;

type GameSide = V1Game["home"];

function sideIs(side: GameSide, seoName: string | null, name: string): boolean {
	if (seoName && side.seoName === seoName) return true;
	const want = new Set(matchKeys(name));
	return [side.shortName, side.name, side.seoName].some(
		(n) => n && matchKeys(n).some((k) => want.has(k)),
	);
}

/**
 * Line each schedule row up with the stored NCAA game (same day, or ±1 day as
 * lax.com dates drift) so the app can open it directly and show the
 * opponent's crest even when the lax.com → NCAA name match failed.
 */
async function withNcaaGames(team: V1TeamDetail): Promise<V1TeamDetail> {
	const byDate = new Map<string, V1Game[]>();
	const gamesOn = async (date: string) => {
		let games = byDate.get(date);
		if (!games) {
			games = (await listGames(team.sport, team.division, date)).map(
				(r) => r.game,
			);
			byDate.set(date, games);
		}
		return games;
	};
	let seoName = team.seoName;
	const schedule: V1TeamGame[] = [];
	for (const g of team.schedule) {
		let match: { game: V1Game; them: GameSide } | null = null;
		for (const date of [g.date, ...adjacentDates(g.date)]) {
			for (const x of await gamesOn(date)) {
				for (const [us, them] of [
					[x.home, x.away],
					[x.away, x.home],
				] as const) {
					if (
						sideIs(us, seoName, team.name) &&
						sideIs(them, g.opponent.seoName, g.opponent.name)
					)
						match = { game: x, them };
				}
				if (match) break;
			}
			if (match) break;
		}
		if (!match) {
			schedule.push(g);
			continue;
		}
		if (!seoName) {
			const us =
				match.game.home === match.them ? match.game.away : match.game.home;
			seoName = us.seoName || null;
		}
		const loc = gameLocation(match.game);
		const ncaaTime =
			match.game.startTime && match.game.startTime !== "TBA"
				? match.game.startTime
				: null;
		schedule.push({
			...withNcaaResult(g, match.game, match.them),
			time: knownTime(g.time) ?? ncaaTime ?? null,
			venue: g.venue ?? loc.venue ?? null,
			city: g.city ?? loc.city ?? null,
			ot: wentToOvertime(match.game) || undefined,
			opponent: {
				...g.opponent,
				seoName: match.them.seoName || g.opponent.seoName,
			},
			gameId: match.game.id,
		});
	}
	return {
		...team,
		seoName,
		schedule: seoName
			? await withOtherDivisionFinals(team, seoName, schedule)
			: schedule,
	};
}

/**
 * lax.com leaves out games against teams in another division (e.g. Colorado
 * College (D3) at Adams State (D2)). Fill them in from the stored NCAA
 * finals, onto lax.com's row when it has one.
 */
async function withOtherDivisionFinals(
	team: V1TeamDetail,
	seoName: string,
	schedule: V1TeamGame[],
): Promise<V1TeamGame[]> {
	const finals = await listTeamFinals(
		team.sport,
		seoName,
		`${team.season}-01-01`,
		`${team.season}-12-31`,
	).catch(() => []);
	const have = new Set(schedule.map((g) => g.gameId).filter(Boolean));
	const others = finals.filter(
		(f) => f.game.division !== team.division && !have.has(f.game.id),
	);
	if (!others.length) return schedule;
	// No opponent id: the app opens team links in the viewing team's
	// division, where these opponents aren't listed.
	return mergeOtherDivisionFinals(schedule, seoName, others, () => null);
}

export function mergeOtherDivisionFinals(
	schedule: V1TeamGame[],
	seoName: string,
	finals: StoredTeamFinal[],
	idOf: (seoName: string) => string | null,
): V1TeamGame[] {
	const out = [...schedule];
	let added = false;
	for (const f of finals) {
		const [row] = scheduleFromFinals(seoName, [f], idOf);
		if (!row) continue;
		const them = f.game.home.seoName === seoName ? f.game.away : f.game.home;
		const near = new Set([row.date, ...adjacentDates(row.date)]);
		const i = out.findIndex(
			(g) =>
				!g.gameId &&
				near.has(g.date) &&
				sideIs(them, g.opponent.seoName, g.opponent.name),
		);
		if (i >= 0) {
			const g = out[i];
			out[i] = {
				...withNcaaResult(g, f.game, them),
				opponent: {
					...g.opponent,
					seoName: them.seoName || g.opponent.seoName,
				},
				gameId: f.game.id,
			};
		} else {
			out.push(row);
			added = true;
		}
	}
	if (added) out.sort((a, b) => a.date.localeCompare(b.date));
	return out;
}

/**
 * lax.com sometimes never marks a played game final (e.g. Notre Dame v
 * Albany, 2024 NCAA first round), so its row shows only a date. Fill the
 * result from the stored NCAA final; lax.com results that exist are kept.
 */
export function withNcaaResult(
	g: V1TeamGame,
	game: V1Game,
	them: GameSide,
): V1TeamGame {
	if (g.final && g.score) return g;
	if (game.status.state !== "final") return g;
	const us = them === game.home ? game.away : game.home;
	if (us.score === null || them.score === null) return g;
	if (us.score === 0 && them.score === 0) return g;
	return {
		...g,
		final: true,
		score: { us: us.score, them: them.score },
		result: us.score > them.score ? "W" : us.score < them.score ? "L" : "T",
	};
}

async function verifyAgainstStore(
	team: V1TeamDetail,
): Promise<ScheduleVerification> {
	const dates = [
		...new Set(
			team.schedule
				.filter((g) => g.final && g.score)
				.flatMap((g) => [g.date, ...adjacentDates(g.date)]),
		),
	];
	const byDate = new Map<string, V1Game[]>();
	for (const date of dates) {
		const rows = await listGames(team.sport, team.division, date);
		byDate.set(
			date,
			rows.map((r) => r.game),
		);
	}
	return verifySchedule(team.schedule, team.seoName, byDate);
}

export async function getTeam(
	sport: Sport,
	division: Division,
	id: string,
	requested?: string,
): Promise<Served<V1TeamDetail | null>> {
	const now = defaultTeamSeason();
	const next = await postedNextSeason(sport, id, now);
	// A discontinued program opens on its last season instead of a 404.
	const last = DEFUNCT_PROGRAMS[id];
	const season =
		requested ?? (last && last < Number(now) ? String(last) : (next ?? now));
	const current =
		season < now || !programActive(id, Number(season))
			? null
			: await getTeamRawSafe(sport, division, id, season);
	const laxYears =
		(current?.data ? current : await getTeamRawSafe(sport, division, id, now))
			.data?.seasons ?? [];
	// lax.com errors on a few teams (ids with an apostrophe): build those
	// seasons from stored NCAA results and the school's site instead.
	const laxBroken = !laxYears.length && season >= now;
	const served =
		(current?.data ? current : null) ??
		((laxYears.length && !laxYears.includes(season)) || laxBroken
			? await getNcaaSeasonTeam(sport, division, id, season, laxYears)
			: await getPastTeam(sport, division, id, season));
	const nextTab =
		[next ?? offseasonNextSeason()].find(
			(s) => s && programActive(id, Number(s)),
		) ?? null;
	let team = served.data;
	if (!team && season === nextTab) {
		// Next season before anyone has anything for it: an empty page (the
		// app shows "coming soon") rather than a 404 from the season tab.
		const base = (await getTeamRawSafe(sport, division, id, now)).data;
		if (base)
			team = {
				...emptyNextSeason(base, season),
				coach: headCoach(id, Number(season), base.coach),
			};
	}
	if (!team) return served;
	const older = await withOlderSeasons(sport, division, id, laxYears);
	const seasons = older.length ? older : [now];
	team = {
		...team,
		seasons:
			nextTab && !seasons.includes(nextTab) ? [...seasons, nextTab] : seasons,
	};
	// Before a season starts lax.com often lists only some games (those its
	// opponents posted), so the school's full schedule fills in the rest.
	const preseason = !team.schedule.some((g) => g.final);
	if (season >= now) {
		const school = await teamSchoolSchedule(
			sport,
			division,
			id,
			team.website,
			season,
		).catch(() => []);
		// Results already known (stored NCAA finals) stay; the school's page adds the rest.
		const played = team.schedule;
		// Same opponent when both sides know it; a ±1 day match (timezone
		// drift) only counts against the same opponent.
		const sameOpponent = (p: V1TeamGame, g: V1TeamGame) =>
			p.opponent.id && g.opponent.id
				? p.opponent.id === g.opponent.id
				: p.opponent.name.toLowerCase() === g.opponent.name.toLowerCase();
		const sameGame = (p: V1TeamGame, g: V1TeamGame) =>
			p.date === g.date
				? !p.opponent.id || !g.opponent.id || sameOpponent(p, g)
				: adjacentDates(p.date).includes(g.date) && sameOpponent(p, g);
		const addMissing = !played.length || laxBroken || preseason;
		const upcoming = addMissing
			? school.filter((g) => !played.some((p) => sameGame(p, g)))
			: [];
		const detailed = withSchoolDetails(played, school, sameGame);
		if (upcoming.length)
			team = {
				...team,
				schedule: [...detailed, ...upcoming].sort((a, b) =>
					a.date.localeCompare(b.date),
				),
				scheduleSource: "school",
			};
		else if (school.length) team = { ...team, schedule: detailed };
		const located = team;
		team = {
			...located,
			schedule: await withOpponentVenues(
				sport,
				division,
				id,
				season,
				located.schedule,
			).catch(() => located.schedule),
		};
	}
	const withBio = await withRosterBio(sport, team, id, season);
	const withGames = await withGamesPlayed(withBio);
	const official = await getSchoolStats(sport, id, team.website, season);
	const withStats = withSchoolStats(withGames, official);
	const withBox = await withNcaaBoxTotals(withStats).catch(() => withStats);
	const withIds = await withNcaaGames(withBox);
	const withVenues = await withHomeVenue(withIds).catch(() => withIds);
	return { ...served, data: withFormerPlayers(withVenues, official) };
}

/**
 * When the roster shown is already next season's, keep the season's other
 * stat lines (graduated seniors, transfers out) so every player on that
 * season's stats page still has a full line.
 */
export function withFormerPlayers(
	team: V1TeamDetail,
	official: Pick<StoredSchoolStats, "players"> | null,
): V1TeamDetail {
	if (!official?.players.length) return team;
	if (!team.rosterSeason || team.rosterSeason === team.season) return team;
	const matched = new Set(
		team.roster.map((p) => sameNamePlayer(official.players, p)),
	);
	const former = official.players
		.filter((l) => !matched.has(l))
		.map((l, i) => ({
			id: `school-${l.number ?? i}-${l.name}`,
			number: l.number,
			name: l.name,
			position: null,
			year: null,
			hometown: null,
			height: null,
			weight: null,
			highSchool: null,
			previousSchool: null,
			gamesPlayed: l.gamesPlayed,
			gamesStarted: l.gamesStarted,
			stats: l.stats,
		}));
	return former.length ? { ...team, formerPlayers: former } : team;
}

/** Next season, once the school has posted its roster for it. */
/** The team's identity carried into a season that has nothing posted yet. */
export function emptyNextSeason(
	base: V1TeamDetail,
	season: string,
): V1TeamDetail {
	return {
		...base,
		season,
		rank: null,
		overall: { wins: 0, losses: 0 },
		conferenceRecord: null,
		schedule: [],
		roster: [],
		rosterSource: "lax",
		rosterSeason: null,
		statsSource: undefined,
		scheduleSource: undefined,
		formerPlayers: undefined,
		provenance: null,
	};
}

async function postedNextSeason(
	sport: Sport,
	id: string,
	now: string,
): Promise<string | null> {
	const stored = await getBio<StoredRosterBio | null>(bioKey(sport, id));
	const s = stored?.data?.season;
	return s && s > now && stored.data?.players.length ? s : null;
}

async function withRosterBio(
	sport: Sport,
	team: V1TeamDetail,
	id: string,
	season: string,
): Promise<V1TeamDetail> {
	const bio = await getRosterBio(sport, id, team.website);
	if (!bio?.players.length) return team;
	const now = defaultTeamSeason();
	const flipped = !!bio.season && bio.season > now;
	if (season === now ? !flipped : season > now && bio.season === season) {
		return {
			...team,
			roster: schoolRoster(bio, team.roster),
			rosterSource: "school",
			rosterSeason: bio.season ?? null,
		};
	}
	if (season > now) return team;
	const seasonBio = await getRosterBio(sport, id, team.website, season);
	if (!team.roster.length && seasonBio?.players.length)
		return {
			...team,
			roster: schoolRoster(seasonBio, []),
			rosterSource: "school",
			rosterSeason: seasonBio.season ?? season,
		};
	return {
		...team,
		roster: team.roster.map((p) => {
			const b = matchBio(seasonBio, p) ?? matchBio(bio, p);
			return b
				? {
						...p,
						height: b.height,
						weight: b.weight,
						highSchool: b.highSchool,
						previousSchool: b.previousSchool ?? null,
						hometown: formatHometown(p.hometown ?? b.hometown),
					}
				: { ...p, hometown: formatHometown(p.hometown) };
		}),
	};
}

const gamesCache = new TieredCache("player-games", 15 * 60 * 1000);

type GamesCount = { played: number; started: number };
type TeamGames = {
	games: number;
	players: [string, number | null, GamesCount][];
};

async function teamGames(team: V1TeamDetail): Promise<TeamGames | null> {
	if (!team.seoName) return null;
	const key = `${team.sport}:${team.division}:${team.season}:${team.seoName}`;
	const hit = (gamesCache.get(key) ?? (await gamesCache.getShared(key))) as
		| TeamGames
		| undefined;
	if (hit) return hit;
	const { games, lines } = await listPlayerGameLines(
		team.sport,
		team.division,
		team.season,
		team.seoName,
	);
	const byPlayer = new Map<string, [string, number | null, GamesCount]>();
	for (const l of lines) {
		const name =
			l.firstName && l.lastName ? `${l.firstName} ${l.lastName}` : l.name;
		const k = nameKey(name);
		if (!k) continue;
		const id = `${k}#${l.number ?? ""}`;
		const row = byPlayer.get(id) ?? [k, l.number, { played: 0, started: 0 }];
		if (l.played) row[2].played++;
		if (l.starter) row[2].started++;
		byPlayer.set(id, row);
	}
	const data = { games, players: [...byPlayer.values()] };
	gamesCache.set(key, data);
	return data;
}

/**
 * Overlay the school's official season totals (and GP-GS) on the roster.
 * Players the school page doesn't list keep their lax.com / NCAA numbers.
 */
export function withSchoolStats(
	team: V1TeamDetail,
	official: Pick<StoredSchoolStats, "players"> | null,
): V1TeamDetail {
	if (!official?.players.length) return team;
	let matched = 0;
	const roster = team.roster.map((p) => {
		const line = sameNamePlayer(official.players, p);
		if (!line) return p;
		matched++;
		return {
			...p,
			gamesPlayed: line.gamesPlayed ?? p.gamesPlayed,
			gamesStarted: line.gamesStarted ?? p.gamesStarted,
			stats: line.stats,
		};
	});
	return matched ? { ...team, roster, statsSource: "school" } : team;
}

export type BoxSeasonField =
	| "goals"
	| "assists"
	| "shots"
	| "groundBalls"
	| "turnovers"
	| "causedTurnovers";

export interface BoxSeasonRow {
	name: string;
	number: number | null;
	games: Set<string>;
	totals: Partial<Record<BoxSeasonField, number>>;
}

export interface BoxSeasonTotals {
	fields: BoxSeasonField[];
	sums: Map<string, BoxSeasonRow[]>;
}

const fullName = (n: string) =>
	n
		.toLowerCase()
		.replace(/#39(?:3a|;)?/g, "")
		.replace(/[^a-z]/g, "");

/**
 * Per-player sums of a team's season NCAA box scores (finals in any division).
 * A string (why) when the team has a final without a box score, so the sums
 * would be short. Ground balls / turnovers only when every box has them.
 */
export function boxSeasonTotals(
	team: V1TeamDetail,
	finals: StoredFinalBox[],
): BoxSeasonTotals | string {
	const seo = team.seoName;
	if (!seo) return "no NCAA name";
	const mine = finals.filter(
		(f) => f.game.home.seoName === seo || f.game.away.seoName === seo,
	);
	const played = team.schedule.filter((g) => g.final).length;
	const sideOf = (f: StoredFinalBox) =>
		f.game.home.seoName === seo ? f.game.home : f.game.away;
	const boxes = mine.filter(
		(f) =>
			f.box &&
			!boxscoreIsBlank(f.box) &&
			f.box.players.some((p) => p.teamId === sideOf(f).id),
	);
	// Every NCAA final needs a box, and NCAA must have at least the finals shown.
	if (!played || boxes.length < mine.length || boxes.length < played)
		return `${boxes.length} NCAA box scores for ${Math.max(played, mine.length)} finals`;
	const fields: BoxSeasonField[] = [
		"goals",
		"assists",
		"shots",
		"causedTurnovers",
	];
	const all = (k: "groundBalls" | "turnovers") =>
		boxes.every((f) => f.box?.derived?.[k] === "box");
	if (all("groundBalls")) fields.push("groundBalls");
	if (all("turnovers")) fields.push("turnovers");

	const sums = new Map<string, BoxSeasonRow[]>();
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
	return { fields, sums };
}

/** The box-score sums row for a roster player (jersey number breaks name ties). */
export function boxSeasonRow(
	totals: BoxSeasonTotals,
	p: Pick<V1RosterPlayer, "name" | "number">,
): BoxSeasonRow | null {
	const k = nameKey(p.name);
	const list = k ? totals.sums.get(k) : undefined;
	if (!list?.length) return null;
	const n = p.number === null ? null : Number(p.number);
	return (
		(list.length === 1 ? list[0] : list.find((r) => r.number === n)) ?? null
	);
}

/**
 * A team without a school stats page shows season totals summed from NCAA box
 * scores instead of lax.com, when NCAA has a box score for every final. Players
 * NCAA has fewer games for than shown, or doesn't list, keep lax.com's line;
 * faceoffs and saves stay lax.com's. TEAM_STATS_SOURCE=lax switches it off.
 */
export function withBoxTotals(
	team: V1TeamDetail,
	finals: StoredFinalBox[],
): V1TeamDetail {
	if (team.statsSource === "school") return team;
	const totals = boxSeasonTotals(team, finals);
	if (typeof totals === "string") return team;
	const rows = team.roster.map((p) => boxSeasonRow(totals, p));
	let matched = 0;
	const roster = team.roster.map((p, i) => {
		const row = rows[i];
		// A box line two roster players could claim (same initial + surname) stays lax.com's.
		if (
			!row ||
			rows.filter((r) => r === row).length > 1 ||
			(p.gamesPlayed !== null && p.gamesPlayed > row.games.size)
		)
			return p;
		matched++;
		const stats = { ...p.stats };
		for (const fld of totals.fields) stats[fld] = row.totals[fld] ?? 0;
		return { ...p, stats };
	});
	return matched ? { ...team, roster, statsSource: "ncaa" } : team;
}

async function withNcaaBoxTotals(team: V1TeamDetail): Promise<V1TeamDetail> {
	if (
		process.env.TEAM_STATS_SOURCE === "lax" ||
		team.statsSource === "school" ||
		!team.seoName
	)
		return team;
	const finals = await listTeamFinalBoxes(
		team.sport,
		team.seoName,
		`${team.season}-01-01`,
		`${team.season}-12-31`,
	);
	return withBoxTotals(team, finals);
}

/**
 * Games played / started per player from the season's stored NCAA box scores,
 * matched by last name + first initial (jersey number breaks ties). A player
 * with stats but no matching box line stays null rather than showing 0.
 */
export async function withGamesPlayed(
	team: V1TeamDetail,
): Promise<V1TeamDetail> {
	const tg = await teamGames(team);
	if (!tg?.games) return team;
	return {
		...team,
		roster: team.roster.map((p) => {
			const k = nameKey(p.name);
			let rows = tg.players.filter(([pk]) => pk === k);
			const namesakes = team.roster.filter((o) => nameKey(o.name) === k);
			if (namesakes.length > 1) {
				const n = Number(p.number);
				rows = p.number ? rows.filter(([, num]) => num === n) : [];
			}
			if (rows.length) {
				const played = rows.reduce((t, [, , g]) => t + g.played, 0);
				const started = rows.reduce((t, [, , g]) => t + g.started, 0);
				return { ...p, gamesPlayed: played, gamesStarted: started };
			}
			const s = p.stats;
			const hasStats =
				s.goals +
					s.assists +
					s.shots +
					s.groundBalls +
					s.saves +
					s.faceoffsTaken >
				0;
			return hasStats
				? { ...p, gamesPlayed: null, gamesStarted: null }
				: { ...p, gamesPlayed: 0, gamesStarted: 0 };
		}),
	};
}

/**
 * Past seasons: serve our own verified copy when we have one; otherwise fetch
 * lax.com, check its results against our stored NCAA games and keep the copy
 * (verified or not) so history survives if lax.com goes away. An unverified
 * copy is only served when lax.com itself is unreachable.
 */
async function getPastTeam(
	sport: Sport,
	division: Division,
	id: string,
	season: string,
): Promise<Served<V1TeamDetail | null>> {
	const key = snapshotKey(sport, division, id, season);
	const stored = await getLaxSeason<LaxSeasonSnapshot>(key);
	const fromStore = (snap: LaxSeasonSnapshot, updatedAt: string) => ({
		data: {
			...snap.team,
			provenance: {
				source: "cln-store" as const,
				verified: snap.verification.verified,
				checked: snap.verification.checked,
				disagreed: snap.verification.disagreed.length,
				fetchedAt: snap.fetchedAt,
			},
		},
		updatedAt,
		stale: false,
	});
	if (stored?.data.verification.verified)
		return fromStore(stored.data, stored.updatedAt);
	let served: Served<V1TeamDetail | null>;
	try {
		served = await getTeamRaw(sport, division, id, season);
	} catch (err) {
		if (stored) return fromStore(stored.data, stored.updatedAt);
		throw err;
	}
	const team = served.data;
	if (!team || served.stale) return served;
	const verification = await verifyAgainstStore(team);
	const fetchedAt = new Date().toISOString();
	await upsertLaxSeason(key, {
		team,
		fetchedAt,
		verification,
	} satisfies LaxSeasonSnapshot);
	return {
		...served,
		data: {
			...team,
			provenance: {
				source: "lax.com",
				verified: verification.verified,
				checked: verification.checked,
				disagreed: verification.disagreed.length,
				fetchedAt,
			},
		},
	};
}

/** NCAA results (stored from 2014) cover seasons lax.com never carried. */
export const FIRST_NCAA_SEASON = 2014;

/** Schedule rows for one team from its stored NCAA finals, oldest first. */
export function scheduleFromFinals(
	seoName: string,
	finals: StoredTeamFinal[],
	idOf: (seoName: string) => string | null,
): V1TeamGame[] {
	return finals.flatMap(({ game }) => {
		const home = game.home.seoName === seoName;
		const us = home ? game.home : game.away;
		const them = home ? game.away : game.home;
		if (us.seoName !== seoName || us.score == null || them.score == null)
			return [];
		const result =
			us.score > them.score ? "W" : us.score < them.score ? "L" : "T";
		return [
			{
				date: game.date,
				time: ncaaStart(game),
				...gameLocation(game),
				ot: wentToOvertime(game) || undefined,
				opponent: {
					id: idOf(them.seoName),
					name: them.shortName || them.name,
					seoName: them.seoName || null,
					rank: them.rank || null,
				},
				home,
				final: true,
				score: { us: us.score, them: them.score },
				result,
				playoff: game.bracket?.roundDescription || null,
				gameId: game.id,
			} satisfies V1TeamGame,
		];
	});
}

/** Venue name and "City, ST" of a stored NCAA game, when NCAA published them. */
const ncaaStart = (game: Pick<V1Game, "startTime">) =>
	game.startTime && game.startTime !== "TBA" ? game.startTime : null;

/**
 * NCAA leaves the last period on a final ("OT", "2OT") or, when it says
 * "FINAL", a fifth linescore column (the matchup overtime record does the same).
 */
export function wentToOvertime(
	game: Partial<Pick<V1Game, "status" | "linescore">>,
): boolean {
	if (game.status?.state !== "final") return false;
	return /OT/i.test(game.status.period) || (game.linescore?.length ?? 0) > 4;
}

export function gameLocation(
	game: Pick<V1Game, "venue">,
): Pick<V1TeamGame, "venue" | "city"> {
	const v = game.venue;
	if (!v) return {};
	const city = [v.city, v.state].filter(Boolean).join(", ");
	return { venue: v.name || null, city: city || null };
}

/** lax.com and some school feeds print midnight for games whose time isn't set. */
export const knownTime = (t: string | null | undefined) =>
	t && !/^12:00\s*AM\b/i.test(t.trim()) ? t : null;

/**
 * Pick the most common venue from a list of non-neutral home games (requiring
 * at least 2 occurrences so a one-off neutral site is never chosen) and fill
 * missing venues on non-neutral home games only.
 */
export function fillHomeVenue(
	schedule: V1TeamGame[],
	candidates: Pick<V1TeamGame, "venue" | "city">[],
): V1TeamGame[] {
	if (!schedule.some((g) => g.home && !g.neutral && !g.venue)) return schedule;
	const counts = new Map<
		string,
		{ venue: string; city: string | null; n: number }
	>();
	for (const c of candidates) {
		const v = c.venue?.trim();
		if (!v) continue;
		const key = v.toLowerCase();
		const cur = counts.get(key);
		if (cur) {
			cur.n++;
			if (!cur.city && c.city) cur.city = c.city;
		} else {
			counts.set(key, { venue: v, city: c.city ?? null, n: 1 });
		}
	}
	let best: { venue: string; city: string | null; n: number } | null = null;
	for (const entry of counts.values()) {
		if (entry.n >= 2 && (!best || entry.n > best.n)) best = entry;
	}
	if (!best) return schedule;
	return schedule.map((g) =>
		g.home && !g.neutral && !g.venue
			? { ...g, venue: best.venue, city: g.city ?? best.city ?? null }
			: g,
	);
}

/**
 * Fill missing venues on non-neutral home games from the team's own home
 * schedule first, then from the prior season's stored NCAA home finals.
 */
async function withHomeVenue(team: V1TeamDetail): Promise<V1TeamDetail> {
	let schedule = team.schedule.some((g) => g.time && !knownTime(g.time))
		? team.schedule.map((g) =>
				g.time && !knownTime(g.time) ? { ...g, time: null } : g,
			)
		: team.schedule;
	if (!schedule.some((g) => g.home && !g.neutral && !g.venue)) {
		return schedule === team.schedule ? team : { ...team, schedule };
	}
	const ownHome = schedule.filter((g) => g.home && !g.neutral && g.venue);
	schedule = fillHomeVenue(schedule, ownHome);
	if (schedule.some((g) => g.home && !g.neutral && !g.venue)) {
		const prev = Number(team.season) - 1;
		if (prev >= 2015) {
			if (team.seoName) {
				const finals = await listTeamFinals(
					team.sport,
					team.seoName,
					`${prev}-01-01`,
					`${prev}-07-01`,
				);
				const prevHome = finals
					.filter(
						(f) => f.game.home.seoName === team.seoName && f.game.venue?.name,
					)
					.map((f) => gameLocation(f.game));
				schedule = fillHomeVenue(schedule, prevHome);
			}
			if (schedule.some((g) => g.home && !g.neutral && !g.venue)) {
				const prevSchool = await storedHomeVenues(
					team.sport,
					team.id,
					String(prev),
				).catch(() => []);
				schedule = fillHomeVenue(schedule, prevSchool);
			}
		}
	}
	return schedule === team.schedule ? team : { ...team, schedule };
}

/**
 * A game already on the schedule (lax.com or a stored final) takes the
 * details only the school publishes: venue, TV, neutral site, and a start
 * time when ours is missing. Rows are matched the same way the school's
 * extra games are added, so nothing is duplicated or moved.
 */
export function withSchoolDetails(
	played: V1TeamGame[],
	school: V1TeamGame[],
	sameGame: (p: V1TeamGame, g: V1TeamGame) => boolean,
): V1TeamGame[] {
	return played.map((p) => {
		const g = school.find((x) => sameGame(p, x));
		if (!g) return p;
		return {
			...p,
			time: knownTime(p.time) ?? knownTime(g.time) ?? null,
			neutral: p.neutral ?? g.neutral,
			venue: p.venue ?? g.venue ?? null,
			city: p.city ?? g.city ?? null,
			tv: p.tv ?? g.tv ?? null,
		};
	});
}

/** Seasons before lax.com's first year that have stored NCAA finals for the team. */
export function olderSeasons(
	laxYears: string[],
	finalDates: string[],
): string[] {
	const first = Math.min(...laxYears.map(Number));
	const years = new Set(
		finalDates.map((d) => d.slice(0, 4)).filter((y) => Number(y) < first),
	);
	return [...years, ...laxYears].sort();
}

async function withOlderSeasons(
	sport: Sport,
	division: Division,
	id: string,
	laxYears: string[],
): Promise<string[]> {
	const first = Math.min(...laxYears.map(Number));
	if (!laxYears.length || first <= FIRST_NCAA_SEASON) return laxYears;
	const { data: teams } = await getTeams(sport, division);
	const seoName = seoNameOf(teams, id);
	if (!seoName) return laxYears;
	const { data } = await cached(
		`older:${sport}:${seoName}:${first}`,
		async () =>
			(
				await listTeamFinals(
					sport,
					seoName,
					`${FIRST_NCAA_SEASON}-01-01`,
					`${first - 1}-12-31`,
				)
			).map((f) => f.game.date),
	);
	const webYears = await webSeasonYears(sport, seoName);
	return olderSeasons(laxYears, [
		...data,
		...webYears.map((y) => `${y}-01-01`),
	]);
}

/** Wait (briefly) for a school-site fetch the first time a season is opened. */
async function settle(job: Promise<void>, ms = 15000) {
	await Promise.race([
		job.catch(() => {}),
		new Promise((r) => setTimeout(r, ms)),
	]);
}

/**
 * A season lax.com doesn't have (women's D2/D3 before 2023, women's D1 before
 * 2018): results from our stored NCAA finals, roster and season totals from
 * the school's archived roster/stats pages. Team pages fill in from those as
 * usual in `getTeam`.
 */
function getNcaaSeasonTeam(
	sport: Sport,
	division: Division,
	id: string,
	season: string,
	laxYears: string[],
): Promise<Served<V1TeamDetail | null>> {
	return cached(
		`ncaa-team:${laxDivision(sport, division)}:${id}:${season}`,
		async () => {
			const { data: teams } = await getTeams(sport, division);
			const seo = seoNameOf(teams, id);
			if (!seo) return null;
			const summary = teams.find((t) => t.id === id) ?? {
				seoName: seo,
				name: null,
			};
			const finals = await listTeamFinals(
				sport,
				seo,
				`${season}-01-01`,
				`${season}-12-31`,
			);
			const web = await getWebSeason(sport, season, seo);
			const ids = new Map(
				teams.flatMap((t) => (t.seoName ? [[t.seoName, t.id] as const] : [])),
			);
			const idOf = (seo: string) => ids.get(seo) ?? null;
			const schedule = mergeWebSchedule(
				scheduleFromFinals(seo, finals, idOf),
				web,
				idOf,
			);
			const latest = await getTeamRawSafe(
				sport,
				division,
				id,
				laxYears[laxYears.length - 1] ?? defaultTeamSeason(),
			);
			const website = latest.data?.website ?? WEBSITE_FALLBACK[id] ?? null;
			if (!(await getRosterBio(sport, id, website, season)))
				await settle(refreshRosterBio(sport, id, website, season));
			if (!(await getSchoolStats(sport, id, website, season)))
				await settle(refreshSchoolStats(sport, id, website, season));
			const bio = await getRosterBio(sport, id, website, season);
			// A season nobody has anything for; a posted roster alone (preseason) is a page.
			const hasWeb = !!web && (web.games.length > 0 || web.players.length > 0);
			if (!finals.length && !hasWeb && !bio?.players.length) return null;
			const stats = await getSchoolStats(sport, id, website, season);
			const roster = bio?.players.length
				? schoolRoster(bio, [])
				: !stats?.players.length && web?.players.length
					? rosterFromWeb(web)
					: (stats?.players ?? []).map((p, i) => ({
							id: `school-${p.number ?? i}-${p.name}`,
							number: p.number,
							name: p.name,
							position: null,
							year: null,
							hometown: null,
							height: null,
							weight: null,
							highSchool: null,
							previousSchool: null,
							gamesPlayed: p.gamesPlayed,
							gamesStarted: p.gamesStarted,
							stats: p.stats,
						}));
			const team: V1TeamDetail = {
				id,
				name: summary.name ?? latest.data?.name ?? titleCase(seo),
				seoName: seo,
				sport,
				division,
				season,
				coach: headCoach(id, Number(season), null),
				conference: null,
				rank: null,
				overall: {
					wins: schedule.filter((g) => g.result === "W").length,
					losses: schedule.filter((g) => g.result === "L").length,
				},
				conferenceRecord: null,
				website,
				seasons: laxYears,
				schedule,
				roster,
				rosterSource: "school",
				rosterSeason: null,
				provenance: null,
			};
			// A school roster without a school stats page takes the website's totals.
			return bio?.players.length &&
				!stats?.players.length &&
				web?.players.length
				? withSchoolStats(team, web)
				: team;
		},
	);
}

function getTeamRaw(
	sport: Sport,
	division: Division,
	id: string,
	season: string,
): Promise<Served<V1TeamDetail | null>> {
	return cached(
		`team:${laxDivision(sport, division)}:${id}:${season}`,
		async () => {
			const raw = await laxJson<LaxTeamFull | null>({
				action: "getTeamFull",
				url_name: id,
				year: season,
			});
			const t = raw?.team?.[0];
			// Years lax.com doesn't carry come back as a row of nulls.
			if (!t?.name) return null;
			const conf = raw?.conference?.teams?.find((c) => c.url === id);
			const fixedConf = conferenceFix(id, Number(season));
			const movedConf = !!fixedConf && fixedConf !== t.conference_name;
			const { data: teams } = await getTeams(sport, division);
			const seoOf = (laxId: string | undefined) =>
				(laxId && teams.find((x) => x.id === laxId)?.seoName) ?? null;
			const seoName = seoNameOf(teams, id);
			return {
				id,
				name: titleCase(t.name),
				seoName,
				sport,
				division,
				season,
				coach: headCoach(id, Number(season), t.coach),
				conference: displayConference(fixedConf || t.conference_name),
				rank: rankOf(t.rank),
				overall: { wins: num(t.wins), losses: num(t.losses) },
				conferenceRecord: movedConf
					? fixedConferenceRecord(sport, division, Number(season), id)
					: conf
						? { wins: num(conf.conf_wins), losses: num(conf.conf_losses) }
						: null,
				website: t.website || WEBSITE_FALLBACK[id] || null,
				rosterSource: "lax",
				rosterSeason: null,
				provenance: null,
				seasons: t.years ?? [],
				schedule: (raw?.schedule ?? []).map((g) => {
					const final = String(g.is_final) === "1";
					return {
						date: g.date,
						time: knownTime(g.time),
						opponent: {
							id: g.opponent_url_name || null,
							name: titleCase(g.opponent_name || "TBA"),
							seoName: seoOf(g.opponent_url_name),
							rank: rankOf(g.opponent_rank),
						},
						home: g.where !== "@",
						final,
						score: final
							? { us: num(g.our_goals), them: num(g.opponent_goals) }
							: null,
						result:
							final &&
							(g.result === "W" || g.result === "L" || g.result === "T")
								? g.result
								: null,
						playoff: g.playoff_name || null,
					};
				}),
				roster: (raw?.players ?? [])
					.map((p) => ({
						id: p.player_id,
						number: p.number || null,
						name: playerName(p.name),
						position: p.position ? p.position.toUpperCase() : null,
						year: p.year
							? p.year.charAt(0).toUpperCase() + p.year.slice(1)
							: null,
						hometown: formatHometown(
							[p.town, p.state].filter(Boolean).join(", "),
						),
						height: null,
						weight: null,
						highSchool: null,
						previousSchool: null,
						gamesPlayed: null,
						gamesStarted: null,
						stats: {
							goals: num(p.goals),
							assists: num(p.assists),
							shots: num(p.shots),
							groundBalls: num(p.ground_balls),
							turnovers: num(p.turnovers),
							causedTurnovers: num(p.caused_turnovers),
							faceoffsWon: num(p.faceoffs_won),
							faceoffsTaken: num(p.faceoffs_taken),
							saves: num(p.saves),
							shotsFaced: num(p.shots_faced),
						},
					}))
					.sort(
						(a, b) =>
							num(a.number) - num(b.number) || a.name.localeCompare(b.name),
					),
			};
		},
	);
}
