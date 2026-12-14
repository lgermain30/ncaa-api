import { upstreamFetch } from "./upstream";

/** Raw lax.com (laxshop) leader boards JSON for a sport/division/season. */
export async function getLaxStats(
	sportSlug: string,
	divisionSlug: string,
	season?: string,
) {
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
	const year = season || String(new Date().getFullYear());

	const url = `https://www.laxshop.com/shopify_stats.php?year=${year}&division=${division}&action=getStats`;

	const res = await upstreamFetch(url, {
		headers: {
			"User-Agent": "Mozilla/5.0",
			Referer: `https://www.lax.com/pages/stats?year=${year}&division=${division}`,
			Accept: "application/json",
		},
	});

	if (!res.ok) {
		throw new Error(`Could not fetch Lax.com stats: ${res.status} URL=${url}`);
	}

	return await res.text();
}
