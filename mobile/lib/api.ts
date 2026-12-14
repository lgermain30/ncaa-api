import type {
  StandingsRow,
  V1Matchup,
  ConferenceStandings,
  Division,
  Sport,
  V1Boxscore,
  V1Envelope,
  V1Game,
  V1Plays,
  V1TeamDetail,
  V1TeamSeasonStats,
  V1TeamSummary,
  LeaderBoards,
  V1NewsItem,
} from './types';
import { schoolName } from './names';
import { loadCopy, markOffline, markOnline, saveCopy } from './saved';

export const API_BASE =
  process.env.EXPO_PUBLIC_API_BASE ?? 'https://ncaa-api-production-1586.up.railway.app';

export const SPORTS: { key: Sport; label: string }[] = [
  { key: 'lacrosse-men', label: "Men's" },
  { key: 'lacrosse-women', label: "Women's" },
];

export const DIVISIONS: { key: Division; label: string }[] = [
  { key: 'd1', label: 'DI' },
  { key: 'd2', label: 'DII' },
  { key: 'd3', label: 'DIII' },
];

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const etags = new Map<string, { etag: string; body: unknown }>();

/** Headers identifying this install (see lib/device.ts); set once at app start. */
let APP_HEADERS: Record<string, string> = {};
export const setAppHeaders = (h: Record<string, string>) => {
  APP_HEADERS = h;
};

const FETCH_TIMEOUT_MS = 20000;

/** fetch that gives up after FETCH_TIMEOUT_MS, so a stalled connection errors (and retries) instead of loading forever. */
async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const ctrl = new AbortController();
  const outer = init.signal;
  const onAbort = () => ctrl.abort();
  if (outer?.aborted) ctrl.abort();
  else outer?.addEventListener('abort', onAbort);
  let timedOut = false;
  const t = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (timedOut && !outer?.aborted) throw new Error('Request timed out');
    throw err;
  } finally {
    clearTimeout(t);
    outer?.removeEventListener('abort', onAbort);
  }
}

/** Whether a failed request may be answered with the phone's saved copy: no response at all, or a server error. */
function canUseSaved(err: unknown, signal?: AbortSignal): boolean {
  return !signal?.aborted && (!(err instanceof ApiError) || err.status >= 500);
}

/** The saved copy of `path` marked stale (and the app marked offline), or null. */
function savedV1<T>(path: string): V1Envelope<T> | null {
  const saved = loadCopy<V1Envelope<T>>(path);
  if (!saved) return null;
  markOffline(saved.value.meta?.updatedAt ?? saved.savedAt);
  return { data: saved.value.data, meta: { ...saved.value.meta, stale: true, saved: true } };
}

/**
 * GET a /v1 route. Reuses the ETag we last saw for the URL so a 304 costs no
 * body transfer; the cached body is returned in that case. Each response is saved
 * on the phone, and served (marked stale) if the server can't be reached.
 */
export async function getV1<T>(
  path: string,
  signal?: AbortSignal,
  { useSaved = true }: { useSaved?: boolean } = {},
): Promise<V1Envelope<T>> {
  const url = `${API_BASE}${path}`;
  const cached = etags.get(url);
  try {
    const res = await fetchWithTimeout(url, {
      signal,
      headers: cached ? { ...APP_HEADERS, 'If-None-Match': cached.etag } : APP_HEADERS,
    });
    if (res.status === 304 && cached) {
      markOnline();
      return cached.body as V1Envelope<T>;
    }
    if (!res.ok) throw new ApiError(res.status, `${res.status} ${path}`);
    const body = (await res.json()) as V1Envelope<T>;
    const etag = res.headers.get('etag');
    if (etag) etags.set(url, { etag, body });
    saveCopy(path, body);
    markOnline();
    return body;
  } catch (err) {
    const saved = useSaved && canUseSaved(err, signal) ? savedV1<T>(path) : null;
    if (saved) return saved;
    throw err;
  }
}

export const fetchGames = (sport: Sport, division: Division, date: string, signal?: AbortSignal) =>
  getV1<V1Game[]>(`/v1/games/${sport}/${division}/${date}`, signal);

export const fetchLive = (signal?: AbortSignal) => getV1<V1Game[]>('/v1/live', signal);

export const fetchMatchup = (id: string, signal?: AbortSignal) =>
  getV1<V1Matchup>(`/v1/matchup/${id}`, signal);

export const fetchGame = (id: string, signal?: AbortSignal) =>
  getV1<V1Game>(`/v1/game/${id}`, signal);

export const fetchBoxscore = (id: string, signal?: AbortSignal) =>
  getV1<V1Boxscore | null>(`/v1/game/${id}/boxscore`, signal);

export const fetchPlays = (id: string, signal?: AbortSignal) =>
  getV1<V1Plays | null>(`/v1/game/${id}/plays`, signal);

export const fetchTeams = (sport: Sport, division: Division, signal?: AbortSignal) =>
  getV1<V1TeamSummary[]>(`/v1/teams/${sport}/${division}`, signal);

/** `id` may be a lax.com url_name, an NCAA seoName or a display name. */
export const fetchTeam = (sport: Sport, division: Division, id: string, season?: string, signal?: AbortSignal) =>
  getV1<V1TeamDetail>(
    `/v1/teams/${sport}/${division}/${encodeURIComponent(id)}${season ? `?season=${season}` : ''}`,
    signal,
  );

interface LaxStandingsTeam {
  name: string;
  url?: string;
  wins: string;
  losses: string;
  conf_wins: number;
  conf_losses: number;
  goals_for?: string;
  goals_against?: string;
}

interface LaxStandingsConference {
  conference: { name: string; id: string };
  conf_leaderboard: LaxStandingsTeam[];
}

function teamKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(university|college|the|of|at)\b/g, '')
    .replace(/^u(?=[a-z])/, '')
    .replace(/[^a-z0-9]/g, '');
}

export type OfficialExtras = Map<string, { streak: string; conferenceRecord: string }>;

/** Streak (and official conference record) per team, from conference-published standings. Best effort. */
export async function fetchOfficialExtras(
  season: string,
  signal?: AbortSignal,
): Promise<OfficialExtras> {
  const out: OfficialExtras = new Map();
  try {
    const res = await fetchWithTimeout(`${API_BASE}/official-standings?season=${season}`, { signal });
    if (!res.ok) return out;
    const confs = (await res.json()) as ConferenceStandings[];
    for (const c of confs) {
      const rows = c.standings ?? [];
      const sane = rows.every((r) => /^\d+-\d+$/.test(r.conferenceRecord) && /^[WL]\d+$/.test(r.streak ?? ''));
      if (!sane) continue;
      for (const r of rows) out.set(teamKey(r.team), { streak: r.streak, conferenceRecord: r.conferenceRecord });
    }
  } catch {
    // official sources are scraped and flaky; lax.com data stands on its own
  }
  return out;
}

export async function fetchStandings(
  sport: Sport,
  division: Division,
  season: string,
  signal?: AbortSignal,
): Promise<ConferenceStandings[]> {
  const path = `/standings/${sport}/${division}?season=${season}`;
  try {
    const res = await fetchWithTimeout(`${API_BASE}${path}`, { signal });
    if (!res.ok) throw new ApiError(res.status, `${res.status} standings`);
    const body: unknown = await res.json();
    const standings = toConferenceStandings(body, season);
    saveCopy(path, body);
    markOnline();
    return standings;
  } catch (err) {
    const saved = canUseSaved(err, signal) ? loadCopy<unknown>(path) : null;
    if (!saved) throw err;
    markOffline(saved.savedAt);
    return toConferenceStandings(saved.value, season);
  }
}

function toConferenceStandings(body: unknown, season: string): ConferenceStandings[] {
  const conferences = (typeof body === 'string' ? JSON.parse(body) : body) as LaxStandingsConference[];
  return conferences.map((c) => ({
    conference: c.conference.name,
    slug: c.conference.id,
    logo: '',
    season,
    count: c.conf_leaderboard.length,
    standings: c.conf_leaderboard.map((r) => {
      const name = schoolName(r.name);
      return {
        team: name,
        ...(r.url ? { teamId: r.url } : {}),
        conferenceRecord: `${r.conf_wins}-${r.conf_losses}`,
        overallRecord: `${r.wins}-${r.losses}`,
        overallPct: '',
        home: '',
        away: '',
        neutral: '',
        goalsForAgainst: r.goals_for != null && r.goals_against != null ? `${r.goals_for}-${r.goals_against}` : '',
        streak: '',
      };
    }),
  }));
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetchWithTimeout(`${API_BASE}${path}`, { signal });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${path}`);
  return (await res.json()) as T;
}

/** Team logo (SVG) served by the API for a team's NCAA seoName. */
export const logoUrl = (seoName: string) => `${API_BASE}/logo/${seoName}`;

/**
 * Dates (YYYY-MM-DD) with at least one game, with counts. NCAA keys schedules by
 * season year, which can straddle the calendar year, so both the calendar year
 * and the previous one are merged.
 */
export async function fetchGameDays(
  sport: Sport,
  division: Division,
  year: number,
  signal?: AbortSignal,
): Promise<Record<string, number>> {
  interface Resp {
    data?: { schedules?: { games?: { count: number; contestDate: string }[] } };
  }
  const days: Record<string, number> = {};
  await Promise.all(
    [year, year - 1].map(async (y) => {
      const res = await fetchWithTimeout(`${API_BASE}/schedule-alt/${sport}/${division}/${y}`, { signal });
      if (!res.ok) return;
      const body = (await res.json()) as Resp;
      for (const g of body.data?.schedules?.games ?? []) {
        const [mm, dd, yyyy] = g.contestDate.split('/');
        if (mm && dd && yyyy) days[`${yyyy}-${mm}-${dd}`] = g.count;
      }
    }),
  );
  return days;
}

/** Season leader boards: the website's stats via /v1, then the raw lax.com feed, then the phone's saved copy. */
export const fetchLeaders = async (
  sport: Sport,
  division: Division,
  season: string,
  signal?: AbortSignal,
): Promise<LeaderBoards> => {
  const path = `/v1/leaderboards/${sport}/${division}?season=${season}`;
  try {
    return (await getV1<LeaderBoards>(path, signal, { useSaved: false })).data;
  } catch (e) {
    if (signal?.aborted) throw e;
    try {
      const boards = await getJson<LeaderBoards>(`/lax-stats/${sport}/${division}?season=${season}`, signal);
      markOnline();
      return boards;
    } catch (err) {
      const saved = canUseSaved(err, signal) ? savedV1<LeaderBoards>(path) : null;
      if (saved) return saved.data;
      throw err;
    }
  }
};

export const fetchTeamStats = (sport: Sport, division: Division, season: string, signal?: AbortSignal) =>
  getV1<V1TeamSeasonStats[]>(`/v1/team-stats/${sport}/${division}?season=${season}`, signal);

export const fetchNews = (signal?: AbortSignal) => getV1<V1NewsItem[]>('/v1/news', signal);

export function streamUrl(filter: { sport?: Sport; division?: Division; date?: string; game?: string }) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(filter)) if (v) q.set(k, v);
  const qs = q.toString();
  return `${API_BASE}/v1/stream${qs ? `?${qs}` : ''}`;
}

/** Today's date in US Eastern time as YYYY-MM-DD — NCAA game days are ET days. */
export function todayEt(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Lacrosse season year for a date: Jan–Jul games belong to that calendar year. */
export function seasonFor(date: string): string {
  return date.slice(0, 4);
}

/** Overlay official conference records + streaks (men's D1 only) onto lax.com standings. */
/** Whether a standings row is `team` (lax.com id, else normalized name). */
export function isTeamRow(r: StandingsRow, team: { id: string; name: string }): boolean {
  return r.teamId ? r.teamId === team.id : teamKey(r.team) === teamKey(team.name);
}

/** The conference whose table lists `team` (matched by lax.com id, then by name). */
export function conferenceOf(
  data: ConferenceStandings[],
  team: { id: string; name: string },
): ConferenceStandings | null {
  const key = teamKey(team.name);
  return (
    data.find((c) => c.standings.some((r) => r.teamId === team.id)) ??
    data.find((c) => c.standings.some((r) => teamKey(r.team) === key)) ??
    null
  );
}

export function applyOfficialExtras(data: ConferenceStandings[], extras: OfficialExtras): ConferenceStandings[] {
  if (!extras.size) return data;
  return data.map((c) => ({
    ...c,
    standings: c.standings.map((r) => {
      const extra = extras.get(teamKey(r.team));
      return extra ? { ...r, conferenceRecord: extra.conferenceRecord, streak: extra.streak } : r;
    }),
  }));
}
