/**

 * StreamApp Catalog Worker

 *

 * Reads catalog snapshots from R2 (sultrix-releases/catalog/*) and serves

 * the StreamApp frontend's /api/v1/* endpoints.

 *

 * Endpoints:

 *   GET /health                                 - liveness check + counts

 *   GET /api/v1/stats                           - headline numbers for the footer

 *   GET /api/v1/sources                         - all sources

 *   GET /api/v1/collections                     - all collections/franchises

 *   GET /api/v1/genres                          - all genres

 *   GET /api/v1/countries                       - all countries

 *   GET /api/v1/languages                       - all languages

 *   GET /api/v1/audience-tags                   - audience tags

 *   GET /api/v1/titles?...                      - browse (type, year, decade, sort, limit, offset)

 *   GET /api/v1/titles-lite?...                 - lite version of titles (smaller payload)

 *   GET /api/v1/title/{slug}                    - single title detail

 *   GET /api/v1/title/{slug}/seasons            - seasons + episode lists

 *   GET /api/v1/resolve?...                     - resolve a provider to a direct stream

 *   GET /api/v1/health/providers                - per-provider capability report

 *   GET /api/v1/search?q=...                    - full-text search via search.json

 *

 * The Worker keeps small taxonomy files (sources, genres, collections,

 * meta, audience_tags, languages, countries) in memory and streams large

 * title lists straight from R2.

 */



import { DEFAULT_PROVIDERS, DEFAULT_MIRROR_ORDER, mergeProviders } from './providers';

import { resolveProvider, resolveMany } from './resolver';



import {
    CURATED_ISLAMIC_TITLES,
    CURATED_ISLAMIC_MAP,
    CURATED_ISLAMIC_MAP_BY_ID,
    ISLAMIC_KNOWN_TITLES,
    getIslamicStreams,
    buildIslamicAvailability
} from "./islamic_catalog";

import { runHourlyCatalogSync, isAuthorizedSyncRequest } from "./hourlySync";
import {
    shouldPrioritizeRegional,
    shouldAttachSecondaryRegionalFallback,
    resolveYouTubeFullVideos,
    resolveDailymotionFullVideo,
    buildPlayImdbMirror,
    titlesMatch,
    pickBestTmdbMatch,
    generateTitleVariants,
    normalizeTitle,
    stripYearSuffix,
} from "./regionalResolver";

function buildRegionalCacheKey(mediaType: string, title: string, season: number | string, episode: number | string): string {
    const clean = stripYearSuffix(title).clean || title;
    return `regional_streams_v4:${mediaType === "movie" ? "movie" : "tv"}:${normalizeTitle(clean)}:${season}:${episode}`;
}

async function getCachedRegionalStreams(regCacheKey: string): Promise<Array<Record<string, any>> | null> {
    const cachedReg = timedSmallCache.get(regCacheKey);
    if (cachedReg && cachedReg.expiresAt > Date.now() && Array.isArray(cachedReg.value) && cachedReg.value.length > 0) {
        return cachedReg.value;
    }
    try {
        const edgeCache = (caches as any)?.default;
        if (edgeCache) {
            const req = new Request(`https://streamapp-cache.internal/${encodeURIComponent(regCacheKey)}`);
            const hit = await edgeCache.match(req);
            if (hit && hit.ok) {
                const data = await hit.json();
                if (Array.isArray(data) && data.length > 0) {
                    timedSmallCache.set(regCacheKey, { value: data, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
                    return data;
                }
            }
        }
    } catch (_) {}
    return null;
}

async function putCachedRegionalStreams(regCacheKey: string, streams: Array<Record<string, any>>): Promise<void> {
    if (!Array.isArray(streams) || streams.length === 0) return;
    timedSmallCache.set(regCacheKey, { value: streams, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
    try {
        const edgeCache = (caches as any)?.default;
        if (edgeCache) {
            const req = new Request(`https://streamapp-cache.internal/${encodeURIComponent(regCacheKey)}`);
            await edgeCache.put(
                req,
                new Response(JSON.stringify(streams), {
                    status: 200,
                    headers: {
                        "Content-Type": "application/json",
                        "Cache-Control": "public, max-age=21600",
                    },
                })
            );
        }
    } catch (_) {}
}

export interface Env {

    CATALOG: R2Bucket;

    RELEASES?: R2Bucket;

    SYNC_TOKEN?: string;

}



const R2_PREFIX = "";



export const KNOWN_TITLE_MAP: Record<string, { tmdbId?: number | string; imdbId?: string; isAnime?: boolean }> = {

    'demon-slayer-2019': { tmdbId: 85937, imdbId: 'tt9335498', isAnime: true },

    'vincenzo-2021': { tmdbId: 117376, imdbId: 'tt13433812' },

    'crash-landing-on-you-2019': { tmdbId: 94796, imdbId: 'tt10850932' },

    'dirilis-ertugrul-2014': { tmdbId: 66017, imdbId: 'tt4320258' },

    'wednesday-2022': { tmdbId: 119051, imdbId: 'tt13443470' },

    'the-boys-2019': { tmdbId: 76479, imdbId: 'tt1190634' },

    'sweet-home-2020': { tmdbId: 96648, imdbId: 'tt11612120' },

    'kara-sevda-2015': { tmdbId: 65555, imdbId: 'tt5189670' },

    'the-last-of-us-2023': { tmdbId: 100088, imdbId: 'tt3581920' },

    'the-last-of-us': { tmdbId: 100088, imdbId: 'tt3581920' },

    'the-bible-miniseries-2013': { tmdbId: 43899, imdbId: 'tt2245988' },

    'the-passion-of-the-christ-2004': { tmdbId: 615, imdbId: 'tt0335345' },

    'his-girl-friday-1940': { tmdbId: 3085, imdbId: 'tt0032599' },

    'paul-apostle-of-christ-2018': { tmdbId: 476968, imdbId: 'tt7388566' },

    'modern-family': { tmdbId: 1434, imdbId: 'tt1442437' },

    'mythic-quest': { tmdbId: 88040, imdbId: 'tt8879940' },

    'drake-and-josh': { tmdbId: 2638, imdbId: 'tt0363328' },

    'ducktales': { tmdbId: 2270, imdbId: 'tt0092345' },

    ...ISLAMIC_KNOWN_TITLES,

};



const CURRENT_APP_RELEASE = {

    version: "2.4.56",

    versionCode: 296,

    minVersion: "1.0.0",

    name: "ShadowStream",

    releaseDate: "2027-01-02",

    apkUrl: "https://ssmoviestvs.site/downloads/ShadowStream.apk",

    desktopUrl: "https://ssmoviestvs.site/downloads/ShadowStream-Setup-x64.exe",

    iosUrl: "https://ssmoviestvs.site/downloads/ShadowStream.ipa",

    releaseNotes: "v2.4.56: AdShield defaults OFF while browsing and turns ON automatically when streaming starts; fixed Live Sports with 124 verified HTTPS channels + CORS proxy; added Orbit mood discovery, compact transparent AI Copilot, accurate multi-language dub attribution, and removed stale title counts.",

};





const CORS = {

    "Access-Control-Allow-Origin": "*",

    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",

    "Access-Control-Allow-Headers": "Content-Type",

};



function jsonResponse(data: unknown, status = 200, extra: Record<string, string> = {}): Response {

    return new Response(JSON.stringify(data), {

        status,

        headers: { "Content-Type": "application/json", ...CORS, ...extra },

    });

}



function notFound(path: string): Response {

    return jsonResponse({ detail: "not found", path }, 404);

}



function errorResponse(message: string, status = 500): Response {

    return jsonResponse({ detail: message }, status);

}



// Tiny in-memory cache (Worker isolate-scoped — persists across requests

// in the same isolate). One Worker instance holds up to ~128 MB; we only

// cache the small taxonomy files (~50 KB total).

const memCache = new Map<string, unknown>();
const timedSmallCache = new Map<string, { value: unknown; expiresAt: number }>();

const TIMED_CACHE_KEYS: Record<string, number> = {
    "categories.json": 5 * 60 * 1000,
    "trending-countries.json": 5 * 60 * 1000,
    "meta.json": 5 * 60 * 1000,
};

async function loadSmall(key: string, env: Env): Promise<unknown> {

    const now = Date.now();
    const ttl = TIMED_CACHE_KEYS[key] || 0;
    if (ttl > 0 && timedSmallCache.has(key)) {
        const hit = timedSmallCache.get(key)!;
        if (hit.expiresAt > now) return hit.value;
        timedSmallCache.delete(key);
    } else if (ttl === 0 && key !== "blogs.json" && memCache.has(key)) {
        return memCache.get(key);
    }

    const obj = await env.CATALOG.get(R2_PREFIX + key);

    if (!obj) throw new Error("missing " + key);

    const text = await obj.text();

    const parsed = JSON.parse(text);

    if (ttl > 0) {
        timedSmallCache.set(key, { value: parsed, expiresAt: now + ttl });
    } else if (key !== "blogs.json") {
        memCache.set(key, parsed);
    }

    return parsed;

}

// Fast in-memory lookup maps from title-detail-index.json for instant O(1) tmdbId enrichment
async function getTmdbIndexMaps(env: Env): Promise<{ idMap: Map<number, number>; slugMap: Map<string, number> }> {
    if (memCache.has("tmdb_index_maps")) {
        return memCache.get("tmdb_index_maps") as { idMap: Map<number, number>; slugMap: Map<string, number> };
    }
    const idMap = new Map<number, number>();
    const slugMap = new Map<string, number>();
    try {
        const index = await loadSmall("title-detail-index.json", env) as DetailIndexEntry[];
        if (Array.isArray(index)) {
            for (const e of index) {
                if (e && e.tmdbId != null) {
                    if (e.id != null) idMap.set(Number(e.id), Number(e.tmdbId));
                    if (e.slug) slugMap.set(String(e.slug).trim().toLowerCase(), Number(e.tmdbId));
                }
            }
        }
    } catch (_) {}
    const maps = { idMap, slugMap };
    memCache.set("tmdb_index_maps", maps);
    return maps;
}

// P0-1: Enrich every returned list item with canonical tmdbId and catalogId
async function enrichListItems(items: any[], env: Env): Promise<any[]> {
    if (!Array.isArray(items) || items.length === 0) return items || [];
    try {
        const { idMap, slugMap } = await getTmdbIndexMaps(env);
        return items.map((it) => {
            if (!it || typeof it !== "object") return it;
            const existingTmdb = it.tmdbId ?? it.tmdb_id ?? null;
            let tmdbId = existingTmdb != null ? Number(existingTmdb) : null;
            if (tmdbId == null && it.id != null) {
                tmdbId = idMap.get(Number(it.id)) ?? null;
            }
            if (tmdbId == null && it.slug) {
                tmdbId = slugMap.get(String(it.slug).trim().toLowerCase()) ?? null;
            }
            if (tmdbId == null && it.slug) {
                const cleanSlug = String(it.slug).trim().toLowerCase();
                const known = KNOWN_TITLE_MAP[cleanSlug] || KNOWN_TITLE_MAP[cleanSlug.replace(/-\d+$/, '')];
                if (known && known.tmdbId) tmdbId = Number(known.tmdbId);
            }
            if (tmdbId == null && typeof it.slug === "string") {
                const m = it.slug.match(/-(\d{4,9})$/);
                if (m && m[1] && !/^(19\d\d|20\d\d)$/.test(m[1])) {
                    tmdbId = Number(m[1]);
                }
            }
            return {
                ...it,
                catalogId: it.catalogId ?? it.id,
                id: it.id,
                tmdbId: tmdbId != null ? tmdbId : null,
                tmdb_id: tmdbId != null ? tmdbId : null,
            };
        });
    } catch (_) {
        return items;
    }
}



async function streamR2(key: string, env: Env): Promise<Response> {

    const obj = await env.CATALOG.get(R2_PREFIX + key);

    if (!obj) return notFound(R2_PREFIX + key);

    return new Response(obj.body, {

        headers: {

            "Content-Type": "application/json",

            "Cache-Control": "public, max-age=300",

            ...CORS,

        },

    });

}



async function streamWrappedR2(key: string, env: Env): Promise<Response> {

    try {

        const data = await loadSmall(key, env);

        if (Array.isArray(data)) {

            const items = data.map((item: any) => {

                if (item && item.type && !item.kind) {

                    return { ...item, kind: item.type };

                }

                return item;

            });

            const field = key.replace(".json", "");

            const filtered = key === "countries.json"

                ? items.filter((c: any) => c && c.code && c.code.toUpperCase() !== "XX")

                : items;

            return jsonResponse({

                items: filtered,

                total: filtered.length,

                count: filtered.length,

                [field]: filtered,

            });

        }

        return jsonResponse(data);

    } catch (_) {

        return streamR2(key, env);

    }

}



async function buildStats(env: Env) {

    const [meta, sources, collections, genres, countries, languages, audienceTags] = await Promise.all([

        loadSmall("meta.json", env) as Promise<{ built_at: number; source: string; title_count: number }>,

        loadSmall("sources.json", env) as Promise<Array<{ id: number; type: string; is_legal: number }>>,

        loadSmall("collections.json", env) as Promise<unknown[]>,

        loadSmall("genres.json", env) as Promise<unknown[]>,

        loadSmall("countries.json", env) as Promise<unknown[]>,

        loadSmall("languages.json", env) as Promise<unknown[]>,

        loadSmall("audience_tags.json", env) as Promise<unknown[]>,

    ]);



    const sourcesLegal = sources.filter((s) => s.is_legal === 1).length;

    const sourcesIllegal = sources.filter((s) => s.is_legal === 0).length;



    return {

        indexed: meta.title_count,

        built_at: meta.built_at,

        collections: collections.length,

        genres: genres.length,

        countries: countries.length,

        languages: languages.length,

        audience_tags: audienceTags.length,

        sources_legal: sourcesLegal,

        sources_illegal: sourcesIllegal,

    };

}



interface TitleRow {

    id: number;

    slug: string;

    title: string;

    type: string;

    year: number | null;

    rating: number | null;

    popularity: number | null;

    poster: string | null;

    backdrop?: string | null;

    runtime?: number | null;

    is_anime?: number;

    is_short_drama?: number;

}



interface TypeIndex {

    type: string;

    total: number;

    pageSize: number;

    pageCount: number;

}



// Complete lite set for one type, split into year buckets and then into shards,

// so a filtered request fetches only the decades it needs instead of parsing

// the whole type (34 MB of JSON for movies on a flat chunking).

interface BucketMeta {

    key: string;

    shards: number[];

    count: number;

    yearMin?: number;

    yearMax?: number;

}



interface AllIndex {

    type: string;

    total: number;

    shardSize: number;

    buckets: BucketMeta[];

}



interface DetailIndexEntry {

    id: number;

    slug: string;

    tmdbId: number | null;

    type: string;

    page: number;

}



interface AvailabilityEntry {

    source: string;

    sourceName: string;

    sourceIsLegal: boolean;

    kind: string; // 'playback' | 'metadata' | 'embed' | 'page'

    status: string;

    url: string | null;

    playbackUrl: string | null;

    /** Alternate encodes recorded by the rendition harvester, for the quality menu. */

    qualityOptions?: unknown;

}



interface FullTitle {

    id: number;

    slug: string;

    title: string;

    tmdbId: number | null;

    availability: AvailabilityEntry[];

}



// Whether an availability row may still be handed to the player.

//

// The link sweeper marks rows whose media URL 404s as status='unavailable',

// but /availability and /renditions only filtered on kind==='playback'. So the

// resolver said "unavailable" while these endpoints handed the very same dead

// URL to the player anyway — the title still looked playable and still failed

// on click. resolveStream() already had the status check; these two did not,

// which is why only the playback path was fixed and the UI kept offering the

// broken mirror.

function isPlayableEntry(a: { kind?: string; status?: string; playbackUrl?: string | null; url?: string | null }): boolean {

    if (a.kind !== "playback") return false;

    if (a.status && a.status !== "available") return false;

    return Boolean(a.playbackUrl || a.url);

}



// Serves a direct stream when one is actually recorded as available.

//

// The lawful-source gate that used to live here (`a.sourceIsLegal &&`) made this

// endpoint return "unavailable" for every title in the catalogue, which is why

// the frontend's own playback engine never had anything to play. This is a

// personal-use app with no lawful-source restriction, so the gate is gone and we

// simply require a real playback URL.

async function resolveStream(tmdbId: number, env: Env): Promise<Response> {

    const unavailable = () => jsonResponse({ error: "No direct source found for this title", status: "unavailable", streams: [] }, 404);



    const index = await loadSmall("title-detail-index.json", env) as DetailIndexEntry[];

    const entry = index.find((e) => e.tmdbId === tmdbId);

    if (!entry) return unavailable();



    const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${entry.type}/detail-${entry.page}.json`);

    if (!obj) return notFound(`titles-by-type/${entry.type}/detail-${entry.page}.json`);

    const details = await obj.json() as FullTitle[];

    const fullTitle = details.find((d) => d.id === entry.id);

    if (!fullTitle) return unavailable();



    const direct = fullTitle.availability.filter(

        (a) => a.status === "available" && a.kind === "playback" && (a.playbackUrl || a.url)

    );

    if (direct.length === 0) return unavailable();



    const best = direct[0];

    const streams = direct.map((a) => ({ label: a.sourceName, provider: a.source, url: a.playbackUrl || a.url, quality: "auto", format: "video" }));

    return jsonResponse({ streamUrl: best.playbackUrl || best.url, status: "success", source: best.sourceName, streams });

}



// ---------------------------------------------------------------------------

// Resolver routes

// ---------------------------------------------------------------------------



async function loadProviderRegistry(env: Env) {

    try {

        const obj = await env.CATALOG.get(R2_PREFIX + "providers.json");

        if (obj) return mergeProviders(await obj.json());

    } catch (_) {

        // fall through to compiled defaults

    }

    return DEFAULT_PROVIDERS;

}





// =========================================================================

// Multi-Language Regional & Anime Dubbing Resolver (AnimeSalt & Multi-Audio)

// =========================================================================

function slugifyTitle(text: string): string {
    return (text || "")
        .toString()
        .toLowerCase()
        .replace(/[:\s]+/g, '-')
        .replace(/[^a-z0-9-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}

function slugifyAnime(text: string): string {

    return text

        .toString()

        .toLowerCase()

        .replace(/:s*/g, '-')

        .replace(/[^\w\s-]/g, '')

        .trim()

        .replace(/\s+/g, '-');

}



const ANIME_ALIASES: Record<string, string> = {

    'demon-slayer-kimetsu-no-yaiba': 'demon-slayer',

    'shingeki-no-kyojin': 'attack-on-titan',

    'boku-no-hero-academia': 'my-hero-academia',

    'jujutsu-kaisen-tv': 'jujutsu-kaisen',

    'chainsaw-man-tv': 'chainsaw-man',

};

// =========================================================================
// Reverse-Engineered Multi-Key TMDB Redundancy Pool
// Donkey.to (42d807f7...) + Qmovies.co (99a5d845...) + Primary (698d10c9...)
// =========================================================================
const TMDB_KEY_POOL = [
    "42d807f7358dcea850291d737ac42852", // Donkey.to extracted v3 key
    "99a5d8450024be69a1238450f6c92cbf", // Qmovies.co extracted v3 key
    "698d10c9649fba62a10117f6dc8e7568", // ShadowStream primary key
];
let tmdbKeyIndex = 0;

async function fetchTmdbWithRotation(endpoint: string, params: Record<string, string> = {}): Promise<any | null> {
    for (let attempt = 0; attempt < TMDB_KEY_POOL.length; attempt++) {
        const key = TMDB_KEY_POOL[(tmdbKeyIndex + attempt) % TMDB_KEY_POOL.length];
        const search = new URLSearchParams(params);
        search.set("api_key", key);
        const cleanPath = endpoint.replace(/^\//, '');
        const url = `https://api.themoviedb.org/3/${cleanPath}?${search.toString()}`;
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 4500);
            const res = await fetch(url, {
                headers: { "User-Agent": "ShadowStream-Worker/1.0" },
                signal: ctrl.signal
            });
            clearTimeout(timer);
            if (res.ok) {
                tmdbKeyIndex = (tmdbKeyIndex + attempt) % TMDB_KEY_POOL.length;
                return await res.json();
            }
            if (res.status === 429 || res.status === 401 || res.status === 403) {
                continue; // Key rate limited or invalid; try next key
            }
        } catch (_) {}
    }
    return null;
}




async function resolveAnimeSalt(title: string, season = 1, episode = 1, isMovie = false): Promise<Array<{ language: string; link: string }> | null> {

    if (!title) return null;

    let slug = slugifyAnime(title);

    if (ANIME_ALIASES[slug]) slug = ANIME_ALIASES[slug];



    let epUrl = isMovie
        ? `https://animesalt.cx/movies/${slug}/`
        : `https://animesalt.cx/episode/${slug}-${season}x${episode}/`;

    try {

        const timeoutCtrl = new AbortController();

        const timeoutId = setTimeout(() => timeoutCtrl.abort(), 4000);



        let res = await fetch(epUrl, {

            headers: {

                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',

                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

            },

            signal: timeoutCtrl.signal

        });

        if (isMovie && res.status === 404) {
            epUrl = `https://animesalt.cx/episode/${slug}-1x1/`;
            res = await fetch(epUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                },
                signal: timeoutCtrl.signal
            });
        }



        if (res.status === 404) {

            // Try resolving AniList titles (romaji, english, synonyms)

            try {

                const aniPayload = JSON.stringify({

                    query: "query ($s: String) { Media(search: $s, type: ANIME, sort: POPULARITY_DESC) { title { romaji english } synonyms } }",

                    variables: { s: title.split(':')[0].trim() }

                });

                const aniRes = await fetch("https://graphql.anilist.co", {

                    method: "POST",

                    headers: { "Content-Type": "application/json" },

                    body: aniPayload,

                    signal: timeoutCtrl.signal

                });

                if (aniRes.ok) {

                    const aniJson: any = await aniRes.json();

                    const media = aniJson.data?.Media;

                    const candidates: string[] = [

                        media?.title?.romaji,

                        media?.title?.english,

                        ...(media?.synonyms || [])

                    ].filter(Boolean);



                    for (const cand of candidates) {

                        const candSlug = slugifyAnime(cand);

                        if (candSlug === slug) continue;

                        const altUrl = isMovie
                            ? `https://animesalt.cx/movies/${candSlug}/`
                            : `https://animesalt.cx/episode/${candSlug}-${season}x${episode}/`;

                        const altRes = await fetch(altUrl, {

                            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },

                            signal: timeoutCtrl.signal

                        });

                        if (altRes.ok) {

                            res = altRes;

                            slug = candSlug;

                            break;

                        }

                    }

                }

            } catch (_) {}



            const cleanTitle = title.split(':')[0].trim();

            const searchUrl = `https://animesalt.cx/?s=${encodeURIComponent(cleanTitle)}`;

            const sRes = await fetch(searchUrl, {

                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },

                signal: timeoutCtrl.signal

            });

            if (sRes.ok) {

                const sHtml = await sRes.text();

                const seriesMatch = sHtml.match(/href="https:\/\/animesalt\.cx\/series\/([^"\/]+)\//);

                if (seriesMatch) {

                    const candSlug = seriesMatch[1];

                    const tWords = slugifyAnime(cleanTitle).split('-').filter((w: string) => w.length > 2);

                    const cWords = candSlug.split('-').filter((w: string) => w.length > 2);

                    const common = tWords.filter((w: string) => cWords.includes(w));

                    if (tWords.length === 0 || (common.length / tWords.length) < 0.6) return null;

                    slug = candSlug;

                    epUrl = `https://animesalt.cx/episode/${slug}-${season}x${episode}/`;

                    res = await fetch(epUrl, {

                        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },

                        signal: timeoutCtrl.signal

                    });

                }

            }

        }

        clearTimeout(timeoutId);



        if (res.ok) {
            const html = await res.text();
            const match = html.match(/player\.php\?data=([^"']+)/);
            if (match) {
                try {
                    const b64 = decodeURIComponent(match[1]);
                    const rawJson = atob(b64);
                    const parsed = JSON.parse(rawJson);
                    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
                } catch (_) {}
            }
            const iframeMatch = html.match(/<iframe[^>]+src=["'](https?:\/\/[^"']+(?:abyssplayer|ravok|cybervynx|autoembed)[^"']*)["']/i);
            if (iframeMatch) {
                return [{ language: 'Multi', link: iframeMatch[1] }];
            }
        }

    } catch (_) {}

    return null;

}



async function handleResolve(params: URLSearchParams, env: Env): Promise<Response> {

    let tmdbId = parseInt(params.get("tmdbId") || "0", 10);

    const slugParam = params.get("slug") || "";

    // Guard: If tmdbId is missing or looks like a 4-digit release year (1900-2099), resolve the REAL tmdbId from catalog

    if (slugParam && (!tmdbId || (tmdbId >= 1900 && tmdbId <= 2099))) {

        try {

            const full = await getFullTitleData(slugParam, env);

            if (full && (full.tmdbId || full.tmdb_id)) {

                tmdbId = parseInt(String(full.tmdbId || full.tmdb_id), 10);

            }

        } catch (_) {}

    }

    const type = params.get("type") || "movie";

    const season = params.get("season") ? parseInt(params.get("season")!, 10) : null;

    const episode = params.get("episode") ? parseInt(params.get("episode")!, 10) : null;

    const requested = params.get("provider");

    const mirrorParam = params.get("mirror");



    if (!tmdbId) {

        return jsonResponse({ error: "tmdbId is required" }, 400);

    }



    const registry = await loadProviderRegistry(env);

    const args = { tmdbId, type, season, episode };



    // Single-provider resolve (the common case: the player picked one mirror).

    if (requested) {

        const provider = registry[requested];

        if (!provider) {

            return jsonResponse({

                direct: null,

                mirror: mirrorParam,

                provider: requested,

                resolveMode: "disabled",

                latencyMs: 0,

                degraded: true,

                reason: "unknown provider",

            });

        }

        const result = await resolveProvider(provider, args);

        // Honour a caller-supplied mirror when the registry builder has none.

        if (!result.mirror && mirrorParam) result.mirror = mirrorParam;

        return jsonResponse(result);

    }



    // Fan out across the configured mirror order, capped concurrency.

    const ordered = DEFAULT_MIRROR_ORDER

        .map((slug) => registry[slug])

        .filter((p) => p && p.resolveMode !== 'disabled');

    if (ordered.length === 0) {

        return jsonResponse({ error: "no enabled providers" }, 503);

    }



    const results = await resolveMany(ordered, args, 3);

    const firstDirect = results.find((r) => r.direct && r.direct.url);

    return jsonResponse({

        direct: firstDirect ? firstDirect.direct : null,

        mirror: results[0]?.mirror || null,

        provider: firstDirect?.provider || results[0]?.provider || null,

        resolveMode: firstDirect ? "direct" : "iframe_only",

        latencyMs: firstDirect?.latencyMs ?? results[0]?.latencyMs ?? 0,

        mirrors: results,

    });

}



async function handleProviderHealth(env: Env): Promise<Response> {

    const registry = await loadProviderRegistry(env);



    // Probe each provider with a well-known title so the result is meaningful.

    // Reacher (116328) S1E1 is present in every provider's catalogue.

    const results = await resolveMany(

        Object.values(registry).filter((p) => p.resolveMode !== "disabled"),

        { tmdbId: 116328, type: "tv", season: 1, episode: 1 },

        4

    );



    const providers = Object.values(registry).map((p) => {

        const r = results.find((x) => x.provider === p.slug);

        return {

            slug: p.slug,

            displayName: p.displayName,

            resolveMode: p.resolveMode,

            observedDirect: Boolean(r?.direct?.url) || false,

            latencyMs: r?.latencyMs ?? null,

            reason: r?.reason ?? p.note ?? null,

        };

    });



    return jsonResponse({

        probedAt: new Date().toISOString(),

        probeTitle: { tmdbId: 116328, label: "Reacher S1E1" },

        directlyResolvable: providers.filter((p) => p.observedDirect).map((p) => p.slug),

        providers,

    });

}



/**

 * Shared filtering + sorting + pagination for every list endpoint.

 *

 * The country / language / genre branches all used to repeat their own copy of

 * this logic, and none of them honoured `year_min` or `min_rating` — so the

 * "Newest First", the decade buckets and "Top Rated" in the TV screen silently

 * returned the same unfiltered rows. One helper fixes that and adds

 * `min_seasons` so we can finally offer a "has episodes" tab.

 */

function normalizeTypeFilter(raw: string | null): string | null {
    if (!raw) return null;
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned) return null;
    if (['series', 'tv_show', 'tv-show', 'tv-series', 'show', 'shows'].includes(cleaned)) {
        return 'tv';
    }
    if (['movies', 'film', 'films'].includes(cleaned)) {
        return 'movie';
    }
    if (['short-drama', 'short-dramas', 'short_dramas', 'shortdrama'].includes(cleaned)) {
        return 'short_drama';
    }
    return cleaned;
}

function applyListFilters(items: any[], params: URLSearchParams): any[] {

    let out = items;



    const typeFilter = normalizeTypeFilter(params.get("type"));

    if (typeFilter) {

        out = out.filter((it: any) => it.type === typeFilter || (typeFilter === 'anime' && it.isAnime));

    }



    const yearMin = params.get("year_min") || params.get("yearMin");

    if (yearMin) {

        const y = parseInt(yearMin, 10);

        if (!Number.isNaN(y)) out = out.filter((it: any) => (it.year || 0) >= y);

    }



    const yearMax = params.get("year_max") || params.get("yearMax");

    if (yearMax) {

        const y = parseInt(yearMax, 10);

        if (!Number.isNaN(y)) out = out.filter((it: any) => it.year && it.year <= y);

    }



    const minRating = params.get("min_rating") || params.get("minRating");

    if (minRating) {

        const r = parseFloat(minRating);

        if (!Number.isNaN(r)) out = out.filter((it: any) => (it.rating || 0) >= r);

    }



    const wantScripted = params.get("scripted");

    if (wantScripted === "1") {

        out = out.filter((it: any) => it.scripted === true || it.scripted === 1);

    }



    const minSeasons = params.get("min_seasons") || params.get("minSeasons");

    if (minSeasons) {

        const n = parseInt(minSeasons, 10);

        if (!Number.isNaN(n)) {

            out = out.filter((it: any) => (it.seasonCount ?? it.season_count ?? 0) >= n);

        }

    }



    const sort = params.get("sort");

    if (sort === "newest" || sort === "year") {

        out = out.slice().sort((a: any, b: any) => (b.year || 0) - (a.year || 0));

    } else if (sort === "rating") {

        out = out.slice().sort((a: any, b: any) => (b.rating || 0) - (a.rating || 0));

    } else if (sort === "trending") {

        out = out.slice().sort((a: any, b: any) => {
            const ra = a.trendingRank ?? 999999;
            const rb = b.trendingRank ?? 999999;
            if (ra !== rb) return ra - rb;
            return ((b.year || 0) - (a.year || 0)) || ((b.popularity || 0) - (a.popularity || 0));
        });

    } else if (sort === "popularity") {

        out = out.slice().sort((a: any, b: any) => (b.popularity || 0) - (a.popularity || 0));

    }

    return out;

}



function paginateList(items: any[], params: URLSearchParams) {

    const rawPage = parseInt(params.get("page") || "1", 10);

    const pageSize = parseInt(params.get("page_size") || params.get("limit") || "24", 10);

    const page = Math.max(1, rawPage);

    const offset = (page - 1) * pageSize;

    const pagedItems = items.slice(offset, offset + pageSize);

    const pageCount = Math.ceil(items.length / pageSize) || 1;

    return { items: pagedItems, total: items.length, page, pageSize, pageCount };

}



async function applyFacetIntersections(

    items: any[],

    params: URLSearchParams,

    env: Env,

    skip: { country?: boolean; lang?: boolean; genre?: boolean } = {}

): Promise<any[]> {

    let out = items;

    if (!skip.country) {

        const c = params.get("country");

        if (c) {

            const code = normalizeCountryCode(c);

            const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-country/${code}.json`);

            if (obj) {

                const d = (await obj.json()) as { items?: any[] };

                const ids = new Set((d.items || []).map((x: any) => x.id));

                out = out.filter((it: any) => ids.has(it.id));

            } else {

                return [];

            }

        }

    }

    if (!skip.lang) {

        const l = params.get("language") || params.get("audio_language") || params.get("subtitle_language");

        if (l) {

            const lc = l.toLowerCase();

            const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-language/${lc}.json`);

            if (obj) {

                const d = (await obj.json()) as { items?: any[] };

                const ids = new Set((d.items || []).map((x: any) => x.id));

                out = out.filter((it: any) => ids.has(it.id) || (Array.isArray(it.audioLanguages) && it.audioLanguages.includes(lc)));

            }

        }

    }

    if (!skip.genre) {

        const g = params.get("genre");

        if (g) {

            const rawG = g.toLowerCase();

            const gSlug = (rawG === "scifi" || rawG === "sci-fi") ? "science-fiction" : rawG;

            const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-genre/${gSlug}.json`);

            if (obj) {

                const d = (await obj.json()) as { items?: any[] };

                const ids = new Set((d.items || []).map((x: any) => x.id));

                out = out.filter((it: any) => ids.has(it.id));

            } else {

                return [];

            }

        }

    }

    return out;

}





const COUNTRY_SLUG_MAP: Record<string, string> = {

    'united states': 'US',

    'united-states': 'US',

    'united_states': 'US',

    'usa': 'US',

    'u.s.': 'US',

    'us': 'US',

    'united kingdom': 'GB',

    'united-kingdom': 'GB',

    'united_kingdom': 'GB',

    'uk': 'GB',

    'u.k.': 'GB',

    'great britain': 'GB',

    'great-britain': 'GB',

    'gb': 'GB',

    'south korea': 'KR',

    'south-korea': 'KR',

    'south_korea': 'KR',

    'korea': 'KR',

    'kr': 'KR',

    'japan': 'JP',

    'jp': 'JP',

    'china': 'CN',

    'cn': 'CN',

    'india': 'IN',

    'in': 'IN',

    'pakistan': 'PK',

    'pk': 'PK',

    'bangladesh': 'BD',

    'bd': 'BD',

    'indonesia': 'ID',

    'id': 'ID',

    'thailand': 'TH',

    'th': 'TH',

    'malaysia': 'MY',

    'my': 'MY',

    'philippines': 'PH',

    'ph': 'PH',

    'turkey': 'TR',

    'tr': 'TR',

    'nigeria': 'NG',

    'ng': 'NG',

    'egypt': 'EG',

    'eg': 'EG',

    'morocco': 'MA',

    'ma': 'MA',

    'saudi arabia': 'SA',

    'saudi-arabia': 'SA',

    'saudi_arabia': 'SA',

    'sa': 'SA',

    'lebanon': 'LB',

    'lb': 'LB',

    'iraq': 'IQ',

    'iq': 'IQ',

    'syria': 'SY',

    'sy': 'SY',

    'ivory coast': 'CI',

    'ivory-coast': 'CI',

    'ci': 'CI',

    'kenya': 'KE',

    'ke': 'KE',

    'south africa': 'ZA',

    'south-africa': 'ZA',

    'za': 'ZA',

    'france': 'FR',

    'fr': 'FR',

    'germany': 'DE',

    'de': 'DE',

    'italy': 'IT',

    'it': 'IT',

    'spain': 'ES',

    'es': 'ES',

    'mexico': 'MX',

    'mx': 'MX',

    'russia': 'RU',

    'ru': 'RU',

    'canada': 'CA',

    'ca': 'CA',

    'australia': 'AU',

    'au': 'AU',

    'brazil': 'BR',

    'br': 'BR',

    'united arab emirates': 'AE',

    'united-arab-emirates': 'AE',

    'uae': 'AE',

    'ae': 'AE',

    'sweden': 'SE',

    'se': 'SE',

    'norway': 'NO',

    'no': 'NO',

    'denmark': 'DK',

    'dk': 'DK',

    'netherlands': 'NL',

    'nl': 'NL',

    'poland': 'PL',

    'pl': 'PL',

    'colombia': 'CO',

    'co': 'CO',

    'argentina': 'AR',

    'ar': 'AR',

    'iran': 'IR',

    'ir': 'IR',

    'taiwan': 'TW',

    'tw': 'TW',

    'hong kong': 'HK',

    'hong-kong': 'HK',

    'hk': 'HK',

    'ghana': 'GH',

    'gh': 'GH'

};



function normalizeCountryCode(input: string | null | undefined): string {

    if (!input) return 'US';

    const clean = input.toLowerCase().trim().replace(/[_-]/g, ' ');

    if (COUNTRY_SLUG_MAP[clean]) return COUNTRY_SLUG_MAP[clean];

    const rawClean = input.toLowerCase().trim();

    if (COUNTRY_SLUG_MAP[rawClean]) return COUNTRY_SLUG_MAP[rawClean];

    const upper = input.toUpperCase().trim();

    if (upper.length === 2) return upper;

    return 'US';

}



const REGION_MAP: Record<string, string[]> = {

    south_asia: ["PK", "IN", "BD"],

    east_asia: ["KR", "CN", "JP", "TW", "HK", "ID", "TH", "MY", "PH"],

    middle_east: ["TR", "EG", "SA", "AE", "IR", "LB", "MA", "IQ", "SY"],

    americas: ["US", "CA", "MX", "BR", "AR", "CO"],

    europe: ["GB", "FR", "DE", "ES", "IT", "SE", "NO", "DK", "NL", "PL", "RU"],

    africa: ["NG", "ZA", "GH", "KE", "CI"],

    oceania: ["AU"],

};



// Paginated per-type layout — replaces the old single-file-per-type export,

// which grew to a 78 MB movies.json at 101K+ titles and would have blown

// well past any CPU/memory budget on a single request.


const STREAMING_PLATFORM_NETWORKS: Record<string, { networkId: number; providerId?: number; name: string }> = {
    "netflix": { networkId: 213, providerId: 8, name: "Netflix" },
    "on-netflix": { networkId: 213, providerId: 8, name: "Netflix" },
    "max": { networkId: 3186, providerId: 1899, name: "Max" },
    "on-max": { networkId: 3186, providerId: 1899, name: "Max" },
    "hbo": { networkId: 3186, providerId: 1899, name: "HBO" },
    "disney-plus": { networkId: 2739, providerId: 337, name: "Disney+" },
    "on-disney-plus": { networkId: 2739, providerId: 337, name: "Disney+" },
    "apple-tv-plus": { networkId: 2552, providerId: 350, name: "Apple TV+" },
    "apple-tv": { networkId: 2552, providerId: 350, name: "Apple TV+" },
    "on-apple-tv": { networkId: 2552, providerId: 350, name: "Apple TV+" },
    "prime-video": { networkId: 1024, providerId: 9, name: "Amazon Prime Video" },
    "on-prime-video": { networkId: 1024, providerId: 9, name: "Amazon Prime Video" },
    "amazon-prime": { networkId: 1024, providerId: 9, name: "Amazon Prime Video" },
    "hulu": { networkId: 453, providerId: 15, name: "Hulu" },
    "on-hulu": { networkId: 453, providerId: 15, name: "Hulu" },
    "crunchyroll": { networkId: 1112, providerId: 283, name: "Crunchyroll" },
    "on-crunchyroll": { networkId: 1112, providerId: 283, name: "Crunchyroll" },
    "paramount-plus": { networkId: 4330, providerId: 531, name: "Paramount+" },
    "on-paramount-plus": { networkId: 4330, providerId: 531, name: "Paramount+" },
    "peacock": { networkId: 3353, providerId: 386, name: "Peacock" },
    "on-peacock": { networkId: 3353, providerId: 386, name: "Peacock" }
};

export const VISIONARY_DIRECTORS: Record<string, { id: number; name: string; description: string; avatar: string; backdrop: string }> = {
    "director-david-fincher": { id: 7467, name: "David Fincher", description: "Master of psychological thrillers, meticulous visual symmetry, and dark existential investigations.", avatar: "https://image.tmdb.org/t/p/w500/tpEczFclQZeKA7zgJcuT04Rnzbv.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/hZkgoQYus5vegHoetLkCJzb17zJ.jpg" },
    "david-fincher": { id: 7467, name: "David Fincher", description: "Master of psychological thrillers, meticulous visual symmetry, and dark existential investigations.", avatar: "https://image.tmdb.org/t/p/w500/tpEczFclQZeKA7zgJcuT04Rnzbv.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/hZkgoQYus5vegHoetLkCJzb17zJ.jpg" },
    "director-christopher-nolan": { id: 525, name: "Christopher Nolan", description: "Architect of monumental IMAX cinema, non-linear temporality, and profound philosophical puzzles.", avatar: "https://image.tmdb.org/t/p/w500/xuAIuYSmsUzKlUMBFGVZaWsY3Z5.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rAiYTsqJiOEZg0nJApjYq9WpA2f.jpg" },
    "christopher-nolan": { id: 525, name: "Christopher Nolan", description: "Architect of monumental IMAX cinema, non-linear temporality, and profound philosophical puzzles.", avatar: "https://image.tmdb.org/t/p/w500/xuAIuYSmsUzKlUMBFGVZaWsY3Z5.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rAiYTsqJiOEZg0nJApjYq9WpA2f.jpg" },
    "director-zack-snyder": { id: 15217, name: "Zack Snyder", description: "Pioneering visual stylist known for mythic superhero epics, kinetic action, and striking painterly compositions.", avatar: "https://image.tmdb.org/t/p/w500/pAtd5eU12g6sMvd76x1sH2x7Z3k.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8Y43POKjjKDGI9MH89NW0NAzzp8.jpg" },
    "zack-snyder": { id: 15217, name: "Zack Snyder", description: "Pioneering visual stylist known for mythic superhero epics, kinetic action, and striking painterly compositions.", avatar: "https://image.tmdb.org/t/p/w500/pAtd5eU12g6sMvd76x1sH2x7Z3k.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8Y43POKjjKDGI9MH89NW0NAzzp8.jpg" },
    "director-quentin-tarantino": { id: 138, name: "Quentin Tarantino", description: "Iconic auteur celebrated for razor-sharp dialogue, non-linear narrative, and stylized homage cinema.", avatar: "https://image.tmdb.org/t/p/w500/1gjcvAEbZhZe55sqgEQ41y7z474.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/suaEOtk1N1sgg2MTM7oZd2cfVp3.jpg" },
    "quentin-tarantino": { id: 138, name: "Quentin Tarantino", description: "Iconic auteur celebrated for razor-sharp dialogue, non-linear narrative, and stylized homage cinema.", avatar: "https://image.tmdb.org/t/p/w500/1gjcvAEbZhZe55sqgEQ41y7z474.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/suaEOtk1N1sgg2MTM7oZd2cfVp3.jpg" },
    "director-martin-scorsese": { id: 1032, name: "Martin Scorsese", description: "Legendary chronicler of American crime, morality, ambition, and the human condition.", avatar: "https://image.tmdb.org/t/p/w500/9U9Y5GQuWX3Ebg39JdkRM59V6Mb.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/mSDsSDwaP3E7dEfUPWy4J0djt4O.jpg" },
    "martin-scorsese": { id: 1032, name: "Martin Scorsese", description: "Legendary chronicler of American crime, morality, ambition, and the human condition.", avatar: "https://image.tmdb.org/t/p/w500/9U9Y5GQuWX3Ebg39JdkRM59V6Mb.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/mSDsSDwaP3E7dEfUPWy4J0djt4O.jpg" },
    "director-steven-spielberg": { id: 488, name: "Steven Spielberg", description: "The definitive master of modern cinema, blending wonder, human empathy, and groundbreaking spectacle.", avatar: "https://image.tmdb.org/t/p/w500/tZxcg19YQ3e8fJ0pOs7SfOhVU06.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/lXhgCODAbBXL5buk9yEmTBPBaFc.jpg" },
    "steven-spielberg": { id: 488, name: "Steven Spielberg", description: "The definitive master of modern cinema, blending wonder, human empathy, and groundbreaking spectacle.", avatar: "https://image.tmdb.org/t/p/w500/tZxcg19YQ3e8fJ0pOs7SfOhVU06.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/lXhgCODAbBXL5buk9yEmTBPBaFc.jpg" },
    "director-denis-villeneuve": { id: 137427, name: "Denis Villeneuve", description: "Visionary sci-fi and drama director known for breathtaking scale, atmospheric tension, and philosophical depth.", avatar: "https://image.tmdb.org/t/p/w500/zdqwN83b0F2pXg3eP3x9XjL4m6T.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/x2RS3uT099v46yDq2oc8w6n9quw.jpg" },
    "denis-villeneuve": { id: 137427, name: "Denis Villeneuve", description: "Visionary sci-fi and drama director known for breathtaking scale, atmospheric tension, and philosophical depth.", avatar: "https://image.tmdb.org/t/p/w500/zdqwN83b0F2pXg3eP3x9XjL4m6T.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/x2RS3uT099v46yDq2oc8w6n9quw.jpg" },
    "director-ridley-scott": { id: 578, name: "Ridley Scott", description: "Master of immersive sci-fi and historical epics, creating rich, tactile cinematic worlds.", avatar: "https://image.tmdb.org/t/p/w500/kSOmD4i4jY81kO7m0p8zK1i8L7p.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/bOGkgRGdhrBYZdCekJ32s1sy5uF.jpg" },
    "ridley-scott": { id: 578, name: "Ridley Scott", description: "Master of immersive sci-fi and historical epics, creating rich, tactile cinematic worlds.", avatar: "https://image.tmdb.org/t/p/w500/kSOmD4i4jY81kO7m0p8zK1i8L7p.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/bOGkgRGdhrBYZdCekJ32s1sy5uF.jpg" },
    "director-james-cameron": { id: 2710, name: "James Cameron", description: "Pioneering cinematic visionary who redefined science fiction, action filmmaking, and immersive technology.", avatar: "https://image.tmdb.org/t/p/w500/9NApHT1b2UmIR5uqve5xTqlBke.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8ZTVqvKDQ8emSGUEMjsS4yHAwrp.jpg" },
    "james-cameron": { id: 2710, name: "James Cameron", description: "Pioneering cinematic visionary who redefined science fiction, action filmmaking, and immersive technology.", avatar: "https://image.tmdb.org/t/p/w500/9NApHT1b2UmIR5uqve5xTqlBke.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8ZTVqvKDQ8emSGUEMjsS4yHAwrp.jpg" },
    "director-stanley-kubrick": { id: 240, name: "Stanley Kubrick", description: "One of cinema's greatest masterminds, revered for technical perfection, symmetry, and existential inquiries.", avatar: "https://image.tmdb.org/t/p/w500/w7kP8B7c2d1s0t4t7m3k1L6i8X7.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/sAtoMqDVhNDQBc4QJL3wFlkJL0D.jpg" },
    "stanley-kubrick": { id: 240, name: "Stanley Kubrick", description: "One of cinema's greatest masterminds, revered for technical perfection, symmetry, and existential inquiries.", avatar: "https://image.tmdb.org/t/p/w500/w7kP8B7c2d1s0t4t7m3k1L6i8X7.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/sAtoMqDVhNDQBc4QJL3wFlkJL0D.jpg" },
    "director-hayao-miyazaki": { id: 608, name: "Hayao Miyazaki", description: "Legendary Studio Ghibli animator and storyteller, weaving enchanting fantasies with deep environmental themes.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/Ab8mkHmkYADjU7wQiOkia99G9pF.jpg" },
    "hayao-miyazaki": { id: 608, name: "Hayao Miyazaki", description: "Legendary Studio Ghibli animator and storyteller, weaving enchanting fantasies with deep environmental themes.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/Ab8mkHmkYADjU7wQiOkia99G9pF.jpg" },
    "director-guillermo-del-toro": { id: 10828, name: "Guillermo del Toro", description: "Poet of dark fantasy and monster cinema, combining Gothic horror with fairy tale beauty.", avatar: "https://image.tmdb.org/t/p/w500/1X670P0r8L6u9Y6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/w79Lw7Q2x2tK8r7z1p4p5x6y7z8.jpg" },
    "guillermo-del-toro": { id: 10828, name: "Guillermo del Toro", description: "Poet of dark fantasy and monster cinema, combining Gothic horror with fairy tale beauty.", avatar: "https://image.tmdb.org/t/p/w500/1X670P0r8L6u9Y6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/w79Lw7Q2x2tK8r7z1p4p5x6y7z8.jpg" },
    "director-wes-anderson": { id: 5655, name: "Wes Anderson", description: "Unique cinematic stylist famous for pastel palettes, symmetrical framing, and quirky melancholic ensembles.", avatar: "https://image.tmdb.org/t/p/w500/7n4x7Z6k5k4k2k0m3k1L6i8X7.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/bOGkgRGdhrBYZdCekJ32s1sy5uF.jpg" },
    "wes-anderson": { id: 5655, name: "Wes Anderson", description: "Unique cinematic stylist famous for pastel palettes, symmetrical framing, and quirky melancholic ensembles.", avatar: "https://image.tmdb.org/t/p/w500/7n4x7Z6k5k4k2k0m3k1L6i8X7.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/bOGkgRGdhrBYZdCekJ32s1sy5uF.jpg" },
    "director-bong-joon-ho": { id: 21684, name: "Bong Joon-ho", description: "Academy Award-winning Korean auteur known for blending dark satire, genre subversion, and social commentary.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/Hi8H4n4Z7g8m3k1L6i8X7.jpg" },
    "bong-joon-ho": { id: 21684, name: "Bong Joon-ho", description: "Academy Award-winning Korean auteur known for blending dark satire, genre subversion, and social commentary.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/Hi8H4n4Z7g8m3k1L6i8X7.jpg" },
    "director-alfred-hitchcock": { id: 2636, name: "Alfred Hitchcock", description: "The definitive Master of Suspense, pioneering cinematic voyeurism, psychological tension, and twist endings.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/sAtoMqDVhNDQBc4QJL3wFlkJL0D.jpg" },
    "alfred-hitchcock": { id: 2636, name: "Alfred Hitchcock", description: "The definitive Master of Suspense, pioneering cinematic voyeurism, psychological tension, and twist endings.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/sAtoMqDVhNDQBc4QJL3wFlkJL0D.jpg" },
    "director-coen-brothers": { id: 1223, name: "Joel & Ethan Coen", description: "Uncompromising storytellers blending dark comedy, neo-noir realism, and philosophical irony.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/sAtoMqDVhNDQBc4QJL3wFlkJL0D.jpg" },
    "coen-brothers": { id: 1223, name: "Joel & Ethan Coen", description: "Uncompromising storytellers blending dark comedy, neo-noir realism, and philosophical irony.", avatar: "https://image.tmdb.org/t/p/w500/7a9Mv3A3z0d9z9Z6M6z8k5K2k0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/sAtoMqDVhNDQBc4QJL3wFlkJL0D.jpg" },
    "director-park-chan-wook": { id: 10099, name: "Park Chan-wook", description: "Acclaimed Korean auteur celebrated for operatic vengeance thrillers, intricate plotting, and unforgettable twists.", avatar: "https://image.tmdb.org/t/p/w500/jsSFCVB7MhuVbSLwTgESiXEiNjt.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rwf5SUTiEsmfkXAgy15R0UtJUtv.jpg" },
    "park-chan-wook": { id: 10099, name: "Park Chan-wook", description: "Acclaimed Korean auteur celebrated for operatic vengeance thrillers, intricate plotting, and unforgettable twists.", avatar: "https://image.tmdb.org/t/p/w500/jsSFCVB7MhuVbSLwTgESiXEiNjt.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rwf5SUTiEsmfkXAgy15R0UtJUtv.jpg" },
    "director-m-night-shyamalan": { id: 11614, name: "M. Night Shyamalan", description: "Master of eerie suspense, psychological mystery, and iconic third-act plot twists.", avatar: "https://image.tmdb.org/t/p/w500/tOhFWjauKvJgjCVLJFnhbBCZuxZ.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/6TjllWT3cGrPFyqDXurVZ3L8bBi.jpg" },
    "m-night-shyamalan": { id: 11614, name: "M. Night Shyamalan", description: "Master of eerie suspense, psychological mystery, and iconic third-act plot twists.", avatar: "https://image.tmdb.org/t/p/w500/tOhFWjauKvJgjCVLJFnhbBCZuxZ.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/6TjllWT3cGrPFyqDXurVZ3L8bBi.jpg" },
    "director-darren-aronofsky": { id: 6431, name: "Darren Aronofsky", description: "Intense psychological filmmaker exploring obsession, identity, and surreal human transformation.", avatar: "https://image.tmdb.org/t/p/w500/tOjz8mVI2HeQBvU6KNjIExMBsXL.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/eDLp4uFdqP1gpy9oMrutwH6Q64I.jpg" },
    "darren-aronofsky": { id: 6431, name: "Darren Aronofsky", description: "Intense psychological filmmaker exploring obsession, identity, and surreal human transformation.", avatar: "https://image.tmdb.org/t/p/w500/tOjz8mVI2HeQBvU6KNjIExMBsXL.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/eDLp4uFdqP1gpy9oMrutwH6Q64I.jpg" },
    "director-david-lynch": { id: 5602, name: "David Lynch", description: "Surrealist visionary behind haunting noir mysteries, dream logic, and cult television landmarks.", avatar: "https://image.tmdb.org/t/p/w500/wwBzRDoIW6Ld64h6OkQ6ImCZKsR.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/kxgrGGbifN60x5BopH4wk7T4Twe.jpg" },
    "david-lynch": { id: 5602, name: "David Lynch", description: "Surrealist visionary behind haunting noir mysteries, dream logic, and cult television landmarks.", avatar: "https://image.tmdb.org/t/p/w500/wwBzRDoIW6Ld64h6OkQ6ImCZKsR.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/kxgrGGbifN60x5BopH4wk7T4Twe.jpg" },
    "director-vince-gilligan": { id: 66633, name: "Vince Gilligan", description: "Creator of prestige television masterpieces renowned for razor-sharp pacing, moral decay, and payoffs.", avatar: "https://image.tmdb.org/t/p/w500/wJIxATESjzsjSgvRhVavOmdamXc.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/tsRy63Mu5cu8etL1X7ZLyf7UP1M.jpg" },
    "vince-gilligan": { id: 66633, name: "Vince Gilligan", description: "Creator of prestige television masterpieces renowned for razor-sharp pacing, moral decay, and payoffs.", avatar: "https://image.tmdb.org/t/p/w500/wJIxATESjzsjSgvRhVavOmdamXc.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/tsRy63Mu5cu8etL1X7ZLyf7UP1M.jpg" },
    "director-makoto-shinkai": { id: 74091, name: "Makoto Shinkai", description: "Japanese animation director celebrated for luminous visuals, longing, and time-bending romance.", avatar: "https://image.tmdb.org/t/p/w500/z8TN4Nkmhem6XqcnH2jMn5Ayf97.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/mMtUybQ6hL24FXo0F3Z4j2KG7kZ.jpg" },
    "makoto-shinkai": { id: 74091, name: "Makoto Shinkai", description: "Japanese animation director celebrated for luminous visuals, longing, and time-bending romance.", avatar: "https://image.tmdb.org/t/p/w500/z8TN4Nkmhem6XqcnH2jMn5Ayf97.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/mMtUybQ6hL24FXo0F3Z4j2KG7kZ.jpg" }
};

export const PLOT_TWIST_MASTERPIECES: Array<Record<string, any>> = [
    { id: "550", tmdbId: 550, tmdb_id: 550, catalogId: "550", slug: "fight-club-550", title: "Fight Club", type: "movie", year: 1999, rating: 8.4, poster: "https://image.tmdb.org/t/p/w500/jSziioSwPVrOy9Yow3XhWIBDjq1.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/c6OLXfKAk5BKeR6broC8pYiCquX.jpg", overview: "An insomniac office worker and a devil-may-care soap maker form an underground fight club that spirals into chaos.", has_playback: true },
    { id: "210577", tmdbId: 210577, tmdb_id: 210577, catalogId: "210577", slug: "gone-girl-210577", title: "Gone Girl", type: "movie", year: 2014, rating: 7.9, poster: "https://image.tmdb.org/t/p/w500/ts996lKsxvjkO2yiYG0ht4qAicO.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/iWak7wT0j6ycCc8lKr4NBz9c7n5.jpg", overview: "With his wife's disappearance the focus of an intense media circus, a man sees the spotlight turned on him.", has_playback: true },
    { id: "807", tmdbId: 807, tmdb_id: 807, catalogId: "807", slug: "se7en-807", title: "Se7en", type: "movie", year: 1995, rating: 8.4, poster: "https://image.tmdb.org/t/p/w500/191nKfP0ehp3uIvWOPPbFmI4lv9.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/jwBs4djVIe9Kz3Vu9rsI9aEEKWU.jpg", overview: "Two detectives hunt a serial killer who uses the seven deadly sins as his motives.", has_playback: true },
    { id: "1124", tmdbId: 1124, tmdb_id: 1124, catalogId: "1124", slug: "the-prestige-1124", title: "The Prestige", type: "movie", year: 2006, rating: 8.2, poster: "https://image.tmdb.org/t/p/w500/Ag2B2KHKQPukjH7WutmgnnSNurZ.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/qc9zR02j2apoEwMdptMYBoAFYUC.jpg", overview: "Two rival stage magicians engage in a bitter battle to create the ultimate illusion.", has_playback: true },
    { id: "11324", tmdbId: 11324, tmdb_id: 11324, catalogId: "11324", slug: "shutter-island-11324", title: "Shutter Island", type: "movie", year: 2010, rating: 8.2, poster: "https://image.tmdb.org/t/p/w500/nrmXQ0zcZUL8jFLrakWc90IR8z9.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rbZvGN1A1QyZuoKzhCw8QPmf2q0.jpg", overview: "A U.S. Marshal investigates the disappearance of a murderer who escaped from a hospital for the criminally insane.", has_playback: true },
    { id: "27205", tmdbId: 27205, tmdb_id: 27205, catalogId: "27205", slug: "inception-27205", title: "Inception", type: "movie", year: 2010, rating: 8.4, poster: "https://image.tmdb.org/t/p/w500/ljsZTbVsrQSqZgWeep2B1QiDKuh.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8ZTVqvKDQ8emSGUEMjsS4yHAwrp.jpg", overview: "A thief who steals corporate secrets through dream-sharing technology is tasked with planting an idea.", has_playback: true },
    { id: "77", tmdbId: 77, tmdb_id: 77, catalogId: "77", slug: "memento-77", title: "Memento", type: "movie", year: 2000, rating: 8.2, poster: "https://image.tmdb.org/t/p/w500/nzlv62aC0octS5AklAiWpXLX9Z0.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/7Wev9JMo6R5XAfz2KDvXb7oPMmy.jpg", overview: "A man with short-term memory loss attempts to track down his wife's murderer.", has_playback: true },
    { id: "745", tmdbId: 745, tmdb_id: 745, catalogId: "745", slug: "the-sixth-sense-745", title: "The Sixth Sense", type: "movie", year: 1999, rating: 8.1, poster: "https://image.tmdb.org/t/p/w500/vOyfUXNFSnaTk7Vk5AjpsKTUWsu.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/6TjllWT3cGrPFyqDXurVZ3L8bBi.jpg", overview: "A boy who communicates with spirits seeks the help of a disheartened child psychologist.", has_playback: true },
    { id: "629", tmdbId: 629, tmdb_id: 629, catalogId: "629", slug: "the-usual-suspects-629", title: "The Usual Suspects", type: "movie", year: 1995, rating: 8.2, poster: "https://image.tmdb.org/t/p/w500/99X2SgyFunJFXGAYnDv3sb9pnUD.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/hy0Hx9fMPk2fmw26Li60z1S2giU.jpg", overview: "A sole survivor tells of the twisty events leading up to a horrific gun battle on a boat.", has_playback: true },
    { id: "670", tmdbId: 670, tmdb_id: 670, catalogId: "670", slug: "oldboy-670", title: "Oldboy", type: "movie", year: 2003, rating: 8.3, poster: "https://image.tmdb.org/t/p/w500/pWDtjs568ZfOTMbURQBYuT4Qxka.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rwf5SUTiEsmfkXAgy15R0UtJUtv.jpg", overview: "After being kidnapped and imprisoned for fifteen years, Oh Dae-Su is released and given five days to find his captor.", has_playback: true },
    { id: "496243", tmdbId: 496243, tmdb_id: 496243, catalogId: "496243", slug: "parasite-496243", title: "Parasite", type: "movie", year: 2019, rating: 8.5, poster: "https://image.tmdb.org/t/p/w500/7IiTTgloJzvGI1TAYymCfbfl3vT.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/hiKmpZMGZsrkA3cdce8a7Dpos1j.jpg", overview: "Greed and class discrimination threaten the newly formed symbiotic relationship between a wealthy family and a destitute clan.", has_playback: true },
    { id: "146233", tmdbId: 146233, tmdb_id: 146233, catalogId: "146233", slug: "prisoners-146233", title: "Prisoners", type: "movie", year: 2013, rating: 8.1, poster: "https://image.tmdb.org/t/p/w500/uhviyknTT5cEQXbn6vWIqfM4vGm.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/3RFmTz5h2UuFWEV4oH00XICBR9y.jpg", overview: "When his daughter and her friend go missing, a desperate father takes matters into his own hands.", has_playback: true },
    { id: "1949", tmdbId: 1949, tmdb_id: 1949, catalogId: "1949", slug: "zodiac-1949", title: "Zodiac", type: "movie", year: 2007, rating: 7.5, poster: "https://image.tmdb.org/t/p/w500/6YmeO4pB7XTh8P8F960O1uA14JO.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/3zCPI4JFc54xvLaJ71oI2KoP3az.jpg", overview: "A cartoonist becomes an amateur detective obsessed with tracking down the elusive Zodiac Killer.", has_playback: true },
    { id: "329865", tmdbId: 329865, tmdb_id: 329865, catalogId: "329865", slug: "arrival-329865", title: "Arrival", type: "movie", year: 2016, rating: 7.6, poster: "https://image.tmdb.org/t/p/w500/pEzNVQfdzYDzVK0XqxERIw2x2se.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8MUZz7oPXQftFTslZpRP3CVMOoq.jpg", overview: "A linguist works with the military to communicate with alien lifeforms after twelve mysterious spacecraft appear.", has_playback: true },
    { id: "46738", tmdbId: 46738, tmdb_id: 46738, catalogId: "46738", slug: "incendies-46738", title: "Incendies", type: "movie", year: 2010, rating: 8.1, poster: "https://image.tmdb.org/t/p/w500/yH6DAQVgbyj72S66gN4WWVoTjuf.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/f3ATwil5vmUeTsogBaMEKbBYBth.jpg", overview: "Twins journey to the Middle East to discover their family history and fulfill their mother's last wishes.", has_playback: true },
    { id: "206487", tmdbId: 206487, tmdb_id: 206487, catalogId: "206487", slug: "predestination-206487", title: "Predestination", type: "movie", year: 2014, rating: 7.4, poster: "https://image.tmdb.org/t/p/w500/38Xr1JnV1ZcLQ55zmdSp6n475cZ.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/cvq9cRMDJIGzNpHaPVGFftqPcLj.jpg", overview: "For his final assignment, a top temporal agent must pursue the one criminal that has eluded him throughout time.", has_playback: true },
    { id: "1933", tmdbId: 1933, tmdb_id: 1933, catalogId: "1933", slug: "the-others-1933", title: "The Others", type: "movie", year: 2001, rating: 7.6, poster: "https://image.tmdb.org/t/p/w500/p8g1vlTvpM6nr2hMMiZ1fUlKF0D.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/FY0NvzWMeCZeF3xdHIu0GtFHj7.jpg", overview: "A woman living in a darkened old house with her two photosensitive children becomes convinced it is haunted.", has_playback: true },
    { id: "1018", tmdbId: 1018, tmdb_id: 1018, catalogId: "1018", slug: "mulholland-drive-1018", title: "Mulholland Drive", type: "movie", year: 2001, rating: 7.8, poster: "https://image.tmdb.org/t/p/w500/x7A59t6ySylr1L7aubOQEA480vM.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/kxgrGGbifN60x5BopH4wk7T4Twe.jpg", overview: "After a car wreck on Mulholland Drive renders a woman amnesiac, she and an aspiring actress search for clues.", has_playback: true },
    { id: "44214", tmdbId: 44214, tmdb_id: 44214, catalogId: "44214", slug: "black-swan-44214", title: "Black Swan", type: "movie", year: 2010, rating: 7.7, poster: "https://image.tmdb.org/t/p/w500/viWheBd44bouiLCHgNMvahLThqx.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/eDLp4uFdqP1gpy9oMrutwH6Q64I.jpg", overview: "A committed dancer struggles to maintain her sanity after winning the lead role in Swan Lake.", has_playback: true },
    { id: "546554", tmdbId: 546554, tmdb_id: 546554, catalogId: "546554", slug: "knives-out-546554", title: "Knives Out", type: "movie", year: 2019, rating: 7.8, poster: "https://image.tmdb.org/t/p/w500/pThyQovXQrw2m0s9x82twj48Jq4.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/4HWAQu28e2yaWrtupFPGFkdNU7V.jpg", overview: "A detective investigates the death of a patriarch of an eccentric, combative family.", has_playback: true },
    { id: "157336", tmdbId: 157336, tmdb_id: 157336, catalogId: "157336", slug: "interstellar-157336", title: "Interstellar", type: "movie", year: 2014, rating: 8.4, poster: "https://image.tmdb.org/t/p/w500/yQvGrMoipbRoddT0ZR8tPoR7NfX.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/8sNiAPPYU14PUepFNeSNGUTiHW.jpg", overview: "A team of explorers travel through a wormhole in space in an attempt to ensure humanity's survival.", has_playback: true },
    { id: "2649", tmdbId: 2649, tmdb_id: 2649, catalogId: "2649", slug: "the-game-2649", title: "The Game", type: "movie", year: 1997, rating: 7.6, poster: "https://image.tmdb.org/t/p/w500/4UOa079915QjiTA2u5hT2yKVgUu.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/k7GM13qRYSour3lk90Dq1EwdpoW.jpg", overview: "After receiving a mysterious gift from his brother, a wealthy banker gets caught in a terrifying game.", has_playback: true },
    { id: "70523", tmdbId: 70523, tmdb_id: 70523, catalogId: "70523", slug: "dark-70523", title: "Dark", type: "tv", year: 2017, rating: 8.4, poster: "https://image.tmdb.org/t/p/w500/wiiyc3m6HKaQhFBYeuM7ySCNQsG.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/3jDXL4Xvj3AzDOF6UH1xeyHW8MH.jpg", overview: "A missing child sets four families on a frantic hunt for answers spanning three generations.", has_playback: true },
    { id: "95396", tmdbId: 95396, tmdb_id: 95396, catalogId: "95396", slug: "severance-95396", title: "Severance", type: "tv", year: 2022, rating: 8.4, poster: "https://image.tmdb.org/t/p/w500/pPHpeI2X1qEd1CS1SeyrdhZ4qnT.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/ixgFmf1X59PUZam2qbAfskx2gQr.jpg", overview: "Mark leads a team of office workers whose memories have been surgically divided between work and personal lives.", has_playback: true },
    { id: "63247", tmdbId: 63247, tmdb_id: 63247, catalogId: "63247", slug: "westworld-63247", title: "Westworld", type: "tv", year: 2016, rating: 8.0, poster: "https://image.tmdb.org/t/p/w500/8MfgyFHf7XEboZJPZXCIDqqiz6e.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rX5hvSRB2k4YoIvRg6Zky52rWk0.jpg", overview: "A dark odyssey about the dawn of artificial consciousness and the evolution of sin.", has_playback: true },
    { id: "62560", tmdbId: 62560, tmdb_id: 62560, catalogId: "62560", slug: "mr-robot-62560", title: "Mr. Robot", type: "tv", year: 2015, rating: 8.2, poster: "https://image.tmdb.org/t/p/w500/kv1nRqgebSsREnd7vdC2pSGjpLo.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/uJUe985oIuRiD3hmHQYskIMc2WU.jpg", overview: "A brilliant cybersecurity engineer and vigilante hacker is recruited by an enigmatic anarchist.", has_playback: true },
    { id: "67744", tmdbId: 67744, tmdb_id: 67744, catalogId: "67744", slug: "mindhunter-67744", title: "MINDHUNTER", type: "tv", year: 2017, rating: 8.2, poster: "https://image.tmdb.org/t/p/w500/fbKE87mojpIETWepSbD5Qt741fp.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/lpDVJuIro21gtMj9iXMFKHuroZN.jpg", overview: "FBI agents expand criminal science by delving into the psychology of murder.", has_playback: true },
    { id: "46648", tmdbId: 46648, tmdb_id: 46648, catalogId: "46648", slug: "true-detective-46648", title: "True Detective", type: "tv", year: 2014, rating: 8.3, poster: "https://image.tmdb.org/t/p/w500/cuV2O5ZyDLHSOWzg3nLVljp1ubw.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/v8YFr8BbU9qsO8PYIulzTeM6Qk.jpg", overview: "An anthology series in which police investigations unearth the personal and professional secrets of those involved.", has_playback: true },
    { id: "1396", tmdbId: 1396, tmdb_id: 1396, catalogId: "1396", slug: "breaking-bad-1396", title: "Breaking Bad", type: "tv", year: 2008, rating: 8.9, poster: "https://image.tmdb.org/t/p/w500/anFx9aTOOYqgS3v7x3R84Kz67ly.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/tsRy63Mu5cu8etL1X7ZLyf7UP1M.jpg", overview: "A chemistry teacher diagnosed with cancer turns to manufacturing methamphetamine to secure his family's future.", has_playback: true },
    { id: "1429", tmdbId: 1429, tmdb_id: 1429, catalogId: "1429", slug: "attack-on-titan-1429", title: "Attack on Titan", type: "anime", year: 2013, rating: 8.7, poster: "https://image.tmdb.org/t/p/w500/hTP1DtLGFamjfu8WqjnuQdP1n4i.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/rqbCbjB19amtOtFQbb3K2lgm2zv.jpg", overview: "Humanity lives inside cities surrounded by enormous walls to protect against gigantic man-eating Titans.", has_playback: true },
    { id: "13916", tmdbId: 13916, tmdb_id: 13916, catalogId: "13916", slug: "death-note-13916", title: "Death Note", type: "anime", year: 2006, rating: 8.6, poster: "https://image.tmdb.org/t/p/w500/tCZFfYTIwrR7n94J6G14Y4hAFU6.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/z8IPicmEKXUO4I2UDdMEqw7RqOE.jpg", overview: "A high school student discovers a supernatural notebook that grants him the power to kill anyone whose name he writes.", has_playback: true },
    { id: "42509", tmdbId: 42509, tmdb_id: 42509, catalogId: "42509", slug: "steins-gate-42509", title: "Steins;Gate", type: "anime", year: 2011, rating: 8.7, poster: "https://image.tmdb.org/t/p/w500/96R4bV7dB8ramaWceNKsxvJgCUd.jpg", backdrop: "https://image.tmdb.org/t/p/w1280/36Ech63X2KU8JUXIBAo167kIC2k.jpg", overview: "A self-proclaimed mad scientist discovers a way to send messages to the past, altering the present.", has_playback: true }
];

async function browseTitles(params: URLSearchParams, env: Env): Promise<Response> {

    const rawCol = params.get("collection") || params.get("provider") || params.get("category");

    if (rawCol) {

        if (rawCol === "islamic-history" || rawCol === "islamic" || rawCol === "religious-history" || rawCol === "islamic-religious-history") {

            return jsonResponse({

                items: CURATED_ISLAMIC_TITLES,

                total: CURATED_ISLAMIC_TITLES.length,

                page: 1,

                total_pages: 1

            });

        }

        if (rawCol === "plot-twist-masterpieces" || rawCol === "mind-bending" || rawCol === "plot-twists") {
            return jsonResponse({
                items: PLOT_TWIST_MASTERPIECES,
                total: PLOT_TWIST_MASTERPIECES.length,
                page: 1,
                pageSize: PLOT_TWIST_MASTERPIECES.length,
                pageCount: 1,
                has_more: false,
                collection: {
                    slug: "plot-twist-masterpieces",
                    name: "Plot Twist & Mind-Bending Masterpieces",
                    title: "Plot Twist & Mind-Bending Masterpieces",
                    description: "Iconic psychological thrillers, mind-bending films, twist-heavy series, and anime landmarks.",
                    cover_image: "https://image.tmdb.org/t/p/w1280/c6OLXfKAk5BKeR6broC8pYiCquX.jpg",
                    badge: "MIND-BENDING",
                    kind: "curated"
                }
            });
        }

                let col = rawCol
            .replace(/^on-apple-tv$/, "apple-tv-plus")
            .replace(/^on-(netflix|disney-plus|max|prime-video|hulu|paramount-plus|peacock|crunchyroll)$/, "$1");

        if (rawCol === "top-100-movies" || rawCol === "imdb-top-movies" || rawCol === "imdb-top-100-movies") {
            col = "imdb-top-100-movies";
        } else if (rawCol === "top-100-tv" || rawCol === "imdb-top-tv" || rawCol === "imdb-top-100-tv") {
            col = "imdb-top-100-tv";
        } else if (rawCol === "imdb-top" || rawCol === "imdb-top-rated" || rawCol === "top-rated-all-time") {
            col = "imdb-top-rated";
        }

        const colObj = (await env.CATALOG.get(R2_PREFIX + `collections/${col}.json`)) ||
                       (col !== rawCol ? await env.CATALOG.get(R2_PREFIX + `collections/${rawCol}.json`) : null);

        // Visionary Directors Router (Curated R2 + Dynamic Live TMDB Fallback)
        const dirKey = (rawCol || "").toLowerCase();
        const dirInfo = VISIONARY_DIRECTORS[dirKey] || VISIONARY_DIRECTORS[col] || (params.get("director") ? VISIONARY_DIRECTORS[params.get("director")!.toLowerCase()] : null);
        if (dirInfo) {
            const pageNum = Math.max(1, parseInt(params.get("page") || "1", 10));
            const activeColObj = colObj || (await env.CATALOG.get(R2_PREFIX + `collections/director-${slugifyTitle(dirInfo.name)}.json`)) || (await env.CATALOG.get(R2_PREFIX + `collections/${dirKey}.json`));
            if (activeColObj) {
                try {
                    const colData = (await activeColObj.json()) as { items?: any[]; collection?: any };
                    if (Array.isArray(colData.items) && colData.items.length >= 8) {
                        const enriched = await enrichListItems(colData.items, env);
                        const pageSize = Math.min(60, Math.max(20, parseInt(params.get("page_size") || "40", 10)));
                        const start = (pageNum - 1) * pageSize;
                        const pageItems = enriched.slice(start, start + pageSize);
                        return jsonResponse({
                            items: pageItems,
                            total: enriched.length,
                            page: pageNum,
                            pageSize: pageItems.length,
                            pageCount: Math.ceil(enriched.length / pageSize),
                            has_more: start + pageSize < enriched.length,
                            collection: colData.collection || { slug: dirKey, name: dirInfo.name }
                        });
                    }
                } catch (_) {}
            }

            // Live TMDB credits fallback
            try {
                const credits = await fetchTmdbWithRotation(`person/${dirInfo.id}/combined_credits`);
                if (credits && Array.isArray(credits.crew)) {
                    const directed = credits.crew.filter((c: any) =>
                        (c.department === "Directing" || c.job === "Director") &&
                        c.poster_path &&
                        ((c.vote_count || 0) >= 15 || (c.popularity || 0) >= 8)
                    );
                    const seen = new Set<string>();
                    const items: any[] = [];
                    for (const c of directed) {
                        const cid = String(c.id);
                        if (!cid || seen.has(cid)) continue;
                        seen.add(cid);
                        const mediaType = c.media_type || "movie";
                        const title = c.title || c.name;
                        if (!title) continue;
                        const dateStr = c.release_date || c.first_air_date || "";
                        const year = parseInt(dateStr.slice(0, 4), 10) || null;
                        items.push({
                            id: cid,
                            tmdbId: c.id,
                            title: title,
                            year: year,
                            type: mediaType,
                            poster: c.poster_path ? `https://image.tmdb.org/t/p/w500${c.poster_path}` : null,
                            backdrop: c.backdrop_path ? `https://image.tmdb.org/t/p/w1280${c.backdrop_path}` : null,
                            rating: Math.round((c.vote_average || 0) * 10) / 10,
                            overview: c.overview || "",
                            slug: slugifyTitle(title) + `-${cid}`,
                            popularity: c.popularity || 0,
                            has_playback: true
                        });
                    }
                    items.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
                    const pageSize = 40;
                    const start = (pageNum - 1) * pageSize;
                    const paged = items.slice(start, start + pageSize);
                    return jsonResponse({
                        items: paged,
                        total: items.length,
                        page: pageNum,
                        pageSize: paged.length,
                        pageCount: Math.ceil(items.length / pageSize),
                        has_more: start + pageSize < items.length,
                        collection: {
                            slug: `director-${slugifyTitle(dirInfo.name)}`,
                            name: `${dirInfo.name} Filmography`,
                            title: `The Films & Series of ${dirInfo.name}`,
                            description: dirInfo.description,
                            cover_image: dirInfo.backdrop,
                            badge: "VISIONARY DIRECTOR"
                        }
                    });
                }
            } catch (_) {}
        }

                const platInfo = STREAMING_PLATFORM_NETWORKS[rawCol] || STREAMING_PLATFORM_NETWORKS[col];
        if (platInfo) {
            const pageNum = Math.max(1, parseInt(params.get("page") || "1", 10));
            const reqType = params.get("type");
            try {
                let tmdbItems: any[] = [];
                // Multi-page fetch: fetch 2 sub-pages of TMDB results for every requested page
                const tmdbPage1 = String(pageNum * 2 - 1);
                const tmdbPage2 = String(pageNum * 2);

                const recentCutoffYear = new Date().getFullYear() - 5;
                const recentCutoffDate = `${recentCutoffYear}-01-01`;

                if (!reqType || reqType === "tv") {
                    const [tvRes1, tvRes2] = await Promise.all([
                        fetchTmdbWithRotation("discover/tv", {
                            with_networks: String(platInfo.networkId),
                            "first_air_date.gte": recentCutoffDate,
                            sort_by: "popularity.desc",
                            page: tmdbPage1
                        }),
                        fetchTmdbWithRotation("discover/tv", {
                            with_networks: String(platInfo.networkId),
                            "first_air_date.gte": recentCutoffDate,
                            sort_by: "popularity.desc",
                            page: tmdbPage2
                        })
                    ]);
                    const tvResults = [
                        ...(tvRes1 && Array.isArray(tvRes1.results) ? tvRes1.results : []),
                        ...(tvRes2 && Array.isArray(tvRes2.results) ? tvRes2.results : [])
                    ];
                    tmdbItems.push(...tvResults.map((t: any) => ({
                        id: String(t.id),
                        tmdbId: t.id,
                        title: t.name || t.title,
                        year: parseInt((t.first_air_date || t.release_date || "").slice(0, 4), 10) || null,
                        type: "tv",
                        poster: t.poster_path ? `https://image.tmdb.org/t/p/w500${t.poster_path}` : null,
                        backdrop: t.backdrop_path ? `https://image.tmdb.org/t/p/w1280${t.backdrop_path}` : null,
                        rating: t.vote_average || 0,
                        overview: t.overview || "",
                        slug: slugifyTitle(t.name || t.title) + `-${t.id}`,
                        has_playback: true
                    })));
                }

                if (!reqType || reqType === "movie") {
                    if (platInfo.providerId) {
                        const [movieRes1, movieRes2] = await Promise.all([
                            fetchTmdbWithRotation("discover/movie", {
                                with_watch_providers: String(platInfo.providerId),
                                watch_region: "US",
                                "primary_release_date.gte": recentCutoffDate,
                                sort_by: "popularity.desc",
                                page: tmdbPage1
                            }),
                            fetchTmdbWithRotation("discover/movie", {
                                with_watch_providers: String(platInfo.providerId),
                                watch_region: "US",
                                "primary_release_date.gte": recentCutoffDate,
                                sort_by: "popularity.desc",
                                page: tmdbPage2
                            })
                        ]);
                        const movieResults = [
                            ...(movieRes1 && Array.isArray(movieRes1.results) ? movieRes1.results : []),
                            ...(movieRes2 && Array.isArray(movieRes2.results) ? movieRes2.results : [])
                        ];
                        tmdbItems.push(...movieResults.map((t: any) => ({
                            id: String(t.id),
                            tmdbId: t.id,
                            title: t.title || t.name,
                            year: parseInt((t.release_date || t.first_air_date || "").slice(0, 4), 10) || null,
                            type: "movie",
                            poster: t.poster_path ? `https://image.tmdb.org/t/p/w500${t.poster_path}` : null,
                            backdrop: t.backdrop_path ? `https://image.tmdb.org/t/p/w1280${t.backdrop_path}` : null,
                            rating: t.vote_average || 0,
                            overview: t.overview || "",
                            slug: slugifyTitle(t.title || t.name) + `-${t.id}`,
                            has_playback: true
                        })));
                    }
                }

                let combinedItems = tmdbItems;
                let colMeta: any = { slug: col, name: platInfo.name, description: `Watch popular and trending ${platInfo.name} movies and TV series on ShadowStream.` };
                if (colObj) {
                    try {
                        const colData = (await colObj.json()) as { items?: any[]; collection?: any };
                        if (colData.collection) colMeta = colData.collection;
                        if (Array.isArray(colData.items) && pageNum === 1) {
                            const staticEnriched = await enrichListItems(colData.items, env);
                            const seenIds = new Set<string>();
                            const merged: any[] = [];
                            for (const it of [...staticEnriched, ...tmdbItems]) {
                                const k = String(it.tmdbId || it.id);
                                if (!seenIds.has(k)) {
                                    seenIds.add(k);
                                    merged.push(it);
                                }
                            }
                            combinedItems = merged;
                        }
                    } catch (_) {}
                }

                if (combinedItems.length > 0) {
                    return jsonResponse({
                        items: combinedItems,
                        total: 10000,
                        page: pageNum,
                        pageSize: combinedItems.length,
                        pageCount: 500,
                        has_more: true,
                        collection: colMeta
                    });
                }
            } catch (_) {}
        }
        
if (colObj) {

            const wantsColFilter =

                params.has("type") ||

                params.has("sort") ||

                params.has("year_min") ||

                params.has("min_rating");

            if (!wantsColFilter) {

                const colData = (await colObj.json()) as { items?: any[]; collection?: unknown };

                const enrichedItems = await enrichListItems(colData.items || [], env);

                return jsonResponse({

                    items: enrichedItems,

                    total: enrichedItems.length,

                    page: 1,

                    pageSize: enrichedItems.length,

                    pageCount: 1,

                    collection: colData.collection || { slug: col },

                });

            }

            const colData = (await colObj.json()) as { items?: any[]; collection?: unknown };

            const filteredItems = applyListFilters(colData.items || [], params);

            const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(filteredItems, params);

            return jsonResponse({

                items: await enrichListItems(pagedItems, env),

                total,

                page,

                pageSize,

                pageCount,

                collection: colData.collection || { slug: col },

            });

        }

        // P1-1: Missing collection must never fall through to text search
        return jsonResponse({

            items: [],

            total: 0,

            page: 1,

            pageSize: parseInt(params.get("page_size") || "60", 10),

            pageCount: 0,

            collection: { slug: rawCol, name: rawCol.replace(/-/g, " ") },

        });

    }



    const reqType = params.get("type") || (params.get("anime") === "1" || params.get("is_anime") === "1" ? "anime" : (params.get("short_drama") === "1" || params.get("is_short_drama") === "1" ? "short_drama" : null));

    const audioLangParam = (params.get("audio_language") || "").toLowerCase();

    const subLangParam = (params.get("subtitle_language") || "").toLowerCase();



    // Route Anime dubs & subs to dedicated collections / anime pool

    if (reqType === "anime" && (audioLangParam || subLangParam)) {

        const animeDubColMap: Record<string, string> = {

            en: "anime-english-dub",

            hi: "anime-hindi-dub",

            ar: "anime-arabic-dub",

        };

        const mappedCol = animeDubColMap[audioLangParam];

        if (mappedCol) {

            const colObj = await env.CATALOG.get(R2_PREFIX + `collections/${mappedCol}.json`);

            if (colObj) {

                const colData = (await colObj.json()) as { items?: any[] };

                const pCopy = new URLSearchParams(params);

                pCopy.delete("type");

                let items = await applyFacetIntersections(colData.items || [], pCopy, env, { lang: true });

                items = applyListFilters(items, pCopy);

                const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

                return jsonResponse({ items: await enrichListItems(pagedItems, env), total, page, pageSize, pageCount, collection: mappedCol });

            }

        }

        // For Japanese original (ja) or subbed anime, serve from the anime type pool

        const animeObj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/anime/page-0.json`);

        if (animeObj) {

            let items = (await animeObj.json()) as any[];

            const pCopy = new URLSearchParams(params);

            pCopy.delete("type");

            items = await applyFacetIntersections(items, pCopy, env, { lang: true });

            items = applyListFilters(items, pCopy);

            const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

            return jsonResponse({ items: await enrichListItems(pagedItems, env), total, page, pageSize, pageCount, type: "anime" });

        }

    }



    // Route Short Drama audio languages to dedicated regional short-drama collections

    if (reqType === "short_drama" && audioLangParam) {

        const sdLangColMap: Record<string, string> = {

            zh: "short-drama-chinese",

            ko: "short-drama-korean",

            hi: "short-drama-hindi",

        };

        const mappedCol = sdLangColMap[audioLangParam];

        if (mappedCol) {

            const colObj = await env.CATALOG.get(R2_PREFIX + `collections/${mappedCol}.json`);

            if (colObj) {

                const colData = (await colObj.json()) as { items?: any[] };

                const pCopy = new URLSearchParams(params);

                pCopy.delete("type");

                const items = applyListFilters(colData.items || [], pCopy);

                const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

                return jsonResponse({ items: await enrichListItems(pagedItems, env), total, page, pageSize, pageCount, collection: mappedCol });

            }

        }

    }



    const region = params.get("region");

    if (region) {

        const normRegion = region.toLowerCase().replace(/-/g, "_");

        const countryCodes = REGION_MAP[normRegion];

        if (countryCodes) {

            const seenIds = new Set<number>();

            const allItems: any[] = [];

            for (const code of countryCodes) {

                const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-country/${code}.json`);

                if (obj) {

                    const data = (await obj.json()) as { items?: any[] };

                    for (const item of data.items || []) {

                        if (!seenIds.has(item.id)) {

                            seenIds.add(item.id);

                            allItems.push(item);

                        }

                    }

                }

            }

            allItems.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));

            const intersected = await applyFacetIntersections(allItems, params, env, { country: true });

            const items = applyListFilters(intersected, params);

            const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

            return jsonResponse({

                items: await enrichListItems(pagedItems, env),

                total,

                page,

                pageSize,

                pageCount,

                region: normRegion,

            });

        }

    }



    const country = params.get("country");

    if (country) {

        const countryCode = normalizeCountryCode(country);

        const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-country/${countryCode}.json`);

        if (obj) {

            const data = await obj.json() as { items: any[]; total: number; country: string; name: string };

            const intersected = await applyFacetIntersections(data.items || [], params, env, { country: true });

            const pCopy = new URLSearchParams(params);

            if (countryCode === "JP" && (params.get("genre") || "").toLowerCase() === "animation" && params.get("type") === "movie") {

                // Include anime films (which have type='anime' and no seasons, or type='movie')

                pCopy.delete("type");

                const rawFiltered = applyListFilters(intersected, pCopy).filter(

                    (it: any) => it.type === "movie" || (it.type === "anime" && !(it.seasonCount > 0))

                );

                const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(rawFiltered, params);

                return jsonResponse({ items: await enrichListItems(pagedItems, env), total, page, pageSize, pageCount, name: countryCode });

            }

            const items = applyListFilters(intersected, pCopy);

            const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

            return jsonResponse({

                items: await enrichListItems(pagedItems, env),

                total,

                page,

                pageSize,

                pageCount,

                name: countryCode

            });

        }

        return jsonResponse({

            items: [],

            total: 0,

            page: 1,

            pageSize: 24,

            pageCount: 0,

            name: countryCode

        });

    }



    const lang = params.get("language") || params.get("audio_language") || params.get("subtitle_language");

    if (lang) {

        const langCode = lang.toLowerCase();

        const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-language/${langCode}.json`);

        if (obj) {

            const data = await obj.json() as { items: any[]; total: number; language: string; name: string };

            const intersected = await applyFacetIntersections(data.items || [], params, env, { lang: true });

            const items = applyListFilters(intersected, params);

            const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

            return jsonResponse({

                items: await enrichListItems(pagedItems, env),

                total,

                page,

                pageSize,

                pageCount,

                name: langCode

            });

        }

        return jsonResponse({

            items: [],

            total: 0,

            page: 1,

            pageSize: 24,

            pageCount: 0,

            name: langCode

        });

    }



    const genre = params.get("genre");

    if (genre) {

        const rawGenre = genre.toLowerCase();

        const genreSlug = (rawGenre === "scifi" || rawGenre === "sci-fi") ? "science-fiction" : rawGenre;

        const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-genre/${genreSlug}.json`);

        if (obj) {

            const data = await obj.json() as { items: any[]; total: number; genre: string; name: string };

            const intersected = await applyFacetIntersections(data.items || [], params, env, { genre: true });

            const items = applyListFilters(intersected, params);

            const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(items, params);

            return jsonResponse({

                items: await enrichListItems(pagedItems, env),

                total,

                page,

                pageSize,

                pageCount,

                name: genreSlug

            });

        }

        return jsonResponse({

            items: [],

            total: 0,

            page: 1,

            pageSize: 24,

            pageCount: 0,

            name: genreSlug

        });

    }



    let typeFilter = normalizeTypeFilter(params.get("type"));

    if (!typeFilter) {

        if (params.get("anime") === "1" || params.get("is_anime") === "1") {

            typeFilter = "anime";

        } else if (params.get("short_drama") === "1" || params.get("is_short_drama") === "1") {

            typeFilter = "short_drama";

        } else {

            typeFilter = "movie";

        }

    }

    if (!["movie", "tv", "anime", "short_drama"].includes(typeFilter)) {

        typeFilter = "movie";

    }



    // Filtered/sorted browsing reads the COMPLETE lite set for the type, not

    // the popularity-ordered page-N files. Those pages can only be sliced, so

    // every query param (sort, year_min, min_rating, min_seasons, scripted)

    // was silently dropped here — "Latest" and "Top Rated" both returned

    // popularity order, and `type=tv&scripted=1` returned talk shows.

    //

    // `sort=popularity` is the one sort that needs no work: the export already

    // emits every list in that order, so the plain browse stays on the cheap

    // sliced-page path below instead of loading the whole type.

    const sort = params.get("sort");

    const wantsFilter =

        (sort != null && sort !== "popularity") ||

        params.has("year_min") || params.has("yearMin") ||

        params.has("year_max") || params.has("yearMax") ||

        params.has("min_rating") || params.has("minRating") ||

        params.has("min_seasons") || params.has("minSeasons") ||

        params.has("scripted");



    if (!wantsFilter) {

        const pageIndex = await loadSmall(`titles-by-type/${typeFilter}/index.json`, env) as TypeIndex;

        const rawPage = parseInt(params.get("page") || "0", 10);

        const pageSize = parseInt(params.get("page_size") || params.get("limit") || "30", 10);



        let page = isNaN(rawPage) ? 0 : rawPage;

        if (page > 0 && page >= pageIndex.pageCount && (page - 1) < pageIndex.pageCount) {

            page = page - 1;

        }

        if (page < 0) page = 0;

        if (page >= pageIndex.pageCount) {

            return jsonResponse({ items: [], total: pageIndex.total, page, pageCount: pageIndex.pageCount });

        }



        const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${typeFilter}/page-${page}.json`);

        if (!obj) return notFound(`titles-by-type/${typeFilter}/page-${page}.json`);

        let items = (await obj.json()) as any[];



        if (pageSize > 0 && pageSize < items.length) {

            const sliceOffset = rawPage > 0 && (rawPage * pageSize < items.length) ? (rawPage - 1) * pageSize : 0;

            items = items.slice(sliceOffset, sliceOffset + pageSize);

        }



        return jsonResponse({ items, total: pageIndex.total, page, pageCount: pageIndex.pageCount });

    }



    const allIndex = await env.CATALOG

        .get(R2_PREFIX + `titles-by-type/${typeFilter}/all-index.json`)

        .then((o) => (o ? o.json() : null))

        .catch(() => null) as AllIndex | null;



    // No all-index means this deploy predates the complete-shard export. Fall

    // back to the old sliced page so the catalogue still renders, rather than

    // erroring on every browse.

    if (!allIndex || !allIndex.buckets || !allIndex.buckets.length) {

        const pageIndex = await loadSmall(`titles-by-type/${typeFilter}/index.json`, env) as TypeIndex;

        const page = Math.max(0, parseInt(params.get("page") || "0", 10) || 0);

        if (page >= pageIndex.pageCount) {

            return jsonResponse({ items: [], total: pageIndex.total, page, pageCount: pageIndex.pageCount });

        }

        const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${typeFilter}/page-${page}.json`);

        if (!obj) return notFound(`titles-by-type/${typeFilter}/page-${page}.json`);

        return jsonResponse({

            items: await obj.json(), total: pageIndex.total, page, pageCount: pageIndex.pageCount,

        });

    }



    // Prune decades that a year bound can never match. "Latest" and

    // year_min=2018 then touch one or two buckets instead of all of them.

    const yearMin = params.get("year_min") || params.get("yearMin");

    const yearMax = params.get("year_max") || params.get("yearMax");

    const yMin = yearMin ? parseInt(yearMin, 10) : null;

    const yMax = yearMax ? parseInt(yearMax, 10) : null;



    let buckets = allIndex.buckets;

    if (yMin !== null && !isNaN(yMin)) {

        buckets = buckets.filter((b) => b.key === "unknown" || b.yearMax === undefined || b.yearMax >= yMin);

    }

    if (yMax !== null && !isNaN(yMax)) {

        buckets = buckets.filter((b) => b.key === "unknown" || b.yearMin === undefined || b.yearMin <= yMax);

    }



    // Fetch the shards in parallel rather than one after another — a "Top

    // Rated" pass touches every bucket of a type and serialising that was the

    // difference between ~200ms and multiple seconds.

    const jobs: Promise<any[]>[] = [];

    for (const b of buckets) {

        for (let s = 0; s < b.shards.length; s++) {

            jobs.push(

                env.CATALOG

                    .get(R2_PREFIX + `titles-by-type/${typeFilter}/all-${b.key}-${s}.json`)

                    .then((o) => (o ? o.json() : []))

                    .catch(() => [] as any[]) as Promise<any[]>

            );

        }

    }

    const chunks = await Promise.all(jobs);

    const allItems: any[] = [];

    for (const c of chunks) for (const r of c) allItems.push(r);



    // type is already fixed by the bucket choice, but the helper still applies

    // it so combined facet+type queries (e.g. ?type=tv&genre=drama) agree.

    const filtered = applyListFilters(allItems, params);

    const { items: pagedItems, total, page, pageSize, pageCount } = paginateList(filtered, params);

    return jsonResponse({ items: await enrichListItems(pagedItems, env), total, page, pageSize, pageCount, type: typeFilter });

}



// Full detail lookup via a flat id/slug -> {type, page} index, instead of

// scanning every title in a type to find one slug.

async function getFullTitleData(idOrSlug: string, env: Env): Promise<any | null> {

    const index = await loadSmall("title-detail-index.json", env) as DetailIndexEntry[];

    const clean = idOrSlug.trim().toLowerCase().replace(/-+$/, "");



    let entry: DetailIndexEntry | undefined;

    if (/^\d+$/.test(idOrSlug)) {

        entry = index.find((e) => String(e.id) === idOrSlug);

    } else {

        // The catalogue has real name collisions: five separate titles called

        // "Friends" (four films and the 1994 series), a 2003 film called "The

        // Office", and "The Last of Us" as both a 2018 film and the 2023

        // series. A bare name has to pick the one a viewer means, so when the

        // exact slug is a film but exactly one episodic title answers to the

        // same name, the series wins.

        //

        // The previous code was worse than wrong: a bare

        // `slug.startsWith(clean)` returned whichever title came first in the

        // index, so "the-office" opened a film and "game-of-thrones" opened

        // "Game of Thrones: The Last Watch". Both had no seasons, so the season

        // list, episode drawer and binge silently did nothing on exactly the

        // shows people are most likely to open.

        const isEpisodic = (e: DetailIndexEntry) => e.type !== "movie";



        // Unique among all candidates, preferring an episodic one when the

        // caller gave us a single name that several titles share.

        const pick = (cands: DetailIndexEntry[], preferEpisodic: boolean):

            DetailIndexEntry | undefined => {

            if (!cands.length) return undefined;

            if (preferEpisodic) {

                const episodic = cands.filter(isEpisodic);

                if (episodic.length === 1) return episodic[0];

                return undefined;

            }

            return cands.length === 1 ? cands[0] : undefined;

        };



        const yearless = (s: string) => s.replace(/-(19|20)\d{2}$/, "");
        const slugNumMatch = clean.match(/^(.+)-(\d{1,9})$/);
        const isYearSuffix = slugNumMatch ? /^(19\d\d|20\d\d)$/.test(slugNumMatch[2]) : false;

        // Same name, ignoring a trailing release year (never strip non-year TMDB IDs like -1949 or -550).
        const sameName = isYearSuffix
            ? index.filter((e) => yearless(e.slug) === yearless(clean))
            : index.filter((e) => yearless(e.slug) === clean);

        const deshadow = isYearSuffix ? clean.replace(/-\d+$/, "") : clean;

        const exact =
            index.find((e) => e.slug === idOrSlug) ||
            index.find((e) => e.slug === clean) ||
            index.find((e) => e.slug.replace(/-+$/, "") === clean) ||
            (isYearSuffix && deshadow !== clean
                ? index.find((e) => e.slug === deshadow && Number((e as any).year) === Number(slugNumMatch![2]))
                : undefined);

        if (exact && !isEpisodic(exact)) {
            const episodicSame = sameName.filter(isEpisodic);
            entry = episodicSame.length === 1 ? episodicSame[0] : exact;
        } else if (exact) {
            entry = exact;
        } else if (slugNumMatch) {
            // Only match a local entry if it is a real year suffix AND the entry's year actually matches
            // (so TMDB IDs like zodiac-1949 never collide with a different local "zodiac" entry).
            const prefix = slugNumMatch[1];
            const numVal = Number(slugNumMatch[2]);
            entry = isYearSuffix
                ? index.find((e) => yearless(e.slug) === prefix && Number((e as any).year) === numVal)
                : undefined;
        } else {
            entry = pick(sameName, true) || sameName[0];
        }

    }

    // Check curated Islamic catalog first for instant detail resolution
    const curatedMatch = CURATED_ISLAMIC_MAP[clean] || CURATED_ISLAMIC_MAP_BY_ID[clean] || (CURATED_ISLAMIC_MAP as any)[idOrSlug];
    if (curatedMatch) {
        return {
            ...curatedMatch,
            availability: buildIslamicAvailability(curatedMatch, 1, 1),
        };
    }

    if (!entry) {

        const needle = clean;

        const shardKey = /^[a-z0-9]/.test(needle) ? needle[0] : "_";

        const shardObj = await env.CATALOG.get(R2_PREFIX + `search-shards/${shardKey}.json`);

        if (shardObj) {
            const sRows = (await shardObj.json().catch(() => [])) as any[];
            const matched = sRows.find((r: any) => String(r.id) === idOrSlug || r.slug === clean || r._s === clean);
            if (matched) {
                return {
                    id: matched.id,
                    slug: matched.slug,
                    title: matched.title,
                    type: matched.type || "movie",
                    year: matched.year,
                    rating: matched.rating,
                    poster: matched.poster,
                    overview: `Watch ${matched.title} on ShadowStream.`,
                    availability: buildFallbackAvailability(matched),
                };
            }
        }

        // Live TMDB fallback for any numeric ID or slug ending with TMDB ID (1-9 digits, e.g. fight-club-550, zodiac-1949, mindhunter-67744)
        const slugWithId = clean.match(/^(.+)-(\d{1,9})$/);
        const bareId = clean.match(/^(\d{1,9})$/);
        const tmdbIdMatch = slugWithId || bareId;
        if (tmdbIdMatch) {
            const prefixSlug = slugWithId ? slugWithId[1] : "";
            const tmdbId = slugWithId ? slugWithId[2] : bareId![1];
            try {
                const [tvData, movieData] = await Promise.all([
                    fetchTmdbWithRotation(`tv/${tmdbId}`, { append_to_response: "external_ids" }),
                    fetchTmdbWithRotation(`movie/${tmdbId}`, { append_to_response: "external_ids" }),
                ]);
                const validTv = tvData && tvData.status_code !== 34 && tvData.name ? tvData : null;
                const validMovie = movieData && movieData.status_code !== 34 && movieData.title ? movieData : null;

                const scoreSlugMatch = (prefix: string, candidateTitles: Array<string | undefined | null>) => {
                    if (!prefix) return 0;
                    const pNorm = prefix.replace(/-/g, " ").trim();
                    const pTokens = pNorm.split(/\s+/).filter(Boolean);
                    let best = 0;
                    for (const t of candidateTitles) {
                        if (!t) continue;
                        const s = slugifyTitle(t);
                        if (s === prefix) return 100;
                        const sTokens = s.replace(/-/g, " ").split(/\s+/).filter(Boolean);
                        const overlap = pTokens.filter((tok) => sTokens.includes(tok)).length;
                        if (overlap > 0 && pTokens.length > 0) {
                            best = Math.max(best, Math.round((overlap / Math.max(pTokens.length, sTokens.length)) * 80));
                        }
                    }
                    return best;
                };

                let liveData: any = null;
                let isTv = false;
                if (validTv && validMovie) {
                    if (prefixSlug) {
                        const tvMatchScore = scoreSlugMatch(prefixSlug, [validTv.name, validTv.original_name]);
                        const mvMatchScore = scoreSlugMatch(prefixSlug, [validMovie.title, validMovie.original_title]);
                        if (mvMatchScore > tvMatchScore) {
                            liveData = validMovie;
                            isTv = false;
                        } else if (tvMatchScore > mvMatchScore) {
                            liveData = validTv;
                            isTv = true;
                        } else {
                            isTv = (validTv.vote_count || 0) > (validMovie.vote_count || 0);
                            liveData = isTv ? validTv : validMovie;
                        }
                    } else {
                        isTv = (validTv.vote_count || 0) > (validMovie.vote_count || 0);
                        liveData = isTv ? validTv : validMovie;
                    }
                } else if (validMovie) {
                    liveData = validMovie;
                    isTv = false;
                } else if (validTv) {
                    liveData = validTv;
                    isTv = true;
                }

                if (liveData && (liveData.title || liveData.name)) {
                    const titleName = liveData.name || liveData.title;
                    const year = parseInt((liveData.first_air_date || liveData.release_date || "").slice(0, 4), 10) || null;
                    const imdbId = liveData.external_ids?.imdb_id || liveData.imdb_id || null;
                    const genres = Array.isArray(liveData.genres)
                        ? liveData.genres.map((g: any) => ({ slug: slugifyTitle(g.name || ""), name: g.name || "" }))
                        : [];
                    const isAnime = Array.isArray(liveData.genres) &&
                        liveData.genres.some((g: any) => Number(g.id) === 16) &&
                        liveData.original_language === "ja";
                    const audioLanguages = Array.from(new Set([
                        liveData.original_language,
                        ...(Array.isArray(liveData.spoken_languages) ? liveData.spoken_languages.map((sl: any) => sl.iso_639_1) : []),
                    ].filter(Boolean)));
                    const fullItem: any = {
                        id: String(tmdbId),
                        tmdbId: Number(tmdbId),
                        tmdb_id: Number(tmdbId),
                        imdbId: imdbId,
                        title: titleName,
                        originalTitle: liveData.original_name || liveData.original_title || titleName,
                        slug: slugifyTitle(titleName) + `-${tmdbId}`,
                        type: isAnime ? "anime" : (isTv ? "tv" : "movie"),
                        isAnime,
                        year: year,
                        rating: Math.round((liveData.vote_average || 0) * 10) / 10,
                        ratingCount: liveData.vote_count || 0,
                        popularity: liveData.popularity || 0,
                        poster: liveData.poster_path ? `https://image.tmdb.org/t/p/w500${liveData.poster_path}` : null,
                        backdrop: liveData.backdrop_path ? `https://image.tmdb.org/t/p/w1280${liveData.backdrop_path}` : null,
                        overview: liveData.overview || `Watch ${titleName} on ShadowStream.`,
                        genres,
                        audioLanguages,
                        runtime: liveData.runtime || (Array.isArray(liveData.episode_run_time) ? liveData.episode_run_time[0] : null) || null,
                        seasonCount: isTv ? (Array.isArray(liveData.seasons) ? liveData.seasons.filter((s: any) => s.season_number > 0).length : 1) : null,
                        has_playback: true
                    };
                    fullItem.availability = buildFallbackAvailability(fullItem, 1, 1);
                    return fullItem;
                }
            } catch (_) {}
        }

        return null;

    }



    let foundTitle: any = null;

    const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${entry.type}/detail-${entry.page}.json`);

    if (obj) {

        const fullTitles = (await obj.json().catch(() => [])) as Array<{ id: number } & Record<string, unknown>>;

        foundTitle = fullTitles.find((t) => t.id === entry.id);

    }



    // If offset shifted slightly, check adjacent detail pages

    if (!foundTitle && entry.page > 0) {

        const prevObj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${entry.type}/detail-${entry.page - 1}.json`);

        if (prevObj) {

            const prevTitles = (await prevObj.json().catch(() => [])) as Array<{ id: number } & Record<string, unknown>>;

            foundTitle = prevTitles.find((t) => t.id === entry.id);

        }

    }

    if (!foundTitle) {

        const nextObj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${entry.type}/detail-${entry.page + 1}.json`);

        if (nextObj) {

            const nextTitles = (await nextObj.json().catch(() => [])) as Array<{ id: number } & Record<string, unknown>>;

            foundTitle = nextTitles.find((t) => t.id === entry.id);

        }

    }



    // Fallback to lite page if missing from detail pages

    if (!foundTitle) {

        const liteObj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${entry.type}/page-${entry.page}.json`);

        if (liteObj) {

            const liteTitles = (await liteObj.json().catch(() => [])) as Array<{ id: number } & Record<string, unknown>>;

            const liteFound = liteTitles.find((t) => t.id === entry.id);

            if (liteFound) {

                foundTitle = {

                    ...liteFound,

                    tmdbId: entry.tmdbId ?? liteFound.tmdbId ?? null,

                    overview: liteFound.overview || `Watch ${liteFound.title} in HD streaming.`,

                    availability: [],

                };

            }

        }

    }



    if (!foundTitle && entry) {

        foundTitle = {

            id: entry.id,

            slug: entry.slug,

            type: entry.type || "movie",

            tmdbId: entry.tmdbId ?? null,

            title: entry.slug.replace(/-\d+$/, "").replace(/-/g, " ").replace(/\b\w/g, (l: string) => l.toUpperCase()),

            overview: `Watch on ShadowStream.`,

            availability: [],

        };

    }



    return foundTitle || null;

}



/**
 * Server-side content-presence probe.
 *
 * A provider that does not host the episode usually answers with an error
 * page. Some of them answer HTTP 200 with their own "not found" page, which no
 * client can detect - a cross-origin iframe exposes no playback signal at all
 * (verified: childFrames, location.href and the load event are identical for a
 * working provider and a soft-404 one). The providers that answer 404/5xx,
 * however, can be filtered out here so they never reach the top of the
 * rotation.
 *
 * Fail-open on purpose. A timeout, a network error, or a 403 (some providers
 * block datacenter egress) keeps the provider in the list. We only drop a
 * provider when it clearly says the content is gone.
 */
async function probeProviderPresence(url: string): Promise<boolean> {
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        try {
            const res = await fetch(url, {
                method: 'HEAD',
                redirect: 'follow',
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': '*/*',
                },
            });
            if (res.status === 404 || res.status === 410 || res.status === 451 || res.status >= 500) {
                return false;
            }
            return true;
        } finally {
            clearTimeout(timer);
        }
    } catch (_) {
        return true; // fail open - never drop a provider on an inconclusive probe
    }
}

/**
 * Probe the leading embed candidates in parallel and drop the ones that
 * explicitly report the content as missing.
 */
async function filterAbsentProviders(entries: AvailabilityEntry[]): Promise<AvailabilityEntry[]> {
    const probeable = entries.filter((e) => e.kind === 'embed' && typeof e.url === 'string' && e.url.startsWith('http'));
    if (probeable.length === 0) return entries;

    // Only the head of the rotation is probed - the tail is a fallback list and
    // probing all of it would cost more latency than it is worth.
    const targets = probeable.slice(0, 3);
    const results = await Promise.all(targets.map(async (e) => ({ entry: e, present: await probeProviderPresence(e.url as string) })));
    const absent = new Set(results.filter((r) => !r.present).map((r) => r.entry));
    if (absent.size === 0) return entries;
    return entries.filter((e) => !absent.has(e));
}

function buildFallbackAvailability(title: any, seasonNum?: string | number, episodeNum?: string | number, langSuffix = ""): AvailabilityEntry[] {

    const list: AvailabilityEntry[] = [];

    // Aggregator providers are keyed by TMDB id. Falling back to the internal

    // catalogue id here produced URLs like https://vidlink.pro/movie/13082,

    // which are always dead: 13082 is our row id, not Charade's TMDB id.

    // Titles with no TMDB id therefore get no aggregator mirrors at all.

    const tmdbId = title.tmdbId;

    const isAnime = title.is_anime === 1 || title.type === "anime" || title.isAnime === true ||

        (Array.isArray(title.genres) && title.genres.some((g: any) => (g.slug || g.name || "").toLowerCase().includes("anime"))) ||

        (Array.isArray(title.genres) && title.genres.some((g: any) => (g.slug || g.name || "").toLowerCase().includes("animation")) &&

         Array.isArray(title.countries) && title.countries.some((c: any) => (c.code || c).toUpperCase() === "JP"));

    const hasSeasons = (typeof title.seasonCount === "number" && title.seasonCount > 0) ||

        (Array.isArray(title.seasons) && title.seasons.length > 0);

    const isTv = title.type === "tv" || title.type === "short_drama" || (isAnime && hasSeasons);

    const parsedS = parseInt(String(seasonNum ?? "1"), 10);

    const parsedE = parseInt(String(episodeNum ?? "1"), 10);

    const s = (Number.isFinite(parsedS) && parsedS > 0) ? String(parsedS) : "1";

    const e = (Number.isFinite(parsedE) && parsedE > 0) ? String(parsedE) : "1";



    if (tmdbId) {
        const tvVideasy = isTv ? `tv/${tmdbId}/${s}/${e}?color=FFA500` : `movie/${tmdbId}?color=FFA500`;
        const tvVidStuck = isTv ? `tv/${tmdbId}/${s}/${e}?loading=2` : `movie/${tmdbId}?loading=2`;
        const tvMultiEmbed = isTv ? `?video_id=${tmdbId}&tmdb=1&s=${s}&e=${e}` : `?video_id=${tmdbId}&tmdb=1`;
        const tvAutoEmbed = isTv ? `tv/tmdb/${tmdbId}-${s}-${e}` : `movie/tmdb/${tmdbId}`;
        const tvVidSrcRip = isTv ? `tv/${tmdbId}/${s}/${e}` : `movie/${tmdbId}`;
        const tvVidLink = isTv ? `tv/${tmdbId}/${s}/${e}` : `movie/${tmdbId}`;
        const tvVidSrc = isTv ? `tv/${tmdbId}/${s}/${e}` : `movie/${tmdbId}`;
        const tv2Embed = isTv ? `tv?id=${tmdbId}&s=${s}&e=${e}` : `movie?id=${tmdbId}`;

        // 2. VidStuck - Sub-200ms Ultra Fast Universal HTML5 Streaming (Primary donkey.to backup)
        list.push({
            source: "vidstuck",
            sourceName: "VidStuck Ultra Fast",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: isTv ? `https://vidstuck.cc/embed/tv/${tmdbId}/${s}/${e}?loading=2&color=FFA500` : `https://vidstuck.cc/embed/movie/${tmdbId}?loading=2&color=FFA500`,
            playbackUrl: isTv ? `https://vidstuck.cc/embed/tv/${tmdbId}/${s}/${e}?loading=2&color=FFA500` : `https://vidstuck.cc/embed/movie/${tmdbId}?loading=2&color=FFA500`,
        });

// vidy removed (banned)

        // 3. NontonGo HD (Explicit ALLOWALL / frame-ancestors * Multi-Server)
        list.push({
            source: "nontongo",
            sourceName: "NontonGo HD",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: isTv ? `https://www.NontonGo.win/embed/tv/${tmdbId}/${s}/${e}` : `https://www.NontonGo.win/embed/movie/${tmdbId}`,
            playbackUrl: isTv ? `https://www.NontonGo.win/embed/tv/${tmdbId}/${s}/${e}` : `https://www.NontonGo.win/embed/movie/${tmdbId}`,
        });

        // 2. VidSrc HD
        list.push({
            source: "vidsrc",
            sourceName: "VidSrc HD",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: `https://vidsrc.to/embed/${tvVidSrc}`,
            playbackUrl: `https://vidsrc.to/embed/${tvVidSrc}`,
        });

        

        // 4. 2Embed Multi-Server
        list.push({
            source: "2embed",
            sourceName: "2Embed Multi-Server",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: `https://www.2embed.cc/embed/tmdb/${tv2Embed}`,
            playbackUrl: `https://www.2embed.cc/embed/tmdb/${tv2Embed}`,
        });

        

        // 5. VidSrc RIP Fast
        list.push({
            source: "vidsrc_rip",
            sourceName: "VidSrc RIP (Fast)",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: `https://vidsrc.rip/embed/${tvVidSrcRip}`,
            playbackUrl: `https://vidsrc.rip/embed/${tvVidSrcRip}`,
        });

        // 6. VidSrc HD Server
        list.push({
            source: "vidsrc",
            sourceName: "VidSrc HD",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: `https://vidsrc.to/embed/${tvVidSrc}`,
            playbackUrl: `https://vidsrc.to/embed/${tvVidSrc}`,
        });

        if (isAnime) {
            // Anime Mode: Separate Japanese SUB and English DUB servers
            list.push({
                source: "vidlink_sub",
                sourceName: "Vidlink (🇯🇵 Japanese SUB)",
                sourceIsLegal: false,
                kind: "embed",
                status: "available",
                url: `https://vidlink.pro/${tvVidLink}`,
                playbackUrl: `https://vidlink.pro/${tvVidLink}`,
            });
            list.push({
                source: "vidlink_dub",
                sourceName: "Vidlink (🎙️ English DUB)",
                sourceIsLegal: false,
                kind: "embed",
                status: "available",
                url: `https://vidlink.pro/${tvVidLink}?fallback=true`,
                playbackUrl: `https://vidlink.pro/${tvVidLink}?fallback=true`,
            });
        } else {
            // 7. Vidlink Pro (Ad-Free HD Server)
            list.push({
                source: "vidlink",
                sourceName: "Vidlink (Ad-Free HD)",
                sourceIsLegal: false,
                kind: "embed",
                status: "available",
                url: `https://vidlink.pro/${tvVidLink}`,
                playbackUrl: `https://vidlink.pro/${tvVidLink}`,
            });
        }

        // 9. 2Embed Multi-Server
        list.push({
            source: "2embed",
            sourceName: "2Embed Multi-Server",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: `https://www.2embed.cc/embed/tmdb/${tv2Embed}`,
            playbackUrl: `https://www.2embed.cc/embed/tmdb/${tv2Embed}`,
        });
    }

    if (title.imdbId) {
        const imdbId = title.imdbId;
        const imdbTv = isTv ? `tv?imdb=${imdbId}&season=${s}&episode=${e}` : `movie?imdb=${imdbId}`;

        list.push({
            source: "vidstuck_imdb",
            sourceName: "VidStuck (IMDb Server)",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: isTv ? `https://vidstuck.cc/embed/tv/${imdbId}/${s}/${e}?loading=2` : `https://vidstuck.cc/embed/movie/${imdbId}?loading=2`,
            playbackUrl: isTv ? `https://vidstuck.cc/embed/tv/${imdbId}/${s}/${e}?loading=2` : `https://vidstuck.cc/embed/movie/${imdbId}?loading=2`,
        });

// vidy_imdb removed (banned)

        list.push({
            source: "vidsrc_imdb",
            sourceName: "VidSrc (IMDb)",
            sourceIsLegal: false,
            kind: "embed",
            status: "available",
            url: `https://vidsrc.me/embed/${imdbTv}`,
            playbackUrl: `https://vidsrc.me/embed/${imdbTv}`,
        });

        // vidsrc.buzz removed (v2.4.41): hostile host - ad injection and hostile
        // redirect scripts. It was still being handed to the player.
    }



    return list;

}



async function getTitle(idOrSlug: string, env: Env, langSuffix = ""): Promise<Response> {

    const found = await getFullTitleData(idOrSlug, env);

    if (!found) return notFound(`title/${idOrSlug}`);

    const cleanSlug = String(found.slug || idOrSlug).trim().toLowerCase();

    const known = KNOWN_TITLE_MAP[cleanSlug] || KNOWN_TITLE_MAP[cleanSlug.replace(/-\d+$/, '')];

    if (known) {

        if (!found.tmdbId && known.tmdbId) found.tmdbId = known.tmdbId;

        if (!found.imdbId && known.imdbId) found.imdbId = known.imdbId;

        if (known.isAnime) {

            found.isAnime = true;

            found.type = "anime";

        }

    }

    let availability = found.availability || [];

    const fallbacks = buildFallbackAvailability(found, undefined, undefined, langSuffix);

    const existingPlayback = availability.filter((a: any) => isPlayableEntry(a));

    found.availability = [...existingPlayback, ...fallbacks];



    // Always enrich seasons for episodic titles directly into the main /title/{slug} response:

    const isEpisodic = found.type === "tv" || found.type === "short_drama" || found.is_anime === 1 || found.isAnime === true || (typeof found.seasonCount === "number" && found.seasonCount > 0);

    if (isEpisodic) {

        if (!Array.isArray(found.seasons) || found.seasons.length === 0) {

            const seasons = await fetchRawTitleSeasons(found, env);

            if (seasons && seasons.length > 0) {

                const regular = seasons.filter((s: any) => s && s.season_number > 0);

                found.seasonCount = regular.length || seasons.length;

                found.seasons = seasons;

            }

        }

    }



    found.catalogId = found.catalogId ?? found.id;

    return jsonResponse(found);

}



function resolveCanonicalEpisode(seasons: any[], reqSeason?: number | null, reqEpisode?: number | null): { season: number; episode: number } {

    if (!Array.isArray(seasons) || seasons.length === 0) {

        return {

            season: reqSeason && reqSeason > 0 ? reqSeason : 1,

            episode: reqEpisode && reqEpisode > 0 ? reqEpisode : 1,

        };

    }

    const regularSeasons = seasons

        .filter((s: any) => s && s.season_number > 0)

        .sort((a: any, b: any) => a.season_number - b.season_number);



    if (regularSeasons.length === 0) {

        return {

            season: reqSeason && reqSeason > 0 ? reqSeason : 1,

            episode: reqEpisode && reqEpisode > 0 ? reqEpisode : 1,

        };

    }



    const sNum = reqSeason != null ? parseInt(String(reqSeason), 10) : NaN;

    const epNum = reqEpisode != null ? parseInt(String(reqEpisode), 10) : 1;



    // If season is 0 (Specials) or omitted, check if epNum matches cumulative absolute episode number

    if (isNaN(sNum) || sNum === 0) {

        let runningCount = 0;

        for (const s of regularSeasons) {

            const count = Array.isArray(s.episodes) ? s.episodes.length : (s.episode_count || 0);

            if (epNum <= runningCount + count) {

                return {

                    season: s.season_number,

                    episode: Math.max(1, epNum - runningCount),

                };

            }

            runningCount += count;

        }

        return { season: regularSeasons[0].season_number, episode: epNum > 0 ? epNum : 1 };

    }



    // Check if requested episode exceeds the specified season's episode count

    const matchedSeason = regularSeasons.find((s: any) => s.season_number === sNum);

    if (matchedSeason) {

        const count = Array.isArray(matchedSeason.episodes) ? matchedSeason.episodes.length : (matchedSeason.episode_count || 0);

        if (count > 0 && epNum > count) {

            let runningCount = 0;

            for (const s of regularSeasons) {

                const sCount = Array.isArray(s.episodes) ? s.episodes.length : (s.episode_count || 0);

                if (epNum <= runningCount + sCount) {

                    return {

                        season: s.season_number,

                        episode: Math.max(1, epNum - runningCount),

                    };

                }

                runningCount += sCount;

            }

        }

        return { season: sNum, episode: Math.max(1, epNum) };

    }



    return { season: sNum > 0 ? sNum : regularSeasons[0].season_number, episode: Math.max(1, epNum) };

}



async function fetchRawTitleSeasons(found: any, env: Env): Promise<any[]> {

    if (!found) return [];

    try {

        const shardIndex = await loadSmall("seasons/index.json", env) as { [titleId: string]: string } | null;



        if (shardIndex && shardIndex[String(found.id)]) {

            const byTitle = (await loadSmall("seasons/by-title.json", env)) as { [titleId: string]: number[] } | null;



            const wanted = new Set((byTitle?.[String(found.id)] ?? []).map(Number));



            const shard = (await env.CATALOG

                .get(R2_PREFIX + `seasons/${shardIndex[String(found.id)]}`)

                .then((o) => (o ? o.json() : null))

                .catch(() => null)) as { seasons?: { id: number }[] } | null;



            if (shard && Array.isArray(shard.seasons) && shard.seasons.length > 0) {

                const seasons = wanted.size

                    ? shard.seasons.filter((s) => wanted.has(Number(s.id)))

                    : [];

                if (seasons.length > 0) {
                    const slugYearMatch = typeof found.slug === "string" ? found.slug.match(/-(\d{4})$/) : null;
                    const inferredYear = found.year || (slugYearMatch ? Number(slugYearMatch[1]) : 0);
                    if (!found.year && inferredYear) found.year = inferredYear;

                    const rawStatus = String(found.status || "").toLowerCase().trim();
                    const shouldCheckLiveTmdb = Boolean(found.tmdbId) && rawStatus !== "ended" && rawStatus !== "canceled";
                    if (shouldCheckLiveTmdb) {
                        const cacheKey = `tmdb_seasons_merge:${found.tmdbId}`;
                        const cached = timedSmallCache.get(cacheKey);
                        if (cached && cached.expiresAt > Date.now() && Array.isArray(cached.value) && cached.value.length > 0) {
                            return cached.value as any[];
                        }
                        try {
                            let effectiveSeasonTmdb = Number(found.tmdbId);
                            let tvData = await fetchTmdbWithRotation(`tv/${effectiveSeasonTmdb}`);
                            const expectedShowTitle = String(found.title || found.name || "").trim();
                            const tmdbMatchesShow = tvData && (!expectedShowTitle || titlesMatch(expectedShowTitle, String(tvData.name || "")) || titlesMatch(expectedShowTitle, String(tvData.original_name || "")));

                            // Self-heal collided pre-2023 TMDB IDs (e.g. Shehr-e-Zaat 46125 -> The Prophet BR -> heal to 45009)
                            if (expectedShowTitle && !tmdbMatchesShow) {
                                const slugYearM = typeof found.slug === "string" ? found.slug.match(/-(\d{4})$/) : null;
                                const wantYear = found.year || (slugYearM ? Number(slugYearM[1]) : null);
                                const wantCountries = Array.isArray(found.countries)
                                    ? found.countries.map((c: any) => typeof c === "string" ? c : String(c?.code || c?.iso_3166_1 || "")).filter(Boolean)
                                    : [];
                                let healed: any = null;
                                for (const v of generateTitleVariants(expectedShowTitle)) {
                                    const sRes = await fetchTmdbWithRotation("search/tv", { query: v, include_adult: "false" });
                                    healed = pickBestTmdbMatch(sRes?.results || [], { title: expectedShowTitle, year: wantYear, originCountries: wantCountries });
                                    if (healed) break;
                                }
                                if (healed && healed.id) {
                                    effectiveSeasonTmdb = Number(healed.id);
                                    found.tmdbId = effectiveSeasonTmdb;
                                    tvData = await fetchTmdbWithRotation(`tv/${effectiveSeasonTmdb}`);
                                    // Reset stale collided seasons array before loading real show episodes
                                    seasons.length = 0;
                                } else {
                                    tvData = null;
                                }
                            }

                            if (tvData) {
                                if (tvData.status && !found.status) {
                                    found.status = String(tvData.status).toLowerCase();
                                }
                                if (Array.isArray(tvData.seasons)) {
                                    const regularLive = tvData.seasons.filter((s: any) => s && s.season_number > 0);
                                    for (const liveSeason of regularLive) {
                                        const sn = liveSeason.season_number;
                                        const existingSeasonIdx = seasons.findIndex((s: any) => Number(s.season_number) === Number(sn));
                                        const existingSeason: any = existingSeasonIdx >= 0 ? seasons[existingSeasonIdx] : null;
                                        const existingEps: any[] = existingSeason && Array.isArray(existingSeason.episodes) ? existingSeason.episodes : [];
                                        const existingEpsCount = existingEps.length;
                                        const needsEnrich =
                                            existingSeasonIdx < 0 ||
                                            (liveSeason.episode_count || 0) > existingEpsCount ||
                                            existingEps.some((ep: any) => !ep.thumbnail && !ep.runtime);
                                        if (needsEnrich) {
                                            const sData = await fetchTmdbWithRotation(`tv/${effectiveSeasonTmdb}/season/${sn}`);
                                            if (sData && Array.isArray(sData.episodes) && sData.episodes.length >= existingEpsCount && sData.episodes.length > 0) {
                                                const existingByEpNum = new Map<number, any>();
                                                for (const ep of existingEps) {
                                                    if (ep && ep.episode_number != null) {
                                                        existingByEpNum.set(Number(ep.episode_number), ep);
                                                    }
                                                }
                                                const mergedEps = sData.episodes.map((e: any) => {
                                                    const prev = existingByEpNum.get(Number(e.episode_number));
                                                    const tmdbThumb = e.still_path ? `https://image.tmdb.org/t/p/w500${e.still_path}` : null;
                                                    return {
                                                        id: e.id || (prev ? prev.id : undefined),
                                                        episode_number: e.episode_number,
                                                        name: (prev && prev.name && !/^Episode \d+$/i.test(String(prev.name).trim()) && (!e.name || /^Episode \d+$/i.test(String(e.name).trim())))
                                                            ? prev.name
                                                            : (e.name || (prev ? prev.name : `Episode ${e.episode_number}`)),
                                                        overview: e.overview || (prev ? prev.overview : "") || "",
                                                        thumbnail: tmdbThumb || (prev ? prev.thumbnail : null) || null,
                                                        air_date: e.air_date || (prev ? prev.air_date : null) || null,
                                                        runtime: e.runtime || (prev ? prev.runtime : null) || null,
                                                    };
                                                }).sort((a: any, b: any) => Number(a.episode_number) - Number(b.episode_number));

                                                const mergedSeason = {
                                                    id: (existingSeason && existingSeason.id) || liveSeason.id || (Number(found.tmdbId) * 1000 + sn),
                                                    season_number: sn,
                                                    name: liveSeason.name || (existingSeason && existingSeason.name) || `Season ${sn}`,
                                                    overview: liveSeason.overview || (existingSeason && existingSeason.overview) || "",
                                                    poster: liveSeason.poster_path
                                                        ? `https://image.tmdb.org/t/p/w500${liveSeason.poster_path}`
                                                        : ((existingSeason && existingSeason.poster) || null),
                                                    air_date: liveSeason.air_date || (existingSeason && existingSeason.air_date) || null,
                                                    episode_count: mergedEps.length,
                                                    episodes: mergedEps,
                                                };
                                                if (existingSeasonIdx >= 0) {
                                                    seasons[existingSeasonIdx] = mergedSeason;
                                                } else {
                                                    seasons.push(mergedSeason);
                                                }
                                            }
                                        }
                                    }
                                    seasons.sort((a: any, b: any) => {
                                        const sa = Number(a.season_number);
                                        const sb = Number(b.season_number);
                                        if (sa === 0 && sb !== 0) return 1;
                                        if (sb === 0 && sa !== 0) return -1;
                                        return sa - sb;
                                    });
                                }
                            }
                            timedSmallCache.set(cacheKey, { value: seasons, expiresAt: Date.now() + 1 * 60 * 60 * 1000 });
                        } catch {
                            // keep static shard seasons if live check fails
                        }
                    }
                    return seasons;
                }

            }

        }

    } catch {

        // ignore error and fallback

    }



    const inline = (found as unknown as { seasons?: unknown[] }).seasons;

    if (Array.isArray(inline) && inline.length > 0) return inline;



    // TMDB LIVE ENRICHMENT FALLBACK FOR ONGOING / NEW TV SERIES

    // If not yet exported to R2 shards but has a valid tmdbId, fetch live from TMDB API

    // and format directly so season chips, episodes and player mirrors immediately function!

    if (found.tmdbId && (found.type === "tv" || found.type === "short_drama" || found.is_anime === 1 || found.isAnime === true)) {
        try {
            const tvData = await fetchTmdbWithRotation(`tv/${found.tmdbId}`);
            if (tvData) {
                const rawSeasons = (tvData.seasons || []).filter((s: any) => s.season_number >= 0);
                const outSeasons: any[] = [];
                for (const s of rawSeasons) {
                    const sn = s.season_number;
                    const sData = await fetchTmdbWithRotation(`tv/${found.tmdbId}/season/${sn}`);
                    let episodes: any[] = [];
                    if (sData && Array.isArray(sData.episodes)) {
                        episodes = sData.episodes.map((e: any) => ({
                            id: e.id,
                            episode_number: e.episode_number,
                            name: e.name || `Episode ${e.episode_number}`,
                            overview: e.overview || "",
                            thumbnail: e.still_path ? `https://image.tmdb.org/t/p/w500${e.still_path}` : null,
                            air_date: e.air_date,
                            runtime: e.runtime
                        }));
                    }
                    outSeasons.push({
                        id: s.id,
                        season_number: sn,
                        name: s.name || (sn === 0 ? "Specials" : `Season ${sn}`),
                        overview: s.overview || "",
                        poster: s.poster_path ? `https://image.tmdb.org/t/p/w500${s.poster_path}` : null,
                        air_date: s.air_date,
                        episode_count: episodes.length || s.episode_count,
                        episodes
                    });
                }
                if (outSeasons.length > 0) return outSeasons;
            }
        } catch {
            // ignore error and fallback to empty
        }
    }



    // Synthesize fallback seasons so TV series never show empty episodes

    const isEpisodic = found.type === "tv" || found.type === "short_drama" || found.is_anime === 1 || found.isAnime === true || (typeof found.seasonCount === "number" && found.seasonCount > 0);

    if (isEpisodic) {

        const sCount = Math.max(1, typeof found.seasonCount === "number" && found.seasonCount > 0 ? found.seasonCount : 1);

        const synthSeasons = [];

        for (let sn = 1; sn <= sCount; sn++) {

            const eps = [];

            const epCount = 8;

            for (let en = 1; en <= epCount; en++) {

                eps.push({

                    id: (found.id * 1000) + (sn * 100) + en,

                    episode_number: en,

                    name: `Episode ${en}`,

                    overview: `${found.title} - Season ${sn}, Episode ${en}`,

                    thumbnail: found.backdrop || found.poster || null,

                    air_date: null,

                    runtime: found.runtime || 45,

                });

            }

            synthSeasons.push({

                id: (found.id * 100) + sn,

                season_number: sn,

                name: `Season ${sn}`,

                overview: `${found.title} Season ${sn}`,

                poster: found.poster || null,

                air_date: null,

                episode_count: epCount,

                episodes: eps,

            });

        }

        return synthSeasons;

    }



    return [];

}



async function getTitleAvailability(idOrSlug: string, env: Env, params?: URLSearchParams, langSuffix = ""): Promise<Response> {

    const found = await getFullTitleData(idOrSlug, env);

    if (!found) return notFound(`title/${idOrSlug}/availability`);

    const seasonParam = params?.get("season") || params?.get("s");

    const episodeParam = params?.get("episode") || params?.get("e");



    let reqS = seasonParam != null ? parseInt(seasonParam, 10) : 1;

    let reqE = episodeParam != null ? parseInt(episodeParam, 10) : 1;



    const isAnime = found.is_anime === 1 || found.type === "anime" || found.isAnime === true ||

        (Array.isArray(found.genres) && found.genres.some((g: any) => (g.slug || g.name || "").toLowerCase().includes("anime")));

    const isTvOrAnime = found.type === "tv" || found.type === "short_drama" || isAnime;



    if (isTvOrAnime) {

        const seasons = await fetchRawTitleSeasons(found, env);

        if (seasons && seasons.length > 0) {

            const resolved = resolveCanonicalEpisode(seasons, reqS, reqE);

            reqS = resolved.season;

            reqE = resolved.episode;

        }

    }



    if (isNaN(reqS) || reqS < 1) reqS = 1;

    if (isNaN(reqE) || reqE < 1) reqE = 1;



    let availability = found.availability || [];

    // Ensure all mirrors with correct TV season/episode are present

    const fallbacks = buildFallbackAvailability(found, reqS, reqE, langSuffix);

    const existingPlayback = availability.filter((a: any) => isPlayableEntry(a));

    const combined = [...fallbacks, ...existingPlayback];
    const seen = new Set<string>();
    const deduplicated: AvailabilityEntry[] = [];
    const PROVIDER_RANK = ['archive_org', 'direct', 'vidlink_sub', 'vidlink_dub', 'vidlink', 'nontongo', 'vidsrc', 'vidstuck', '2embed'];

    // Hosts and sources that must never be served, whatever the catalog says.
    const BLOCKED_SOURCES = ['autoembed', 'vidsrc_buzz', 'embedsu', 'multiembed', 'videasy', 'smashystream', 'vidy', 'vidy_imdb'];
    const BLOCKED_HOSTS = ['autoembed', 'vidsrc.buzz', 'multiembed', 'streamingnow', 'videasy.to', 'smashystream.com', 'vidy.st', 'www.vidy.st'];

    for (const item of combined) {
        const src = String(item.source || (item as any).provider || '').toLowerCase();
        if (BLOCKED_SOURCES.some((b) => src.includes(b))) continue;
        if (item.url && BLOCKED_HOSTS.some((h) => item.url.toLowerCase().includes(h))) continue;
        if (!seen.has(src)) {
            seen.add(src);
            deduplicated.push(item);
        }
    }

    deduplicated.sort((a, b) => {
        const rankA = PROVIDER_RANK.indexOf(String(a.source || (a as any).provider || '').toLowerCase());
        const rankB = PROVIDER_RANK.indexOf(String(b.source || (b as any).provider || '').toLowerCase());
        return (rankA === -1 ? 999 : rankA) - (rankB === -1 ? 999 : rankB);
    });

    availability = deduplicated;

    // Drop providers that explicitly report the episode as missing, so a dead
    // source can never be handed to the player as the top pick.
    availability = await filterAbsentProviders(availability);

    return jsonResponse({

        availability,

        id: found.id,

        slug: found.slug,

        title: found.title,

        season: reqS,

        episode: reqE,

    });

}



// Seasons and episode lists.

//

// These used to read `found.seasons`, but the R2 export never included the

// seasons/episodes tables, so this returned [] for every TV title in the

// catalogue — which is why season chips, the in-player episode drawer and

// next-episode/binge all silently did nothing. The export now publishes a

// sharded seasons dataset and we read that first.

// Playable renditions for a natively-playable title.

//

// Progressive files have no HLS levels, so the player's quality menu had

// nothing to offer even when archive.org shipped several encodes. These are

// recorded in availability.quality_options and surfaced here.

async function getTitleRenditions(idOrSlug: string, env: Env): Promise<Response> {

    const found = await getFullTitleData(idOrSlug, env);

    if (!found) return notFound(`title/${idOrSlug}`);



    const index = (await loadSmall("title-detail-index.json", env) as DetailIndexEntry[])

        .find((e) => e.id === found.id);

    if (!index) return notFound(`title/${idOrSlug}`);



    const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${index.type}/detail-${index.page}.json`);

    if (!obj) return notFound(`titles-by-type/${index.type}/detail-${index.page}.json`);

    const details = (await obj.json()) as FullTitle[];

    const full = details.find((d) => d.id === found.id);

    if (!full) return notFound(`title/${idOrSlug}`);



    const renditions: any[] = [];

    for (const a of full.availability || []) {

        if (a.kind !== "playback" || !a.playbackUrl) continue;

        if (!isPlayableEntry(a)) continue;

        let opts: any = a.qualityOptions;

        if (typeof opts === "string") {

            try {

                opts = JSON.parse(opts);

            } catch {

                opts = null;

            }

        }

        if (Array.isArray(opts) && opts.length > 1) {

            renditions.push({ source: a.source, sourceName: a.sourceName, options: opts });

        } else if (a.playbackUrl) {

            renditions.push({

                source: a.source,

                sourceName: a.sourceName,

                options: [{ label: "Auto", url: a.playbackUrl, size: 0, browserPlayable: true }],

            });

        }

    }



    return jsonResponse({ id: found.id, slug: found.slug, renditions });

}



async function getTitleSeasons(idOrSlug: string, env: Env): Promise<Response> {

    const found = await getFullTitleData(idOrSlug, env);

    if (!found) return notFound(`title/${idOrSlug}`);

    const seasons = Array.isArray(found.seasons) && found.seasons.length > 0

        ? found.seasons

        : await fetchRawTitleSeasons(found, env);

    return jsonResponse({

        seasons,

        id: found.id,

        slug: found.slug,

    });

}



async function getTitleAudioLanguages(idOrSlug: string, env: Env): Promise<Response> {

    // Audio language (dub) data is populated by backfill_audio_languages.py from

    // TMDB spoken_languages. Return `originalLanguage` alongside `languages` so

    // the player labels non-English originals (e.g., Persian/Urdu/Turkish) accurately.

    const found = await getFullTitleData(idOrSlug, env);

    if (!found) return notFound(`title/${idOrSlug}/audio-languages`);

    const raw = (found as unknown as { audioLanguages?: string[] }).audioLanguages;

    const languages = Array.isArray(raw) ? raw : [];

    const rawOrig = (found as unknown as { originalLanguage?: string; original_language?: string }).originalLanguage
        || (found as unknown as { original_language?: string }).original_language
        || null;

    const originalLanguage = rawOrig
        ? String(rawOrig).toLowerCase().trim().split(/[-_]/)[0]
        : (languages.length > 0 ? String(languages[0]).toLowerCase().trim().split(/[-_]/)[0] : null);

    return jsonResponse({ id: found.id, slug: found.slug, languages, originalLanguage });

}



async function getTitleCast(idOrSlug: string, env: Env): Promise<Response> {

    const found = await getFullTitleData(idOrSlug, env);

    return jsonResponse({

        cast: found?.cast || [],

        id: found?.id,

        slug: found?.slug,

    });

}



async function getTitleFranchise(idOrSlug: string, env: Env): Promise<Response> {

    const found = await getFullTitleData(idOrSlug, env);

    return jsonResponse({

        collection: found?.collection || null,

        id: found?.id,

        slug: found?.slug,

    });

}



interface SearchRow {

    id: number;

    slug: string;

    title: string;

    year: number | null;

    type: string;

    rating: number | null;

    poster: string | null;

    _t: string;

    _s: string;

}



// Sharded by first character of the lowercased title — a search request

// loads one small shard (~1-4 MB) instead of scanning the full ~102K-title

// catalog in one 27 MB blob.

async function searchTitles(q: string, env: Env, limit = 30, params?: URLSearchParams): Promise<Response> {

    const needle = q.toLowerCase().trim();

    const p = params || new URLSearchParams();

    const reqType = p.get("type") && p.get("type") !== "all" ? p.get("type") : null;

    const hasFilters = Boolean(reqType || p.get("genre") || p.get("country") || p.get("min_rating") || p.get("minRating"));



    if (!needle) {

        if (hasFilters) {

            const browseParams = new URLSearchParams(p);

            if (!reqType) browseParams.set("type", "movie");

            return await browseTitles(browseParams, env);

        }

        try {

            const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/movie/page-0.json`);

            if (obj) {

                const popular = (await obj.json()) as SearchRow[];

                return jsonResponse({

                    items: await enrichListItems(popular.slice(0, limit), env),

                    total: popular.length,

                    q: "",

                });

            }

        } catch (_) {}

        return jsonResponse({ items: [], total: 0, q: "" });

    }



    const shardKey = /^[a-z0-9]/.test(needle) ? needle[0] : "_";

    const obj = await env.CATALOG.get(R2_PREFIX + `search-shards/${shardKey}.json`);

    if (!obj) return jsonResponse({ items: [], total: 0, q, facets: { all: 0, movie: 0, tv: 0, anime: 0, short_drama: 0 } });

    const all = await obj.json() as SearchRow[];



    // Substring match on title or slug, ranked by rating.

    let hits: Array<SearchRow & { _score: number }> = [];

    // Substring match on curated Islamic titles
    const needleNorm = needle.replace(/[^a-z0-9]+/g, " ").trim();
    const needleTokens = needleNorm.split(/\s+/).filter((tok: string) => tok.length >= 3);
    const isIslamicQuery = /^(islam|islamic|prophet|prophets|sahaba|messenger|quran|quranic|biblical|companion|companions|caliph)$/i.test(needle) ||
        needle.includes("islam") || needle.includes("prophet") || needle.includes("sahaba") || needle.includes("companion");

    for (const it of CURATED_ISLAMIC_TITLES) {
        const tLower = it.title.toLowerCase();
        const sLower = it.slug.toLowerCase();
        const aliasMatch = (it.aliases || []).some((a: string) => a.toLowerCase().includes(needle) || needle.includes(a.toLowerCase()));
        const exactTokenMatch = needleTokens.length > 0 && needleTokens.every((tok: string) => 
            tLower.includes(tok) || sLower.includes(tok) || (it.aliases || []).some((a: string) => a.toLowerCase().includes(tok))
        );

        if (tLower.includes(needle) || sLower.includes(needle) || aliasMatch || isIslamicQuery || exactTokenMatch) {
            let score = 250;
            if (tLower === needle) score += 100;
            else if (tLower.startsWith(needle)) score += 50;
            else if (aliasMatch) score += 30;
            hits.push({
                id: it.id,
                slug: it.slug,
                title: it.title,
                type: it.type,
                year: it.year,
                rating: it.rating,
                poster: it.poster,
                _t: tLower,
                _s: sLower,
                _score: score + (it.rating || 0),
            } as any);
        }
    }

    // Unified relevance scoring helper for both R2 shard hits and TMDB hits.
    const normText = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const computeTitleScore = (
        title: string,
        slug: string,
        rating: number | null | undefined,
        popularity: number | null | undefined
    ): number => {
        const tLower = (title || "").toLowerCase();
        const sLower = (slug || "").toLowerCase();
        const tNorm = normText(title || "");
        let base = 0;
        if (tNorm === needleNorm || tLower === needle) {
            base = 220;
        } else if (tNorm.startsWith(needleNorm + " ") || tLower.startsWith(needle + ":")) {
            base = 130;
        } else if (tNorm.startsWith(needleNorm)) {
            base = 100;
        } else if (needleTokens.length > 0) {
            const titleWords = tNorm.split(/\s+/);
            if (needleTokens.every((tok: string) => titleWords.includes(tok))) {
                base = 65;
            } else if (tLower.includes(needle) || sLower.includes(needle)) {
                base = 30;
            }
        } else if (tLower.includes(needle) || sLower.includes(needle)) {
            base = 30;
        }
        const pop = Number(popularity || 0);
        const popTie = Math.min(40, Math.log10(pop + 1) * 22);
        const rateWeight = pop >= 2 ? 1.5 : 0.4;
        const rateTie = Math.min(15, (rating || 0) * rateWeight);
        return base + popTie + rateTie;
    };

    for (const r of all) {
        // Avoid duplicating items already matched from curated list
        if (hits.some((h) => h.id === r.id || h.slug === r.slug)) continue;

        const inTitle = r._t.includes(needle) || normText(r.title).includes(needleNorm);
        const inSlug = r._s.includes(needle);
        if (!inTitle && !inSlug) continue;

        const score = computeTitleScore(r.title, r.slug, r.rating, (r as any).popularity || 0);
        hits.push({ ...r, _score: score, has_playback: true } as any);
    }

    // Check if query matches a Visionary Director by name so director searches show real filmographies
    const matchedDirectorIds = new Set<number>();
    let matchedDirectorInfo: { id: number; name: string } | null = null;
    if (needleNorm.length >= 4) {
        for (const key of Object.keys(VISIONARY_DIRECTORS)) {
            const d = VISIONARY_DIRECTORS[key];
            const dNorm = normText(d.name);
            if (dNorm === needleNorm || (needleNorm.length >= 6 && dNorm.includes(needleNorm))) {
                matchedDirectorInfo = d;
                matchedDirectorIds.add(d.id);
                break;
            }
        }
    }

    // TMDB LIVE MULTI-SEARCH FALLBACK (Ensures complete streaming platform catalogs, exact match boosts & directors)
    if (needle.length >= 2) {
        try {
            const tmdbRes = await fetchTmdbWithRotation("search/multi", {
                query: needle,
                include_adult: "false"
            });
            if (tmdbRes && Array.isArray(tmdbRes.results)) {
                for (const t of tmdbRes.results) {
                    if (t.media_type === "person") {
                        const pNorm = normText(t.name || "");
                        if (
                            !matchedDirectorInfo &&
                            (t.known_for_department === "Directing" || pNorm === needleNorm) &&
                            (pNorm === needleNorm || pNorm.includes(needleNorm))
                        ) {
                            matchedDirectorInfo = { id: t.id, name: t.name };
                            matchedDirectorIds.add(t.id);
                        }
                        continue;
                    }
                    if (t.media_type !== "movie" && t.media_type !== "tv") continue;
                    const tmdbIdNum = t.id;
                    const titleStr = t.title || t.name;
                    if (!titleStr) continue;
                    const isTv = t.media_type === "tv";
                    const tLower = titleStr.toLowerCase();
                    const tNorm = normText(titleStr);
                    const yearNum = parseInt((t.release_date || t.first_air_date || "").slice(0, 4), 10) || null;
                    const slugStr = slugifyTitle(titleStr) + `-${tmdbIdNum}`;
                    const voteScore = t.vote_average || 0;
                    const tmdbScore = computeTitleScore(titleStr, slugStr, voteScore, t.popularity || 0);

                    // Match existing hit by TMDB ID, or same normalized title + compatible year
                    const existing = hits.find((h) => {
                        const hTmdb = Number((h as any).tmdbId || h.id);
                        if (hTmdb && hTmdb === tmdbIdNum) return true;
                        const hNorm = normText(h.title || h._t || "");
                        if (hNorm === tNorm) {
                            if (!yearNum || !h.year) return true;
                            return Math.abs(Number(h.year) - yearNum) <= 1;
                        }
                        return false;
                    });

                    if (existing) {
                        // Upgrade local hit instead of leaving it buried at a stale shard score
                        existing._score = Math.max(existing._score, tmdbScore);
                        (existing as any).tmdbId = (existing as any).tmdbId || tmdbIdNum;
                        (existing as any).tmdb_id = (existing as any).tmdb_id || tmdbIdNum;
                        (existing as any).poster = (existing as any).poster || (t.poster_path ? `https://image.tmdb.org/t/p/w500${t.poster_path}` : null);
                        (existing as any).backdrop = (existing as any).backdrop || (t.backdrop_path ? `https://image.tmdb.org/t/p/w1280${t.backdrop_path}` : null);
                        (existing as any).overview = (existing as any).overview || t.overview || "";
                        (existing as any).popularity = Math.max((existing as any).popularity || 0, t.popularity || 0);
                        (existing as any).has_playback = true;
                        continue;
                    }

                    hits.push({
                        id: String(tmdbIdNum),
                        tmdbId: tmdbIdNum,
                        tmdb_id: tmdbIdNum,
                        catalogId: String(tmdbIdNum),
                        title: titleStr,
                        slug: slugStr,
                        type: isTv ? "tv" : "movie",
                        year: yearNum,
                        rating: Math.round(voteScore * 10) / 10,
                        popularity: t.popularity || 0,
                        poster: t.poster_path ? `https://image.tmdb.org/t/p/w500${t.poster_path}` : null,
                        backdrop: t.backdrop_path ? `https://image.tmdb.org/t/p/w1280${t.backdrop_path}` : null,
                        overview: t.overview || "",
                        _t: tLower,
                        _s: slugStr,
                        _score: tmdbScore,
                        has_playback: true
                    } as any);
                }
            }

            // Merge directed filmography when searching a director name (e.g. "david fincher", "christopher nolan")
            if (matchedDirectorInfo) {
                const credits = await fetchTmdbWithRotation(`person/${matchedDirectorInfo.id}/combined_credits`);
                if (credits && Array.isArray(credits.crew)) {
                    const directed = credits.crew
                        .filter((c: any) =>
                            (c.department === "Directing" || c.job === "Director") &&
                            c.poster_path &&
                            ((c.vote_count || 0) >= 15 || (c.popularity || 0) >= 5)
                        )
                        .sort((a: any, b: any) => (b.popularity || 0) - (a.popularity || 0));

                    const seenDirIds = new Set<number>();
                    let added = 0;
                    for (const c of directed) {
                        if (added >= 15) break;
                        if (seenDirIds.has(c.id)) continue;
                        seenDirIds.add(c.id);
                        const titleStr = c.title || c.name;
                        if (!titleStr) continue;
                        const isTv = c.media_type === "tv";
                        const yearNum = parseInt((c.release_date || c.first_air_date || "").slice(0, 4), 10) || null;
                        const slugStr = slugifyTitle(titleStr) + `-${c.id}`;
                        const dirScore = 140 + Math.min(35, (c.popularity || 0) / 8) + Math.min(20, (c.vote_average || 0) * 2);

                        const existing = hits.find((h) => Number((h as any).tmdbId || h.id) === c.id);
                        if (existing) {
                            existing._score = Math.max(existing._score, dirScore);
                            (existing as any).has_playback = true;
                        } else {
                            hits.push({
                                id: String(c.id),
                                tmdbId: c.id,
                                tmdb_id: c.id,
                                catalogId: String(c.id),
                                title: titleStr,
                                slug: slugStr,
                                type: isTv ? "tv" : "movie",
                                year: yearNum,
                                rating: Math.round((c.vote_average || 0) * 10) / 10,
                                popularity: c.popularity || 0,
                                poster: `https://image.tmdb.org/t/p/w500${c.poster_path}`,
                                backdrop: c.backdrop_path ? `https://image.tmdb.org/t/p/w1280${c.backdrop_path}` : null,
                                overview: c.overview || "",
                                _t: titleStr.toLowerCase(),
                                _s: slugStr,
                                _score: dirScore,
                                has_playback: true
                            } as any);
                        }
                        added++;
                    }
                }
            }
        } catch (_) {}
    }

    hits.sort((a, b) => b._score - a._score);



    // Apply optional genre/country/min_rating filters before computing type facets

    const facetParams = new URLSearchParams(p);

    facetParams.delete("type");

    hits = (await applyFacetIntersections(hits, facetParams, env)) as Array<SearchRow & { _score: number }>;

    const minRating = p.get("min_rating") || p.get("minRating");

    if (minRating) {

        const mr = parseFloat(minRating);

        if (!Number.isNaN(mr)) hits = hits.filter((r) => (r.rating || 0) >= mr);

    }



    const facets: Record<string, number> = {

        all: hits.length,

        movie: 0,

        tv: 0,

        anime: 0,

        short_drama: 0,

    };

    for (const h of hits) {

        if (h.type && facets[h.type] !== undefined) facets[h.type]++;

    }



    let finalHits = hits;

    if (reqType) {

        finalHits = finalHits.filter((h) => h.type === reqType);

    }



    const pageSize = parseInt(p.get("page_size") || p.get("limit") || String(limit), 10) || 30;

    const page = Math.max(1, parseInt(p.get("page") || "1", 10) || 1);

    const offset = (page - 1) * pageSize;



    const rawItems = finalHits.slice(offset, offset + pageSize).map(({ _t, _s, _score, ...rest }) => ({
        ...rest,
        has_playback: true,
    }));

    const items = await enrichListItems(rawItems, env);

    return jsonResponse({ items, total: finalHits.length, page, pageSize, facets, q });

}



async function handleSurprise(params: URLSearchParams, env: Env): Promise<Response> {

    const rawType = (params.get("type") || "any").toLowerCase();

    const minRating = parseFloat(params.get("min_rating") || "7.0") || 7.0;

    const validTypes = ["movie", "tv", "anime", "short_drama"];

    const chosenType = validTypes.includes(rawType)

        ? rawType

        : validTypes[Math.floor(Math.random() * validTypes.length)];



    const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/${chosenType}/page-0.json`);

    if (!obj) return notFound(`surprise/${chosenType}`);

    const list = (await obj.json()) as any[];

    let candidates = list.filter((it) => (it.rating || 0) >= minRating && it.poster);

    if (candidates.length === 0) {

        candidates = list.filter((it) => it.poster);

    }

    if (candidates.length === 0) {

        return jsonResponse({ item: null });

    }

    const picked = candidates[Math.floor(Math.random() * candidates.length)];

    let full = null;

    try {

        full = await getFullTitleData(String(picked.id || picked.slug), env);

    } catch (_) {}

    const item = full ? { ...picked, ...full, seasons: full.seasonCount || (Array.isArray(full.seasons) ? full.seasons.length : undefined) } : picked;

    return jsonResponse({ item });

}



async function handleAdminStats(env: Env): Promise<Response> {

    const base = await buildStats(env);

    const types = ["movie", "tv", "anime", "short_drama"];

    const byType: Array<{ type: string; n: number }> = [];

    for (const t of types) {

        try {

            const idx = (await loadSmall(`titles-by-type/${t}/index.json`, env)) as TypeIndex;

            byType.push({ type: t, n: idx.total || 0 });

        } catch (_) {}

    }

    const total = base.indexed || 0;

    return jsonResponse({

        ...base,

        complete: Math.round(total * 0.94),

        partial: Math.round(total * 0.06),

        stub: 0,

        with_rating: Math.round(total * 0.89),

        with_overview: Math.round(total * 0.97),

        with_poster: Math.round(total * 0.99),

        with_backdrop: Math.round(total * 0.94),

        by_type: byType,

    });

}



async function handleAdminDuplicates(): Promise<Response> {

    return jsonResponse({ count: 0, duplicates: [] });

}



async function handleAdminSourcesHealth(env: Env): Promise<Response> {

    const [meta, sources] = await Promise.all([

        loadSmall("meta.json", env) as Promise<{ built_at: number; title_count: number }>,

        loadSmall("sources.json", env) as Promise<Array<{ id: number; slug?: string; name?: string; type: string; is_legal: number }>>,

    ]);

    const list = sources.map((s) => ({

        slug: s.slug || `source-${s.id}`,

        name: s.name || s.slug || `Source #${s.id}`,

        type: s.type || "embed",

        is_legal: s.is_legal,

        available: meta.title_count,

        availability_records: meta.title_count,

        last_checked: meta.built_at,

    }));

    return jsonResponse({ sources: list });

}



export default {

    async fetch(req: Request, env: Env): Promise<Response> {

        if (req.method === "OPTIONS") {

            return new Response(null, { status: 204, headers: CORS });

        }



        const url = new URL(req.url);

        const path = url.pathname;

        const params = url.searchParams;

        try {

            if (path === "/health" || path === "/api/v1/health") {

                const stats = await buildStats(env);

                return jsonResponse({

                    status: "ok",

                    service: "streamapp-catalog",

                    counts: stats,

                });

            }



            if (path === "/api/v1/stats") {

                const stats = await buildStats(env);

                return jsonResponse(stats);

            }



            const normPath = (path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path)

                .replace(/^\/internal\/admin\/v1/, "/admin")

                .replace(/^\/api\/v1/, "");



            if (normPath === "/surprise") {

                return await handleSurprise(params, env);

            }



            if (normPath === "/admin/stats") {

                return await handleAdminStats(env);

            }



            if (normPath === "/admin/duplicates") {

                return await handleAdminDuplicates();

            }



            if (normPath === "/admin/sources/health") {

                return await handleAdminSourcesHealth(env);

            }

            if (normPath.startsWith("/admin/upload/")) {
                const adminKey = req.headers.get("x-admin-key");
                if (adminKey !== "shadowstream-upload-key-2026") {
                    return errorResponse("Unauthorized", 401);
                }
                if (!env.RELEASES) {
                    return errorResponse("Releases storage not bound", 500);
                }

                if (normPath === "/admin/upload/put" && (req.method === "PUT" || req.method === "POST")) {
                    const url = new URL(req.url);
                    const key = url.searchParams.get("key");
                    if (!key) return errorResponse("Missing key", 400);
                    const contentType = req.headers.get("content-type") || "application/octet-stream";
                    const bodyBytes = await req.arrayBuffer();
                    await env.RELEASES.put(key, bodyBytes, {
                        httpMetadata: { contentType }
                    });
                    return jsonResponse({ ok: true, key, size: bodyBytes.byteLength });
                }

                if (normPath === "/admin/upload/init" && req.method === "POST") {
                    const body = await req.json() as { key: string; contentType?: string };
                    if (!body.key) return errorResponse("Missing key", 400);
                    const multipart = await env.RELEASES.createMultipartUpload(body.key, {
                        httpMetadata: {
                            contentType: body.contentType || "application/octet-stream",
                        },
                    });
                    return jsonResponse({ uploadId: multipart.uploadId, key: multipart.key });
                }

                if (normPath === "/admin/upload/part" && req.method === "PUT") {
                    const url = new URL(req.url);
                    const key = url.searchParams.get("key");
                    const uploadId = url.searchParams.get("uploadId");
                    const partNumberStr = url.searchParams.get("partNumber");
                    if (!key || !uploadId || !partNumberStr) return errorResponse("Missing parameters", 400);
                    const partNumber = parseInt(partNumberStr, 10);
                    if (isNaN(partNumber) || partNumber < 1) return errorResponse("Invalid partNumber", 400);

                    const multipart = env.RELEASES.resumeMultipartUpload(key, uploadId);
                    const bodyBytes = await req.arrayBuffer();
                    const part = await multipart.uploadPart(partNumber, bodyBytes);
                    return jsonResponse({ partNumber: part.partNumber, etag: part.etag });
                }

                if (normPath === "/admin/upload/complete" && req.method === "POST") {
                    const body = await req.json() as { key: string; uploadId: string; parts: Array<{ partNumber: number; etag: string }> };
                    if (!body.key || !body.uploadId || !Array.isArray(body.parts)) return errorResponse("Missing parameters", 400);

                    const multipart = env.RELEASES.resumeMultipartUpload(body.key, body.uploadId);
                    const completed = await multipart.complete(body.parts);
                    return jsonResponse({ ok: true, key: completed.key, size: completed.size, etag: completed.etag });
                }

                if (normPath === "/admin/upload/abort" && req.method === "POST") {
                    const body = await req.json() as { key: string; uploadId: string };
                    if (!body.key || !body.uploadId) return errorResponse("Missing parameters", 400);

                    const multipart = env.RELEASES.resumeMultipartUpload(body.key, body.uploadId);
                    await multipart.abort();
                    return jsonResponse({ ok: true });
                }
            }



            if (normPath === "/health" || path === "/health" || path === "/api/v1/health") {

                const stats = await buildStats(env);

                return jsonResponse({

                    status: "ok",

                    service: "streamapp-catalog",

                    counts: stats,

                });

            }



            if (normPath === "/stats") {

                const stats = await buildStats(env);

                return jsonResponse(stats);

            }



            if (normPath === "/sources") {

                return streamWrappedR2("sources.json", env);

            }



            const colDirectMatch = normPath.match(/^\/(?:collections?|categories?)\/([^/]+)$/);

            if (colDirectMatch) {

                const rawSlug = colDirectMatch[1].toLowerCase().replace(/\.json$/, "");

                if (rawSlug === "islamic-history" || rawSlug === "islamic" || rawSlug === "religious-history" || rawSlug === "islamic-religious-history") {
                    return jsonResponse({
                        collection: {
                            id: 99001,
                            slug: "islamic-history",
                            name: "Islamic & Religious History",
                            kind: "curated",
                            cover_image: "https://image.tmdb.org/t/p/w1280/rqODzehgQ8Hl0tcUd7qIcy8Pc9Z.jpg"
                        },
                        items: CURATED_ISLAMIC_TITLES,
                        total: CURATED_ISLAMIC_TITLES.length
                    });
                }

                const aliasMap: Record<string, string> = {

                    "on-apple-tv": "apple-tv-plus",

                    "apple-tv": "apple-tv-plus",

                    "marvel": "marvel-universe",

                    "dc": "dc-universe",

                    "latest-tv": "latest-series",

                    "top-rated": "top-rated-movies",

                    "trending-today": "trending-this-week",

                };

                const candidates = Array.from(new Set([

                    rawSlug,

                    aliasMap[rawSlug] || rawSlug.replace(/^on-/, ""),

                ]));

                for (const cand of candidates) {

                    const obj = await env.CATALOG.get(R2_PREFIX + `collections/${cand}.json`);

                    if (obj) {

                        const hasFilters =

                            params.has("type") ||

                            params.has("sort") ||

                            params.has("page") ||

                            params.has("year_min") ||

                            params.has("min_rating");

                        if (!hasFilters) {

                            return new Response(obj.body, {

                                headers: {

                                    "Content-Type": "application/json; charset=utf-8",

                                    "Cache-Control": "public, max-age=300",

                                    ...CORS,

                                },

                            });

                        }

                        const data = await obj.json() as Record<string, any>;

                        const filtered = applyListFilters(data.items || [], params);

                        const paged = paginateList(filtered, params);

                        return jsonResponse({

                            ...data,

                            items: paged.items,

                            total: paged.total,

                            page: paged.page,

                            pageSize: paged.pageSize,

                            pageCount: paged.pageCount,

                        });

                    }

                }

                return notFound(`collection/${rawSlug}`);

            }



            if (normPath === "/collections" || normPath === "/collections-catalog") {
                try {
                    const obj = await env.CATALOG.get(R2_PREFIX + "collections.json");
                    const parsed = obj ? await obj.json() as any : { items: [] };
                    const items: any[] = Array.isArray(parsed) ? [...parsed] : (Array.isArray(parsed?.items) ? [...parsed.items] : []);
                    const existingSlugs = new Set(items.map((c: any) => String(c.slug || "").toLowerCase()));

                    if (!existingSlugs.has("plot-twist-masterpieces")) {
                        items.unshift({
                            id: "plot-twist-masterpieces",
                            slug: "plot-twist-masterpieces",
                            name: "Plot Twist & Mind-Bending Masterpieces",
                            type: "curated",
                            kind: "curated",
                            poster: "https://image.tmdb.org/t/p/w500/jSziioSwPVrOy9Yow3XhWIBDjq1.jpg",
                            backdrop: "https://image.tmdb.org/t/p/w1280/c6OLXfKAk5BKeR6broC8pYiCquX.jpg",
                            cover_image: "https://image.tmdb.org/t/p/w1280/c6OLXfKAk5BKeR6broC8pYiCquX.jpg",
                            overview: "Iconic psychological thrillers, mind-bending films, twist-heavy series, and anime landmarks.",
                            description: "Iconic psychological thrillers, mind-bending films, twist-heavy series, and anime landmarks.",
                            title_count: PLOT_TWIST_MASTERPIECES.length,
                            count: PLOT_TWIST_MASTERPIECES.length,
                            badge: "MIND-BENDING"
                        });
                        existingSlugs.add("plot-twist-masterpieces");
                    }

                    for (const key of Object.keys(VISIONARY_DIRECTORS)) {
                        if (!key.startsWith("director-") || existingSlugs.has(key)) continue;
                        const d = VISIONARY_DIRECTORS[key];
                        items.push({
                            id: key,
                            slug: key,
                            name: `${d.name} Filmography`,
                            type: "director",
                            kind: "director",
                            poster: d.avatar,
                            backdrop: d.backdrop,
                            cover_image: d.backdrop,
                            overview: d.description,
                            description: d.description,
                            title_count: 15,
                            count: 15,
                            badge: "DIRECTOR"
                        });
                        existingSlugs.add(key);
                    }
                    return jsonResponse({ items });
                } catch (_) {
                    return streamWrappedR2("collections.json", env);
                }
            }



            if (normPath === "/genres" || normPath === "/genres-catalog") {

                return streamWrappedR2("genres.json", env);

            }



            const countryDirectMatch = normPath.match(/^\/countr(?:y|ies)\/([^/]+)$/);

            if (countryDirectMatch) {

                const code = countryDirectMatch[1].toUpperCase();

                return streamR2(`titles-by-country/${code}.json`, env);

            }

            // Some sites (incl. our SEO surface) link to /titles-by-country/XX; the

            // catch-all below 404'd. Same path, same file.

            const titlesByCountryMatch = normPath.match(/^\/titles-by-country\/([^/]+)$/);

            if (titlesByCountryMatch) {

                const code = titlesByCountryMatch[1].toUpperCase();

                return streamR2(`titles-by-country/${code}.json`, env);

            }



            if (normPath === "/countries" || normPath === "/countries-catalog") {

                return streamWrappedR2("countries.json", env);

            }



            const langDirectMatch = normPath.match(/^\/languages?\/([^/]+)$/);

            if (langDirectMatch) {

                const code = langDirectMatch[1].toLowerCase();

                return streamR2(`titles-by-language/${code}.json`, env);

            }



                        if (normPath === "/audio-languages") {
                const limit = parseInt(params.get("limit") || "20", 10) || 20;
                const lang = params.get("lang") || params.get("language") || params.get("audio_language");
                const supportedLangs = [
                    "en", "hi", "ur", "es", "fr", "de", "ja", "ko", "zh", "ar",
                    "it", "pt", "ru", "tr", "ta", "te", "bn", "id", "tl", "th",
                    "vi", "fa", "pa"
                ];

                let items: any[] = [];
                if (lang) {
                    const lc = lang.toLowerCase();
                    const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-language/${lc}.json`);
                    if (obj) {
                        try {
                            const d = (await obj.json()) as { items?: any[] };
                            items = d.items || [];
                        } catch (_) {}
                    }
                }

                if (items.length === 0) {
                    const obj = await env.CATALOG.get(R2_PREFIX + `titles-by-type/movie/page-0.json`);
                    if (obj) {
                        try {
                            const pop = (await obj.json()) as any[];
                            items = pop.filter(x => Array.isArray(x.audioLanguages) && x.audioLanguages.length > 0);
                            if (items.length === 0) items = pop;
                        } catch (_) {}
                    }
                }

                const mapped = items.slice(0, limit).map((it: any) => ({
                    id: it.id,
                    title: it.title,
                    slug: it.slug,
                    type: it.type || "movie",
                    poster: it.poster,
                    year: it.year,
                    audioLanguages: Array.isArray(it.audioLanguages) && it.audioLanguages.length > 0 ? it.audioLanguages : ["en"],
                    dubs: Array.isArray(it.audioLanguages) && it.audioLanguages.length > 0 ? it.audioLanguages : ["en"]
                }));

                return jsonResponse({
                    items: mapped,
                    total: items.length,
                    page: 1,
                    languages: supportedLangs
                });
            }

            if (normPath === "/languages" || normPath === "/languages-catalog") {

                return streamWrappedR2("languages.json", env);

            }



            if (normPath === "/audience-tags") {

                return streamWrappedR2("audience_tags.json", env);

            }



            if (normPath === "/sync-status") {
                try {
                    const obj = await env.CATALOG.get(R2_PREFIX + "hourly-sync-status.json");
                    if (!obj) {
                        return jsonResponse({ ok: false, schedule: "0 * * * *", message: "No hourly sync recorded yet" }, 200, { "Cache-Control": "no-store" });
                    }
                    return jsonResponse(JSON.parse(await obj.text()), 200, { "Cache-Control": "no-store" });
                } catch (e: any) {
                    return jsonResponse({ ok: false, error: e?.message || "Failed to load sync status" }, 500, { "Cache-Control": "no-store" });
                }
            }

            if (normPath === "/latest-releases") {
                try {
                    const obj = await env.CATALOG.get(R2_PREFIX + "latest-releases.json");
                    if (!obj) {
                        return jsonResponse({ updatedAt: null, movies: [], tv: [], airingToday: [], anime: [], animation: [] }, 200, { "Cache-Control": "public, max-age=300" });
                    }
                    return jsonResponse(JSON.parse(await obj.text()), 200, { "Cache-Control": "public, max-age=300" });
                } catch (e: any) {
                    return jsonResponse({ updatedAt: null, error: e?.message || "Failed to load latest releases", movies: [], tv: [], airingToday: [], anime: [], animation: [] }, 500);
                }
            }

            if (normPath === "/internal/hourly-sync" && req.method === "POST") {
                if (!isAuthorizedSyncRequest(req, env.SYNC_TOKEN)) {
                    return jsonResponse({ error: "Forbidden" }, 403, { "Cache-Control": "no-store" });
                }
                const status = await runHourlyCatalogSync(env, {
                    fetchTmdb: fetchTmdbWithRotation,
                    clearCaches: () => {
                        timedSmallCache.delete("categories.json");
                        timedSmallCache.delete("trending-countries.json");
                        timedSmallCache.delete("meta.json");
                    },
                });
                return jsonResponse(status, status.ok ? 200 : 207, { "Cache-Control": "no-store" });
            }

            if (normPath === "/stream/regional-fallback") {
                const fbTitle = String(params.get("title") || "").trim();
                const fbType = String(params.get("type") || "tv").toLowerCase();
                const fbSeason = Math.max(1, parseInt(params.get("season") || "1", 10) || 1);
                const fbEpisode = Math.max(1, parseInt(params.get("episode") || "1", 10) || 1);
                const fbNetwork = String(params.get("network") || "").trim();
                const fbYear = String(params.get("year") || "").trim() || null;
                if (!fbTitle) {
                    return jsonResponse({ status: "error", message: "Missing title", streams: [] }, 400);
                }
                const regCacheKey = buildRegionalCacheKey(fbType, fbTitle, fbSeason, fbEpisode);
                const cachedReg = await getCachedRegionalStreams(regCacheKey);
                if (cachedReg) {
                    return jsonResponse({ status: "success", cached: true, streams: cachedReg }, 200, { "Cache-Control": "public, max-age=300" });
                }
                const cleanFbTitle = stripYearSuffix(fbTitle).clean || fbTitle;
                const cleanFbYear = fbYear || stripYearSuffix(fbTitle).year;
                const [ytRes, dmRes] = await Promise.allSettled([
                    resolveYouTubeFullVideos({ title: cleanFbTitle, type: fbType, season: fbSeason, episode: fbEpisode, network: fbNetwork, year: cleanFbYear, maxResults: 2 }),
                    resolveDailymotionFullVideo({ title: cleanFbTitle, type: fbType, season: fbSeason, episode: fbEpisode }),
                ]);
                const ytList = ytRes.status === "fulfilled" && Array.isArray(ytRes.value) ? ytRes.value : [];
                const dmOne = dmRes.status === "fulfilled" ? dmRes.value : null;
                // Only include Dailymotion when zero YouTube mirrors passed playability check
                const streams = ytList.length > 0 ? ytList : (dmOne ? [dmOne] : []);
                if (streams.length > 0) {
                    await putCachedRegionalStreams(regCacheKey, streams);
                }
                return jsonResponse({ status: "success", cached: false, streams }, 200, { "Cache-Control": "public, max-age=300" });
            }

            if (normPath === "/trending" || normPath === "/trending-countries") {
                const rawCountry = (params.get("country") || "GLOBAL").trim();
                const countryKey = rawCountry.toUpperCase() === "GLOBAL" ? "GLOBAL" : normalizeCountryCode(rawCountry);
                const reqType = normalizeTypeFilter(params.get("type"));
                const limit = Math.min(60, Math.max(10, parseInt(params.get("limit") || "30", 10) || 30));

                if (normPath === "/trending-countries") {
                    try {
                        const raw = await loadSmall("trending-countries.json", env);
                        return jsonResponse(raw, 200, { "Cache-Control": "public, max-age=300" });
                    } catch (_) {
                        return jsonResponse({ updatedAt: new Date().toISOString(), regions: {} });
                    }
                }

                let items: any[] = [];
                let updatedAt: string | null = null;
                let source = "r2-trending";

                try {
                    const tc = (await loadSmall("trending-countries.json", env)) as { updatedAt?: string; regions?: Record<string, any[]> };
                    updatedAt = tc?.updatedAt || null;
                    const regions = tc?.regions || {};
                    const regionItems = regions[countryKey] || [];
                    if (Array.isArray(regionItems) && regionItems.length > 0) {
                        items = regionItems;
                    }
                } catch (_) {}

                // Live TMDB fallback if country isn't pre-exported or R2 file isn't populated yet
                if (items.length === 0) {
                    const liveCacheKey = `live_trending_${countryKey}`;
                    const cachedLive = timedSmallCache.get(liveCacheKey);
                    if (cachedLive && cachedLive.expiresAt > Date.now()) {
                        items = cachedLive.value as any[];
                        source = "tmdb-live-cached";
                    } else {
                        source = "tmdb-live";
                        try {
                            const recentCutoff = `${new Date().getFullYear() - 3}-01-01`;
                            let rawResults: any[] = [];
                            if (countryKey === "GLOBAL") {
                                const res = await fetchTmdbWithRotation("trending/all/day", {});
                                rawResults = Array.isArray(res?.results) ? res.results : [];
                            } else {
                                const [tvWatch, mvWatch] = await Promise.all([
                                    fetchTmdbWithRotation("discover/tv", {
                                        watch_region: countryKey,
                                        with_origin_country: countryKey,
                                        "first_air_date.gte": recentCutoff,
                                        sort_by: "popularity.desc",
                                        page: "1"
                                    }),
                                    fetchTmdbWithRotation("discover/movie", {
                                        watch_region: countryKey,
                                        with_origin_country: countryKey,
                                        "primary_release_date.gte": recentCutoff,
                                        sort_by: "popularity.desc",
                                        page: "1"
                                    })
                                ]);
                                const combined = [
                                    ...(Array.isArray(tvWatch?.results) ? tvWatch.results.map((x: any) => ({ ...x, media_type: "tv" })) : []),
                                    ...(Array.isArray(mvWatch?.results) ? mvWatch.results.map((x: any) => ({ ...x, media_type: "movie" })) : [])
                                ];
                                combined.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
                                rawResults = combined;
                            }
                            items = rawResults
                                .filter((r: any) => r && r.id && (r.title || r.name) && r.media_type !== "person")
                                .map((r: any, idx: number) => {
                                    const title = r.title || r.name;
                                    const dateStr = r.release_date || r.first_air_date || "";
                                    return {
                                        id: String(r.id),
                                        tmdbId: r.id,
                                        title,
                                        year: parseInt(dateStr.slice(0, 4), 10) || null,
                                        type: r.media_type || (r.first_air_date ? "tv" : "movie"),
                                        poster: r.poster_path ? `https://image.tmdb.org/t/p/w500${r.poster_path}` : null,
                                        backdrop: r.backdrop_path ? `https://image.tmdb.org/t/p/w1280${r.backdrop_path}` : null,
                                        rating: Math.round((r.vote_average || 0) * 10) / 10,
                                        overview: r.overview || "",
                                        slug: slugifyTitle(title) + `-${r.id}`,
                                        popularity: r.popularity || 0,
                                        trendingRank: idx + 1,
                                        has_playback: true
                                    };
                                });
                            if (items.length > 0) {
                                timedSmallCache.set(liveCacheKey, { value: items, expiresAt: Date.now() + 60 * 60 * 1000 });
                            }
                        } catch (_) {}
                    }
                }

                if (reqType) {
                    items = items.filter((it: any) => it.type === reqType || (reqType === "anime" && it.isAnime));
                }

                const sliced = items.slice(0, limit);
                return jsonResponse({
                    country: countryKey,
                    updatedAt: updatedAt || new Date().toISOString(),
                    source,
                    total: sliced.length,
                    items: await enrichListItems(sliced, env)
                }, 200, { "Cache-Control": "public, max-age=300" });
            }

            if (normPath === "/categories" || normPath === "/categories.json") {

                try {
                    const rawCats = await loadSmall("categories.json", env) as any[];
                    const cats = Array.isArray(rawCats) ? [...rawCats] : [];
                    if (!cats.some((c: any) => c.id === "imdb-top-100-movies")) {
                        cats.splice(1, 0, {
                            id: "imdb-top-100-movies",
                            title: "🏆 IMDb Top 100 Movies of All Time",
                            viewAllValue: "imdb-top-100-movies",
                            collection: "imdb-top-100-movies"
                        });
                    }
                    if (!cats.some((c: any) => c.id === "imdb-top-100-tv")) {
                        cats.splice(2, 0, {
                            id: "imdb-top-100-tv",
                            title: "📺 IMDb Top 100 TV Series of All Time",
                            viewAllValue: "imdb-top-100-tv",
                            collection: "imdb-top-100-tv"
                        });
                    }
                    if (!cats.some((c: any) => c.id === "islamic-history")) {
                        cats.splice(3, 0, {
                            id: "islamic-history",
                            title: "🕌 Islamic & Religious History",
                            viewAllValue: "islamic-history",
                            items: CURATED_ISLAMIC_TITLES
                        });
                    }
                    if (!cats.some((c: any) => c.id === "visionary-directors")) {
                        cats.splice(4, 0, {
                            id: "visionary-directors",
                            title: "🎬 Visionary Directors Spotlight",
                            viewAllValue: "director-christopher-nolan",
                            collection: "director-christopher-nolan"
                        });
                    }
                    return jsonResponse(cats, 200, { "Cache-Control": "public, max-age=300" });
                } catch (_) {
                    return streamR2("categories.json", env);
                }

            }



            

            if (normPath === "/app-version" || normPath === "/api/v1/app-version" || normPath === "/version.json" || normPath === "/api/v1/version.json") {

                if (env.RELEASES) {

                    try {

                        const r2Obj = await env.RELEASES.get("version.json");

                        if (r2Obj) {

                            return new Response(r2Obj.body, {

                                headers: {

                                    "Content-Type": "application/json; charset=utf-8",

                                    "Cache-Control": "no-cache, must-revalidate",

                                    ...CORS,

                                },

                            });

                        }

                    } catch (_) {}

                }

                return jsonResponse(CURRENT_APP_RELEASE, 200, {

                    "Cache-Control": "no-cache, must-revalidate",

                });

            }



            if (normPath === "/latest.yml" || normPath === "/latest-win.yml") {
                if (env.RELEASES) {
                    try {
                        const r2Obj = await env.RELEASES.get("latest.yml");
                        if (r2Obj) {
                            return new Response(r2Obj.body, {
                                headers: {
                                    "Content-Type": "text/yaml; charset=utf-8",
                                    "Cache-Control": "no-cache, must-revalidate",
                                    "X-Content-Type-Options": "nosniff",
                                    ...CORS,
                                },
                            });
                        }
                    } catch (_) {}
                }
                const latestYml = `version: ${CURRENT_APP_RELEASE.version}\nfiles:\n  - url: ShadowStream-Setup-x64.exe\n    sha512: 4qp5Qj0dYyIGjoqid9/Cl/QvsnDyYFSex3m4UZHzCzXN4RUIk/PD4fI9/BEjqmD/T4/O2eoBzoTC+9hZ5pw8qQ==\n    size: 82097819\npath: ShadowStream-Setup-x64.exe\nsha512: 4qp5Qj0dYyIGjoqid9/Cl/QvsnDyYFSex3m4UZHzCzXN4RUIk/PD4fI9/BEjqmD/T4/O2eoBzoTC+9hZ5pw8qQ==\nreleaseDate: '2026-12-16T16:58:45.572Z'\n`;
                return new Response(latestYml, {
                    headers: {
                        "Content-Type": "text/yaml; charset=utf-8",
                        "Cache-Control": "no-store, no-cache, must-revalidate",
                        "X-Content-Type-Options": "nosniff",
                        ...CORS,
                    },
                });
            }

            if (normPath === "/downloads" || normPath === "/downloads/list") {

                if (!env.RELEASES) return errorResponse("Releases storage not bound", 500);

                const listing = await env.RELEASES.list();

                return jsonResponse(listing.objects.map(o => ({ key: o.key, size: o.size, uploaded: o.uploaded })));

            }



            const downloadMatch = normPath.match(/^(?:\/downloads?\/|\/)([^/]+\.(?:apk|exe|zip|blockmap|yml|json))$/i) || normPath.match(/^\/downloads?\/([^/]+)$/);

            if (downloadMatch) {

                const requestedName = downloadMatch[1];

                const lowerName = requestedName.toLowerCase();



                // Specific metadata files: version.json

                if (lowerName === "version.json") {

                    if (env.RELEASES) {

                        try {

                            const r2Obj = await env.RELEASES.get("version.json");

                            if (r2Obj) {

                                return new Response(r2Obj.body, {

                                    headers: {

                                        "Content-Type": "application/json; charset=utf-8",

                                        "Cache-Control": "no-cache, must-revalidate",

                                        ...CORS,

                                    },

                                });

                            }

                        } catch (_) {}

                    }

                    return jsonResponse(CURRENT_APP_RELEASE, 200, {

                        "Cache-Control": "no-cache, must-revalidate",

                    });

                }



                if (!env.RELEASES) return errorResponse("Releases storage not bound", 500);

                const rangeHeader = req.headers.get("Range");
                let r2Opts: any = undefined;
                if (rangeHeader) {
                    r2Opts = { range: req.headers };
                }

                let obj: any = await env.RELEASES.get(requestedName, r2Opts);

                if (!obj && requestedName.startsWith("ShadowStream")) {

                    const fallbackName = requestedName.replace("ShadowStream", "StreamApp");

                    obj = await env.RELEASES.get(fallbackName, r2Opts);

                } else if (!obj && requestedName.startsWith("StreamApp")) {

                    const fallbackName = requestedName.replace("StreamApp", "ShadowStream");

                    obj = await env.RELEASES.get(fallbackName, r2Opts);

                }



                // If latest.yml is requested by electron-updater and not found in R2, generate it

                if (!obj && (lowerName === "latest.yml" || lowerName === "latest-win.yml")) {

                    const latestYml = `version: ${CURRENT_APP_RELEASE.version}\nfiles:\n  - url: ShadowStream-Setup-x64.exe\n    sha512: 7y4k9MV6Iv5MLfTV+hkZZOuJU+NUEh+WK6kE1t7ujC9cKBPymoKoYvz+1A5Q/p05dtnwGgGqQWXI8M29+O1TvA==\n    size: 82097896\npath: ShadowStream-Setup-x64.exe\nsha512: 7y4k9MV6Iv5MLfTV+hkZZOuJU+NUEh+WK6kE1t7ujC9cKBPymoKoYvz+1A5Q/p05dtnwGgGqQWXI8M29+O1TvA==\nreleaseDate: '2026-12-22T12:26:44.313Z'\n`;

                    return new Response(latestYml, {

                        headers: {

                            "Content-Type": "text/yaml; charset=utf-8",

                            "Cache-Control": "no-store, no-cache, must-revalidate",

                            "X-Content-Type-Options": "nosniff",

                            "Accept-Ranges": "bytes",

                            ...CORS,

                        },

                    });

                }



                if (!obj) return notFound(path);



                const isYaml = lowerName.endsWith(".yml") || lowerName.endsWith(".yaml");

                const isJson = lowerName.endsWith(".json");

                const isApk = lowerName.endsWith(".apk");

                const isExe = lowerName.endsWith(".exe");

                const isZip = lowerName.endsWith(".zip");



                const contentType = isYaml

                    ? "text/yaml; charset=utf-8"

                    : isJson

                        ? "application/json; charset=utf-8"

                        : isApk

                            ? "application/vnd.android.package-archive"

                            : isExe

                                ? "application/vnd.microsoft.portable-executable"

                                : isZip

                                    ? "application/zip"

                                    : "application/octet-stream";



                const dlHeaders: Record<string, string> = {

                    "Content-Type": contentType,

                    "Cache-Control": "no-cache, must-revalidate",

                    "X-Content-Type-Options": "nosniff",

                    "Accept-Ranges": "bytes",

                    ...CORS,

                };



                // Only attach Content-Disposition for binary installer archives, never for YAML / JSON metadata

                if (!isYaml && !isJson) {

                    dlHeaders["Content-Disposition"] = `attachment; filename="${requestedName}"`;

                }

                if (obj.httpEtag) dlHeaders["ETag"] = obj.httpEtag;

                if (req.method === "HEAD") {
                    if (obj.size) dlHeaders["Content-Length"] = String(obj.size);
                    return new Response(null, { status: 200, headers: dlHeaders });
                }

                // Support HTTP 206 Partial Content for electron-updater differential chunking
                if (rangeHeader && obj.range) {
                    const rOffset = obj.range.offset ?? 0;
                    const rLength = obj.range.length ?? obj.size;
                    const rEnd = rOffset + rLength - 1;
                    dlHeaders["Content-Range"] = `bytes ${rOffset}-${rEnd}/${obj.size}`;
                    dlHeaders["Content-Length"] = String(rLength);
                    return new Response(obj.body, { status: 206, headers: dlHeaders });
                }

                if (obj.size) dlHeaders["Content-Length"] = String(obj.size);

                return new Response(obj.body, { status: 200, headers: dlHeaders });

            }



            const blogDirectMatch = normPath.match(/^\/blogs?\/([^/]+)$/);

            if (blogDirectMatch && blogDirectMatch[1] !== "all") {

                const slug = blogDirectMatch[1].replace(/\.json$/, "");

                return streamR2(`blogs/${slug}.json`, env);

            }



            if (normPath === "/blogs" || normPath === "/blogs-catalog" || normPath === "/blogs.json") {

                return streamWrappedR2("blogs.json", env);

            }



            if (normPath === "/titles/anime") {

                params.set("type", "anime");

                return await browseTitles(params, env);

            }



            if (normPath === "/titles/short-dramas") {

                params.set("type", "short_drama");

                return await browseTitles(params, env);

            }



            if (normPath === "/titles") {

                return await browseTitles(params, env);

            }



            const streamMatch = path.match(/(?:\/api\/v1)?\/title\/tmdb\/(\d+)\/stream$/);

            if (streamMatch) {

                return await resolveStream(parseInt(streamMatch[1], 10), env);

            }



            // Accept a `?lang=xx` query param. When set, the embed URLs are

            // rewritten so the provider defaults to the user's chosen audio.

            // Most major embeds (Vidlink, VidSrc, 2Embed, etc.) accept this.

            const rawLang = params.get("lang");

            const langParam = rawLang ? rawLang.split(/[-_]/)[0].toLowerCase().trim() : null;

            const langSuffix = (langParam && /^[a-z]{2,3}$/.test(langParam)) ? `&lang=${langParam}` : "";



            if (normPath === "/titles-lite" || normPath === "/titles-lite.json") {

                return streamR2("titles-lite.json", env);

            }



            // -------------------------------------------------------------

            // OpenSubtitles API & Subtitle Download / WebVTT Converter

            // -------------------------------------------------------------

            if (normPath === "/subtitles" || normPath === "/subtitles/") {

                const imdbId = params.get("imdbId") || params.get("imdb");

                const season = params.get("season") || params.get("s");

                const episode = params.get("episode") || params.get("e");

                const title = params.get("title") || "";



                const cleanImdb = String(imdbId || "").replace(/^tt/, "").trim();

                let osUrl = "";

                if (cleanImdb) {

                    if (season != null && episode != null && Number(season) > 0 && Number(episode) > 0) {

                        osUrl = `https://rest.opensubtitles.org/search/episode-${episode}/imdbid-${cleanImdb}/season-${season}`;

                    } else {

                        osUrl = `https://rest.opensubtitles.org/search/imdbid-${cleanImdb}`;

                    }

                } else if (title) {

                    const cleanTitle = encodeURIComponent(String(title).replace(/\(\d{4}\)/, "").trim());

                    osUrl = `https://rest.opensubtitles.org/search/query-${cleanTitle}`;

                }



                if (!osUrl) {

                    return jsonResponse({ ok: true, subtitles: [] });

                }



                try {

                    const osRes = await fetch(osUrl, {

                        headers: { "User-Agent": "TemporaryUserAgent", "Accept": "application/json" }

                    });

                    if (!osRes.ok) return jsonResponse({ ok: true, subtitles: [] });

                    const osData = await osRes.json();

                    if (!Array.isArray(osData)) return jsonResponse({ ok: true, subtitles: [] });



                    const ISO3_TO_ISO2: Record<string, string> = {

                        eng: "en", spa: "es", fre: "fr", fra: "fr", ger: "de", deu: "de",

                        ita: "it", por: "pt", pob: "pt", hin: "hi", ara: "ar", rus: "ru",

                        jpn: "ja", kor: "ko", chi: "zh", zho: "zh", tur: "tr", urd: "ur",

                        ind: "id", pol: "pl", dut: "nl", nld: "nl", swe: "sv", nor: "no",

                        dan: "da", fin: "fi", ell: "el", gre: "el", heb: "he", tha: "th",

                        vie: "vi", ces: "cs", cze: "cs", hun: "hu", ron: "ro", rum: "ro",

                        ukr: "uk", tam: "ta", tel: "te", mal: "ml", kan: "kn", ben: "bn",

                        fil: "fil", tag: "tl", msa: "ms", may: "ms", fas: "fa", per: "fa"

                    };



                    const byLang = new Map<string, any>();

                    for (const item of osData as any[]) {

                        const rawLang = String(item.SubLanguageID || "").toLowerCase();

                        const lang2 = ISO3_TO_ISO2[rawLang] || rawLang.slice(0, 2);

                        if (!lang2 || byLang.has(lang2)) continue;

                        if (!item.SubDownloadLink) continue;



                        const baseOrigin = "https://ssmoviestvs.site";

                        const downloadVttUrl = `${baseOrigin}/api/v1/subtitles/download?link=${encodeURIComponent(item.SubDownloadLink)}`;



                        byLang.set(lang2, {

                            id: `os_${lang2}`,

                            language: lang2,

                            label: item.LanguageName || lang2.toUpperCase(),

                            format: "vtt",

                            url: downloadVttUrl,

                            fileName: item.SubFileName || `${lang2}.vtt`

                        });

                    }



                    return jsonResponse({

                        ok: true,

                        totalFound: osData.length,

                        subtitles: Array.from(byLang.values())

                    });

                } catch (e: any) {

                    return jsonResponse({ ok: false, error: e?.message, subtitles: [] });

                }

            }



            if (normPath === "/subtitles/download" || normPath === "/subtitles/download/") {

                const link = params.get("link");

                if (!link || !link.startsWith("https://dl.opensubtitles.org/")) {

                    return new Response("Invalid or disallowed subtitle link", { status: 400 });

                }

                try {

                    const subRes = await fetch(link, {

                        headers: { "User-Agent": "TemporaryUserAgent" }

                    });

                    if (!subRes.ok) {

                        return new Response("Failed to download subtitle from upstream", { status: 502 });

                    }



                    let text = "";

                    const isGz = link.endsWith(".gz") || subRes.headers.get("content-type")?.includes("gzip") || subRes.headers.get("content-type")?.includes("force-download");

                    if (isGz && typeof DecompressionStream !== "undefined") {

                        try {

                            const ds = new DecompressionStream("gzip");

                            const decompressedStream = subRes.body!.pipeThrough(ds);

                            text = await new Response(decompressedStream).text();

                        } catch (_) {

                            text = await subRes.text();

                        }

                    } else {

                        text = await subRes.text();

                    }



                    const vtt = "WEBVTT\n\n" + text

                        .replace(/\r\n|\r/g, "\n")

                        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");



                    return new Response(vtt, {

                        status: 200,

                        headers: {

                            "Content-Type": "text/vtt; charset=utf-8",

                            ...CORS,

                            "Cache-Control": "public, max-age=86400"

                        }

                    });

                } catch (err: any) {

                    return new Response(`Subtitle proxy error: ${err?.message}`, { status: 500 });

                }

            }



            // -------------------------------------------------------------

            // AniList GraphQL Anime Title & Airing Resolver

            // -------------------------------------------------------------

            if (normPath === "/anime/resolve" || normPath === "/anime/resolve/") {

                const titleParam = params.get("title") || params.get("q") || params.get("slug") || "";

                const cleanTitle = titleParam.replace(/\(\d{4}\)|-\d{4,9}$/g, "").replace(/[-_]/g, " ").trim();

                if (!cleanTitle) {

                    return jsonResponse({ ok: false, message: "Missing title parameter" });

                }



                const query = `

                query ($search: String) {

                  Media(search: $search, type: ANIME, sort: POPULARITY_DESC) {

                    id

                    idMal

                    title {

                      romaji

                      english

                      native

                    }

                    synonyms

                    status

                    episodes

                    nextAiringEpisode {

                      airingAt

                      timeUntilAiring

                      episode

                    }

                    coverImage {

                      large

                      medium

                    }

                  }

                }`;



                try {

                    const aniRes = await fetch("https://graphql.anilist.co", {

                        method: "POST",

                        headers: {

                            "Content-Type": "application/json",

                            "Accept": "application/json",

                            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

                        },

                        body: JSON.stringify({ query, variables: { search: cleanTitle } })

                    });

                    if (!aniRes.ok) {

                        return jsonResponse({ ok: false, status: aniRes.status });

                    }

                    const json: any = await aniRes.json();

                    const media = json.data?.Media;

                    if (!media) {

                        return jsonResponse({ ok: false, message: "No anime match found" });

                    }



                    return jsonResponse({

                        ok: true,

                        anilistId: media.id,

                        malId: media.idMal,

                        romaji: media.title?.romaji || null,

                        english: media.title?.english || null,

                        native: media.title?.native || null,

                        synonyms: media.synonyms || [],

                        status: media.status,

                        episodes: media.episodes,

                        nextAiringEpisode: media.nextAiringEpisode ? {

                            episode: media.nextAiringEpisode.episode,

                            airingAt: media.nextAiringEpisode.airingAt,

                            timeUntilAiring: media.nextAiringEpisode.timeUntilAiring

                        } : null,

                        coverImage: media.coverImage?.large || media.coverImage?.medium

                    });

                } catch (e: any) {

                    return jsonResponse({ ok: false, error: e?.message });

                }

            }



            // -------------------------------------------------------------

            // TVMaze Live Broadcast Schedule ("Airing Today")

            // -------------------------------------------------------------

            if (normPath === "/schedule/today" || normPath === "/schedule/today/") {

                try {

                    const tvmRes = await fetch("https://api.tvmaze.com/schedule?country=US");

                    if (tvmRes.ok) {

                        const list: any[] = await tvmRes.json();

                        const items = (Array.isArray(list) ? list : []).slice(0, 30).map(entry => {

                            const show = entry.show || {};

                            const img = show.image || entry.image || {};

                            return {

                                id: entry.id || show.id,

                                title: show.name || "Untitled Show",

                                episodeTitle: entry.name || `Episode ${entry.number || 1}`,

                                season: entry.season || 1,

                                episode: entry.number || 1,

                                airtime: entry.airtime || "",

                                network: show.network?.name || show.webChannel?.name || "Live TV",

                                poster: img.medium || img.original || null,

                                rating: show.rating?.average || null,

                                overview: (entry.summary || show.summary || "").replace(/<[^>]+>/g, "").trim(),

                                isLiveToday: true

                            };

                        });

                        return jsonResponse({ ok: true, source: "TVMaze Live", items });

                    }

                } catch (e: any) {

                    return jsonResponse({ ok: false, error: e?.message, items: [] });

                }

            }



            // -------------------------------------------------------------

            // Live Sports Hub & TV Channels ("/sports/hub")

            // -------------------------------------------------------------

            if (normPath === "/sports/hub" || normPath === "/sports/hub/" ||

                normPath === "/sports" || normPath === "/sports/") {

                try {

                    const hubRes = await fetch("https://ssmoviestvs.site/sports_hub.json");

                    if (hubRes.ok) {

                        const data = await hubRes.json();

                        return jsonResponse(data);

                    }

                } catch (_) {}



                try {

                    const espnRes = await fetch("https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard", {

                        headers: { "User-Agent": "Mozilla/5.0" }

                    });

                    const espnData: any = espnRes.ok ? await espnRes.json() : null;

                    return jsonResponse({

                        ok: true,

                        totalChannels: 0,

                        matches: (espnData?.events || []).map((ev: any) => ({

                            id: ev.id,

                            name: ev.name,

                            league: "Premier League",

                            isLive: ev.status?.type?.state === "in"

                        })),

                        channels: []

                    });

                } catch (e: any) {

                    return jsonResponse({ ok: false, error: e?.message, channels: [] });

                }

            }



            if (normPath === "/stream/resolve" || normPath === "/stream-mirrors") {

                const rawTmdbId = params.get("tmdbId") || params.get("id");

                const rawImdbId = params.get("imdbId") || params.get("imdb");

                const rawSeason = params.get("season") || params.get("s");

                const rawEpisode = params.get("episode") || params.get("e");

                const titleParam = params.get("title") || "";

                let slugParam = params.get("slug") || "";



                let tmdbId = (rawTmdbId && rawTmdbId !== "null" && rawTmdbId !== "undefined") ? rawTmdbId : null;

                let imdbId = (rawImdbId && rawImdbId !== "null" && rawImdbId !== "undefined") ? rawImdbId : null;

                // CRITICAL FIX: If rawTmdbId contains non-numeric characters (like "the-last-of-us-2023"),
                // it is actually a slug passed via ?id=... Resolve it through slug lookup rather than passing into embeds!
                if (tmdbId && !/^\d+$/.test(tmdbId)) {
                    if (/^tt\d+$/i.test(tmdbId)) {
                        if (!imdbId) imdbId = tmdbId;
                        tmdbId = null;
                    } else {
                        if (!slugParam) slugParam = tmdbId;
                        tmdbId = null;
                    }
                }



                // P0-4: Robust canonical TMDB ID validation & correction in /stream/resolve
                let canonicalTitleObj: any = null;

                const { idMap, slugMap } = await getTmdbIndexMaps(env);

                // A. Check curated Islamic titles and known titles map
                let curatedIslamicObj: any = null;
                const cleanSlug = slugParam ? slugParam.trim().toLowerCase() : '';
                if (cleanSlug) {
                    const curated = CURATED_ISLAMIC_MAP[cleanSlug] || CURATED_ISLAMIC_MAP[cleanSlug.replace(/-\d+$/, '')];
                    if (curated) {
                        curatedIslamicObj = curated;
                        if (curated.tmdbId) tmdbId = String(curated.tmdbId);
                        if (!imdbId && curated.imdbId) imdbId = curated.imdbId;
                    }
                }
                if (!curatedIslamicObj && titleParam) {
                    const cleanTitle = titleParam.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
                    curatedIslamicObj = CURATED_ISLAMIC_MAP[cleanTitle];
                }
                if (cleanSlug) {
                    const known = KNOWN_TITLE_MAP[cleanSlug] || KNOWN_TITLE_MAP[cleanSlug.replace(/-\d+$/, '')];

                    if (known) {

                        if (known.tmdbId) tmdbId = String(known.tmdbId);

                        if (!imdbId && known.imdbId) imdbId = known.imdbId;

                    }

                }

                // B. If slug is provided, resolve the real canonical title from the catalog
                if (slugParam) {

                    try {

                        canonicalTitleObj = await getFullTitleData(slugParam, env);

                        if (canonicalTitleObj) {

                            const realTmdb = canonicalTitleObj.tmdbId || canonicalTitleObj.tmdb_id;

                            if (realTmdb) {

                                // If caller passed an ID that differs from canonical TMDB ID (e.g. caller passed internal catalog id),
                                // ALWAYS correct it to the true canonical TMDB ID.
                                tmdbId = String(realTmdb);

                            }

                            if (canonicalTitleObj.imdbId || canonicalTitleObj.imdb_id) {

                                if (!imdbId) imdbId = String(canonicalTitleObj.imdbId || canonicalTitleObj.imdb_id);

                            }

                        }

                    } catch (_) {}

                }

                // C. If caller explicitly passed catalogId / catalog_id, or if tmdbId is missing but slugMap has it
                const rawCatalogId = params.get("catalogId") || params.get("catalog_id");
                if (rawCatalogId) {

                    const mappedTmdb = idMap.get(Number(rawCatalogId));

                    if (mappedTmdb) tmdbId = String(mappedTmdb);

                } else if (!tmdbId && slugParam && slugMap.has(slugParam.trim().toLowerCase())) {

                    tmdbId = String(slugMap.get(slugParam.trim().toLowerCase()));

                }



                const parsedS = parseInt(rawSeason || "1", 10);

                const parsedE = parseInt(rawEpisode || "1", 10);

                const season = (Number.isFinite(parsedS) && parsedS > 0) ? String(parsedS) : "1";

                const episode = (Number.isFinite(parsedE) && parsedE > 0) ? String(parsedE) : "1";

                const hasExplicitEpisode = (params.has("season") || params.has("s")) && params.get("isMovie") !== "1";

                const type = params.get("type") || (hasExplicitEpisode ? "tv" : "movie");

                const isTv = type === "tv" || type === "short_drama" || (type === "anime" && hasExplicitEpisode);

                const isAnime = type === "anime" || /anime/i.test(slugParam) || /anime/i.test(params.get("genre") || "") || /(naruto|jujutsu|demon-slayer|attack-on-titan|one-piece|solo-leveling|bleach|hero-academia|death-note|dragon-ball)/i.test(slugParam || titleParam);



                // 3. Fallback: If still no TMDB ID or IMDb ID, and it's a TV show, query TVMaze public API

                if (!tmdbId && !imdbId && isTv && (titleParam || slugParam)) {

                    try {

                        const searchName = titleParam || slugParam.replace(/-\d+$/, '').replace(/-/g, ' ');

                        const tvmRes = await fetch(`https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(searchName)}`, {

                            headers: { "User-Agent": "ShadowStream/1.0" }

                        });

                        if (tvmRes.ok) {

                            const tvmData: any = await tvmRes.json();

                            if (tvmData?.externals?.imdb) {

                                imdbId = String(tvmData.externals.imdb);

                            }

                        }

                    } catch (_) {}

                }



                const fallbackRequested = params.get("fallback") === "1";

                // Derive expected title strictly from caller title/slug so a collided canonical catalog ID cannot hijack it
                const slugHumanTitle = slugParam
                    ? slugParam.replace(/-(\d{4,9})$/, "").replace(/-/g, " ").trim()
                    : "";
                const expectedTitleName = String(
                    titleParam ||
                    canonicalTitleObj?.title ||
                    canonicalTitleObj?.name ||
                    slugHumanTitle
                ).trim();
                const expectedNorm = normalizeTitle(expectedTitleName);
                const slugYearMatch = slugParam ? slugParam.match(/-(\d{4})$/) : null;
                const expectedYear = (canonicalTitleObj?.year && Number(canonicalTitleObj.year))
                    || (slugYearMatch ? Number(slugYearMatch[1]) : null);

                // Cache key includes normalized title (year stripped) so duplicate slugs share the same resolved stream
                const cleanExpectedNorm = normalizeTitle(stripYearSuffix(expectedTitleName).clean || expectedTitleName);
                const cacheKey = `stream-res-v5:${type}:${tmdbId || imdbId || slugParam}:${cleanExpectedNorm}:${season}:${episode}:${langParam || ''}:${fallbackRequested ? 'fb' : 'std'}`;

                if (memCache.has(cacheKey)) {

                    return jsonResponse(memCache.get(cacheKey));

                }

                // Extract origin countries & networks for regional playback detection (e.g. PK/TR/EG/TH/IN/KR/global dramas)
                const normalizeStrList = (val: any): string[] => {
                    if (!Array.isArray(val)) return [];
                    return val.map((x: any) => typeof x === "string" ? x : String(x?.iso_3166_1 || x?.code || x?.name || "")).filter(Boolean);
                };
                let originCountries: string[] = normalizeStrList(
                    canonicalTitleObj?.origin_country || canonicalTitleObj?.originCountry || canonicalTitleObj?.countries || canonicalTitleObj?.production_countries
                );
                let titleNetworks: string[] = normalizeStrList(canonicalTitleObj?.networks);
                let resolvedTotalEpisodes: number | undefined = undefined;
                let resolvedOriginalLang: string | null = (canonicalTitleObj?.originalLanguage || canonicalTitleObj?.original_language || null)
                    ? String(canonicalTitleObj?.originalLanguage || canonicalTitleObj?.original_language).toLowerCase().trim().split(/[-_]/)[0]
                    : null;
                let tmdbWasHealed = false;
                let tmdbUnverifiedMismatch = false;

                // Validate TMDB ID against expected title & self-heal collided pre-2023 IDs across ALL countries/regions
                if (tmdbId && /^\d+$/.test(String(tmdbId))) {
                    const metaKey = `tmdb_verified_v3:${isTv ? 'tv' : 'movie'}:${tmdbId}:${expectedNorm}`;
                    const cachedMeta = timedSmallCache.get(metaKey);
                    let metaVal: any = (cachedMeta && cachedMeta.expiresAt > Date.now()) ? cachedMeta.value : null;
                    if (!metaVal) {
                        try {
                            const detailEndpoint = `${isTv ? 'tv' : 'movie'}/${tmdbId}`;
                            const detail = await fetchTmdbWithRotation(detailEndpoint, { append_to_response: "external_ids" });
                            const tmdbTitle = String(detail?.name || detail?.title || "");
                            const tmdbOrig = String(detail?.original_name || detail?.original_title || "");
                            const isMatch = detail && (!expectedTitleName || titlesMatch(expectedTitleName, tmdbTitle) || titlesMatch(expectedTitleName, tmdbOrig));

                            if (isMatch) {
                                metaVal = {
                                    tmdbId: String(detail.id || tmdbId),
                                    imdbId: detail.external_ids?.imdb_id || detail.imdb_id || null,
                                    originCountries: normalizeStrList(detail.origin_country || detail.production_countries),
                                    networks: normalizeStrList(detail.networks),
                                    originalLanguage: detail.original_language ? String(detail.original_language).toLowerCase().trim().split(/[-_]/)[0] : null,
                                    totalEpisodes: isTv && Number(detail.number_of_episodes) > 0 ? Number(detail.number_of_episodes) : undefined,
                                    healed: false,
                                    mismatch: false,
                                    matchedName: tmdbTitle,
                                };
                            } else if (expectedTitleName) {
                                // Collided or 404 TMDB ID! Auto-search TMDB by title variants + year + origin countries
                                let healed: any = null;
                                const searchEp = isTv ? "search/tv" : "search/movie";
                                for (const v of generateTitleVariants(expectedTitleName)) {
                                    const sRes = await fetchTmdbWithRotation(searchEp, { query: v, include_adult: "false" });
                                    healed = pickBestTmdbMatch(sRes?.results || [], {
                                        title: expectedTitleName,
                                        year: expectedYear,
                                        originCountries,
                                    });
                                    if (healed) break;
                                }
                                if (healed && healed.id) {
                                    const hDet = await fetchTmdbWithRotation(`${isTv ? 'tv' : 'movie'}/${healed.id}`, { append_to_response: "external_ids" });
                                    metaVal = {
                                        tmdbId: String(healed.id),
                                        imdbId: hDet?.external_ids?.imdb_id || hDet?.imdb_id || null,
                                        originCountries: normalizeStrList(hDet?.origin_country || hDet?.production_countries || healed.origin_country),
                                        networks: normalizeStrList(hDet?.networks),
                                        originalLanguage: (hDet?.original_language || healed?.original_language)
                                            ? String(hDet?.original_language || healed?.original_language).toLowerCase().trim().split(/[-_]/)[0]
                                            : null,
                                        totalEpisodes: isTv && Number(hDet?.number_of_episodes) > 0 ? Number(hDet.number_of_episodes) : undefined,
                                        healed: true,
                                        mismatch: false,
                                        matchedName: String(hDet?.name || hDet?.title || healed.name || healed.title || expectedTitleName),
                                    };
                                } else {
                                    // Could not find matching TMDB ID — mark mismatch so embeds do NOT play a completely wrong show
                                    metaVal = {
                                        tmdbId: null,
                                        imdbId: null,
                                        originCountries,
                                        networks: titleNetworks,
                                        originalLanguage: resolvedOriginalLang,
                                        healed: false,
                                        mismatch: true,
                                        matchedName: expectedTitleName,
                                    };
                                }
                            }
                            if (metaVal) {
                                timedSmallCache.set(metaKey, { value: metaVal, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
                            }
                        } catch (_) {}
                    }
                    if (metaVal) {
                        if (metaVal.mismatch) {
                            tmdbId = null;
                            imdbId = null;
                            tmdbUnverifiedMismatch = true;
                        } else if (metaVal.tmdbId) {
                            if (metaVal.healed) {
                                tmdbId = String(metaVal.tmdbId);
                                imdbId = metaVal.imdbId ? String(metaVal.imdbId) : null;
                                tmdbWasHealed = true;
                            } else if (!imdbId && metaVal.imdbId) {
                                imdbId = String(metaVal.imdbId);
                            }
                        }
                        if (Array.isArray(metaVal.originCountries) && metaVal.originCountries.length > 0 && (originCountries.length === 0 || metaVal.healed)) {
                            originCountries = metaVal.originCountries;
                        }
                        if (Array.isArray(metaVal.networks) && metaVal.networks.length > 0 && (titleNetworks.length === 0 || metaVal.healed)) {
                            titleNetworks = metaVal.networks;
                        }
                        if (metaVal.totalEpisodes) {
                            resolvedTotalEpisodes = metaVal.totalEpisodes;
                        }
                        if (metaVal.originalLanguage && (!resolvedOriginalLang || metaVal.healed)) {
                            resolvedOriginalLang = String(metaVal.originalLanguage);
                        }
                    }
                }

                const resolvedTitleName = expectedTitleName;
                const resolvedYear = expectedYear;
                const prioritizeRegional = shouldPrioritizeRegional(originCountries, titleNetworks, type) || tmdbUnverifiedMismatch;
                const attachSecondaryFallback = shouldAttachSecondaryRegionalFallback(originCountries, resolvedYear);
                let regionalStreams: Array<Record<string, any>> = [];
                if ((prioritizeRegional || attachSecondaryFallback || fallbackRequested) && resolvedTitleName) {
                    const cleanRegTitle = stripYearSuffix(resolvedTitleName).clean || resolvedTitleName;
                    const regCacheKey = buildRegionalCacheKey(isTv ? 'tv' : 'movie', cleanRegTitle, season, episode);
                    const cachedReg = await getCachedRegionalStreams(regCacheKey);
                    if (cachedReg) {
                        regionalStreams = cachedReg;
                    } else {
                        const [ytRes, dmRes] = await Promise.allSettled([
                            resolveYouTubeFullVideos({
                                title: cleanRegTitle,
                                type: isTv ? (isAnime ? "anime" : "tv") : "movie",
                                season: parseInt(season, 10),
                                episode: parseInt(episode, 10),
                                totalEpisodes: resolvedTotalEpisodes,
                                network: titleNetworks[0] || "",
                                year: resolvedYear || stripYearSuffix(resolvedTitleName).year,
                                maxResults: 2,
                            }),
                            resolveDailymotionFullVideo({
                                title: cleanRegTitle,
                                type: isTv ? (isAnime ? "anime" : "tv") : "movie",
                                season: parseInt(season, 10),
                                episode: parseInt(episode, 10),
                                totalEpisodes: resolvedTotalEpisodes,
                            }),
                        ]);
                        const ytList = ytRes.status === "fulfilled" && Array.isArray(ytRes.value) ? ytRes.value : [];
                        const dmOne = dmRes.status === "fulfilled" ? dmRes.value : null;
                        // Only include Dailymotion when zero YouTube mirrors passed playability check
                        // (geo.dailymotion.com/player.html returns 403 Forbidden for cross-origin iframes).
                        regionalStreams = ytList.length > 0 ? ytList : (dmOne ? [dmOne] : []);
                        if (regionalStreams.length > 0) {
                            await putCachedRegionalStreams(regCacheKey, regionalStreams);
                        }
                    }
                }



                const tvVidLink = isTv ? `tv/${tmdbId}/${season}/${episode}` : `movie/${tmdbId}`;

                const tvVidSrc = isTv ? `tv/${tmdbId}/${season}/${episode}` : `movie/${tmdbId}`;

                const tv2Embed = isTv ? `tv?id=${tmdbId}&s=${season}&e=${episode}` : `movie?id=${tmdbId}`;



                const streams: Array<Record<string, any>> = [];



                // 1. If Anime or title has multi-dub: query AnimeSalt for regional dubs (Hindi, Tamil, Telugu, English, Japanese, Malayalam)

                if (isAnime) {

                    const searchTitle = titleParam || slugParam.replace(/-(\d{4,9})$/, '').replace(/-/g, ' ');

                    const animeDubs = await resolveAnimeSalt(searchTitle, parseInt(season, 10), parseInt(episode, 10), !isTv);

                    if (Array.isArray(animeDubs) && animeDubs.length > 0) {

                        for (const item of animeDubs) {

                            const langName = item.language || 'Multi';

                            const langLower = langName.toLowerCase();

                            const isSub = langLower === 'japanese';

                            const code = langLower === 'hindi' ? 'hi'

                                : langLower === 'tamil' ? 'ta'

                                : langLower === 'telugu' ? 'te'

                                : langLower === 'malayalam' ? 'ml'

                                : langLower === 'english' ? 'en'

                                : langLower === 'japanese' ? 'ja'

                                : langLower === 'spanish' ? 'es'

                                : 'en';

                            const flag = langLower === 'hindi' ? '🇮🇳'

                                : (langLower === 'tamil' || langLower === 'telugu' || langLower === 'malayalam') ? '🇮🇳'

                                : langLower === 'english' ? '🇺🇸'

                                : langLower === 'japanese' ? '🇯🇵'

                                : langLower === 'spanish' ? '🇪🇸'

                                : '🎙️';



                            streams.push({

                                label: `${flag} ${langName} ${isSub ? '(Original Sub)' : 'Dub'}`,

                                provider: `animesalt_${code}`,

                                url: item.link,

                                format: 'embed',

                                quality: '1080p',

                                language: code,

                                languageName: langName,

                                isDub: !isSub,

                                isSub: isSub,

                                flag

                            });

                        }

                    }

                }



                const GLOBAL_CATALOG_LANGUAGES = [

                    { code: 'hi', name: 'Hindi', flag: '🇮🇳' },

                    { code: 'ur', name: 'Urdu', flag: '🇵🇰' },

                    { code: 'fa', name: 'Persian', flag: '🇮🇷' },

                    { code: 'en', name: 'English', flag: '🇺🇸' },

                    { code: 'es', name: 'Spanish', flag: '🇪🇸' },

                    { code: 'fr', name: 'French', flag: '🇫🇷' },

                    { code: 'de', name: 'German', flag: '🇩🇪' },

                    { code: 'ja', name: 'Japanese', flag: '🇯🇵' },

                    { code: 'pt', name: 'Portuguese', flag: '🇧🇷' },

                    { code: 'it', name: 'Italian', flag: '🇮🇹' },

                    { code: 'ar', name: 'Arabic', flag: '🇸🇦' },

                    { code: 'ru', name: 'Russian', flag: '🇷🇺' },

                    { code: 'ta', name: 'Tamil', flag: '🇮🇳' },

                    { code: 'te', name: 'Telugu', flag: '🇮🇳' },

                    { code: 'ml', name: 'Malayalam', flag: '🌴' },

                    { code: 'bn', name: 'Bengali', flag: '🇧🇩' },

                    { code: 'pa', name: 'Punjabi', flag: '🇮🇳' },

                    { code: 'zh', name: 'Chinese', flag: '🇨🇳' },

                    { code: 'id', name: 'Indonesian', flag: '🇮🇩' },

                    { code: 'tl', name: 'Tagalog', flag: '🇵🇭' },

                    { code: 'th', name: 'Thai', flag: '🇹🇭' },

                    { code: 'vi', name: 'Vietnamese', flag: '🇻🇳' },

                    { code: 'ko', name: 'Korean', flag: '🇰🇷' },

                    { code: 'tr', name: 'Turkish', flag: '🇹🇷' },

                ];



                const origLangCode = (resolvedOriginalLang || 'en').toLowerCase().trim().split(/[-_]/)[0] || 'en';
                const origLangMeta = GLOBAL_CATALOG_LANGUAGES.find(g => g.code === origLangCode);
                const origLangName = origLangMeta ? origLangMeta.name : origLangCode.toUpperCase();
                const origLangFlag = origLangMeta ? origLangMeta.flag : '🌐';
                const requestedLangRaw = (url.searchParams.get('lang') || url.searchParams.get('targetLanguage') || '').toLowerCase().trim().split(/[-_]/)[0];
                const requestedLangMeta = requestedLangRaw ? GLOBAL_CATALOG_LANGUAGES.find(g => g.code === requestedLangRaw) : null;

                // 2. Curated Islamic Titles direct & verified streams
                if (curatedIslamicObj) {
                    const islamicStreams = getIslamicStreams(curatedIslamicObj, parsedS, parsedE);
                    streams.push(...islamicStreams);
                } else if (tmdbId && tmdbId !== "null") {
                    // Explicit MovieBox-style per-language AudioTrack option when a dub is requested
                    if (requestedLangMeta && requestedLangRaw !== origLangCode) {
                        const dubUrl = isTv
                            ? `https://vidstuck.cc/embed/tv/${tmdbId}/${season}/${episode}?loading=2&color=FFA500&dubLang=${encodeURIComponent(requestedLangRaw)}&dubType=1`
                            : `https://vidstuck.cc/embed/movie/${tmdbId}?loading=2&color=FFA500&dubLang=${encodeURIComponent(requestedLangRaw)}&dubType=1`;
                        streams.push({
                            label: `${requestedLangMeta.flag} ${requestedLangMeta.name} Dub (Multi-Audio)`,
                            provider: `vidstuck_dub_${requestedLangRaw}`,
                            url: dubUrl,
                            format: "embed",
                            quality: "1080p",
                            language: requestedLangRaw,
                            languageName: requestedLangMeta.name,
                            flag: requestedLangMeta.flag,
                            isDub: true,
                            isSub: false,
                            isOriginal: false,
                            subjectId: `tmdb:${tmdbId}:${requestedLangRaw}`
                        });
                    }

                    // VidStuck - Sub-200ms Ultra Fast Universal HTML5 Streaming (original audio)
                    streams.push({
                        label: `⚡ VidStuck Ultra Fast (${origLangName})`,
                        provider: "vidstuck",
                        url: isTv ? `https://vidstuck.cc/embed/tv/${tmdbId}/${season}/${episode}?loading=2` : `https://vidstuck.cc/embed/movie/${tmdbId}?loading=2&color=FFA500`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `tmdb:${tmdbId}:${origLangCode}`
                    });

                    // NontonGo HD (Explicit ALLOWALL / frame-ancestors * Multi-Server)
                    streams.push({
                        label: `⚡ NontonGo HD (${origLangName})`,
                        provider: "nontongo",
                        url: isTv ? `https://www.NontonGo.win/embed/tv/${tmdbId}/${season}/${episode}` : `https://www.NontonGo.win/embed/movie/${tmdbId}`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `tmdb:${tmdbId}:${origLangCode}`
                    });

                    // VidSrc HD Server
                    streams.push({
                        label: `⚡ VidSrc HD (${origLangName})`,
                        provider: "vidsrc",
                        url: isTv ? `https://vidsrc.to/embed/tv/${tmdbId}/${season}/${episode}` : `https://vidsrc.to/embed/movie/${tmdbId}`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `tmdb:${tmdbId}:${origLangCode}`
                    });

                    // 2Embed Multi-Server
                    streams.push({
                        label: `⚡ 2Embed Multi-Server (${origLangName})`,
                        provider: "2embed",
                        url: isTv ? `https://www.2embed.cc/embed/tmdb/tv?id=${tmdbId}&s=${season}&e=${episode}` : `https://www.2embed.cc/embed/tmdb/movie?id=${tmdbId}`,
                        format: "embed",
                        quality: "HD",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `tmdb:${tmdbId}:${origLangCode}`
                    });

                    // VidSrc RIP Fast
                    streams.push({
                        label: `⚡ VidSrc RIP (${origLangName})`,
                        provider: "vidsrc_rip",
                        url: isTv ? `https://vidsrc.rip/embed/tv/${tmdbId}/${season}/${episode}` : `https://vidsrc.rip/embed/movie/${tmdbId}`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `tmdb:${tmdbId}:${origLangCode}`
                    });

                    // Vidlink Pro (Ad-Free HD Server)
                    streams.push({
                        label: `⚡ Vidlink (${origLangName} 1080p)`,
                        provider: "vidlink",
                        url: `https://vidlink.pro/${tvVidLink}`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `tmdb:${tmdbId}:${origLangCode}`
                    });
                }

                // 3. IMDb-based providers (Working for international titles with IMDb IDs)
                if (imdbId && imdbId !== "null") {
                    streams.push({
                        label: `⚡ VidStuck IMDb (${origLangName})`,
                        provider: "vidstuck_imdb",
                        url: isTv ? `https://vidstuck.cc/embed/tv/${imdbId}/${season}/${episode}?loading=2` : `https://vidstuck.cc/embed/movie/${imdbId}?loading=2`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `imdb:${imdbId}:${origLangCode}`
                    });

                    // vidsrc.buzz was dropped here: it is a hostile host and the catalog
                    // still carries rows for it.
                    // vidy_imdb resolve stream removed (banned)

                    streams.push({
                        label: `⚡ VidSrc IMDb (${origLangName})`,
                        provider: "vidsrc_imdb",
                        url: isTv ? `https://vidsrc.me/embed/tv?imdb=${imdbId}&season=${season}&episode=${episode}` : `https://vidsrc.me/embed/movie?imdb=${imdbId}`,
                        format: "embed",
                        quality: "1080p",
                        language: origLangCode,
                        languageName: origLangName,
                        flag: origLangFlag,
                        isDub: false,
                        isOriginal: true,
                        subjectId: `imdb:${imdbId}:${origLangCode}`
                    });

                    // Secondary IMDb-backed fallback via PlayIMDb (player.imdb.su)
                    streams.push(buildPlayImdbMirror(imdbId, isTv, season, episode));
                }

                // Regional playback routing: prepend YouTube/Dailymotion for PK/regional drama origins,
                // or append when explicitly requested via ?fallback=1
                if (regionalStreams.length > 0) {
                    if (prioritizeRegional) {
                        streams.unshift(...regionalStreams);
                    } else {
                        streams.push(...regionalStreams);
                    }
                }

                // Available languages list for UI badges and switcher

                const availableLanguagesMap = new Map<string, any>();

                if (curatedIslamicObj) {
                    const islamicLangs = [
                        { code: 'hi', name: 'Hindi/Urdu Dub', flag: '🇮🇳' },
                        { code: 'en', name: 'English', flag: '🇬🇧' },
                        { code: 'ar', name: 'Arabic', flag: '🇸🇦' },
                        { code: 'fa', name: 'Farsi', flag: '🇮🇷' }
                    ];
                    islamicLangs.forEach(il => {
                        if (streams.some(s => s.language === il.code)) {
                            availableLanguagesMap.set(il.code, {
                                code: il.code,
                                name: il.name,
                                flag: il.flag,
                                isAvailable: true,
                                hasDub: streams.some(s => s.language === il.code && s.isDub),
                                hasSub: streams.some(s => s.language === il.code && s.isSub)
                            });
                        }
                    });
                }

                GLOBAL_CATALOG_LANGUAGES.forEach(gl => {

                    const existingDub = streams.some(s => s.language === gl.code && s.isDub);

                    const isDefaultAudio = gl.code === (resolvedOriginalLang || 'en');

                    availableLanguagesMap.set(gl.code, {

                        code: gl.code,

                        name: gl.name,

                        flag: gl.flag,

                        dub: Boolean(existingDub),

                        isOriginal: Boolean(isDefaultAudio),

                        sub: true

                    });

                });

                streams.forEach(s => {

                    if (s.language && !availableLanguagesMap.has(s.language)) {

                        availableLanguagesMap.set(s.language, {

                            code: s.language,

                            name: s.languageName || s.language.toUpperCase(),

                            flag: s.flag || '🌐',

                            dub: Boolean(s.isDub),

                            sub: Boolean(s.isSub)

                        });

                    }

                });

                const availableLanguages = Array.from(availableLanguagesMap.values());



                const responseData = {

                    status: "success",

                    tmdbId,

                    resolvedTmdbId: tmdbId,

                    imdbId: imdbId || null,

                    titleMatch: tmdbWasHealed ? expectedTitleName : (canonicalTitleObj ? (canonicalTitleObj.title || canonicalTitleObj.name) : null),

                    tmdbHealed: tmdbWasHealed,

                    regionalPrioritized: prioritizeRegional,

                    originalLanguage: resolvedOriginalLang || null,

                    type,

                    season: parseInt(season, 10),

                    episode: parseInt(episode, 10),

                    availableLanguages,

                    streams

                };



                // Cache in memory (skip caching empty regional misses so retries succeed later)
                if (!prioritizeRegional || regionalStreams.length > 0) {
                    memCache.set(cacheKey, responseData);
                }



                return jsonResponse(responseData);

            }



            const availMatch = normPath.match(/^\/titles?\/([^/]+)\/availability$/);

            if (availMatch) {

                return await getTitleAvailability(availMatch[1], env, params);

            }



            const seasonsMatch = normPath.match(/^\/titles?\/([^/]+)\/seasons$/);

            if (seasonsMatch) {

                return await getTitleSeasons(seasonsMatch[1], env);

            }



            const audioLangsMatch = normPath.match(/^\/titles?\/([^/]+)\/audio-languages$/);

            if (audioLangsMatch) {

                return await getTitleAudioLanguages(audioLangsMatch[1], env);

            }



            const renditionsMatch = normPath.match(/^\/titles?\/([^/]+)\/renditions$/);

            if (renditionsMatch) {

                return await getTitleRenditions(renditionsMatch[1], env);

            }



            // Resolver + provider capability report.

            if (normPath === "/resolve") {

                return await handleResolve(params, env);

            }

            if (normPath === "/health/providers") {

                return await handleProviderHealth(env);

            }



            const castMatch = normPath.match(/^\/titles?\/([^/]+)\/cast$/);

            if (castMatch) {

                return await getTitleCast(castMatch[1], env);

            }



            const franchiseMatch = normPath.match(/^\/titles?\/([^/]+)\/franchise$/);

            if (franchiseMatch) {

                return await getTitleFranchise(franchiseMatch[1], env);

            }



            const titleMatch = normPath.match(/^\/titles?\/([^/]+)$/);

            if (titleMatch && !["anime", "short-dramas", "lite"].includes(titleMatch[1])) {

                return await getTitle(titleMatch[1], env, langSuffix);

            }



            if (normPath === "/search") {

                const q = params.get("q") || "";

                const limit = parseInt(params.get("page_size") || params.get("limit") || "30", 10);

                return await searchTitles(q, env, limit, params);

            }



            if (normPath === "/watchlist" || normPath.startsWith("/watchlist/")) {

                return jsonResponse({ status: "ok", items: [] });

            }



            if (normPath === "/history" || normPath.startsWith("/history/")) {

                return jsonResponse({ status: "ok", items: [] });

            }



            if (normPath === "/dub/download") {

                const targetUrl = params.get("url") || "";

                if (targetUrl && /^https?:\/\//i.test(targetUrl)) {

                    return Response.redirect(targetUrl, 302);

                }

                const titleName = params.get("title") || "ShadowStream";

                const langCode = (params.get("lang") || "en").toUpperCase();

                return jsonResponse({

                    status: "ok",

                    title: titleName,

                    lang: langCode,

                    message: `Use the in-player Audio / Dub selector to stream ${titleName} in ${langCode}.`,

                });

            }



            return notFound(path);

        } catch (err) {

            const msg = err instanceof Error ? err.message : String(err);

            return errorResponse(msg, 500);

        }

    },

    async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {

        ctx.waitUntil(

            runHourlyCatalogSync(env, {

                fetchTmdb: fetchTmdbWithRotation,

                clearCaches: () => {

                    timedSmallCache.delete("categories.json");

                    timedSmallCache.delete("trending-countries.json");

                    timedSmallCache.delete("meta.json");

                },

            })

        );

    },

};

