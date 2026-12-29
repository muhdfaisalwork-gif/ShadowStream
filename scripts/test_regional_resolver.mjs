/**
 * Unit tests for downloads/streamapp-worker/src/regionalResolver.ts.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(process.cwd());
const srcPath = path.join(repoRoot, 'downloads', 'streamapp-worker', 'src', 'regionalResolver.ts');
const outPath = path.join(repoRoot, 'scripts', '.tmp_regionalResolver.mjs');

async function loadRegionalResolver() {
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

try {
    const {
        shouldPrioritizeRegional,
        shouldAttachSecondaryRegionalFallback,
        parseDurationSeconds,
        scoreVideoCandidate,
        resolveYouTubeFullVideo,
        resolveYouTubeFullVideos,
        checkYouTubeEmbeddable,
        resolveDailymotionFullVideo,
        buildPlayImdbMirror,
        titlesMatch,
        pickBestTmdbMatch,
        stripYearSuffix,
        fetchPublicPkDramaTitles,
    } = await loadRegionalResolver();

    // 1. Regional priority routing
    assert.equal(shouldPrioritizeRegional(['PK'], ['ARY Digital'], 'tv'), true, 'PK drama must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['TR'], ['ATV'], 'tv'), true, 'TR drama must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['EG'], [], 'movie'), true, 'EG movie must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['IN'], ['Zee TV'], 'tv'), true, 'Indian YouTube network TV must prioritize regional');
    assert.equal(shouldPrioritizeRegional([], ['ARY Zindagi'], 'tv'), true, 'ARY Zindagi must prioritize regional');
    assert.equal(shouldPrioritizeRegional([], ['PTV Home'], 'tv'), true, 'PTV Home must prioritize regional');
    assert.equal(shouldPrioritizeRegional([], ['HUM Films'], 'tv'), true, 'HUM Films TV must prioritize regional');
    assert.equal(shouldPrioritizeRegional([], ['See Prime'], 'tv'), true, 'See Prime must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['US'], ['HBO'], 'tv'), false, 'US HBO show must NOT override default VidStuck');
    assert.equal(shouldPrioritizeRegional(['US'], [], 'movie'), false, 'Hollywood movie must NOT override default VidStuck');
    assert.equal(shouldPrioritizeRegional(['JP'], ['MBS'], 'anime'), false, 'Standard anime must NOT override default rotation');
    console.log('[PASS] 1. Regional priority routing checks passed.');

    // 2. Duration parser
    assert.equal(parseDurationSeconds('37:54'), 2274);
    assert.equal(parseDurationSeconds('2:14:01'), 8041);
    assert.equal(parseDurationSeconds('1:08'), 68);
    assert.equal(parseDurationSeconds(''), 0);
    console.log('[PASS] 2. Duration parser checks passed.');

    // 3. Scoring: accepts full episode, rejects promo/trailer/wrong ep/too short
    const goodEp = { id: '0ZYscAm2xrA', title: 'Dar-e-Nijaat EP 1 | ARY Digital | Sheheryar Munawar', channel: 'ARY Digital HD', durationSeconds: 2274, allowEmbed: true };
    const promo = { id: 'bNJIfeg1VNA', title: 'Dar-e-Nijaat Episode 1 Promo', channel: 'ARY Digital HD', durationSeconds: 1800, allowEmbed: true };
    const shortClip = { id: 'abc12345', title: 'Dar-e-Nijaat Episode 1 Full', channel: 'ARY Digital HD', durationSeconds: 300, allowEmbed: true };
    const wrongEp = { id: 'N-zRsg4-Nm8', title: 'Dar-e-Nijaat Episode 42 | ENG SUB', channel: 'ARY Digital HD', durationSeconds: 2315, allowEmbed: true };
    const notEmbeddable = { id: 'xyz12345', title: 'Dar-e-Nijaat Episode 1', channel: 'ARY Digital HD', durationSeconds: 2274, allowEmbed: false };

    const sGood = scoreVideoCandidate(goodEp, { title: 'Dar E Nijaat', type: 'tv', episode: 1, network: 'ARY Digital' });
    const sWrong = scoreVideoCandidate(wrongEp, { title: 'Dar E Nijaat', type: 'tv', episode: 1, network: 'ARY Digital' });
    assert.ok(sGood !== null && sGood >= 180, `Expected high score for exact official ep, got ${sGood}`);
    assert.equal(scoreVideoCandidate(promo, { title: 'Dar E Nijaat', type: 'tv', episode: 1 }), null, 'Must reject promo');
    assert.equal(scoreVideoCandidate(shortClip, { title: 'Dar E Nijaat', type: 'tv', episode: 1 }), null, 'Must reject short clip');
    assert.equal(scoreVideoCandidate(notEmbeddable, { title: 'Dar E Nijaat', type: 'tv', episode: 1 }), null, 'Must reject allowEmbed=false');
    assert.ok(sGood > (sWrong ?? -999), 'Exact episode must outscore wrong episode');
    console.log('[PASS] 3. Candidate scoring & promo/duration/episode filtering passed.');

    // 4. Mocked YouTube resolution + oEmbed verification
    const fakeYtData = {
        contents: [
            { videoRenderer: { videoId: 'promo12345', title: { runs: [{ text: 'Tere Bin Episode 1 Promo' }] }, ownerText: { runs: [{ text: 'HAR PAL GEO' }] }, lengthText: { simpleText: '1:05' } } },
            { videoRenderer: { videoId: 'wykbxHM2Ch4', title: { runs: [{ text: 'Tere Bin Episode 01 - [Eng Sub]' }] }, ownerText: { runs: [{ text: 'HAR PAL GEO' }] }, lengthText: { simpleText: '40:43' } } },
        ],
    };
    const ytHtml = `<html><script>var ytInitialData = ${JSON.stringify(fakeYtData)};</script></html>`;
    const ytMirror = await resolveYouTubeFullVideo({
        title: 'Tere Bin',
        type: 'tv',
        episode: 1,
        network: 'Har Pal Geo',
        fetchImpl: async (url) => {
            if (String(url).includes('/results?')) return new Response(ytHtml, { status: 200 });
            if (String(url).includes('/oembed?')) return new Response(JSON.stringify({ title: 'OK' }), { status: 200 });
            return new Response('', { status: 404 });
        },
    });
    assert.ok(ytMirror && ytMirror.provider === 'youtube_official');
    assert.equal(ytMirror.url, 'https://www.youtube-nocookie.com/embed/wykbxHM2Ch4?autoplay=1&rel=0');
    console.log('[PASS] 4. YouTube search + oEmbed verification passed.');

    // 5. Mocked Dailymotion resolution
    const dmMirror = await resolveDailymotionFullVideo({
        title: 'Kabhi Main Kabhi Tum',
        type: 'tv',
        episode: 1,
        fetchImpl: async () => new Response(JSON.stringify({
            list: [
                { id: 'xblock', title: 'Kabhi Main Kabhi Tum Episode 1', duration: 2300, 'owner.screenname': 'Blocked', allow_embed: false },
                { id: 'x9wx3ii', title: 'Kabhi Main Kabhi Tum Episode 1', duration: 2369, 'owner.screenname': 'ARY Fan', allow_embed: true },
            ],
        }), { status: 200 }),
    });
    assert.ok(dmMirror && dmMirror.provider === 'dailymotion_regional');
    assert.equal(dmMirror.url, 'https://geo.dailymotion.com/player.html?video=x9wx3ii');
    console.log('[PASS] 5. Dailymotion allow_embed filtering passed.');

    // 6. PlayIMDb fallback URL generation
    const piMovie = buildPlayImdbMirror('tt0137523', false);
    const piTv = buildPlayImdbMirror('tt0903747', true, 1, 2);
    assert.equal(piMovie.provider, 'playimdb');
    assert.equal(piMovie.url, 'https://player.imdb.su/embed/movie/tt0137523');
    assert.equal(piTv.url, 'https://player.imdb.su/embed/tv/tt0903747/1/2');
    console.log('[PASS] 6. PlayIMDb mirror builder passed.');

    // 7. TMDB-ID collision detection & self-healing matching
    assert.equal(titlesMatch('Shehr-e-Zaat', 'The Prophet'), false, 'Collided Brazil show must fail titlesMatch');
    assert.equal(titlesMatch('Humsafar', 'Teen Titans Go!'), false, 'Collided Teen Titans Go! must fail titlesMatch');
    assert.equal(titlesMatch('Zindagi Gulzar Hai', 'Diana Ross: Red Hot Rhythm and Blues'), false);
    assert.equal(titlesMatch('Shehr-e-Zaat', 'Shehr e Zaat'), true);
    assert.equal(titlesMatch('Mere Paas Tum Ho', 'Meray Paas Tum Ho'), true);
    const pickedHumsafar = pickBestTmdbMatch(
        [
            { id: 155439, name: 'Meray Humsafar', first_air_date: '2021-12-30', origin_country: ['PK'], popularity: 50 },
            { id: 42109, name: 'Humsafar', first_air_date: '2011-09-24', origin_country: ['PK'], popularity: 20 },
        ],
        { title: 'Humsafar', year: 2011, originCountries: ['PK'] }
    );
    assert.equal(pickedHumsafar?.id, 42109, 'Must pick exact Humsafar (2011) over Meray Humsafar (2021)');
    console.log('[PASS] 7. TMDB-ID collision detection & healing passed.');

    // 8. Episode #02, Turkish bölüm, Special Show rejection, compilation cap, Humsafar vs Mere Humsafar, finale
    const humTvHashEp2 = { id: 'kY_iTJJ3K9U', title: 'Shehr e Zaat Episode #02 HUM TV Drama', channel: 'HUM TV', durationSeconds: 2160, allowEmbed: true };
    const fanEp2 = { id: 'xWrbtxlLHDM', title: 'Shehr e Zaat Episode 02 HUM TV Drama', channel: 'Shehr e Zaat Drama', durationSeconds: 2111, allowEmbed: true };
    const megaComp = { id: 'BIpgzDTfWHE', title: 'Shehr-e-Zaat Episode 2 Full', channel: 'Movie Dhamaka', durationSeconds: 11774, allowEmbed: true };
    const specialShow = { id: '8sORbUCcWyY', title: 'Meray Paas Tum Ho - Special Show - 18th Jan 2020', channel: 'ARY Digital HD', durationSeconds: 2500, allowEmbed: true };
    const humTvFinale = { id: 'MQnO_0DQ0zU', title: 'Shehr e Zaat Last Episode HUM TV Drama', channel: 'HUM TV', durationSeconds: 2645, allowEmbed: true };
    const trEp1 = { id: '3yjO6yfHLcU', title: 'Diriliş Ertuğrul 1. Bölüm @trt1', channel: 'Diriliş Ertuğrul', durationSeconds: 7787, allowEmbed: true };

    const sHash = scoreVideoCandidate(humTvHashEp2, { title: 'Shehr-e-Zaat', type: 'tv', episode: 2, network: 'HUM TV' });
    const sFan = scoreVideoCandidate(fanEp2, { title: 'Shehr-e-Zaat', type: 'tv', episode: 2, network: 'HUM TV' });
    assert.ok(sHash !== null && sHash > sFan, 'HUM TV Episode #02 must outscore fan reupload');
    assert.equal(scoreVideoCandidate(megaComp, { title: 'Shehr-e-Zaat', type: 'tv', episode: 2 }), null, '3h mega compilation must be rejected for TV ep');
    assert.equal(scoreVideoCandidate(specialShow, { title: 'Mere Paas Tum Ho', type: 'tv', episode: 1 }), null, 'Special Show must be rejected');
    assert.ok(scoreVideoCandidate(humTvFinale, { title: 'Shehr-e-Zaat', type: 'tv', episode: 19, totalEpisodes: 19, network: 'HUM TV' }) >= 180, 'Last Episode must match finale');
    assert.ok(scoreVideoCandidate(trEp1, { title: 'Dirilis Ertugrul', type: 'tv', episode: 1 }) >= 150, 'Turkish 1. Bölüm (2h10m) must match');

    const sExactHumsafar = scoreVideoCandidate(
        { id: 'iQYGN1_4p08', title: 'Humsafar - Episode 01 - [ HD ] - HUM TV Drama', channel: 'HUM TV', durationSeconds: 2283, allowEmbed: true },
        { title: 'Humsafar', type: 'tv', episode: 1 }
    );
    const sMereHumsafar = scoreVideoCandidate(
        { id: 'Um-oq3CqceU', title: 'Mere Humsafar Episode 1 (English Subtitles)', channel: 'ARY Digital HD', durationSeconds: 2261, allowEmbed: true },
        { title: 'Humsafar', type: 'tv', episode: 1 }
    );
    assert.ok(sExactHumsafar > sMereHumsafar, 'Exact Humsafar must outscore Mere Humsafar');

    // 9. Secondary regional fallback for pre-2023 IN/KR/TR/BR/ES/FR vs modern/Hollywood
    assert.equal(shouldAttachSecondaryRegionalFallback(['IN'], 2018), true);
    assert.equal(shouldAttachSecondaryRegionalFallback(['KR'], 2016), true);
    assert.equal(shouldAttachSecondaryRegionalFallback(['BR'], 2006), true);
    assert.equal(shouldAttachSecondaryRegionalFallback(['US'], 2010), false);
    assert.equal(shouldAttachSecondaryRegionalFallback(['IN'], 2025), false);
    console.log('[PASS] 8-9. Pre-2023 #ep, Turkish bölüm, Special Show rejection, compilation cap & global fallback passed.');

    // 10. Content-ID embed-block detection (skips UNPLAYABLE Hum Network embed, picks playable alt!)
    const blockedEpr = JSON.stringify({ previewPlayabilityStatus: { status: 'UNPLAYABLE', reason: 'Blocked' } });
    const okEpr = JSON.stringify({ previewPlayabilityStatus: { status: 'OK', playableInEmbed: true } });
    const blockedHtml = `"PLAYER_VARS":{"embedded_player_response":${JSON.stringify(blockedEpr)},"foo":1}`;
    const okHtml = `"PLAYER_VARS":{"embedded_player_response":${JSON.stringify(okEpr)},"foo":1}`;

    assert.equal(await checkYouTubeEmbeddable('ML0CxZzkdJ4', async () => new Response(blockedHtml, { status: 200 })), false);
    assert.equal(await checkYouTubeEmbeddable('w_N5-AcoPOQ', async () => new Response(okHtml, { status: 200 })), true);

    const shehrYtData = {
        contents: [
            { videoRenderer: { videoId: 'ML0CxZzkdJ4', title: { runs: [{ text: 'Shehr e Zaat Episode #01 HUM TV Drama' }] }, ownerText: { runs: [{ text: 'HUM TV' }] }, lengthText: { simpleText: '37:27' } } },
            { videoRenderer: { videoId: 'w_N5-AcoPOQ', title: { runs: [{ text: 'Shehr e Zaat Episode 01 HUM TV Drama' }] }, ownerText: { runs: [{ text: 'Shehr e Zaat Drama' }] }, lengthText: { simpleText: '35:44' } } },
        ],
    };
    const pickedPlayable = await resolveYouTubeFullVideos({
        title: 'Shehr-e-Zaat',
        type: 'tv',
        episode: 1,
        network: 'HUM TV',
        fetchImpl: async (url) => {
            const u = String(url);
            if (u.includes('/results?')) return new Response(`<script>var ytInitialData = ${JSON.stringify(shehrYtData)};</script>`, { status: 200 });
            if (u.includes('ML0CxZzkdJ4')) return new Response(blockedHtml, { status: 200 });
            if (u.includes('w_N5-AcoPOQ')) return new Response(okHtml, { status: 200 });
            return new Response('', { status: 404 });
        },
    });
    assert.equal(pickedPlayable.length, 1);
    assert.ok(pickedPlayable[0].url.includes('w_N5-AcoPOQ'), 'Must skip UNPLAYABLE ML0CxZzkdJ4 and pick playable w_N5-AcoPOQ');

    // Also confirm 15m "Last Scene" clip is rejected
    const lastSceneClip = { id: 'lpeoq34FBGg', title: 'Love Will Never Die - Last Scene Of Meray Paas Tum Ho', channel: 'ARY Digital HD', durationSeconds: 934, allowEmbed: true };
    assert.equal(scoreVideoCandidate(lastSceneClip, { title: 'Mere Paas Tum Ho', type: 'tv', episode: 1 }), null);
    console.log('[PASS] 10. Content-ID embed-block skipping & clip rejection passed.');

    // 11. Year-suffix stripping, single-query timeout recovery, and network-free retry
    assert.deepEqual(stripYearSuffix('Shehr E Zaat 2012'), { clean: 'Shehr E Zaat', year: '2012' });
    assert.deepEqual(stripYearSuffix('Humsafar (2011)'), { clean: 'Humsafar', year: '2011' });
    assert.deepEqual(stripYearSuffix('2012'), { clean: '2012', year: null });
    assert.deepEqual(stripYearSuffix('1917'), { clean: '1917', year: null });

    const sYearBaked = scoreVideoCandidate(
        { id: 'xWrbtxlLHDM', title: 'Shehr e Zaat Episode 02', channel: 'Shehr e Zaat Drama', durationSeconds: 2111, allowEmbed: true },
        { title: 'Shehr E Zaat 2012', type: 'tv', episode: 2, network: 'Hum TV' }
    );
    assert.ok(sYearBaked !== null && sYearBaked >= 160, `Expected high score with baked year stripped, got ${sYearBaked}`);

    const netBlockedData = {
        contents: [
            { videoRenderer: { videoId: 'blockedNet1', title: { runs: [{ text: 'Shehr e Zaat Episode #02 HUM TV Drama' }] }, ownerText: { runs: [{ text: 'HUM TV' }] }, lengthText: { simpleText: '36:00' } } },
        ],
    };
    const noNetPlayableData = {
        contents: [
            { videoRenderer: { videoId: 'playableAlt2', title: { runs: [{ text: 'Shehr e Zaat Episode 02 Full' }] }, ownerText: { runs: [{ text: 'Drama Archive' }] }, lengthText: { simpleText: '35:11' } } },
        ],
    };
    let qCount = 0;
    const recovered = await resolveYouTubeFullVideos({
        title: 'Shehr E Zaat 2012',
        type: 'tv',
        episode: 2,
        network: 'HUM TV',
        fetchImpl: async (url) => {
            const u = String(url);
            if (u.includes('/results?')) {
                qCount++;
                // First query throws transient timeout
                if (qCount === 1) throw new Error('ETIMEDOUT');
                // Second query (with HUM TV) returns blocked official upload
                if (u.includes('HUM') || u.includes('Hum')) {
                    return new Response(`<script>var ytInitialData = ${JSON.stringify(netBlockedData)};</script>`, { status: 200 });
                }
                // Third query (no network name) returns playable alt mirror!
                return new Response(`<script>var ytInitialData = ${JSON.stringify(noNetPlayableData)};</script>`, { status: 200 });
            }
            if (u.includes('blockedNet1')) return new Response(blockedHtml, { status: 200 });
            if (u.includes('playableAlt2')) return new Response(okHtml, { status: 200 });
            return new Response('', { status: 404 });
        },
    });
    assert.equal(recovered.length, 1, 'Must recover via timeout fallback + network-free retry');
    assert.ok(recovered[0].url.includes('playableAlt2'));
    console.log('[PASS] 11. Year-suffix stripping, timeout recovery & network-free retry passed.');

    // 12. Public PK drama metadata extraction (hum.tv & harpalgeo.tv)
    const pkTitles = await fetchPublicPkDramaTitles(async (url) => {
        const u = String(url);
        if (u.includes('harpalgeo.tv')) {
            return new Response('<a href="https://harpalgeo.tv/program/Bayhiss"></a><a href="https://harpalgeo.tv/program/Bayhiss/27167"></a>', { status: 200 });
        }
        if (u.includes('hum.tv')) {
            return new Response('<a href="https://hum.tv/dramas/zara-si-mohabbat/"></a>', { status: 200 });
        }
        return new Response('', { status: 404 });
    });
    assert.equal(pkTitles.length, 2, 'Must deduplicate program episode sub-links');
    assert.equal(pkTitles[0].title, 'Bayhiss');
    assert.equal(pkTitles[0].network, 'Har Pal Geo');
    assert.equal(pkTitles[1].title, 'Zara Si Mohabbat');
    assert.equal(pkTitles[1].network, 'HUM TV');
    console.log('[PASS] 12. Public PK drama metadata extraction passed.');

    console.log('ALL REGIONAL RESOLVER UNIT TESTS PASSED!');
} finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
}
