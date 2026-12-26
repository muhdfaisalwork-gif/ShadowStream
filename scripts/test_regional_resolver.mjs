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
        parseDurationSeconds,
        scoreVideoCandidate,
        resolveYouTubeFullVideo,
        resolveDailymotionFullVideo,
        buildPlayImdbMirror,
    } = await loadRegionalResolver();

    // 1. Regional priority routing
    assert.equal(shouldPrioritizeRegional(['PK'], ['ARY Digital'], 'tv'), true, 'PK drama must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['TR'], ['ATV'], 'tv'), true, 'TR drama must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['EG'], [], 'movie'), true, 'EG movie must prioritize regional');
    assert.equal(shouldPrioritizeRegional(['IN'], ['Zee TV'], 'tv'), true, 'Indian YouTube network TV must prioritize regional');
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

    console.log('ALL REGIONAL RESOLVER UNIT TESTS PASSED!');
} finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
}
