/**
 * Unit tests for frontend/src/utils/audioLanguage.js
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const modPath = path.join(process.cwd(), 'frontend', 'src', 'utils', 'audioLanguage.js');
const {
    GLOBAL_WATCH_LANGUAGES,
    extractDubLangFromUrl,
    stripDubParamsFromUrl,
    buildVidStuckDubUrl,
    resolveActiveAudioState,
} = await import(pathToFileURL(modPath).href);

// 1. Language list includes Persian (fa) and Urdu (ur)
assert.ok(GLOBAL_WATCH_LANGUAGES.some((l) => l.code === 'fa' && l.label === 'Persian'), 'Missing Persian (fa)');
assert.ok(GLOBAL_WATCH_LANGUAGES.some((l) => l.code === 'ur' && l.label === 'Urdu'), 'Missing Urdu (ur)');
assert.ok(GLOBAL_WATCH_LANGUAGES.some((l) => l.code === 'hi' && l.label === 'Hindi'), 'Missing Hindi (hi)');
console.log('[PASS] 1. GLOBAL_WATCH_LANGUAGES includes Persian, Urdu, Hindi.');

// 2. Persian original MUST display Original (Persian), never English or stale Hindi
const persianState = resolveActiveAudioState({
    isDirect: false,
    activeMirror: { provider: 'vidstuck', url: 'https://vidstuck.cc/embed/movie/60243?loading=2' },
    streamUrl: 'https://vidstuck.cc/embed/movie/60243?loading=2',
    originalLanguage: 'fa',
});
assert.equal(persianState.source, 'original');
assert.equal(persianState.code, 'fa');
assert.ok(persianState.label.includes('Persian'), `Expected Persian label, got ${persianState.label}`);
assert.ok(!/hindi|english/i.test(persianState.label), `Must not show Hindi/English for fa original: ${persianState.label}`);
console.log('[PASS] 2. Persian original displays Original (Persian).');

// 3. Pakistani drama on YouTube (Urdu original) displays Original (Urdu)
const pkYtState = resolveActiveAudioState({
    isDirect: false,
    activeMirror: { provider: 'youtube_official', url: 'https://www.youtube-nocookie.com/embed/w_N5-AcoPOQ?autoplay=1&rel=0', language: 'en' },
    streamUrl: 'https://www.youtube-nocookie.com/embed/w_N5-AcoPOQ?autoplay=1&rel=0',
    originalLanguage: 'ur',
});
assert.equal(pkYtState.source, 'original');
assert.equal(pkYtState.code, 'ur');
assert.ok(pkYtState.label.includes('Urdu'));
console.log('[PASS] 3. YouTube regional mirror displays Original (Urdu).');

// 4. Dedicated AnimeSalt Hindi dub mirror displays Hindi Dub
const animeHiState = resolveActiveAudioState({
    isDirect: false,
    activeMirror: { provider: 'animesalt_hi', language: 'hi', isDub: true, url: 'https://example.com/embed/hi' },
    streamUrl: 'https://example.com/embed/hi',
    originalLanguage: 'ja',
});
assert.equal(animeHiState.source, 'dub_mirror');
assert.equal(animeHiState.code, 'hi');
assert.ok(animeHiState.label.includes('Hindi Dub'));
console.log('[PASS] 4. Dedicated AnimeSalt Hindi dub displays Hindi Dub.');

// 5. VidStuck URL with ?dubLang=fa displays Requested: Persian (via server)
const vsDubUrl = buildVidStuckDubUrl('https://vidstuck.cc/embed/movie/550?loading=2', { langCode: 'fa' });
assert.equal(extractDubLangFromUrl(vsDubUrl), 'fa');
const vsFaState = resolveActiveAudioState({
    isDirect: false,
    activeMirror: { provider: 'vidstuck', url: vsDubUrl, language: 'fa', isDub: true },
    streamUrl: vsDubUrl,
    originalLanguage: 'en',
});
assert.equal(vsFaState.source, 'embed_param');
assert.equal(vsFaState.code, 'fa');
assert.ok(vsFaState.label.includes('Requested: Persian'));
console.log('[PASS] 5. VidStuck ?dubLang=fa accurately labeled Requested: Persian (via server).');

// 6. Plain VidStuck WITHOUT dubLang= must NOT claim Hindi even if mirror object had stale isDub/language
const vsPlainState = resolveActiveAudioState({
    isDirect: false,
    activeMirror: { provider: 'vidstuck', url: 'https://vidstuck.cc/embed/movie/550?loading=2', language: 'hi', isDub: true },
    streamUrl: 'https://vidstuck.cc/embed/movie/550?loading=2',
    originalLanguage: 'en',
});
assert.equal(vsPlainState.source, 'original');
assert.equal(vsPlainState.code, 'en');
console.log('[PASS] 6. Plain VidStuck URL ignores stale isDub/language metadata.');

// 7. stripDubParamsFromUrl & buildVidStuckDubUrl null-ID safety
assert.equal(stripDubParamsFromUrl(vsDubUrl), 'https://vidstuck.cc/embed/movie/550?loading=2');
assert.equal(buildVidStuckDubUrl('', { tmdbId: null, isTv: false, langCode: 'hi' }), null, 'Must never build /movie/null');
assert.equal(buildVidStuckDubUrl('', { tmdbId: 'null', isTv: true, langCode: 'fa' }), null);
console.log('[PASS] 7. stripDubParamsFromUrl and null-ID safety passed.');

console.log('ALL DUB RESOLUTION UNIT TESTS PASSED!');
