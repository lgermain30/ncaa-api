import * as cheerio from "cheerio";
import conferenceSourcesJson from "./conferenceSources.json";

interface ConferenceSource {
  conference: string;
  name?: string;
  logo?: string;
  platform: string;
  standingsUrl: string;
  seasonUrls?: Record<string, string>;
}
const conferenceSources = conferenceSourcesJson as ConferenceSource[];
import { cors } from '@elysiajs/cors';
import { getSemaphore } from "@henrygd/semaphore";
import { Elysia, NotFoundError, t } from "elysia";
import { parseHTML } from "linkedom";
import {
  boxscoreHashes,
  type DivisionKey,
  getDivisionCode,
  getScheduleBySportAndDivision,
  getSeasonYear,
  newCodesBySport,
  playByPlayHashes,
  teamStatsHashes,
} from "./codes";
import { fetchGamecenter } from "./gamecenter";
import { openapiSpec } from "./openapi";
import { cacheStats, pingRedis, TieredCache } from "./cache";
import { openBreakers, UpstreamError, upstreamFetch, upstreamQueueSize, upstreamStats } from "./upstream";
import { parseStatSelect } from "./stats/stat-category-parser";
import { pollerStats, startPoller } from "./poller";
import { getLaxStats } from "./laxstats";
import { initStore, pingStore, storeStats } from "./store";
import { oddsStats, startOddsRefresh } from "./v1/odds";
import { startRosterBioWalk } from "./v1/rosterbiowalk";
import { startVerifySchedule } from "./v1/verify";
import { getPreseasonDays } from "./v1/preseason";
import { todayEt } from "./v1/service";
import type { Division, Sport } from "./v1/teams";
import { v1 } from "./v1/routes";
import { applyStandingsFixes, type LaxStandingBlock } from "./v1/conferenceFixes";
import {
  convertToOldFormat,
  fetchGqlScoreboard,
  fetchPlayoffScoreboard,
} from "./scoreboard/scoreboard";
import { legalHtml } from "./legal";
import type { NewScoreboardParams } from "./scoreboard/types";
import * as v from 'valibot';
import { validDivisions, validGameIds, validScoreboardSports, validSports, validYears } from "./schema";

// 30 minute cache for most routes
const cache_30m = new TieredCache("30m", 30 * 60 * 1000);

// 45 second cache for scores / brackets
export const cache_45s = new TieredCache("45s", 45 * 1000);

// 24 hour cache for stat metadata (stat paths rarely change)
const cache_24h = new TieredCache("24h", 24 * 60 * 60 * 1000);

// valid routes for the app with their respective caches
const validRoutes = new Map([
  ["lax-stats", cache_30m],
  ["player", cache_30m],
  ["player-bio", cache_30m],
  ["stats", cache_30m],
  ["rankings", cache_30m],
  ["standings", cache_30m],
  ["official-standings", cache_30m],
  ["history", cache_30m],
  ["schedule", cache_30m],
  ["schools-index", cache_30m],
  ["game", cache_45s],
  ["scoreboard", cache_45s],
  ["schedule-alt", cache_30m],
  ["news", cache_30m],
  ["brackets", cache_45s]
]);

/**
 * Default lacrosse season for lax.com-backed routes: seasons are named for the
 * calendar year they are played in (spring), so the current year is correct
 * from January through the fall, when the completed season is still the
 * latest with data.
 */
function defaultSeason() {
  return String(new Date().getFullYear());
}

function cacheKeyFor(path: string, query: Record<string, string | undefined>) {
  const normalized = path.endsWith("/all-conf") ? path.replace("/all-conf", "") : path;
  return `${normalized}?page=${query.page || ""}&season=${query.season || ""}`;
}

/** last-known-good copy of a route's response, for failover when upstream is down */
function staleFor(path: string, query: Record<string, string | undefined>) {
  const cache = validRoutes.get(path.split("/")[1]);
  return cache ? cache.getStale(cacheKeyFor(path, query)) : Promise.resolve(null);
}

/**
 * Browser origins allowed to call the API. Comma-separated CORS_ORIGINS env
 * (e.g. production + staging sites); native apps are unaffected by CORS.
 */
const allowedOrigins = (process.env.CORS_ORIGINS ?? "https://collegelacrossenews.com")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

/** log message to console with timestamp */
function log(str: string) {
  console.log(`[${new Date().toISOString().substring(0, 19).replace("T", " ")}] ${str}`);
}

//////////////////////////////////////////////////////////////////////////////
//////////////////////////////// ELYSIA //////////////////////////////////////
//////////////////////////////////////////////////////////////////////////////

export const app = new Elysia()
  .use(cors({ origin: allowedOrigins }))
  .onError(async ({ code, error, path, query, set }) => {
    if (code === "NOT_FOUND" || code === "VALIDATION") {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    log(JSON.stringify({ level: "error", code, path, message }));
    if (error instanceof UpstreamError) {
      const stale = await staleFor(path, query);
      if (stale) {
        cacheStats.staleServed++;
        set.status = 200;
        set.headers["Content-Type"] = "application/json";
        set.headers["Cache-Control"] = "public, max-age=30";
        set.headers["X-CLN-Stale"] = "true";
        set.headers["X-CLN-Data-Age"] = String(stale.ageSeconds);
        set.headers.Warning = '110 - "Response is Stale"';
        return typeof stale.value === "string" ? stale.value : JSON.stringify(stale.value);
      }
      set.status = 502;
      return { message: "Upstream data source unavailable", upstreamStatus: error.status ?? null };
    }
  })
  .guard({
    detail: { hide: true },
    query: v.object({
  page: v.optional(v.pipe(v.string(), v.toNumber(), v.minValue(1), v.maxValue(20))),
  season: v.optional(v.string()),
}),
  })
  // redirect index to github page
  .get("/", ({ redirect }) => redirect("/openapi"))
  // self-hosted conference logos (public/conference-logos/<slug>.<svg|png|jpg>)
  .get("/conference-logos/:file", async ({ params: { file }, set, status }) => {
    if (!/^[a-z0-9-]+\.(svg|png|jpg)$/.test(file)) return status(404, "Logo not found");
    const f = Bun.file(`public/conference-logos/${file}`);
    if (!(await f.exists())) return status(404, "Logo not found");
    set.headers["Cache-Control"] = "public, max-age=604800";
    return f;
  })
  // fetch and return logo svg
  .get("/logo/:school", async ({ params: { school }, query: { dark }, set, status }) => {
    const bgParam = dark !== undefined && dark !== "false" ? "bgd" : "bgl";
    const url = `https://www.ncaa.com/sites/default/files/images/logos/schools/${bgParam}/${school.replace(".svg", "")}.svg`;
    const res = await upstreamFetch(url);

    if (!res.ok) {
      return status(404, "Logo not found");
    }

    try {
      const svgContent = await res.text();
      set.headers["Content-Type"] = "image/svg+xml";
      set.headers["Cache-Control"] = "public, max-age=604800";
      return svgContent;
    } catch (_) {
      return status(500, "Error fetching data");
    }
  },
    {
      query: v.object({
        dark: v.optional(v.picklist(["true", "false"])),
      }),
    }
  )
  .get("/legal/:doc", ({ params, set }) => {
    const html = legalHtml(params.doc);
    if (!html) {
      set.status = 404;
      return "Not found";
    }
    set.headers["content-type"] = "text/html; charset=utf-8";
    set.headers["cache-control"] = "public, max-age=3600";
    return html;
  })
  // liveness / readiness for Railway health checks and monitoring
  .get("/health", async ({ set }) => {
    set.headers["Cache-Control"] = "no-store";
    const [redisReachable, storeReachable] = await Promise.all([pingRedis(), pingStore()]);
    // Only fail the container health check when our own Postgres store is unreachable;
    // third-party school-site timeouts must not trigger Railway restarts/alerts.
    const storeDown = storeStats.backend === "postgres" && storeStats.ready && !storeReachable;
    set.status = storeDown ? 503 : 200;
    return {
      status: storeDown ? "degraded" : "ok",
      uptimeSeconds: Math.round(process.uptime()),
      version: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
      upstream: { ...upstreamStats, inFlight: upstreamQueueSize(), openCircuits: openBreakers() },
      cache: { ...cacheStats, redisReachable },
      store: { ...storeStats, reachable: storeReachable },
      poller: pollerStats,
      odds: oddsStats,
    };
  })
  // normalized, versioned API for the website + mobile app
  .use(v1)
  // validate request / set cache key
  .resolve(({ request, path, query: { page, season }, status }) => {
    // validate custom header value
    if (
      process.env.NCAA_HEADER_KEY &&
      request.headers.get("x-ncaa-key") !== process.env.NCAA_HEADER_KEY
    ) {
      return status(401);
    }
    // check that resource is valid
    const basePath = path.split("/")[1];
    if (!validRoutes.has(basePath)) {
      return status(400, "Invalid resource");
    }
    return {
      cache: validRoutes.get(basePath) ?? cache_45s,
      cacheKey: cacheKeyFor(path, { page: page === undefined ? undefined : String(page), season }),
    };
  })
  .onBeforeHandle(async ({ set, cache, cacheKey }) => {
    set.headers["Content-Type"] = "application/json";
    set.headers["Cache-Control"] = `public, max-age=${cache === cache_45s ? 60 : 1800}`;
    if (cache.has(cacheKey)) {
      return cache.get(cacheKey);
    }
    const shared = await cache.getShared(cacheKey);
    if (shared !== undefined) {
      return shared;
    }
  })
  // schools-index route to return list of all schools
    .get("/lax-stats/:sport/:division", async ({ params, query, cache, cacheKey, status }) => {
  try {
    const season =
      typeof query.season === "string" ? query.season : defaultSeason();

    const data = await getLaxStats(
      params.sport,
      params.division,
      season
    );

    cache.set(cacheKey, data);
    return data;
  } catch (e) {
    return status(502, String(e));
  }
})
.get("/player/:id", async ({ params, query, cache, cacheKey, status }) => {
  try {
    const season =
      typeof query.season === "string" ? query.season : defaultSeason();

    const data = await getLaxPlayer(
      params.id,
      season
    );

    cache.set(cacheKey, data);
    return data;
  } catch (e) {
    return status(502, String(e));
  }
})
  .get("/player/:id/history", async ({ params, cache, cacheKey, status }) => {
  try {

    const res = await upstreamFetch(
  `https://stats.ncaa.org/players/${params.id}`,
  {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Referer": "https://stats.ncaa.org/",
      "Accept": "text/html,application/xhtml+xml",
    }
  }
);

const html = await res.text();

    const seasons = [];

    const regex = /<a href="\/players\/(\d+)">(\d{4}-\d{2})<\/a>/g;

    let match;

    while ((match = regex.exec(html)) !== null) {
      seasons.push({
        season: match[2],
        playerId: match[1]
      });
    }

    const data = {
      currentPlayerId: params.id,
      seasons
    };

    cache.set(cacheKey, data);

    return data;

  } catch (e) {
    return status(502, String(e));
  }
})
  .get("/player-bio/:id", async ({ params, cache, cacheKey, status }) => {
  try {
    const data = await getNcaaPlayerBio(params.id);

    cache.set(cacheKey, data);
    return data;
  } catch (e) {
    return status(502, String(e));
  }
})
  .get("/official-standings", async ({ query, status, cache, cacheKey, set }) => {
    const season = typeof query.season === "string" ? query.season : defaultSeason();
    // Scraping every conference site takes ~10s cold: serve the last good copy
    // right away and refresh it in the background.
    const stale = await cache.getStale(cacheKey);
    if (stale) {
      set.headers["X-CLN-Data-Age"] = String(stale.ageSeconds);
      void refreshOfficialStandings(season, cache, cacheKey);
      return stale.value;
    }
    try {
      return await refreshOfficialStandings(season, cache, cacheKey);
    } catch (e) {
      return status(502, String(e));
    }
  })
  .get("/official-standings/:conference", async ({ params, query, status }) => {
      const season =
    typeof query.season === "string" ? query.season : defaultSeason();

  const conference = conferenceSources.find(
    (c: any) => c.conference === params.conference
  );

  if (!conference) {
    return status(404, {
      error: "Conference not found"
    });
  }

  const standingsUrl =
  conference.seasonUrls?.[season] || conference.standingsUrl;

  const res = await upstreamFetch(standingsUrl, { headers: { Accept: "text/html" } });

  if (!res.ok) {
    return status(502, {
      error: "Could not fetch standings page",
      url: conference.standingsUrl
    });
  }

  const html = await res.text();

  const standings = parseConferenceStandings(conference.platform, html);


return {
  conference: conference.conference,
  name: conference.name || conference.conference,
  logo: conference.logo || "",
  platform: conference.platform,
  standingsUrl,
  season,
  count: standings.length,
  standings
};

})
 
  .get("/schools-index", async ({ cache, cacheKey, status }) => {
    const req = await upstreamFetch("https://www.ncaa.com/json/schools");
    try {
      const json = (await req.json()).map((school: Record<string, string>) => ({
        slug: school.slug,
        name: school.name?.trim(),
        long: school.long_name?.trim(),
      }));
      const data = JSON.stringify(json);
      cache.set(cacheKey, data);
      return data;
    } catch (_) {
      return status(500, "Error fetching data");
    }
  })
  // news route to fetch and parse RSS feed
  .get("/news/:sport/:division", async ({ params, cache, cacheKey, status }) => {
    if (cache.has(cacheKey)) {
      return cache.get(cacheKey);
    }

    const url = `https://www.ncaa.com/news/${params.sport}/${params.division}/rss.xml`;
    const res = await upstreamFetch(url);

    if (!res.ok) {
      return status(404, "RSS feed not found");
    }

    try {
      const xmlContent = await res.text();
      const { document } = parseHTML(xmlContent);

      // Get text content, handling CDATA (raw or converted to HTML comments)
      const getText = (el: Element | null) => {
        const text = el?.textContent?.trim();
        if (text) {
          // Strip raw CDATA wrapper if present
          const cdataMatch = text.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
          return cdataMatch ? cdataMatch[1].trim() : text;
        }
        // linkedom converts CDATA to comments when it contains HTML, extract from innerHTML
        const html = el?.innerHTML ?? "";
        const match = html.match(/^<!--\[CDATA\[([\s\S]*)\]\]-->$/);
        return match ? match[1].trim() : "";
      };

      // linkedom treats <link> as void element, URL becomes next sibling text node
      const getLink = (parent: Element | null) => {
        const link = parent?.querySelector("link");
        return link?.nextSibling?.textContent?.trim() ?? "";
      };

      const channel = document.querySelector("channel");

      const result = {
        title: getText(channel?.querySelector("title") ?? null),
        link: getLink(channel),
        description: getText(channel?.querySelector("description") ?? null),
        language: getText(channel?.querySelector("language") ?? null),
        items: [...document.querySelectorAll("item")].map((item) => {
          let description = getText(item.querySelector("description"));
          let image = "";

          // Extract image URL from description HTML if present
          const imgMatch = description.match(/<img[^>]+src=["']([^"']+)["']/i);
          if (imgMatch) {
            image = imgMatch[1];
            description = description.replace(/<img[^>]*>\s*/i, "").trim();
          }

          return {
            title: getText(item.querySelector("title")),
            link: getLink(item),
            description,
            image,
            pubDate: getText(item.querySelector("pubDate")),
            creator: getText(item.querySelector("dc\\:creator")),
            category: getText(item.querySelector("category")),
            enclosure: getText(item.querySelector("enclosure")),
          };
        }),
      };

      const data = JSON.stringify(result);
      cache.set(cacheKey, data);
      return data;
    } catch (_) {
      return status(500, "Error parsing RSS feed");
    }
  })
  .group("/game", (app) =>
    app
      .guard({
        params: v.object({
          id: validGameIds
        })
      })
      // game route to retrieve game details
      .get("/:id", async ({ cache, cacheKey, status, params: { id } }) => {
        const gamecenter = await fetchGamecenter(String(id));
        if (!gamecenter) {
          return status(404, "Resource not found");
        }
        const data = JSON.stringify(gamecenter);
        cache.set(cacheKey, data);
        return data;
      })
      .get("/:id/boxscore", async ({ cache, cacheKey, status, params: { id } }) => {
        const hashes = [boxscoreHashes.TeamStatsBasketball];
        for (const hash of hashes) {
          if (!hash || hashes.length > 2) {
            continue;
          }
          const req = await upstreamFetch(
            `https://sdataprod.ncaa.com/?extensions={"persistedQuery":{"version":1,"sha256Hash":"${hash}"}}&variables={"contestId":"${id}","staticTestEnv":null}`
          );
          if (!req.ok) {
            continue;
          }
          const json = await req.json();

          // check if team stats data is empty (only has type name property)
          // if so, use type name as identifier to find correct hash from allHashes
          const teamStats: undefined | Record<string, unknown> =
            json?.data?.boxscore?.teamBoxscore?.at(0)?.teamStats;
          if (Object.keys(teamStats ?? {}).length < 2) {
            const typeName = teamStats?.__typename as string | undefined;
            if (typeName && typeName in boxscoreHashes) {
              hashes.push(boxscoreHashes[typeName as keyof typeof boxscoreHashes]);
            }
            continue;
          }
          const data = JSON.stringify(json.data.boxscore);
          cache.set(cacheKey, data);
          return json.data.boxscore;
        }
        return status(502, "Error fetching data");
      })
      .get("/:id/play-by-play", async ({ cache, cacheKey, status, params: { id } }) => {
        const hashes = [playByPlayHashes.PlayByPlayGenericSport];
        for (const hash of hashes) {
          if (!hash || hashes.length > 2) {
            continue;
          }
          const req = await upstreamFetch(
            `https://sdataprod.ncaa.com/?extensions={"persistedQuery":{"version":1,"sha256Hash":"${hash}"}}&variables={"contestId":"${id}","staticTestEnv":null}`
          );
          if (!req.ok) {
            continue;
          }
          const json = await req.json();

          // check if pbp data is empty (only has type name property)
          // if so, use type name as identifier to find correct hash from allHashes
          const pbpStat: undefined | Record<string, unknown> = json?.data?.playbyplay?.periods
            ?.at(0)
            ?.playbyplayStats?.at(0);
          if (Object.keys(pbpStat ?? {}).length < 2) {
            const typeName = pbpStat?.__typename as string | undefined;
            if (typeName && typeName in playByPlayHashes) {
              hashes.push(playByPlayHashes[typeName as keyof typeof playByPlayHashes]);
            }
            continue;
          }
          const data = JSON.stringify(json.data.playbyplay);
          cache.set(cacheKey, data);
          return data;
        }
        return status(502, "Error fetching data");
      })
      .get("/:id/scoring-summary", async ({ cache, cacheKey, status, params: { id } }) => {
        const hash = "7f86673d4875cd18102b7fa598e2bc5da3f49d05a1c15b1add0e2367ee890198";
        const req = await upstreamFetch(
          `https://sdataprod.ncaa.com/?extensions={"persistedQuery":{"version":1,"sha256Hash":"${hash}"}}&variables={"contestId":"${id}","staticTestEnv":null}`
        );
        if (req.ok) {
          const json = await req.json();
          if (json?.data?.scoringSummary) {
            const data = JSON.stringify(json.data.scoringSummary);
            cache.set(cacheKey, data);
            return data;
          }
        }
        return status(502, "Error fetching data");
      })
      .get("/:id/team-stats", async ({ cache, cacheKey, status, params: { id } }) => {
        const hashes = [teamStatsHashes.TeamStatsBasketball];
        for (const hash of hashes) {
          if (!hash || hashes.length > 2) {
            continue;
          }
          const req = await upstreamFetch(
            `https://sdataprod.ncaa.com/?extensions={"persistedQuery":{"version":1,"sha256Hash":"${hash}"}}&variables={"contestId":"${id}","staticTestEnv":null}`
          );
          if (!req.ok) {
            continue;
          }
          const json = await req.json();

          // check if team stats data is empty (only has type name property)
          // if so, use type name as identifier to find correct hash from allHashes
          const teamStats: undefined | Record<string, unknown> =
            json?.data?.boxscore?.teamBoxscore?.at(0)?.teamStats;
          if (Object.keys(teamStats ?? {}).length < 2) {
            const typeName = teamStats?.__typename as string | undefined;
            if (typeName && typeName in teamStatsHashes) {
              hashes.push(teamStatsHashes[typeName as keyof typeof teamStatsHashes]);
            }
            continue;
          }
          const data = JSON.stringify(json.data.boxscore);
          cache.set(cacheKey, data);
          return data;
        }
        return status(502, "Error fetching data");
      })
  )
  // brackets route to retrieve tournament brackets
  .get("/brackets/:sport/:division/:year", async ({ cache, cacheKey, params, status }) => {
    let divisionCode: string | number;
    try {
      divisionCode = getDivisionCode(params.sport, params.division);
    } catch (_) {
      return status(400, "Invalid sport or division");
    }

    const variables = {
      sportUrl: params.sport,
      division: Number(divisionCode),
      year: params.year,
      // showUnstaged: false,
      // staticTestEnv: null,
    };
    const extensions = {
      persistedQuery: {
        version: 1,
        sha256Hash: "e651c2602fb9e82cdad6e947389600c6b69e0e463e437b78bf7ec614d6d15f80",
      },
    };
    const url = `https://sdataprod.ncaa.com/?operationName=get_championship_ncaa&variables=${encodeURIComponent(
      JSON.stringify(variables)
    )}&extensions=${encodeURIComponent(JSON.stringify(extensions))}`;

    const req = await upstreamFetch(url);

    if (!req.ok) {
      return status(404, "Resource not found");
    }

    try {
      const json = await req.json();
      if (!json?.data?.championships || json.data.championships.length === 0) {
        return status(404, "Resource not found");
      }
      const data = JSON.stringify(json.data);
      cache.set(cacheKey, data);
      return data;
    } catch (_) {
      return status(502, "Error parsing upstream response");
    }
  },
    {
      params: v.object({
        sport: validSports,
        division: validDivisions,
        year: validYears,
      }),
    }
  )
  // schedule route to retrieve game dates
  .get("/schedule/:sport/:division/:year/:month?", async ({ cache, cacheKey, params, status }) => {
    const urlPathSegments = [params.sport, params.division, params.year, params.month]
    const urlPath = urlPathSegments.filter(Boolean).join("/");
    const req = await upstreamFetch(
      `https://data.ncaa.com/casablanca/schedule/${urlPath}/schedule-all-conf.json`
    );

    if (!req.ok) {
      return status(404, "Resource not found");
    }

    const data = JSON.stringify(await req.json());
    cache.set(cacheKey, data);
    return data;
  }, {
    params: v.object({
      sport: validSports,
      division: validDivisions,
      year: validYears,
      month: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(12))),
    })
  })
  .get("/schedule-alt/:sport/:division/:year", async ({ cache, cacheKey, params, status }) => {
    const sportCode = newCodesBySport[params.sport as keyof typeof newCodesBySport].code;
    if (!sportCode) {
      return status(400, "Invalid sport");
    }
    const divisionCode = getDivisionCode(params.sport, params.division);
    if (!divisionCode) {
      return status(400, "Invalid division");
    }
    const url = `https://sdataprod.ncaa.com/?extensions={"persistedQuery":{"version":1,"sha256Hash":"a25ad021179ce1d97fb951a49954dc98da150089f9766e7e85890e439516ffbf"}}&queryName=NCAA_schedules_today_web&variables={"sportCode":"${sportCode}","division":${divisionCode},"seasonYear":${params.year}}`;
    const req = await upstreamFetch(url);

    if (!req.ok) {
      return status(404, "Resource not found");
    }

    const payload = (await req.json()) as {
      data?: { schedules?: { games?: { count: number; contestDate: string }[] } | null };
    };
    const isLacrosse =
      params.sport === "lacrosse-men" || params.sport === "lacrosse-women";
    const isDiv =
      params.division === "d1" ||
      params.division === "d2" ||
      params.division === "d3";
    const hasGames = Boolean(payload?.data?.schedules?.games?.length);
    const today = todayEt();
    if (
      !hasGames &&
      isLacrosse &&
      isDiv &&
      Number(params.year) >= Number(today.slice(0, 4))
    ) {
      const days = await getPreseasonDays(
        params.sport as Sport,
        params.division as Division,
        String(params.year),
      ).catch(() => ({} as Record<string, number>));
      const games = Object.entries(days)
        .filter(([iso]) => iso >= today)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([iso, count]) => {
          const [yyyy, mm, dd] = iso.split("-");
          return { contestDate: `${mm}/${dd}/${yyyy}`, count };
        });
      if (games.length) {
        const synthesized = JSON.stringify({ data: { schedules: { games } } });
        cache.set(cacheKey, synthesized);
        return synthesized;
      }
    }

    const data = JSON.stringify(payload);
    cache.set(cacheKey, data);
    return data;
  }, {
    params: v.object({
      sport: validSports,
      division: validDivisions,
      year: validYears,
    })
  })
  // scoreboard route to fetch data from data.ncaa.com json endpoint
  .get("/scoreboard/:sport/*", async ({ cache, cacheKey, params, set, status }) => {
    const sportCodes = newCodesBySport[params.sport];
    if (!sportCodes) {
      return status(400, { "message": "Invalid sport" });
    }
    const semCacheKey = getSemaphore(cacheKey);
    await semCacheKey.acquire();
    try {
      if (cache.has(cacheKey)) {
        set.headers["x-score-cache"] = "hit";
        return cache.get(cacheKey);
      }

      // Parse URL path to extract year and week parameters
      const rest = decodeURIComponent(params["*"] ?? "");
      const parts = rest.split("/");

const division = parts[0];
const year = parts[1];
const month = parts[2];
const day = parts[3];

      if (sportCodes.divisions?.[division] === undefined) {
        return status(400, { "message": "Invalid division" });
      }

      // find date in url
      const urlDateMatcher = /(\d{4}\/\d{2}\/\d{2})|(\d{4}\/(\d{2}|P))/;
      let urlDate = rest.match(urlDateMatcher)?.[0];

      if (urlDate) {
        // reject if date is unrealistic (runaway bots requesting every year until infinity)
        const currentYear = new Date().getFullYear();
        const urlYear = parseInt(urlDate.split("/")[0], 10);
        if (urlYear < 2010 || urlYear > currentYear + 1) {
          return status(400, "Invalid date");
        }
      } else {
        // if date not in passed in url, fetch date from today.json
        urlDate = await getTodayUrl(params.sport, division);
      }

      const scoreboardDate = new Date(urlDate);

      // Use the year from URL (prefer the one in the date)
      const yearFromUrlDate = urlDate ? parseInt(urlDate.split("/")[0], 10) : null;
      const effectiveYear = yearFromUrlDate || parseInt(year, 10) || new Date().getFullYear();


      const sportCode = sportCodes.code;
      if (sportCode) {
        try {
          // Check week-based cache first for shared caching
          const weekCacheKey = `${sportCode}_${division}_${urlDate}`;
          if (cache.has(weekCacheKey)) {
            set.headers["x-score-cache"] = "hit";
            return cache.get(weekCacheKey);
          }

          const divisionCode = getDivisionCode(params.sport, division);

          const isFootball = sportCode === "MFB";
          const seasonYear =
            isFootball || Number.isNaN(scoreboardDate.getTime())
              ? effectiveYear
              : getSeasonYear(scoreboardDate);

          const newParams: NewScoreboardParams = {
            sportCode,
            division: divisionCode,
            seasonYear,
          };

          const weekCode = urlDate.split("/")[1] ?? "1";
          const isPlayoff = isFootball && weekCode === "P";

          if (isFootball && !isPlayoff) {
            newParams.week = parseInt(weekCode, 10);
          } else if (!isPlayoff) {

    if (month && day) {
        newParams.contestDate = `${year}/${month.padStart(2, "0")}/${day.padStart(2, "0")}`;
    } else {
        newParams.contestDate = urlDate;
    }

}

          // Fetch playoff weeks combined or single week/date
          const newData = isPlayoff
            ? await fetchPlayoffScoreboard(newParams)
            : await fetchGqlScoreboard(newParams);
          const convertedData = await convertToOldFormat(
            newData,
            params.sport,
            division,
            urlDate,
            effectiveYear
          );
          const data = convertedData;

// Use week-based cache key for shared caching across different URL formats
cache.set(weekCacheKey, data);

// Also cache under the original cache key for consistency
cache.set(cacheKey, data);
return data;
        } catch (err) {
          log(`Failed to fetch from new endpoint, falling back to old endpoint: ${err}`);
          // Fall through to old endpoint logic
        }
      }

      // Use old endpoint logic - only supports 2025 and earlier
      if (effectiveYear > 2025) {
        return status(404, { "message": "Resource not found" });
      }
      const url = `https://data.ncaa.com/casablanca/scoreboard/${params.sport}/${division}/${urlDate}/scoreboard.json`;

      const semUrl = getSemaphore(url);
      await semUrl.acquire();
      try {
        // check cache
        if (cache.has(url)) {
          set.headers["x-score-cache"] = "hit";
          return cache.get(url);
        }
        // fetch data
        const res = await upstreamFetch(url);
        if (!res.ok) {
          return status(404, { "message": "Resource not found" });
        }
        const data = JSON.stringify(await res.json());
        cache.set(cacheKey, data);
        cache.set(url, data);
        return data;
      } finally {
        semUrl.release();
      }
    } finally {
      semCacheKey.release();
    }
  }, {
    params: v.object({
      sport: validScoreboardSports,
      "*": v.optional(v.string()),
    })
  })
  // stats route to return available stat categories for a sport/division
  .get("/stats/:sport/:division", async ({ params, cacheKey, status, set }) => {
    const cache = cache_24h;
    set.headers["Cache-Control"] = `public, max-age=86400`;
    if (cache.has(cacheKey)) {
      return cache.get(cacheKey);
    }
    const url = `https://www.ncaa.com/stats/${params.sport}/${params.division}`;
    const res = await upstreamFetch(url);
    if (!res.ok) {
      return status(404, "Stats not found for this sport/division");
    }
    const { document } = parseHTML(await res.text());
    const individual = parseStatSelect(document, "select-container-individual", "individual");
    const team = parseStatSelect(document, "select-container-team", "team");
    if (individual.length === 0 && team.length === 0) {
      return status(404, "No stat categories found for this sport/division");
    }
    const sport = document.querySelector("h2.page-title")?.textContent?.trim() ?? params.sport;
    const data = JSON.stringify({ sport, individual, team });
    cache.set(cacheKey, data);
    return data;
  }, {
    params: v.object({
      sport: validScoreboardSports,
      division: validDivisions,
    }),
  })
  // all other routes fetch data by scraping ncaa.com
  .group("/:base/:sport/:division", (app) =>
    app
      .guard({
        params: v.object({
          base: v.picklist(["standings", "rankings", "history", "stats"]),
          sport: validSports,
          division: validDivisions,
        }),
      })
      .get("/", async ({ query, path, cache, cacheKey }) => {
        const page = query.page;
        const season = typeof query.season === "string" ? query.season : undefined;
        const fixedCacheKey = season ? `${cacheKey}?season=${season}` : cacheKey;

        if (cache.has(fixedCacheKey)) {
          return cache.get(fixedCacheKey);
        }

        const data = JSON.stringify(await getData({ path, page, season }));
        cache.set(fixedCacheKey, data);
        return data;
      })
      .get("/*", async ({ query, path, cache, cacheKey }) => {
        const page = query.page;
        const season = typeof query.season === "string" ? query.season : undefined;
        const fixedCacheKey = season ? `${cacheKey}?season=${season}` : cacheKey;

        if (cache.has(fixedCacheKey)) {
          return cache.get(fixedCacheKey);
        }

        const data = JSON.stringify(await getData({ path, page, season }));
        cache.set(fixedCacheKey, data);
        return data;
      },
        {
          params: v.object({
            "*": v.optional(v.string()),
          }),
        }
      ))
  .listen(Number(process.env.PORT) || 3000);

log(`Server is running at ${app.server?.url}`);

void initStore().then(() => {
  log(`store backend: ${storeStats.backend}`);
  if (process.env.POLLER_ENABLED !== "false" && Bun.env.NODE_ENV !== "test") {
    startPoller();
    log("poller started");
  }
  if (process.env.ROSTER_BIO_WALK !== "false" && Bun.env.NODE_ENV !== "test") {
    startRosterBioWalk();
  }
  if (process.env.VERIFY_ENABLED !== "false" && Bun.env.NODE_ENV !== "test") {
    startVerifySchedule();
  }
  if (Bun.env.NODE_ENV !== "test") {
    startOfficialStandingsWarm();
    startOddsRefresh().catch((err) => log(`odds refresh failed to start: ${err}`));
  }
});

//////////////////////////////////////////////////////////////////////////////
/////////////////////////////// FUNCTIONS ////////////////////////////////////
//////////////////////////////////////////////////////////////////////////////

async function loadOfficialStandings(season: string) {
  const results = await Promise.all(
    conferenceSources.map(async (conference) => {
      const standingsUrl = conference.seasonUrls?.[season] || conference.standingsUrl;
      let standings: unknown[];
      try {
        const res = await upstreamFetch(standingsUrl, { headers: { Accept: "text/html" } });
        if (!res.ok) {
          return null;
        }
        standings = parseConferenceStandings(conference.platform, await res.text());
      } catch (err) {
        log(`official-standings: ${conference.conference} failed: ${err}`);
        return null;
      }
      return {
        conference: conference.name || conference.conference,
        slug: conference.conference,
        logo: conference.logo || "",
        platform: conference.platform,
        standingsUrl,
        season,
        count: standings.length,
        standings,
      };
    })
  );
  return results.filter((r) => r !== null);
}

const officialStandingsInFlight = new Map<string, Promise<unknown>>();

/** Rebuild one season's official standings, de-duplicating concurrent callers. */
function refreshOfficialStandings(season: string, cache: TieredCache, cacheKey: string) {
  const running = officialStandingsInFlight.get(cacheKey);
  if (running) return running;
  const p = loadOfficialStandings(season)
    .then((available) => {
      cache.set(cacheKey, available);
      return available;
    })
    .finally(() => officialStandingsInFlight.delete(cacheKey));
  officialStandingsInFlight.set(cacheKey, p);
  return p;
}

const OFFICIAL_STANDINGS_WARM_MS = 20 * 60 * 1000;

/** Keep the current season's official standings warm so no visitor waits on the scrape. */
function startOfficialStandingsWarm() {
  const warm = () => {
    const season = defaultSeason();
    refreshOfficialStandings(season, cache_30m, cacheKeyFor("/official-standings", { season })).catch((err) =>
      log(`official-standings warm failed: ${err}`),
    );
  };
  warm();
  setInterval(warm, OFFICIAL_STANDINGS_WARM_MS);
}

/**
 * Check if this is a D1 football request that should use new endpoint
 * @param sport - sport parameter
 * @param division - division parameter
 * @param year - year from URL (optional)
 * @returns boolean indicating if new endpoint should be used
 */
// function shouldUseNewEndpoint(sport: string, division: string, year?: string) {
//   return sport === "football" && division === "fbs" && year === "2025";
// }

/**
 * Fetch proper url date for today from ncaa.com
 * @param sport - sport to fetch
 * @param division - division to fetch
 */
async function getTodayUrl(sport: string, division: string): Promise<string> {
  // check cache
  const cacheKey = `today-${sport}-${division}`;
  const cachedUrl = cache_30m.get(cacheKey);
  if (typeof cachedUrl === "string") {
    return cachedUrl;
  }

  log(`Fetching today.json for ${sport} ${division}`);
  try {
    const today = await getScheduleBySportAndDivision(sport, division as DivisionKey);
    cache_30m.set(cacheKey, today);
    return today;
  } catch (err) {
    log(`Failed to fetch schedule from new endpoint, falling back to old endpoint: ${err}`);
    // Fall through to old endpoint logic
  }
  const req = await upstreamFetch(
    `https://data.ncaa.com/casablanca/schedule/${sport}/${division}/today.json`
  );
  if (!req.ok) {
    throw new NotFoundError(JSON.stringify({ message: "Resource not found" }));
  }
  const data = await req.json();
  cache_30m.set(cacheKey, data.today);
  return data.today as string;
}

/**
 * Fetch data from ncaa.com
 * @param opts.path - path to fetch from ncaa.com
 * @param opts.page - page number to fetch
 */
async function getData(opts: { path: string; page?: string; season?: string }) {
  // fetch html
  const url = `https://www.ncaa.com${opts.path}${opts.page && Number(opts.page) > 1 ? `/p${opts.page}` : ""                                              
    }`;
  if (
  opts.path.includes("/standings/lacrosse-men/") ||
  opts.path.includes("/standings/lacrosse-women/")
) {
  return await getLacrosseStandings(opts.path, opts.season);
}
  log(`Fetching ${url}`);
  const res = await upstreamFetch(url);

  if (!res.ok) {
    throw new NotFoundError(JSON.stringify({ message: "Resource not found" }));
  }

  // parse with linkedom
  const { document } = parseHTML(await res.text());

  const table = document.querySelector("main table") as HTMLTableElement;

  if (!table) {
    throw new Error("Could not parse data");
  }

   const route = opts.path.split("/")[1];

  
  
  // find general info
  const sport = document.querySelector("h2.page-title")?.textContent?.trim() ?? "";

  let title = "";
  const titleEl = document.querySelectorAll(
    ".stats-header__lower__title, main option[selected], main h1.node__title"
  )?.[0];

  if (titleEl) {
    titleEl.querySelector(".hidden")?.remove();
    title = titleEl.textContent?.trim() ?? "";
  } else {
    title = route === "standings" ? "ALL CONFERENCES" : document.title.split(" |")[0];
  }

  const updated =
    document
      .querySelectorAll(
        ".stats-header__lower__desc, .rankings-last-updated, .standings-last-updated"
      )?.[0]
      ?.textContent?.replace(/Last updated /i, "")
      .trim() ?? "";

  // figure out pages
  let page = 1;
  let pages = 1;
  const tablePageLinks = document.querySelectorAll(
    "ul.stats-pager li:not(.stats-pager__li--prev):not(.stats-pager__li--next)"
  );
  if (tablePageLinks.length > 0) {
    page = [...tablePageLinks].findIndex((li) => li.classList.contains("active")) + 1;
    pages = tablePageLinks.length;
  }

  const data = route === "standings" ? parseStandings(document) : parseTable(table);

  return { sport, title, updated, page, pages, data };
}

/**
 * Parse standings pages (multiple tables)
 * @param document - document to parse
 */
function parseStandings(document: Document) {
  const data = [];

  const conferenceTitles = document.querySelectorAll(".standings-conference");

  for (const conf of conferenceTitles) {
    const confTable = conf.nextElementSibling as HTMLTableElement;
    if (!confTable) {
      throw new Error("Could not parse data");
    }
    data.push({
      conference: conf.textContent?.trim() ?? "",
      standings: parseTable(confTable),
    });
  }

  return data;
}

/**
 * Parse table elements
 * @param table - table element to parse
 */
function parseTable(table: HTMLTableElement) {
  const data = [];

  let keys: (string | null)[] = [];

  // standings tables have subheaders :/
  const hasSubheader = table.querySelector(".standings-table-subheader");

  if (hasSubheader) {
    keys = getStandingsHeaders(table);
  } else {
    keys = [...table.querySelectorAll("thead th")].map((th) => th.textContent);
  }

  const rows = table.querySelectorAll("tbody tr:not(.subdiv-header)");
  for (const row of rows) {
    const rowData: Record<string, string> = {};
    const cells = row.querySelectorAll("td");
    for (let i = 0; i < cells.length; i++) {
      const key = keys[i];
      if (key) {
        rowData[key] = cells[i].textContent?.trim() ?? "";
      }
    }
    data.push(rowData);
  }
  return data;
}

/**
 * Merge table headers that span multiple columns.
 * Use the first row of headers as the base according to colspan and
 * concat the second row th textContent to the first row th textContent
 * @param table - table element to parse
 */
function getStandingsHeaders(table: HTMLTableElement) {
  const tableRowOne = table.querySelector(".standings-table-header");
  const tableRowTwo = table.querySelector(".standings-table-subheader");

  if (!tableRowOne || !tableRowTwo) {
    throw new Error("Could not parse data");
  }

  const headings: (string | null)[] = [];
  const rowOneHeadings: string[] = [];

  const rowOneThs = tableRowOne.querySelectorAll("th");
  for (const th of rowOneThs) {
    const colspan = Number(th.getAttribute("colspan")) || 1;
    const heading = th.textContent?.trim() ?? "";
    for (let i = 0; i < colspan; i++) {
      rowOneHeadings.push(heading);
    }
  }

  const rowTwoThs = tableRowTwo.querySelectorAll("th");
  for (let i = 0; i < rowTwoThs.length; i++) {
    const th = rowTwoThs[i];
    const heading = th.textContent?.trim() ?? "";
    headings.push(rowOneHeadings[i] + (heading ? ` ${heading}` : ""));
  }

  return headings;
}
async function getLacrosseStandings(path: string, season?: string) {

  const parts = path.split("/").filter(Boolean);

  const divisionSlug = parts[2] || "d1";
const sportSlug = parts[1] || "lacrosse-men";

  const divisionMap: Record<string, string> =
  sportSlug === "lacrosse-women"
    ? {
        d1: "4",
        d2: "5",
        d3: "6",
      }
    : {
        d1: "1",
        d2: "2",
        d3: "3",
      };

  const division = divisionMap[divisionSlug] || "1";
  const year = season || defaultSeason();

  const url =
    `https://www.laxshop.com/shopify_stats.php?division=${division}&year=${year}&action=getConferencesTeams`;

  const res = await upstreamFetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Referer": `https://www.lax.com/pages/conferences?year=${year}&division=${division}&conference=all`,
      "Accept": "application/json"
    }
  });

  if (!res.ok) {
    throw new Error(
      `Could not fetch Lax.com standings: ${res.status} URL=${url}`
    );
  }

  const text = await res.text();
  try {
    const blocks = JSON.parse(text) as LaxStandingBlock[];
    if (!Array.isArray(blocks)) return text;
    return JSON.stringify(applyStandingsFixes(sportSlug, divisionSlug, Number(year), blocks));
  } catch {
    return text;
  }
}

async function getLaxPlayer(
  playerId: string,
  season?: string
) {
  const year = season || defaultSeason();

  const divisions = [
    { sport: "lacrosse-men", division: "d1" },
    { sport: "lacrosse-men", division: "d2" },
    { sport: "lacrosse-men", division: "d3" },
    { sport: "lacrosse-women", division: "d1" },
    { sport: "lacrosse-women", division: "d2" },
    { sport: "lacrosse-women", division: "d3" },
  ];

  for (const item of divisions) {
    const raw = await getLaxStats(item.sport, item.division, year);
    const json = JSON.parse(raw);

    for (const category of Object.keys(json)) {
      const players = json[category];

      if (!Array.isArray(players)) continue;

const player = players.find(
  (p) => String(p.player_id) === String(playerId)
);

     if (player) {

  const stats = {};

  for (const statCategory of Object.keys(json)) {
    const statPlayers = json[statCategory];

    if (!Array.isArray(statPlayers)) continue;

    const statPlayer = statPlayers.find(
      (p) => String(p.player_id) === String(playerId)
    );

    if (statPlayer) {
      stats[statCategory] = statPlayer;
    }
  }

  let gameData = [];
let masterData = {};

try {
  const playerRes = await upstreamFetch(
    `https://www.lax.com/php/shopify_stats.php?player_id=${playerId}&year=${year}&action=getPlayer`
  );

  const playerJson = await playerRes.json();

  gameData = playerJson.game_data || [];
  masterData = playerJson.master_data || {};
} catch (e) {
  gameData = [];
  masterData = {};
}

return JSON.stringify({
  player,
  stats,
  masterData,
  gameData,
  sport: item.sport,
  division: item.division,
  season: year
});
}
    }
  }
  return JSON.stringify({
    error: "Player not found",
    playerId,
    season: year
  });
}
async function getNcaaPlayerBio(ncaaId: string) {
  const url = `https://www.ncaa.com/player/${ncaaId}`;

  const res = await upstreamFetch(url, {
  headers: {
    "User-Agent": "Mozilla/5.0",
    "Referer": "https://stats.ncaa.org/",
    "Accept": "text/html,application/xhtml+xml",
  }
});

  if (!res.ok) {
    throw new Error(`NCAA player fetch failed: ${res.status}`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);

  const bio = {
    class: "",
    number: "",
    position: "",
    hometown: "",
    highSchool: ""
  };

  $("dt").each((_, el) => {
    const label = $(el).text().trim();
    const value = $(el).next("dd").text().trim();

    if (label.includes("Class")) bio.class = value;
    if (label.includes("Jersey")) bio.number = value;
    if (label.includes("Position")) bio.position = value;
    if (label.includes("Hometown")) bio.hometown = value;
    if (label.includes("High School")) bio.highSchool = value;
  });

  return JSON.stringify(bio);
}

/** Dispatch a conference standings page to the parser for its site platform. */
function parseConferenceStandings(platform: string, html: string): unknown[] {
  switch (platform) {
    case "boost":
      return parseBoostStandings(html);
    case "prestosports":
      return parsePrestoStandings(html);
    case "prestosports_asun":
      return parsePrestoStandingsAsun(html);
    case "sidearm_acc":
      return parseSidearmStandingsACC(html);
    case "sidearm_caa":
      return parseSidearmStandingsCAA(html);
    case "sidearm_ivy":
      return parseSidearmStandingsIvy(html);
    case "sidearm_maac":
      return parseSidearmStandingsMAAC(html);
    case "sidearm_nec":
      return parseSidearmStandingsNEC(html);
    case "sidearm_a10":
      return parseSidearmStandingsA10(html);
    case "sidearm_patriot":
      return parseSidearmStandingsPatriot(html);
    case "sidearm":
      return parseSidearmStandings(html);
    default:
      return [];
  }
}

function parseSidearmStandingsOld(html: string) {
  const $ = cheerio.load(html);
  const rows: any[] = [];

  $("table.sidearm-standings-table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td.hide-on-medium-down")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 6) {
      rows.push({
        team: cells[0].replace(/\s*\^|\s*\*$/g, "").trim(),
        conferenceRecord: cells[1] || "",
        conferencePct: cells[2] || "",
        overallRecord: cells[3] || "",
        overallPct: cells[4] || "",
        home: "",
        away: "",
        neutral: "",
        goalsForAgainst: "",
        streak: cells[5] || ""
      });
    }
  });

  return rows;
}
function parsePrestoStandings(html: string) {
  const $ = cheerio.load(html);
  const rows: any[] = [];

  $("table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 9) {
      rows.push({
  team: cells[0].replace(/\s*\*$/g, "").trim(),
  conferenceRecord: cells[2] || "",
  conferencePct: cells[4] || "",
  overallRecord: cells[6] || "",
  overallPct: cells[8] || "",
  home: cells[10] || "",
  away: cells[11] || "",
  neutral: cells[12] || "",
  goalsForAgainst: "",
  streak: cells[13] || cells[9] || ""
});
    }
  });

  return rows;
}
function parsePrestoStandingsAsun(html: string) {
  const $ = cheerio.load(html);

  const rows: any[] = [];

 $("table tbody tr").each((_, row) => {
  const cells = $(row)
    .find("td")
    .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
    .get();


   if (cells.length >= 14) {
  rows.push({
    team: (cells[1] || cells[0]).replace(/\s*[*-]+/g, "").trim(),
    conferenceRecord: cells[3] || "",
    conferencePct: cells[6] || "",
    overallRecord: cells[9] || "",
    overallPct: cells[10] || "",
    home: "",
    away: "",
    neutral: "",
    goalsForAgainst: "",
    streak: cells[13] || ""
  });
}
  });

  return rows;
}
function parseSidearmStandings(html: string) {
  const $ = cheerio.load(html);
  
console.log("HTML LENGTH:", html.length);
console.log("HAS STANDINGS:", html.includes("sidearm-standings-table"));
console.log("HAS TBODY:", html.includes("<tbody"));
  
  const rows: any[] = [];

  $("tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

   if (cells.length >=14) {
  rows.push({
    team: (cells[0] || "")
  .replace(/\s*[-x\^*]+/g, "")
  .replace(/Bryanty$/, "Bryant")
.replace(/UMBCy$/, "UMBC")
  .trim(),
    conferenceRecord: cells[2] || "",
    conferencePct: cells[4] || "",
    overallRecord: cells[6] || "",
    overallPct: cells[8] || "",
    home: "",
    away: "",
    neutral: "",
    goalsForAgainst: "",
    streak: cells[13] || ""
  });
} else if (cells.length >= 9) {
  rows.push({
    team: (cells[0] || "")
  .replace(/\s*[-x\^*]+/g, "")
  .replace(/Bryanty$/, "Bryant")
.replace(/UMBCy$/, "UMBC")
  .trim(),
    conferenceRecord: cells[2] || "",
    conferencePct: cells[4] || "",
    overallRecord: cells[6] || "",
    overallPct: cells[7] || "",
    home: "",
    away: "",
    neutral: "",
    goalsForAgainst: "",
    streak: cells[8] || ""
  });
}
  });

  console.log("SIDEARM ROWS FOUND:", rows.length);
  return rows;
}

function parseBoostStandings(html: string) {
  const match = html.match(
    /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/
  );

  if (!match) return [];

  const json = JSON.parse(match[1]);
  const fallback = json?.props?.pageProps?.fallback || {};
  const firstKey = Object.keys(fallback)[0];
  const data = fallback[firstKey]?.data || [];

  return data.map((team: any) => {
    const stats: any = {};

    for (const item of team.data || []) {
      Object.assign(stats, item);
    }

    return {
      team: team.market,
      conferenceRecord: stats.conf_record || "",
      conferencePct: stats.conf_pct || "",
      overallRecord: stats.ovr_record || "",
      overallPct: stats.ovr_pct || "",
      home: stats.home_record || "",
      away: stats.away_record || "",
      neutral: stats.neutral_record || "",
      goalsForAgainst: "",
      streak: stats.streak || ""
    };
  });
}
function parseSidearmStandingsACC(html: string) {
  const $ = cheerio.load(html);
  const rows: any[] = [];
  console.log("ACC HTML LENGTH:", html.length);
console.log("ACC HAS TABLE:", html.includes("sidearm-standings-table"));

  $("table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 13) {
  rows.push({
    team: cells[0].replace(/\s*[-x\^*]+/g, "").trim(),
    conferenceRecord: cells[2] || "",
    conferencePct: cells[4] || "",
    overallRecord: cells[6] || "",
    overallPct: cells[7] || "",
    home: cells[8] || "",
    away: cells[9] || "",
    neutral: cells[10] || "",
    goalsForAgainst: cells[11] || "",
    streak: cells[12] || ""
  });
    } else if (cells.length >= 9) {
      rows.push({
        team: cells[0].replace(/\s*[-x\^*]+/g, "").trim(),
        conferenceRecord: cells[2] || "",
        conferencePct: cells[4] || "",
        overallRecord: cells[6] || "",
        overallPct: cells[7] || "",
        home: "",
        away: "",
        neutral: "",
        goalsForAgainst: "",
        streak: cells[8] || ""
      });
    }
  });
console.log("ACC ROWS:", rows.length);
  return rows;
}
function parseSidearmStandingsCAA(html: string) {
  const $ = cheerio.load(html);

  const rows: any[] = [];

  $("table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 9) {
      rows.push({
        team: cells[1],
        conferenceRecord: cells[3],
        conferencePct: cells[5],
        overallRecord: cells[6],
        overallPct: cells[7],
        home: "",
        away: "",
        neutral: "",
        goalsForAgainst: "",
        streak: cells[8]
      });
    }
  });

  return rows;
}

function parseSidearmStandingsIvy(html: string) {
  const $ = cheerio.load(html);

  const rows: any[] = [];

  $("table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 9) {
      rows.push({
        team: cells[0].replace("*", "").trim(),
        conferenceRecord: cells[2],
        conferencePct: cells[4],
        overallRecord: cells[6],
        overallPct: cells[7],
        home: "",
        away: "",
        neutral: "",
        goalsForAgainst: "",
        streak: cells[8]
      });
    }
  });

  return rows;
}

function parseSidearmStandingsMAAC(html: string) {
  const $ = cheerio.load(html);
  const rows: any[] = [];

  $("table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 13) {
      rows.push({
        team: cells[1].replace("*", "").replace("#", "").trim(),
        conferenceRecord: cells[3],
        conferencePct: cells[5],
        overallRecord: cells[7],
        overallPct: cells[8],
        home: cells[9],
        away: cells[10],
        neutral: cells[11],
        goalsForAgainst: "",
        streak: cells[12]
      });
    }
  });

  return rows;
}

function parseSidearmStandingsNEC(html: string) {
  const $ = cheerio.load(html);
  const rows: any[] = [];

  $("table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td.hide-on-medium-down")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 10) {
      rows.push({
        team: cells[1].replace("*", "").trim(),
        conferenceRecord: cells[2],
        conferencePct: cells[3],
        overallRecord: cells[4],
        overallPct: cells[5],
        home: cells[7],
        away: cells[8],
        neutral: cells[9],
        goalsForAgainst: "",
        streak: cells[6]
      });
    }
  });

  return rows;
}
function parseSidearmStandingsA10(html: string) {
  const $ = cheerio.load(html);
  console.log("A10 HTML LENGTH:", html.length);
  const rows: any[] = [];

  $("tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();
    console.log("A10 CELLS:", cells.length);

    if (cells.length >= 9) {
      rows.push({
        team: cells[0].replace(/\s*[-x\^]+/g, "").trim(),
        conferenceRecord: cells[2] || "",
        conferencePct: cells[5] || "",
        overallRecord: cells[6] || "",
        overallPct: cells[7] || "",
        home: "",
        away: "",
        neutral: "",
        goalsForAgainst: "",
        streak: cells[8] || ""
      });
    }
  });
console.log("A10 ROWS:", rows.length);
  return rows;
}
function parseSidearmStandingsPatriot(html: string) {
  const $ = cheerio.load(html);
  const rows: any[] = [];

  $("table.sidearm-standings-table tbody tr").each((_, row) => {
    const cells = $(row)
      .find("td.hide-on-medium-down")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();

    if (cells.length >= 9) {
      rows.push({
        team: cells[0].replace("*", "").replace("^", "").replace("!", "").trim(),
        conferenceRecord: cells[1],
        conferencePct: cells[2],
        overallRecord: cells[3],
        overallPct: cells[4],
        home: cells[5],
        away: cells[6],
        neutral: cells[7],
        goalsForAgainst: "",
        streak: cells[8]
      });
    }
  });

  return rows;
}
