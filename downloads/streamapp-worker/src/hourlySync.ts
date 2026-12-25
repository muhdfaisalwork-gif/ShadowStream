/**
 * hourlySync.ts — 24/7 Cloudflare Worker hourly catalog updater (`0 * * * *`).
 *
 * Updates R2 (`streamapp-catalog`) directly from TMDB every hour without
 * depending on a local PC, Windows Task Scheduler, or a local SQLite DB:
 *   - categories.json        (dynamic rails + 8 streaming platform rails; preserves curated/static rails)
 *   - trending-countries.json (GLOBAL + all 22 countries)
 *   - latest-releases.json   (fresh movies, TV, airing today, anime, animation)
 *   - meta.json              (refreshes `built_at` & `hourly_sync_at`; preserves `title_count` etc.)
 *   - hourly-sync-status.json (telemetry: timestamps, subrequests, counts, errors)
 */

export interface HourlySyncEnv {
    CATALOG: R2Bucket;
    SYNC_TOKEN?: string;
}

export interface HourlySyncDeps {
    fetchTmdb: (endpoint: string, params?: Record<string, string>) => Promise<any | null>;
    clearCaches?: () => void;
    nowMs?: number;
}

export interface HourlySyncStatus {
    ok: boolean;
    schedule: string;
    lastRunAt: string;
    lastRunUnix: number;
    durationMs: number;
    subrequests: number;
    railsUpdated: string[];
    railsPreserved: string[];
    countriesRefreshed: string[];
    totalCountries: number;
    counts: Record<string, number>;
    errors: string[];
}

export const TRENDING_COUNTRIES: string[] = [
    "US", "GB", "IN", "PK", "KR", "JP", "TR", "EG", "NG", "FR",
    "DE", "ES", "BR", "MX", "CA", "AU", "ID", "TH", "PH", "SA", "AE", "CN",
];

export const PLATFORM_PROVIDER_RAILS: Array<{ id: string; providers: string; watchRegion: string }> = [
    { id: "on-netflix", providers: "8", watchRegion: "US" },
    { id: "on-prime-video", providers: "9|119", watchRegion: "US" },
    { id: "on-disney-plus", providers: "337", watchRegion: "US" },
    { id: "on-hulu", providers: "15", watchRegion: "US" },
    { id: "on-max", providers: "1899", watchRegion: "US" },
    { id: "on-apple-tv", providers: "350", watchRegion: "US" },
    { id: "on-paramount-plus", providers: "531|2303|582|1853", watchRegion: "US" },
    { id: "on-peacock", providers: "386", watchRegion: "US" },
];

const MAX_ITEMS_PER_RAIL = 24;
const MIN_RAIL_ITEMS_TO_REPLACE = 8;
const MIN_COUNTRY_ITEMS_TO_REPLACE = 4;

function slugify(s: string): string {
    return String(s || "")
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 100) || "untitled";
}

/**
 * Constant-time bearer token check for POST /api/v1/internal/hourly-sync.
 * Returns false whenever SYNC_TOKEN is unset or header does not match exactly.
 */
export function isAuthorizedSyncRequest(req: Request, syncToken?: string): boolean {
    if (!syncToken || typeof syncToken !== "string" || syncToken.length < 12) return false;
    const auth = req.headers.get("Authorization") || "";
    const expected = `Bearer ${syncToken}`;
    if (auth.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
        diff |= auth.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    return diff === 0;
}

/**
 * Clean f9f4702-compatible embed availability list (no banned/dead hosts).
 */
export function buildCleanAvailability(tmdbId: number, mediaType: "movie" | "tv"): Array<Record<string, any>> {
    const isTv = mediaType === "tv";
    const vidstuckUrl = isTv
        ? `https://vidstuck.cc/embed/tv/${tmdbId}/1/1?loading=2&color=FFA500`
        : `https://vidstuck.cc/embed/movie/${tmdbId}?loading=2&color=FFA500`;
    const nontongoUrl = isTv
        ? `https://www.NontonGo.win/embed/tv/${tmdbId}/1/1`
        : `https://www.NontonGo.win/embed/movie/${tmdbId}`;
    const vidsrcUrl = isTv
        ? `https://vidsrc.to/embed/tv/${tmdbId}/1/1`
        : `https://vidsrc.to/embed/movie/${tmdbId}`;
    const twoEmbedUrl = isTv
        ? `https://www.2embed.cc/embed/tmdb/tv?id=${tmdbId}&s=1&e=1`
        : `https://www.2embed.cc/embed/tmdb/movie?id=${tmdbId}`;
    const vidlinkUrl = isTv
        ? `https://vidlink.pro/tv/${tmdbId}/1/1`
        : `https://vidlink.pro/movie/${tmdbId}`;

    return [
        { source: "vidstuck", sourceName: "VidStuck Ultra Fast", sourceIsLegal: false, kind: "embed", status: "available", url: vidstuckUrl, playbackUrl: vidstuckUrl, isDownloadable: false, qualityOptions: null },
        { source: "nontongo", sourceName: "NontonGo HD", sourceIsLegal: false, kind: "embed", status: "available", url: nontongoUrl, playbackUrl: nontongoUrl, isDownloadable: false, qualityOptions: null },
        { source: "vidsrc", sourceName: "VidSrc HD", sourceIsLegal: false, kind: "embed", status: "available", url: vidsrcUrl, playbackUrl: vidsrcUrl, isDownloadable: false, qualityOptions: null },
        { source: "2embed", sourceName: "2Embed Multi-Server", sourceIsLegal: false, kind: "embed", status: "available", url: twoEmbedUrl, playbackUrl: twoEmbedUrl, isDownloadable: false, qualityOptions: null },
        { source: "vidlink", sourceName: "Vidlink (Ad-Free HD)", sourceIsLegal: false, kind: "embed", status: "available", url: vidlinkUrl, playbackUrl: vidlinkUrl, isDownloadable: false, qualityOptions: null },
    ];
}

export function mapTmdbToCatalogItem(
    raw: any,
    mediaType: "movie" | "tv",
    options?: { status?: string; rank?: number; today?: string }
): Record<string, any> | null {
    if (!raw || !raw.id) return null;
    const title = String(raw.title || raw.name || "").trim();
    if (!title) return null;
    const tmdbId = Number(raw.id);
    if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;

    const releaseDate = String(raw.release_date || raw.first_air_date || "").trim() || null;
    const year = releaseDate ? (parseInt(releaseDate.slice(0, 4), 10) || null) : null;
    const isAnime =
        Array.isArray(raw.genre_ids) &&
        raw.genre_ids.includes(16) &&
        String(raw.original_language || "").toLowerCase() === "ja";

    const today = options?.today || new Date().toISOString().slice(0, 10);
    let status = options?.status || "";
    if (!status) {
        if (releaseDate && releaseDate > today) status = "upcoming";
        else status = mediaType === "tv" ? "ongoing" : "released";
    }

    const item: Record<string, any> = {
        id: tmdbId,
        slug: `${slugify(title)}-${tmdbId}`,
        title,
        originalTitle: String(raw.original_title || raw.original_name || title),
        type: mediaType,
        year,
        releaseDate,
        rating: Math.round((Number(raw.vote_average) || 0) * 10) / 10,
        ratingCount: Number(raw.vote_count) || 0,
        popularity: Math.round((Number(raw.popularity) || 0) * 10000) / 10000,
        overview: String(raw.overview || ""),
        poster: raw.poster_path ? `https://image.tmdb.org/t/p/w500${raw.poster_path}` : null,
        backdrop: raw.backdrop_path ? `https://image.tmdb.org/t/p/w1280${raw.backdrop_path}` : null,
        tmdbId,
        tmdb_id: tmdbId,
        catalogId: tmdbId,
        status,
        isAnime,
        seasonCount: mediaType === "tv" ? 1 : 0,
        audioLanguages: [],
        has_playback: true,
        availability: buildCleanAvailability(tmdbId, mediaType),
    };

    if (options?.rank != null) {
        item.trendingRank = options.rank;
    }

    return item;
}

function dedupeItems(items: Array<Record<string, any> | null>, limit = MAX_ITEMS_PER_RAIL): Array<Record<string, any>> {
    const seen = new Set<string>();
    const out: Array<Record<string, any>> = [];
    for (const it of items) {
        if (!it) continue;
        const key = `${it.type}:${it.tmdbId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(it);
        if (out.length >= limit) break;
    }
    return out;
}

function toTrendingSummary(item: Record<string, any>, rank: number): Record<string, any> {
    return {
        id: item.id,
        slug: item.slug,
        title: item.title,
        year: item.year,
        type: item.type,
        rating: item.rating,
        popularity: item.popularity,
        poster: item.poster,
        backdrop: item.backdrop,
        isAnime: Boolean(item.isAnime),
        scripted: item.type === "tv" ? 1 : 0,
        seasonCount: item.seasonCount || 0,
        audioLanguages: [],
        tmdbId: item.tmdbId,
        tmdb_id: item.tmdbId,
        catalogId: item.id,
        trendingRank: rank,
        has_playback: true,
    };
}

async function readR2Json(bucket: R2Bucket, key: string): Promise<any | null> {
    try {
        const obj = await bucket.get(key);
        if (!obj) return null;
        return JSON.parse(await obj.text());
    } catch {
        return null;
    }
}

async function writeR2Json(bucket: R2Bucket, key: string, data: unknown): Promise<void> {
    await bucket.put(key, JSON.stringify(data), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
}

async function mapBatched<T, R>(arr: T[], batchSize: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    for (let i = 0; i < arr.length; i += batchSize) {
        const chunk = arr.slice(i, i + batchSize);
        const batchRes = await Promise.all(chunk.map(fn));
        results.push(...batchRes);
    }
    return results;
}

export async function runHourlyCatalogSync(
    env: HourlySyncEnv,
    deps: HourlySyncDeps
): Promise<HourlySyncStatus> {
    const startedAt = deps.nowMs ?? Date.now();
    const nowUnix = Math.floor(startedAt / 1000);
    const nowIso = new Date(startedAt).toISOString();
    const today = nowIso.slice(0, 10);
    const recentCutoff = `${new Date(startedAt).getUTCFullYear() - 2}-01-01`;

    let subrequests = 0;
    const errors: string[] = [];

    const safeFetch = async (label: string, endpoint: string, params: Record<string, string> = {}): Promise<any[]> => {
        subrequests += 1;
        try {
            const res = await deps.fetchTmdb(endpoint, params);
            if (!res || !Array.isArray(res.results)) {
                errors.push(`${label}: empty or failed`);
                return [];
            }
            return res.results;
        } catch (err) {
            errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            return [];
        }
    };

    // 1. Core fast-moving feeds (10 calls across 2 polite parallel batches)
    const [
        trendingAllRaw,
        nowPlayingRaw,
        recentMoviesRaw,
        upcomingRaw,
        airingTodayRaw,
    ] = await Promise.all([
        safeFetch("trending/all/day", "trending/all/day", { language: "en-US", page: "1" }),
        safeFetch("movie/now_playing", "movie/now_playing", { language: "en-US", page: "1" }),
        safeFetch("discover/movie/recent", "discover/movie", {
            language: "en-US",
            "primary_release_date.lte": today,
            sort_by: "primary_release_date.desc",
            "vote_count.gte": "1",
            page: "1",
        }),
        safeFetch("movie/upcoming", "movie/upcoming", { language: "en-US", page: "1" }),
        safeFetch("tv/airing_today", "tv/airing_today", { language: "en-US", page: "1" }),
    ]);

    const [
        recentTvRaw,
        onTheAirRaw,
        animePopularRaw,
        animeRecentRaw,
        animationMoviesRaw,
    ] = await Promise.all([
        safeFetch("discover/tv/recent", "discover/tv", {
            language: "en-US",
            "first_air_date.lte": today,
            sort_by: "first_air_date.desc",
            "vote_count.gte": "1",
            page: "1",
        }),
        safeFetch("tv/on_the_air", "tv/on_the_air", { language: "en-US", page: "1" }),
        safeFetch("discover/anime/popular", "discover/tv", {
            language: "en-US",
            with_genres: "16",
            with_original_language: "ja",
            sort_by: "popularity.desc",
            page: "1",
        }),
        safeFetch("discover/anime/recent", "discover/tv", {
            language: "en-US",
            with_genres: "16",
            with_original_language: "ja",
            "air_date.lte": today,
            sort_by: "first_air_date.desc",
            "vote_count.gte": "1",
            page: "1",
        }),
        safeFetch("discover/animation/movies", "discover/movie", {
            language: "en-US",
            with_genres: "16",
            "primary_release_date.lte": today,
            sort_by: "primary_release_date.desc",
            "vote_count.gte": "1",
            page: "1",
        }),
    ]);

    const trendingTodayItems = dedupeItems(
        trendingAllRaw
            .filter((r) => r && r.media_type !== "person")
            .map((r, i) => mapTmdbToCatalogItem(r, r.media_type === "tv" || (!r.title && r.name) ? "tv" : "movie", { rank: i + 1, today }))
    );

    const latestMoviesItems = dedupeItems([
        ...nowPlayingRaw.map((r) => mapTmdbToCatalogItem(r, "movie", { status: "released", today })),
        ...recentMoviesRaw.map((r) => mapTmdbToCatalogItem(r, "movie", { status: "released", today })),
    ]);

    const futureUpcoming = upcomingRaw.filter((r) => r && r.release_date && r.release_date >= today);
    const comingSoonItems = dedupeItems(
        (futureUpcoming.length >= MIN_RAIL_ITEMS_TO_REPLACE ? futureUpcoming : upcomingRaw)
            .map((r) => mapTmdbToCatalogItem(r, "movie", { status: "upcoming", today }))
    );

    const airingTodayItems = dedupeItems(
        airingTodayRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today }))
    );

    const recentAiringTodayRaw = airingTodayRaw.filter(
        (r) => r && typeof r.first_air_date === "string" && r.first_air_date >= recentCutoff
    );
    const latestTvItems = dedupeItems([
        ...recentTvRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today })),
        ...recentAiringTodayRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today })),
    ]);

    const ongoingTvItems = dedupeItems(
        onTheAirRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today }))
    );

    const animePicksItems = dedupeItems([
        ...animeRecentRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today })),
        ...animePopularRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today })),
    ]);

    const latestAnimationItems = dedupeItems(
        animationMoviesRaw.map((r) => mapTmdbToCatalogItem(r, "movie", { status: "released", today }))
    );

    // 2. Streaming platform rails (8 calls — all updated hourly on Paid plan)
    const platformEntries = await mapBatched(PLATFORM_PROVIDER_RAILS, 4, async (plat) => {
        const raw = await safeFetch(`platform/${plat.id}`, "discover/tv", {
            language: "en-US",
            watch_region: plat.watchRegion,
            with_watch_providers: plat.providers,
            "first_air_date.gte": recentCutoff,
            sort_by: "popularity.desc",
            page: "1",
        });
        return { id: plat.id, items: dedupeItems(raw.map((r) => mapTmdbToCatalogItem(r, "tv", { status: "ongoing", today }))) };
    });

    const railUpdates: Record<string, Array<Record<string, any>>> = {
        "trending-today": trendingTodayItems,
        "latest-movies": latestMoviesItems,
        "latest-tv": latestTvItems,
        "ongoing-tv": ongoingTvItems,
        "coming-soon": comingSoonItems,
        "anime-picks": animePicksItems,
        "latest-animation": latestAnimationItems,
    };
    for (const p of platformEntries) {
        railUpdates[p.id] = p.items;
    }

    // 3. ALL 22 Country-wise trending feeds (in polite batches of 8)
    const countryResults = await mapBatched(TRENDING_COUNTRIES, 8, async (cc) => {
        const tvRaw = await safeFetch(`trending/${cc}/tv`, "discover/tv", {
            language: "en-US",
            watch_region: cc,
            with_origin_country: cc,
            "first_air_date.gte": recentCutoff,
            sort_by: "popularity.desc",
            page: "1",
        });
        let combined = tvRaw.map((r) => mapTmdbToCatalogItem(r, "tv", { today }));
        if (combined.length < 12) {
            const mvRaw = await safeFetch(`trending/${cc}/movie`, "discover/movie", {
                language: "en-US",
                watch_region: cc,
                with_origin_country: cc,
                "primary_release_date.gte": recentCutoff,
                sort_by: "popularity.desc",
                page: "1",
            });
            combined = [...combined, ...mvRaw.map((r) => mapTmdbToCatalogItem(r, "movie", { today }))];
        }
        const deduped = dedupeItems(combined, MAX_ITEMS_PER_RAIL)
            .sort((a, b) => (Number(b.popularity) || 0) - (Number(a.popularity) || 0))
            .map((it, idx) => toTrendingSummary(it, idx + 1));
        return { cc, items: deduped };
    });

    // 4. Safe merge into R2 categories.json (NEVER wipe existing rails)
    const railsUpdated: string[] = [];
    const railsPreserved: string[] = [];
    const existingCats = await readR2Json(env.CATALOG, "categories.json");
    if (Array.isArray(existingCats) && existingCats.length > 0) {
        const updatedCats = existingCats.map((cat: any) => {
            const fresh = railUpdates[String(cat?.id || "")];
            if (Array.isArray(fresh) && fresh.length >= MIN_RAIL_ITEMS_TO_REPLACE) {
                railsUpdated.push(cat.id);
                return { ...cat, items: fresh };
            }
            if (cat?.id) railsPreserved.push(cat.id);
            return cat;
        });
        await writeR2Json(env.CATALOG, "categories.json", updatedCats);
    } else {
        // Fallback if categories.json is missing/corrupt in R2
        const fallbackCats = [
            { id: "trending-today", title: "🔥 Trending Today", items: trendingTodayItems },
            { id: "latest-movies", title: "🎬 Latest Movies", items: latestMoviesItems },
            { id: "latest-tv", title: "📺 Latest TV Shows", items: latestTvItems },
            { id: "ongoing-tv", title: "📡 Ongoing TV Series", items: ongoingTvItems },
            { id: "coming-soon", title: "🗓️ Coming Soon", items: comingSoonItems },
            { id: "anime-picks", title: "⚡ Anime Picks", items: animePicksItems },
            { id: "latest-animation", title: "🎨 Latest Animation", items: latestAnimationItems },
        ].filter((c) => c.items.length > 0);
        if (fallbackCats.length > 0) {
            for (const c of fallbackCats) railsUpdated.push(c.id);
            await writeR2Json(env.CATALOG, "categories.json", fallbackCats);
        }
    }

    // 5. Safe merge into R2 trending-countries.json
    const existingTrending = (await readR2Json(env.CATALOG, "trending-countries.json")) || { updatedAt: nowUnix, regions: {} };
    const mergedRegions: Record<string, any[]> = { ...(existingTrending.regions || {}) };
    const countriesRefreshed: string[] = [];

    if (trendingTodayItems.length >= MIN_COUNTRY_ITEMS_TO_REPLACE) {
        mergedRegions["GLOBAL"] = trendingTodayItems.map((it, idx) => toTrendingSummary(it, idx + 1));
        countriesRefreshed.push("GLOBAL");
    }
    for (const cr of countryResults) {
        if (cr.items.length >= MIN_COUNTRY_ITEMS_TO_REPLACE) {
            mergedRegions[cr.cc] = cr.items;
            countriesRefreshed.push(cr.cc);
        }
    }
    await writeR2Json(env.CATALOG, "trending-countries.json", {
        updatedAt: nowUnix,
        regions: mergedRegions,
    });

    // 6. Write latest-releases.json
    await writeR2Json(env.CATALOG, "latest-releases.json", {
        updatedAt: nowUnix,
        updatedAtIso: nowIso,
        movies: latestMoviesItems.slice(0, 20),
        tv: latestTvItems.slice(0, 20),
        airingToday: airingTodayItems.slice(0, 20),
        anime: animePicksItems.slice(0, 20),
        animation: latestAnimationItems.slice(0, 20),
    });

    // 7. Update meta.json built_at while preserving title_count and other metadata
    const existingMeta = (await readR2Json(env.CATALOG, "meta.json")) || {};
    await writeR2Json(env.CATALOG, "meta.json", {
        ...existingMeta,
        built_at: nowUnix,
        hourly_sync_at: nowIso,
    });

    // 8. Persist hourly-sync-status.json telemetry
    const status: HourlySyncStatus = {
        ok: errors.length === 0,
        schedule: "0 * * * *",
        lastRunAt: nowIso,
        lastRunUnix: nowUnix,
        durationMs: Math.max(0, Date.now() - startedAt),
        subrequests,
        railsUpdated,
        railsPreserved,
        countriesRefreshed,
        totalCountries: Object.keys(mergedRegions).length,
        counts: {
            trendingToday: trendingTodayItems.length,
            latestMovies: latestMoviesItems.length,
            latestTv: latestTvItems.length,
            airingToday: airingTodayItems.length,
            ongoingTv: ongoingTvItems.length,
            comingSoon: comingSoonItems.length,
            animePicks: animePicksItems.length,
            latestAnimation: latestAnimationItems.length,
        },
        errors,
    };
    await writeR2Json(env.CATALOG, "hourly-sync-status.json", status);

    deps.clearCaches?.();
    return status;
}
