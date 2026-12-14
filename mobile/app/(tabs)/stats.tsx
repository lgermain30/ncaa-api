import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View as RNView } from 'react-native';

import { personName, schoolName } from '@/lib/names';
import { BoardHeader } from '@/components/BoardHeader';
import { Chips } from '@/components/Chips';
import { PlayerSheet } from '@/components/TeamScreen';
import { Text, View, useThemeColor } from '@/components/Themed';
import { brand } from '@/constants/Colors';
import { useV1 } from '@/hooks/useV1';
import { SeasonChips } from '@/components/SeasonChips';
import { firstSeason, nextSeason, seasonsFor } from '@/lib/seasons';
import { fetchLeaders, fetchTeam, fetchTeamStats, seasonFor, todayEt } from '@/lib/api';
import type {
  Division,
  LeaderBoards,
  LeaderRow,
  Sport,
  V1Envelope,
  V1RosterPlayer,
  V1TeamDetail,
  V1TeamSeasonStats,
  V1TeamStatTotals,
} from '@/lib/types';

type Mode = 'players' | 'teams';

/** Leader boards (website stats, lax.com team boards), in display order, with the column to show. */
const BOARDS: { key: string; title: string; col: string; mode: Mode; women?: boolean; men?: boolean; asc?: boolean }[] = [
  { key: 'goals', title: 'Goals', col: 'goals', mode: 'players' },
  { key: 'goals', title: 'Goals Per Game', col: 'avg', mode: 'players' },
  { key: 'assists', title: 'Assists', col: 'assists', mode: 'players' },
  { key: 'assists', title: 'Assists Per Game', col: 'avg', mode: 'players' },
  { key: 'points', title: 'Points', col: 'points', mode: 'players' },
  { key: 'points', title: 'Points Per Game', col: 'avg', mode: 'players' },
  { key: 'shot_pct', title: 'Shooting %', col: 'avg', mode: 'players' },
  { key: 'saves', title: 'Saves', col: 'shots_saved', mode: 'players' },
  { key: 'saves', title: 'Save %', col: 'avg', mode: 'players' },
  { key: 'faceoffs', title: 'Faceoffs Won', col: 'faceoffs_won', mode: 'players', men: true },
  { key: 'faceoffs', title: 'Faceoff %', col: 'avg', mode: 'players', men: true },
  { key: 'draws', title: 'Draw Controls', col: 'draws', mode: 'players', women: true },
  { key: 'draws', title: 'Draw Controls Per Game', col: 'avg', mode: 'players', women: true },
  { key: 'ground_balls', title: 'Ground Balls', col: 'ground_balls', mode: 'players' },
  { key: 'ground_balls', title: 'Ground Balls Per Game', col: 'avg', mode: 'players' },
  { key: 'caused_turnovers', title: 'Caused Turnovers', col: 'caused_turnovers', mode: 'players' },
  { key: 'caused_turnovers', title: 'Caused Turnovers Per Game', col: 'avg', mode: 'players' },
  { key: 'offense', title: 'Goals For / Game', col: 'avg', mode: 'teams' },
  { key: 'defense', title: 'Goals Against / Game', col: 'avg', mode: 'teams', asc: true },
  { key: 'goaldiff', title: 'Goal Differential', col: 'diff', mode: 'teams' },
];

/** Team boards summed from our stored box scores (lax.com doesn't publish these). */
const BOX_BOARDS: { key: keyof V1TeamStatTotals; title: string; men?: boolean }[] = [
  { key: 'shots', title: 'Shots' },
  { key: 'saves', title: 'Saves' },
  { key: 'causedTurnovers', title: 'Caused Turnovers' },
  { key: 'groundBalls', title: 'Ground Balls' },
  { key: 'turnovers', title: 'Turnovers' },
  { key: 'penalties', title: 'Penalties' },
  { key: 'penaltyMinutes', title: 'Penalty Minutes' },
  { key: 'faceoffsWon', title: 'Faceoffs Won', men: true },
  { key: 'clears', title: 'Clears' },
];


/** lax.com ranks every board by per-game average; re-rank by the column we actually display. */
function rankBy(rows: LeaderRow[], col: string, asc = false): LeaderRow[] {
  const num = (r: LeaderRow) => Number.parseFloat(r[col] ?? '') || 0;
  return [...rows].sort((a, b) => (asc ? num(a) - num(b) : num(b) - num(a)));
}

const COLLAPSED = 5;
const EXPANDED = 30;

/** CHN-style band: navy title, top 5 rows; tap to expand to 30 with an ✕ to collapse. */
function Band({
  title,
  cols,
  expanded,
  onToggle,
  children,
}: {
  title: string;
  cols?: string[];
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const border = useThemeColor({}, 'border');
  return (
    <RNView style={[styles.board, { borderColor: border }]}>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={expanded ? `Collapse ${title}` : `Expand ${title}`}
        style={[styles.boardHead, { backgroundColor: brand.navy }]}
      >
        <Text style={styles.boardTitle}>{title}</Text>
        <RNView style={styles.boardRight}>
          {cols?.map((c) => (
            <Text key={c} style={styles.boardCol}>
              {c}
            </Text>
          ))}
          {expanded ? <Text style={styles.boardClose}>✕</Text> : null}
        </RNView>
      </Pressable>
      <Pressable onPress={expanded ? undefined : onToggle} disabled={expanded}>
        {children}
      </Pressable>
    </RNView>
  );
}

function Board({
  title,
  col,
  rows,
  mode,
  expanded,
  onToggle,
  onPlayer,
}: {
  title: string;
  col: string;
  rows: LeaderRow[];
  mode: Mode;
  expanded: boolean;
  onToggle: () => void;
  onPlayer: (r: LeaderRow) => void;
}) {
  const card = useThemeColor({}, 'card');
  const border = useThemeColor({}, 'border');
  const bg = useThemeColor({}, 'background');
  return (
    <Band title={title} expanded={expanded} onToggle={onToggle}>
      {rows.slice(0, expanded ? EXPANDED : COLLAPSED).map((r, i) => (
        <Pressable
          key={`${r.player_id ?? r.team_id}-${i}`}
          disabled={mode !== 'players' || !expanded}
          onPress={() => onPlayer(r)}
          accessibilityRole={mode === 'players' && expanded ? 'button' : undefined}
          style={[styles.row, { backgroundColor: i % 2 ? bg : card, borderBottomColor: border }]}
        >
          <Text style={styles.rank}>{i + 1}</Text>
          <Text style={styles.name} numberOfLines={1}>
            {mode === 'players' ? personName(r.name) : schoolName(r.team_name)}
          </Text>
          {mode === 'players' ? (
            <Text style={styles.team} numberOfLines={1}>
              {schoolName(r.team_name)}
            </Text>
          ) : null}
          <Text style={styles.val} numberOfLines={1}>{r[col] ?? '–'}</Text>
        </Pressable>
      ))}
    </Band>
  );
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

/** Match a leader row to the team's roster: by lax player id, else by name. */
function findPlayer(team: V1TeamDetail, r: LeaderRow): V1RosterPlayer | null {
  const byId = r.player_id ? team.roster.find((p) => p.id === r.player_id) : undefined;
  if (byId) return byId;
  const want = norm(personName(r.name ?? ''));
  const pool = [...team.roster, ...(team.formerPlayers ?? [])];
  return pool.find((p) => norm(personName(p.name)) === want) ?? null;
}

/** Season columns we can show for a player from the leader boards alone, in sheet order. */
const LEADER_STATS: { label: string; board: string; value: (r: LeaderRow) => string | undefined }[] = [
  { label: 'Saves', board: 'saves', value: (r) => r.shots_saved },
  { label: 'Shots Faced', board: 'saves', value: (r) => r.shots_faced },
  { label: 'Goals', board: 'goals', value: (r) => r.goals },
  { label: 'Assists', board: 'assists', value: (r) => r.assists },
  { label: 'Points', board: 'points', value: (r) => r.points },
  { label: 'Shots', board: 'shots', value: (r) => r.shots },
  { label: 'Ground Balls', board: 'ground_balls', value: (r) => r.ground_balls },
  { label: 'Turnovers', board: 'turnovers', value: (r) => r.turnovers },
  { label: 'Caused Turnovers', board: 'caused_turnovers', value: (r) => r.caused_turnovers },
  { label: 'Faceoffs (W-T)', board: 'faceoffs', value: (r) => (r.faceoffs_won ? `${r.faceoffs_won}-${r.faceoffs_taken ?? ''}` : undefined) },
  { label: 'Draw Controls', board: 'draws', value: (r) => r.draws },
];

/**
 * Sheet for a leader who isn't on the team's current roster (e.g. a graduated senior in the
 * off-season): name plus whatever season totals the leader boards list for them.
 */
function leaderOnlyPlayer(
  boards: LeaderBoards,
  r: LeaderRow,
  women: boolean,
): { player: V1RosterPlayer; rows: [string, string][] } {
  const same = (x: LeaderRow) =>
    r.player_id ? x.player_id === r.player_id : x.url === r.url && norm(x.name ?? '') === norm(r.name ?? '');
  // A board row often carries other columns too (points rows list goals and assists).
  const mine = Object.values(boards).flatMap((rows) => rows.filter(same));
  const rows: [string, string][] = [];
  for (const st of LEADER_STATS) {
    // Women's boards count draws won only, so a faceoff W-T would always read 100%.
    if (women && st.board === 'faceoffs') continue;
    const hit = boards[st.board]?.find(same);
    const v = (hit ? st.value(hit) : undefined) ?? mine.map(st.value).find((x) => x != null && x !== '');
    if (v != null && v !== '') rows.push([st.label, String(v)]);
  }
  const player: V1RosterPlayer = {
    id: r.player_id ?? `leader-${r.name}`,
    number: null,
    name: r.name ?? '',
    position: null,
    year: null,
    hometown: null,
    height: null,
    weight: null,
    highSchool: null,
    stats: { goals: 0, assists: 0, shots: 0, groundBalls: 0, turnovers: 0, causedTurnovers: 0, faceoffsWon: 0, faceoffsTaken: 0, saves: 0, shotsFaced: 0 },
  };
  return { player, rows };
}

function BoxBoard({
  title,
  stat,
  teams,
  expanded,
  onToggle,
}: {
  title: string;
  stat: keyof V1TeamStatTotals;
  teams: V1TeamSeasonStats[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const muted = useThemeColor({}, 'muted');
  const card = useThemeColor({}, 'card');
  const border = useThemeColor({}, 'border');
  const bg = useThemeColor({}, 'background');
  // Per-game ranks need a real sample: at least half as many box scores as the busiest team.
  const minGames = Math.max(1, Math.ceil(Math.max(0, ...teams.map((t) => t.games)) / 2));
  const rows = teams.filter((t) => t.games >= minGames).sort((a, b) => b.perGame[stat] - a.perGame[stat]);
  // NCAA publishes no ground balls / turnovers for women's lacrosse; skip boards with no data at all.
  if (!rows.length || rows.every((t) => t.totals[stat] === 0)) return null;
  return (
    <Band title={title} cols={['/G', 'TOT']} expanded={expanded} onToggle={onToggle}>
      {rows.slice(0, expanded ? EXPANDED : COLLAPSED).map((t, i) => (
        <RNView key={t.teamId} style={[styles.row, { backgroundColor: i % 2 ? bg : card, borderBottomColor: border }]}>
          <Text style={styles.rank}>{i + 1}</Text>
          <Text style={styles.name} numberOfLines={1}>
            {t.shortName}
          </Text>
          <Text style={styles.team}>{t.games} GP</Text>
          <Text style={styles.val}>{t.perGame[stat].toFixed(1)}</Text>
          <Text style={[styles.val, { color: muted, fontWeight: '500' }]}>{t.totals[stat]}</Text>
        </RNView>
      ))}
    </Band>
  );
}

export default function StatsScreen() {
  const muted = useThemeColor({}, 'muted');
  const [sport, setSport] = useState<Sport>('lacrosse-men');
  const [division, setDivision] = useState<Division>('d1');
  const [mode, setMode] = useState<Mode>('players');
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string) => setOpen((cur) => (cur === key ? null : key));
  const current = seasonFor(todayEt());
  const next = nextSeason(todayEt());
  const seasons = [...(next ? [next] : []), ...seasonsFor('leaders', sport, division, current)];
  const [pickedSeason, setSeason] = useState<string | null>(null);
  const season = pickedSeason && seasons.includes(pickedSeason) ? pickedSeason : current;
  const upcoming = season === next;
  const teamStatsFrom = firstSeason('teamStats', sport, division);
  const [pick, setPick] = useState<LeaderRow | null>(null);
  const [sheet, setSheet] = useState<{ player: V1RosterPlayer; team: V1TeamDetail; rows?: [string, string][] } | null>(null);

  const closeSheet = () => {
    setSheet(null);
    setPick(null);
  };

  const q = useV1<LeaderBoards>(
    `leaders/${sport}/${division}/${season}`,
    useCallback(
      async (signal: AbortSignal): Promise<V1Envelope<LeaderBoards>> => ({
        data: upcoming ? {} : await fetchLeaders(sport, division, season, signal),
        meta: { updatedAt: new Date().toISOString(), stale: false },
      }),
      [sport, division, season, upcoming],
    ),
  );

  useEffect(() => {
    if (!pick) return;
    const ac = new AbortController();
    fetchTeam(sport, division, pick.url || pick.team_name, season, ac.signal)
      .then((env) => {
        const player = findPlayer(env.data, pick);
        if (player) setSheet({ player, team: env.data });
        else setSheet({ ...leaderOnlyPlayer(q.data ?? {}, pick, sport === 'lacrosse-women'), team: env.data });
      })
      .catch(() => setPick(null));
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick]);

  const teamQ = useV1<V1TeamSeasonStats[]>(
    `team-stats/${sport}/${division}/${season}`,
    useCallback(
      (signal: AbortSignal) =>
        upcoming
          ? Promise.resolve({ data: [], meta: { updatedAt: new Date().toISOString(), stale: false } })
          : fetchTeamStats(sport, division, season, signal),
      [sport, division, season, upcoming],
    ),
  );

  const women = sport === 'lacrosse-women';
  const boards = BOARDS.filter((b) => b.mode === mode && !(b.men && women) && !(b.women && !women));

  return (
    <View style={styles.screen}>
      <BoardHeader
        title="Statistics"
        sport={sport}
        division={division}
        onSport={setSport}
        onDivision={setDivision}
        extra={
          <Chips<Mode>
            options={[
              { key: 'players', label: 'Players' },
              { key: 'teams', label: 'Teams' },
            ]}
            value={mode}
            onChange={setMode}
          />
        }
      />
      <SeasonChips seasons={seasons} value={season} onChange={setSeason} />
      <ScrollView contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={false} onRefresh={q.refresh} />}>
        {q.loading ? <Text style={[styles.note, { color: muted }]}>Loading…</Text> : null}
        {q.error ? <Text style={[styles.note, { color: muted }]}>Couldn&apos;t load stats ({q.error})</Text> : null}
        {q.data
          ? boards.map((b) => {
              const rows = q.data?.[b.key];
              return rows?.length ? (
                <Board
                  key={b.title}
                  title={b.title}
                  col={b.col}
                  rows={rankBy(rows, b.col, b.asc)}
                  mode={b.mode}
                  expanded={open === b.title}
                  onToggle={() => toggle(b.title)}
                  onPlayer={setPick}
                />
              ) : null;
            })
          : null}
        {mode === 'teams' && Number(season) < teamStatsFrom ? (
          <Text style={[styles.note, { color: muted }]}>Team box score stats start in {teamStatsFrom}.</Text>
        ) : null}
        {mode === 'teams' && teamQ.data && !upcoming && Number(season) >= teamStatsFrom
          ? BOX_BOARDS.filter((b) => !(b.men && women)).map((b) => (
              <BoxBoard
                key={b.key}
                title={b.title}
                stat={b.key}
                teams={teamQ.data ?? []}
                expanded={open === b.title}
                onToggle={() => toggle(b.title)}
              />
            ))
          : null}
        {q.data ? (
          <Text style={[styles.note, { color: muted }]}>
            {upcoming ? `${season} stats coming soon.` : `${season} season leaders`}
          </Text>
        ) : null}
      </ScrollView>
      {pick && !sheet ? (
        <RNView style={styles.loadingOverlay} pointerEvents="none">
          <ActivityIndicator color={brand.navy} />
        </RNView>
      ) : null}
      {sheet ? <PlayerSheet p={sheet.player} team={sheet.team} statRows={sheet.rows} onClose={closeSheet} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  loadingOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  content: { paddingBottom: 32 },
  note: { fontSize: 12, textAlign: 'center', marginVertical: 8 },
  board: { borderBottomWidth: StyleSheet.hairlineWidth },
  boardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  boardRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  boardCol: { color: '#fff', opacity: 0.8, fontSize: 11, fontWeight: '700', width: 56, textAlign: 'right' },
  boardClose: { color: '#fff', fontSize: 15, fontWeight: '800', marginLeft: 4 },
  boardTitle: { color: '#fff', fontWeight: '600', fontSize: 17 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 12,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rank: { width: 26, fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  name: { flex: 1, minWidth: 0, fontSize: 15 },
  team: { width: 84, fontSize: 14 },
  val: { width: 56, textAlign: 'right', fontSize: 15, fontVariant: ['tabular-nums'] },
});
