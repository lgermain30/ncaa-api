import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  TextInput,
  View as RNView,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Chips } from "@/components/Chips";
import { ClnLogo } from "@/components/ClnLogo";
import { ConferenceBand } from "@/components/ConferenceBand";
import { TeamLogo } from "@/components/TeamLogo";
import { Text, View, useThemeColor } from "@/components/Themed";
import { useV1 } from "@/hooks/useV1";
import { DIVISIONS, fetchTeams, SPORTS } from "@/lib/api";
import { conferenceInfo } from '@/lib/conferences';
import { conferenceName } from "@/lib/conferences";
import { boardKeys, followedOn, highlightFor, homeBoard, teamKey, useFollows } from "@/lib/favorites";
import { useSettings } from "@/lib/settings";
import type { Division, Sport, V1TeamSummary } from "@/lib/types";

const INDEPENDENT = "Independent";

type Board = { sport: Sport; division: Division };
type BoardTeam = V1TeamSummary & Board;
const BOARDS: Board[] = SPORTS.flatMap((s) =>
  DIVISIONS.map((d) => ({ sport: s.key, division: d.key })),
);
const boardLabel = ({ sport, division }: Board) =>
  `${SPORTS.find((s) => s.key === sport)?.label} ${DIVISIONS.find((d) => d.key === division)?.label}`;
const fold = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/gi, " ").trim().toLowerCase();

/** Matches every typed word against the team name (e.g. "st law" → St. Lawrence). */
function matches(query: string, t: V1TeamSummary) {
  // Include the conference slug so former names still match (e.g. "maac" → Metro Conference).
  const hay = fold(`${t.name} ${t.seoName ?? ""} ${t.conference ?? ""} ${conferenceInfo(t.conference)?.slug ?? ""}`);
  return fold(query).split(" ").every((w) => hay.includes(w));
}

/** Search hits across all six boards, grouped by board (current board first). */
function searchSections(query: string, boards: Map<string, V1TeamSummary[]>, current: Board) {
  const order = [current, ...BOARDS.filter((b) => b.sport !== current.sport || b.division !== current.division)];
  const out: { title: string; data: BoardTeam[] }[] = [];
  for (const b of order) {
    const hits = (boards.get(`${b.sport}/${b.division}`) ?? [])
      .filter((t) => matches(query, t))
      .sort((x, y) => x.name.localeCompare(y.name))
      .map((t) => ({ ...t, ...b }));
    if (hits.length) out.push({ title: boardLabel(b), data: hits });
  }
  return out;
}

function groupByConference(teams: V1TeamSummary[], mine: Set<string>) {
  const map = new Map<string, V1TeamSummary[]>();
  const myTeams = teams.filter((t) => mine.has(teamKey(t)));
  if (myTeams.length) map.set("My Teams", myTeams);
  for (const t of teams) {
    const key = t.conference ? conferenceName(t.conference) : INDEPENDENT;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(t);
  }
  return [...map.entries()]
    .sort(([a], [b]) =>
      a === "My Teams"
        ? -1
        : b === "My Teams"
          ? 1
          : a === INDEPENDENT
            ? 1
            : b === INDEPENDENT
              ? -1
              : a.localeCompare(b),
    )
    .map(([title, data]) => ({
      title,
      data: data.sort((x, y) => x.name.localeCompare(y.name)),
    }));
}

export default function TeamsScreen() {
  const follows = useFollows();
  const settings = useSettings();
  const [home] = useState(() => homeBoard(follows));
  const [sport, setSport] = useState<Sport>(home.sport);
  const [division, setDivision] = useState<Division>(home.division);
  const [query, setQuery] = useState("");
  const [boards, setBoards] = useState<Map<string, V1TeamSummary[]>>(new Map());
  const text = useThemeColor({}, "text");
  const card = useThemeColor({}, "card");
  const muted = useThemeColor({}, "muted");
  const border = useThemeColor({}, "border");
  const sportC = useThemeColor({}, "sportChip");
  const divC = useThemeColor({}, "divisionChip");
  const bg = useThemeColor({}, "background");
  const insets = useSafeAreaInsets();

  const { data, error, loading, refresh } = useV1<V1TeamSummary[]>(
    `teams/${sport}/${division}`,
    useCallback(
      (signal: AbortSignal) => fetchTeams(sport, division, signal),
      [sport, division],
    ),
  );

  const mine = useMemo(
    () => new Set(followedOn(follows, sport, division).map(teamKey)),
    [follows, sport, division],
  );
  const searching = query.trim().length > 0;
  const [pending, setPending] = useState(0);
  const inFlight = useRef(new Set<string>());
  // Off-board lists load on demand; a failed board is retried on the next keystroke.
  useEffect(() => {
    if (!searching) return;
    for (const b of BOARDS) {
      const key = `${b.sport}/${b.division}`;
      if (boards.has(key) || inFlight.current.has(key)) continue;
      inFlight.current.add(key);
      setPending((n) => n + 1);
      fetchTeams(b.sport, b.division)
        .then((r) => setBoards((m) => new Map(m).set(key, r.data)))
        .catch(() => {})
        .finally(() => {
          inFlight.current.delete(key);
          setPending((n) => n - 1);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);
  const refreshAll = useCallback(() => {
    setBoards(new Map());
    refresh();
  }, [refresh]);
  const sections = useMemo(() => {
    if (searching) {
      // The selected board always searches its freshest list.
      const all = new Map(boards);
      if (data) all.set(`${sport}/${division}`, data);
      return searchSections(query, all, { sport, division });
    }
    return groupByConference(data ?? [], mine).map((s) => ({
      ...s,
      data: s.data.map((t) => ({ ...t, sport, division })),
    }));
  }, [searching, query, boards, data, mine, sport, division]);
  const keys = useMemo(() => boardKeys(follows, sport, division), [follows, sport, division]);
  const rowBg = (t: V1TeamSummary, index: number) => {
    const hl = highlightFor(t, keys.favKeys, keys.watchKeys);
    if (hl === "favorite") return settings.boldColors ? "#ffe9a3" : "#fff7d6";
    if (hl === "watching") return settings.boldColors ? "#cfe1f7" : "#e8f1fb";
    return index % 2 ? bg : card;
  };

  return (
    <View style={styles.screen}>
      <RNView
        style={[
          styles.controls,
          {
            paddingTop: insets.top + 6,
            backgroundColor: card,
            borderBottomColor: border,
          },
        ]}
      >
        <RNView style={styles.titleRow}>
          <ClnLogo size={26} />
          <Text style={styles.title}>
            Teams - {sport === "lacrosse-men" ? "Men" : "Women"}
          </Text>
          <RNView style={{ width: 26 }} />
        </RNView>
        <RNView style={styles.filters}>
          <Chips options={SPORTS} value={sport} onChange={setSport} color={sportC} inactiveColor={sportC} />
          <RNView style={[styles.filterDivider, { backgroundColor: border }]} />
          <Chips options={DIVISIONS} value={division} onChange={setDivision} color={divC} inactiveColor={divC} />
        </RNView>
        <RNView style={[styles.search, { borderColor: border, backgroundColor: bg }]}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search teams (all divisions)"
            placeholderTextColor={muted}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            returnKeyType="search"
            accessibilityLabel="Search teams"
            style={[styles.searchInput, { color: text }]}
          />
          {query && Platform.OS !== "ios" ? (
            <Pressable onPress={() => setQuery("")} accessibilityRole="button" hitSlop={8}>
              <Text style={[styles.clear, { color: muted }]}>Clear</Text>
            </Pressable>
          ) : null}
        </RNView>
      </RNView>
      <SectionList
        sections={sections}
        keyExtractor={(t, i) => `${t.id}-${i}`}
        stickySectionHeadersEnabled
        renderSectionHeader={({ section }) => (
          <ConferenceBand title={section.title} />
        )}
        renderItem={({ item, index, section }) => (
          <Pressable
            key={`${section.title}-${item.id}`}
            onPress={() =>
              router.push({
                pathname: "/teams/[id]",
                params: {
                  id: item.id,
                  sport: item.sport,
                  division: item.division,
                  seoName: item.seoName ?? "",
                  name: item.name,
                },
              })
            }
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.row,
              {
                backgroundColor: rowBg(item, index),
                borderBottomColor: border,
              },
              pressed && { opacity: 0.6 },
            ]}
          >
            <TeamLogo seoName={item.seoName} fallback={item.name} size={40} />
            <Text
              style={[
                styles.name,
                settings.boldColors && highlightFor(item, keys.favKeys, keys.watchKeys) && styles.nameBold,
              ]}
              numberOfLines={1}
            >
              {item.rank ? <Text style={styles.rank}>{item.rank} </Text> : null}
              {item.name}
            </Text>
          </Pressable>
        )}
        refreshControl={
          <RefreshControl refreshing={false} onRefresh={refreshAll} />
        }
        ListEmptyComponent={
          <Text style={[styles.empty, { color: muted }]}>
            {searching
              ? pending > 0
                ? "Searching…"
                : `No team matches "${query.trim()}".`
              : loading
                ? "Loading teams…"
                : error
                  ? `Couldn't load teams (${error})`
                  : "No teams available."}
          </Text>
        }
        contentContainerStyle={styles.list}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  controls: {
    paddingBottom: 6,
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    minHeight: 32,
  },
  title: { fontSize: 19, fontWeight: "800" },
  filters: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    gap: 10,
  },
  filterDivider: { width: StyleSheet.hairlineWidth, height: 18 },
  search: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 12,
    marginTop: 2,
    paddingHorizontal: 10,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 7 },
  clear: { fontSize: 13, fontWeight: "600", paddingLeft: 8 },
  list: { paddingBottom: 28 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  name: { flex: 1, fontSize: 16, fontWeight: "600" },
  nameBold: { fontWeight: "800" },
  rank: { fontSize: 12, fontWeight: "700", color: "#3779be" },
  empty: { textAlign: "center", marginTop: 40 },
});
