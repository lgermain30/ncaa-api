import { addUsage, listUsage, type UsageRow } from "../store";

/*
 * App usage: the mobile app sends `x-cln-device` (a random id it keeps on the
 * phone, no account or personal data) and `x-cln-app` ("ios/1.2.0") with every
 * request. We count requests per device / hour / screen in memory and flush the
 * counters to Postgres once a minute, so the CLN Teams admin can show daily
 * active devices, which screens people open and the busiest teams and games.
 * Website and unknown clients (no device header) are not counted.
 */

export const usageStats = { recorded: 0, flushed: 0, pending: 0 };

const pending = new Map<string, UsageRow>();
const FLUSH_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;

/** Screen + subject for a /v1 path: team, game, board, live, news… */
export function classify(path: string): { kind: string; target: string } | null {
	const p = path.replace(/^\/v1\/?/, "").split("?")[0].split("/").filter(Boolean);
	if (!p.length) return null;
	switch (p[0]) {
		case "games":
			return p.length >= 3 ? { kind: "games", target: `${p[1]}/${p[2]}` } : null;
		case "live":
			return { kind: "live", target: "live" };
		case "news":
			return { kind: "news", target: "news" };
		case "game":
			return p[1] ? { kind: p[2] ?? "game", target: p[1] } : null;
		case "matchup":
			return p[1] ? { kind: "matchup", target: p[1] } : null;
		case "teams":
		case "team":
			if (p.length >= 4) return { kind: "team", target: `${p[1]}/${p[2]}/${safeDecode(p[3])}` };
			return p.length >= 3 ? { kind: "teams", target: `${p[1]}/${p[2]}` } : null;
		case "standings":
		case "stats":
		case "leaders":
			return p.length >= 3 ? { kind: p[0], target: `${p[1]}/${p[2]}` } : null;
		default:
			return null;
	}
}

/** Drops control characters (Postgres text rejects NUL) from caller-supplied ids. */
// eslint-disable-next-line no-control-regex
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, "");

function safeDecode(s: string): string {
	try {
		return clean(decodeURIComponent(s));
	} catch {
		return clean(s);
	}
}

const ET_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const ET_HOUR = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });

export function etDayHour(now = new Date()): { day: string; hour: number } {
	return { day: ET_DAY.format(now), hour: Number(ET_HOUR.format(now)) % 24 };
}

/** Counts one request if it came from the app. Cheap: a Map increment. */
export function recordUsage(request: Request, path: string, now = new Date()): void {
	const device = clean(request.headers.get("x-cln-device") ?? "");
	if (!device || device.length > 64) return;
	const hit = classify(path);
	if (!hit) return;
	const [platform = "unknown", version = "?"] = (request.headers.get("x-cln-app") ?? "").split("/");
	const { day, hour } = etDayHour(now);
	const key = `${day}|${hour}|${device}|${hit.kind}|${hit.target}`;
	const row = pending.get(key);
	if (row) row.hits++;
	else pending.set(key, { day, hour, device, platform: clean(platform).slice(0, 16), version: clean(version).slice(0, 32), kind: hit.kind, target: clean(hit.target).slice(0, 120), hits: 1 });
	usageStats.recorded++;
	usageStats.pending = pending.size;
	if (!timer) {
		timer = setInterval(() => void flushUsage(), FLUSH_MS);
		if (typeof timer === "object" && "unref" in timer) timer.unref();
	}
}

export async function flushUsage(): Promise<void> {
	if (!pending.size) return;
	const rows = [...pending.values()];
	pending.clear();
	usageStats.pending = 0;
	try {
		await addUsage(rows);
		usageStats.flushed += rows.length;
	} catch {
		// Postgres hiccup: put the counts back so the next flush retries them.
		for (const r of rows) {
			const key = `${r.day}|${r.hour}|${r.device}|${r.kind}|${r.target}`;
			const cur = pending.get(key);
			if (cur) cur.hits += r.hits;
			else pending.set(key, r);
		}
		usageStats.pending = pending.size;
	}
}

export interface UsageReport {
	days: number;
	since: string;
	daily: { day: string; devices: number; requests: number }[];
	hourly: { hour: number; devices: number; requests: number }[];
	platforms: { platform: string; devices: number }[];
	versions: { version: string; devices: number }[];
	screens: { kind: string; devices: number; requests: number }[];
	topTeams: { target: string; devices: number; requests: number }[];
	topGames: { target: string; devices: number; requests: number }[];
	totals: { devices: number; requests: number };
}

function rank(rows: UsageRow[], key: (r: UsageRow) => string, limit = 25) {
	const m = new Map<string, { devices: Set<string>; requests: number }>();
	for (const r of rows) {
		const k = key(r);
		const e = m.get(k) ?? { devices: new Set<string>(), requests: 0 };
		e.devices.add(r.device);
		e.requests += r.hits;
		m.set(k, e);
	}
	return [...m]
		.map(([k, e]) => ({ key: k, devices: e.devices.size, requests: e.requests }))
		.sort((a, b) => b.devices - a.devices || b.requests - a.requests)
		.slice(0, limit);
}

/** Summary of the last `days` days (ET), freshest counters included. */
export async function usageReport(days: number, now = new Date()): Promise<UsageReport> {
	await flushUsage();
	const since = new Date(now.getTime() - (days - 1) * 86_400_000);
	const sinceDay = etDayHour(since).day;
	const rows = await listUsage(sinceDay);
	const today = etDayHour(now).day;
	const latest = new Map<string, UsageRow>();
	for (const r of rows) {
		const prev = latest.get(r.device);
		if (!prev || r.day > prev.day || (r.day === prev.day && r.hour > prev.hour)) latest.set(r.device, r);
	}
	const perDevice = [...latest.values()];
	const strip = <T extends { key: string }>(list: T[], name: string) =>
		list.map(({ key, ...rest }) => ({ [name]: key, ...rest })) as never;
	return {
		days,
		since: sinceDay,
		daily: rank(rows, (r) => r.day, 400)
			.map((d) => ({ day: d.key, devices: d.devices, requests: d.requests }))
			.sort((a, b) => a.day.localeCompare(b.day)),
		hourly: rank(rows.filter((r) => r.day === today), (r) => String(r.hour), 24)
			.map((h) => ({ hour: Number(h.key), devices: h.devices, requests: h.requests }))
			.sort((a, b) => a.hour - b.hour),
		platforms: strip(rank(perDevice, (r) => r.platform), "platform"),
		versions: strip(rank(perDevice, (r) => r.version), "version"),
		screens: strip(rank(rows, (r) => r.kind), "kind"),
		topTeams: strip(rank(rows.filter((r) => r.kind === "team"), (r) => r.target), "target"),
		topGames: strip(rank(rows.filter((r) => ["game", "boxscore", "plays", "matchup"].includes(r.kind)), (r) => r.target), "target"),
		totals: { devices: new Set(rows.map((r) => r.device)).size, requests: rows.reduce((n, r) => n + r.hits, 0) },
	};
}
