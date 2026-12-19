const assert = require('assert');

const BASE_URL = (process.argv[2] || 'https://ssmoviestvs.site').replace(/\/$/, '');

const FAMOUS_TITLES = [
    { q: 'gone girl', title: 'Gone Girl', year: 2014, maxPos: 1 },
    { q: 'fight club', title: 'Fight Club', year: 1999, maxPos: 1 },
    { q: 'se7en', title: 'Se7en', year: 1995, maxPos: 1 },
    { q: 'the prestige', title: 'The Prestige', year: 2006, maxPos: 1 },
    { q: 'shutter island', title: 'Shutter Island', year: 2010, maxPos: 1 },
    { q: 'inception', title: 'Inception', year: 2010, maxPos: 1 },
    { q: 'memento', title: 'Memento', year: 2000, maxPos: 1 },
    { q: 'the sixth sense', title: 'The Sixth Sense', year: 1999, maxPos: 1 },
    { q: 'breaking bad', title: 'Breaking Bad', year: 2008, maxPos: 1 },
    { q: 'dark', title: 'Dark', year: 2017, maxPos: 2 },
    { q: 'mindhunter', title: 'MINDHUNTER', year: 2017, maxPos: 1 },
    { q: 'true detective', title: 'True Detective', year: 2014, maxPos: 1 },
    { q: 'westworld', title: 'Westworld', year: 2016, maxPos: 1 },
    { q: 'severance', title: 'Severance', year: 2022, maxPos: 1 },
    { q: 'the usual suspects', title: 'The Usual Suspects', year: 1995, maxPos: 1 },
    { q: 'prisoners', title: 'Prisoners', year: 2013, maxPos: 1 },
    { q: 'zodiac', title: 'Zodiac', year: 2007, maxPos: 2 },
    { q: 'oldboy', title: 'Oldboy', year: 2003, maxPos: 2 },
    { q: 'parasite', title: 'Parasite', year: 2019, maxPos: 1 },
    { q: 'interstellar', title: 'Interstellar', year: 2014, maxPos: 1 },
];

const DIRECTOR_SEARCHES = [
    { q: 'david fincher', expectAny: ['Fight Club', 'Se7en', 'Gone Girl', 'Zodiac', 'MINDHUNTER'] },
    { q: 'christopher nolan', expectAny: ['Inception', 'Interstellar', 'The Dark Knight', 'Oppenheimer', 'Memento'] },
    { q: 'denis villeneuve', expectAny: ['Dune', 'Dune: Part Two', 'Arrival', 'Prisoners', 'Blade Runner 2049'] },
];

const SLUG_CHECKS = [
    { slug: 'fight-club-550', tmdbId: 550, title: 'Fight Club', type: 'movie' },
    { slug: 'zodiac-1949', tmdbId: 1949, title: 'Zodiac', type: 'movie' },
    { slug: 'se7en-807', tmdbId: 807, title: 'Se7en', type: 'movie' },
    { slug: 'the-dark-knight-155', tmdbId: 155, title: 'The Dark Knight', type: 'movie' },
    { slug: 'mindhunter-67744', tmdbId: 67744, title: 'MINDHUNTER', type: 'tv' },
];

async function fetchJson(url) {
    const res = await fetch(url, { headers: { 'User-Agent': 'ShadowStream-E2E/1.0' } });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    return { status: res.status, data, text };
}

(async () => {
    console.log(`Testing search ranking & title lookups against: ${BASE_URL}`);
    const failures = [];

    for (const tc of FAMOUS_TITLES) {
        const { status, data } = await fetchJson(`${BASE_URL}/api/v1/search?q=${encodeURIComponent(tc.q)}`);
        if (status !== 200 || !data || !Array.isArray(data.items)) {
            failures.push(`Search "${tc.q}" returned HTTP ${status}`);
            continue;
        }
        const idx = data.items.findIndex(it =>
            String(it.title || '').toLowerCase() === tc.title.toLowerCase() &&
            (!tc.year || !it.year || Math.abs(Number(it.year) - tc.year) <= 1)
        );
        const pos = idx === -1 ? -1 : idx + 1;
        const ok = pos !== -1 && pos <= tc.maxPos && data.items[idx].has_playback === true;
        console.log(`  [${ok ? 'PASS' : 'FAIL'}] "${tc.q}" -> pos=${pos} (max ${tc.maxPos}) top="${data.items[0]?.title}" (${data.items[0]?.year})`);
        if (!ok) {
            failures.push(`Search "${tc.q}": expected "${tc.title}" (${tc.year}) within top ${tc.maxPos}, got pos=${pos}, top="${data.items[0]?.title}" (${data.items[0]?.year}), has_playback=${idx >= 0 ? data.items[idx].has_playback : 'n/a'}`);
        }
    }

    for (const dc of DIRECTOR_SEARCHES) {
        const { status, data } = await fetchJson(`${BASE_URL}/api/v1/search?q=${encodeURIComponent(dc.q)}`);
        const top5 = (data && Array.isArray(data.items)) ? data.items.slice(0, 5).map(x => x.title) : [];
        const matched = top5.some(t => dc.expectAny.some(e => String(t || '').toLowerCase() === e.toLowerCase()));
        console.log(`  [${status === 200 && matched ? 'PASS' : 'FAIL'}] director "${dc.q}" -> top5=${JSON.stringify(top5)}`);
        if (status !== 200 || !matched) {
            failures.push(`Director search "${dc.q}" missing expected films in top 5: ${JSON.stringify(top5)}`);
        }
    }

    for (const sc of SLUG_CHECKS) {
        const { status, data } = await fetchJson(`${BASE_URL}/api/v1/title/${encodeURIComponent(sc.slug)}`);
        const ok = status === 200 && data &&
            Number(data.tmdbId || data.tmdb_id) === sc.tmdbId &&
            String(data.title || '').toLowerCase() === sc.title.toLowerCase() &&
            data.type === sc.type;
        console.log(`  [${ok ? 'PASS' : 'FAIL'}] /title/${sc.slug} -> status=${status} tmdbId=${data?.tmdbId} title="${data?.title}" type=${data?.type}`);
        if (!ok) {
            failures.push(`/title/${sc.slug}: expected ${sc.title} (tmdbId=${sc.tmdbId}, type=${sc.type}), got status=${status} ${JSON.stringify({ tmdbId: data?.tmdbId, title: data?.title, type: data?.type })}`);
        }
    }

    const colRes = await fetchJson(`${BASE_URL}/api/v1/titles?collection=plot-twist-masterpieces`);
    const colItems = (colRes.data && Array.isArray(colRes.data.items)) ? colRes.data.items : [];
    const colOk = colRes.status === 200 && colItems.length >= 25 && colItems.every(it => it.poster && it.has_playback === true);
    console.log(`  [${colOk ? 'PASS' : 'FAIL'}] collection=plot-twist-masterpieces -> count=${colItems.length}`);
    if (!colOk) {
        failures.push(`collection=plot-twist-masterpieces failed: status=${colRes.status} count=${colItems.length}`);
    }

    if (failures.length > 0) {
        console.error('\nFAILURES:\n- ' + failures.join('\n- '));
        process.exit(1);
    }
    console.log('\nALL SEARCH RANKING, DIRECTOR & TITLE LOOKUP CHECKS PASSED!');
})();
