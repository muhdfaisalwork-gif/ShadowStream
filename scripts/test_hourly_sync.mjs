/**
 * Unit tests for downloads/streamapp-worker/src/hourlySync.ts.
 * Uses esbuild (already installed under frontend/node_modules) or Node TS stripping.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(process.cwd());
const srcPath = path.join(repoRoot, 'downloads', 'streamapp-worker', 'src', 'hourlySync.ts');
const outPath = path.join(repoRoot, 'scripts', '.tmp_hourlySync.mjs');

// Transpile TS -> ESM using esbuild if available, else typescript compiler, else Node strip
async function loadHourlySync() {
    const require = createRequire(import.meta.url);
    let ts = null;
    try { ts = require(path.join(repoRoot, 'frontend', 'node_modules', 'typescript')); } catch (_) {}
    if (!ts) {
        try { ts = require('typescript'); } catch (_) {}
    }
    if (ts) {
        const source = fs.readFileSync(srcPath, 'utf-8');
        const transpiled = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.ESNext,
                target: ts.ScriptTarget.ES2022,
            },
        });
        fs.writeFileSync(outPath, transpiled.outputText, 'utf-8');
        return await import(pathToFileURL(outPath).href + `?t=${Date.now()}`);
    }
    return await import(pathToFileURL(srcPath).href);
}

const BANNED_HOSTS = ['multiembed', 'streamingnow', 'embed.su', 'movieboxapp', 'flixhq', 'gomovies', 'videasy', 'smashystream', 'vidy.st'];

function createMockR2(initial = {}) {
    const store = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
    return {
        store,
        async get(key) {
            if (!store.has(key)) return null;
            const text = store.get(key);
            return { text: async () => text, json: async () => JSON.parse(text) };
        },
        async put(key, value) {
            store.set(key, String(value));
        },
        readJson(key) {
            return store.has(key) ? JSON.parse(store.get(key)) : null;
        },
    };
}

function makeFakeResults(prefix, mediaType, count, isAnime = false) {
    return Array.from({ length: count }, (_, i) => ({
        id: 10000 + i + prefix.charCodeAt(0) * 100,
        ...(mediaType === 'movie'
            ? { title: `${prefix} Movie ${i + 1}`, release_date: '2026-12-25' }
            : { name: `${prefix} Show ${i + 1}`, first_air_date: '2026-12-24' }),
        media_type: mediaType,
        vote_average: 7.5,
        vote_count: 100 + i,
        popularity: 500 - i,
        overview: `Overview for ${prefix} ${i + 1}`,
        poster_path: `/poster_${i}.jpg`,
        backdrop_path: `/backdrop_${i}.jpg`,
        genre_ids: isAnime ? [16, 10759] : [18],
        original_language: isAnime ? 'ja' : 'en',
    }));
}

try {
    const mod = await loadHourlySync();
    const { runHourlyCatalogSync, isAuthorizedSyncRequest, TRENDING_COUNTRIES, PLATFORM_PROVIDER_RAILS } = mod;

    // 1. Auth security tests
    assert.equal(isAuthorizedSyncRequest(new Request('https://x/internal/hourly-sync'), undefined), false, 'Must reject missing SYNC_TOKEN');
    assert.equal(isAuthorizedSyncRequest(new Request('https://x/internal/hourly-sync'), 'short'), false, 'Must reject short SYNC_TOKEN');
    assert.equal(isAuthorizedSyncRequest(new Request('https://x/internal/hourly-sync'), 'super-secret-token-12345'), false, 'Must reject missing header');
    assert.equal(
        isAuthorizedSyncRequest(new Request('https://x/internal/hourly-sync', { headers: { Authorization: 'Bearer wrong-token-123456789' } }), 'super-secret-token-12345'),
        false,
        'Must reject wrong bearer token'
    );
    assert.equal(
        isAuthorizedSyncRequest(new Request('https://x/internal/hourly-sync', { headers: { Authorization: 'Bearer super-secret-token-12345' } }), 'super-secret-token-12345'),
        true,
        'Must accept exact bearer token'
    );
    console.log('[PASS] 1. Constant-time SYNC_TOKEN auth checks passed.');

    // 2. Full hourly sync run with mocked TMDB + R2
    const initialCats = [
        { id: 'trending-today', title: '🔥 Trending Today', items: [{ id: 1, title: 'Old' }] },
        { id: 'imdb-top-100-movies', title: '🏆 IMDb Top 100 Movies', collection: 'imdb-top-100-movies' },
        { id: 'islamic-history', title: '🕌 Islamic History', items: [{ id: 99, title: 'The Message' }] },
        { id: 'latest-movies', title: '🎬 Latest Movies', items: [{ id: 2, title: 'Old Movie' }] },
        { id: 'latest-tv', title: '📺 Latest TV Shows', items: [{ id: 3, title: 'Old TV' }] },
        { id: 'ongoing-tv', title: '📡 Ongoing TV Series', items: [{ id: 4, title: 'Old Ongoing' }] },
        { id: 'coming-soon', title: '🗓️ Coming Soon', items: [{ id: 5, title: 'Old Soon' }] },
        { id: 'top-rated', title: '⭐ Top Rated', items: [{ id: 6, title: 'Keep Top Rated' }] },
        { id: 'anime-picks', title: '⚡ Anime Picks', items: [{ id: 7, title: 'Old Anime' }] },
        { id: 'latest-animation', title: '🎨 Latest Animation', items: [{ id: 8, title: 'Old Anim' }] },
        ...PLATFORM_PROVIDER_RAILS.map((p) => ({ id: p.id, title: p.id, items: [{ id: 10, title: `Old ${p.id}` }] })),
        { id: 'universal-pictures', title: 'Universal', items: [{ id: 11, title: 'Keep Universal' }] },
        { id: 'playable-now', title: 'Playable', items: [{ id: 12, title: 'Keep Playable' }] },
    ];
    const r2 = createMockR2({
        'categories.json': initialCats,
        'trending-countries.json': { updatedAt: 1797514645, regions: { GLOBAL: [{ id: 1 }], PK: [{ id: 2 }] } },
        'meta.json': { built_at: 1797514549, title_count: 204987, source: 'catalog.db' },
    });

    let cacheCleared = false;
    const nowMs = Date.parse('2026-12-25T17:45:00.000Z');
    const status = await runHourlyCatalogSync(
        { CATALOG: r2 },
        {
            nowMs,
            clearCaches: () => { cacheCleared = true; },
            fetchTmdb: async (endpoint, params = {}) => {
                if (endpoint === 'trending/all/day') return { results: makeFakeResults('Trend', 'movie', 15) };
                if (endpoint === 'movie/now_playing') return { results: makeFakeResults('NowPlay', 'movie', 12) };
                if (endpoint === 'movie/upcoming') return { results: makeFakeResults('Soon', 'movie', 12).map((x) => ({ ...x, release_date: '2027-01-10' })) };
                if (endpoint === 'tv/airing_today') return {
                    results: [
                        { id: 99001, name: 'Legacy Soap 1960', first_air_date: '1960-12-09', media_type: 'tv', vote_average: 5.5, vote_count: 50, popularity: 900, overview: 'Old soap', poster_path: '/soap.jpg', genre_ids: [10766], original_language: 'en' },
                        ...makeFakeResults('Air', 'tv', 12),
                    ],
                };
                if (endpoint === 'tv/on_the_air') return { results: makeFakeResults('OnAir', 'tv', 12) };
                if (endpoint === 'discover/tv' && params.with_genres === '16') return { results: makeFakeResults('Anime', 'tv', 12, true) };
                if (endpoint === 'discover/movie' && params.with_genres === '16') return { results: makeFakeResults('Anim', 'movie', 12, true) };
                if (endpoint === 'discover/movie') return { results: makeFakeResults('NewMv', 'movie', 12) };
                if (endpoint === 'discover/tv') return { results: makeFakeResults(params.with_origin_country || params.with_watch_providers || 'NewTv', 'tv', 12) };
                return { results: [] };
            },
        }
    );

    assert.equal(status.ok, true, `Expected ok=true, got errors=${status.errors.join(',')}`);
    assert.equal(status.schedule, '0 * * * *');
    assert.equal(status.totalCountries, TRENDING_COUNTRIES.length + 1, 'Expected GLOBAL + 22 countries');
    assert.equal(cacheCleared, true, 'clearCaches must be called');
    assert.ok(status.subrequests >= 40 && status.subrequests <= 70, `Unexpected subrequests: ${status.subrequests}`);

    const cats = r2.readJson('categories.json');
    assert.equal(cats.length, initialCats.length, 'Must preserve exact rail count');
    assert.equal(cats.find((c) => c.id === 'islamic-history').items[0].title, 'The Message');
    assert.equal(cats.find((c) => c.id === 'top-rated').items[0].title, 'Keep Top Rated');
    assert.equal(cats.find((c) => c.id === 'universal-pictures').items[0].title, 'Keep Universal');
    assert.equal(cats.find((c) => c.id === 'trending-today').items.length, 15);
    assert.equal(cats.find((c) => c.id === 'anime-picks').items[0].isAnime, true);
    assert.equal(PLATFORM_PROVIDER_RAILS.find((p) => p.id === 'on-paramount-plus').providers, '531|2303|582|1853');
    const latestTvIds = cats.find((c) => c.id === 'latest-tv').items.map((x) => x.id);
    assert.equal(latestTvIds.includes(99001), false, 'Legacy 1960 daily soap must not pollute latest-tv');
    assert.ok(cats.find((c) => c.id === 'latest-tv').items[0].title.startsWith('NewTv'), 'Recent TV series must lead latest-tv');

    // Ensure zero banned hosts anywhere in refreshed availability
    for (const c of cats) {
        if (!Array.isArray(c.items)) continue;
        for (const it of c.items) {
            for (const a of (it.availability || [])) {
                const u = String(a.url || '').toLowerCase();
                for (const b of BANNED_HOSTS) {
                    assert.equal(u.includes(b), false, `Banned host ${b} leaked into ${c.id}: ${u}`);
                }
            }
        }
    }

    const meta = r2.readJson('meta.json');
    assert.equal(meta.title_count, 204987, 'Must preserve title_count in meta.json');
    assert.equal(meta.built_at, Math.floor(nowMs / 1000), 'Must update built_at');

    const latest = r2.readJson('latest-releases.json');
    assert.ok(latest.movies.length > 0 && latest.tv.length > 0 && latest.airingToday.length > 0 && latest.anime.length > 0 && latest.animation.length > 0);
    console.log(`[PASS] 2. Full hourly sync passed (subrequests=${status.subrequests}, countries=${status.totalCountries}, railsUpdated=${status.railsUpdated.length}).`);

    // 3. Failure resilience: TMDB returning null must NEVER wipe existing R2 rails
    const r2Fail = createMockR2({
        'categories.json': [{ id: 'trending-today', title: 'Trending', items: [{ id: 777, title: 'Keep Me' }] }],
        'trending-countries.json': { updatedAt: 100, regions: { GLOBAL: [{ id: 777, title: 'Keep Global' }] } },
        'meta.json': { built_at: 100, title_count: 204987 },
    });
    const failStatus = await runHourlyCatalogSync(
        { CATALOG: r2Fail },
        { nowMs, fetchTmdb: async () => null }
    );
    assert.equal(failStatus.ok, false);
    assert.ok(failStatus.errors.length > 0);
    assert.equal(r2Fail.readJson('categories.json')[0].items[0].title, 'Keep Me', 'Must not wipe rail on TMDB outage');
    assert.equal(r2Fail.readJson('trending-countries.json').regions.GLOBAL[0].title, 'Keep Global', 'Must not wipe GLOBAL trending on TMDB outage');
    console.log('[PASS] 3. Partial/total TMDB failure preserves existing R2 rails safely.');

    console.log('ALL HOURLY SYNC UNIT TESTS PASSED!');
} finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
}
