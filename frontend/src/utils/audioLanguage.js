/**
 * audioLanguage.js — Single source of truth for audio/dub languages,
 * active-stream audio state resolution, and safe VidStuck dub URL construction.
 */

export const LANGUAGE_NAMES = {
    en: 'English',
    ja: 'Japanese',
    hi: 'Hindi',
    ur: 'Urdu',
    es: 'Spanish',
    fr: 'French',
    de: 'German',
    ko: 'Korean',
    zh: 'Chinese',
    ar: 'Arabic',
    it: 'Italian',
    pt: 'Portuguese',
    ru: 'Russian',
    tr: 'Turkish',
    ta: 'Tamil',
    te: 'Telugu',
    ml: 'Malayalam',
    bn: 'Bengali',
    id: 'Indonesian',
    tl: 'Tagalog',
    th: 'Thai',
    vi: 'Vietnamese',
    fa: 'Persian',
    pa: 'Punjabi',
};

export const GLOBAL_WATCH_LANGUAGES = [
    { code: 'hi', label: 'Hindi', flag: '🇮🇳' },
    { code: 'ur', label: 'Urdu', flag: '🇵🇰' },
    { code: 'fa', label: 'Persian', flag: '🇮🇷' },
    { code: 'en', label: 'English', flag: '🇺🇸' },
    { code: 'es', label: 'Spanish', flag: '🇪🇸' },
    { code: 'fr', label: 'French', flag: '🇫🇷' },
    { code: 'de', label: 'German', flag: '🇩🇪' },
    { code: 'ja', label: 'Japanese', flag: '🇯🇵' },
    { code: 'pt', label: 'Portuguese', flag: '🇧🇷' },
    { code: 'it', label: 'Italian', flag: '🇮🇹' },
    { code: 'ar', label: 'Arabic', flag: '🇸🇦' },
    { code: 'ru', label: 'Russian', flag: '🇷🇺' },
    { code: 'tr', label: 'Turkish', flag: '🇹🇷' },
    { code: 'ko', label: 'Korean', flag: '🇰🇷' },
    { code: 'ta', label: 'Tamil', flag: '🇮🇳' },
    { code: 'te', label: 'Telugu', flag: '🇮🇳' },
    { code: 'ml', label: 'Malayalam', flag: '🌴' },
    { code: 'bn', label: 'Bengali', flag: '🇧🇩' },
    { code: 'pa', label: 'Punjabi', flag: '🇮🇳' },
    { code: 'zh', label: 'Chinese', flag: '🇨🇳' },
    { code: 'id', label: 'Indonesian', flag: '🇮🇩' },
    { code: 'tl', label: 'Tagalog', flag: '🇵🇭' },
    { code: 'th', label: 'Thai', flag: '🇹🇭' },
    { code: 'vi', label: 'Vietnamese', flag: '🇻🇳' },
];

export function normalizeLangCode(code) {
    if (!code || typeof code !== 'string') return null;
    const clean = code.toLowerCase().trim().split(/[-_]/)[0];
    if (!clean || clean === 'auto' || clean === 'native' || clean === 'multi' || clean === 'und') return null;
    return clean;
}

export function getLanguageLabel(code) {
    const clean = normalizeLangCode(code);
    if (!clean) return 'Original';
    return LANGUAGE_NAMES[clean] || clean.toUpperCase();
}

export function extractDubLangFromUrl(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const m = url.match(/[?&]dubLang=([a-zA-Z]{2,3})(?:&|$|#)/i);
        return m && m[1] ? normalizeLangCode(m[1]) : null;
    } catch (_) {
        return null;
    }
}

export function stripDubParamsFromUrl(url) {
    if (!url || typeof url !== 'string') return url;
    try {
        const u = new URL(url);
        u.searchParams.delete('dubLang');
        u.searchParams.delete('dubType');
        return u.toString();
    } catch (_) {
        return url
            .replace(/([?&])dubLang=[^&#]*&?/gi, '$1')
            .replace(/([?&])dubType=[^&#]*&?/gi, '$1')
            .replace(/[?&]+$/, '')
            .replace(/\?&/, '?');
    }
}

export function buildVidStuckDubUrl(baseUrl, { tmdbId, isTv = false, season = 1, episode = 1, langCode = null } = {}) {
    const cleanLang = normalizeLangCode(langCode);
    let url = null;
    if (baseUrl && typeof baseUrl === 'string' && /vidstuck\.cc/i.test(baseUrl)) {
        url = stripDubParamsFromUrl(baseUrl);
    } else if (tmdbId && String(tmdbId).trim() && String(tmdbId) !== 'null' && String(tmdbId) !== 'undefined') {
        const id = encodeURIComponent(String(tmdbId).trim());
        url = isTv
            ? `https://vidstuck.cc/embed/tv/${id}/${season || 1}/${episode || 1}?loading=2&color=FFA500`
            : `https://vidstuck.cc/embed/movie/${id}?loading=2&color=FFA500`;
    }
    if (!url) return null;
    if (!cleanLang) return url;
    try {
        const u = new URL(url);
        u.searchParams.set('dubLang', cleanLang);
        u.searchParams.set('dubType', '1');
        return u.toString();
    } catch (_) {
        const sep = url.includes('?') ? '&' : '?';
        return `${url}${sep}dubLang=${encodeURIComponent(cleanLang)}&dubType=1`;
    }
}

/**
 * Derive the TRUE displayed audio state directly from the currently active stream/track,
 * never from a stale global preference.
 */
export function resolveActiveAudioState({
    isDirect = false,
    availableAudioTracks = [],
    activeAudioIdx = 0,
    activeMirror = null,
    streamUrl = '',
    originalLanguage = null,
    hasSubAndDubMirrors = false,
    activeMirrorIdx = 0,
    subMirrorIdx = -1,
    dubMirrorIdx = -1,
} = {}) {
    const origCode = normalizeLangCode(originalLanguage);
    const origLabel = origCode ? getLanguageLabel(origCode) : null;

    // 1. Direct HLS/MP4 audio tracks (ground truth from media manifest)
    if (isDirect && Array.isArray(availableAudioTracks) && availableAudioTracks.length > 0) {
        const track = availableAudioTracks[activeAudioIdx] || availableAudioTracks[0];
        if (track) {
            const trackCode = normalizeLangCode(track.lang || track.language) || origCode;
            const trackLabel = track.label || track.name || (trackCode ? getLanguageLabel(trackCode) : 'Original Audio');
            return {
                code: trackCode || 'native',
                label: `🔊 ${trackLabel}`,
                source: 'direct_track',
            };
        }
    }

    // 2. Explicit Anime Sub / Dub mirror pair
    if (hasSubAndDubMirrors) {
        if (activeMirrorIdx === dubMirrorIdx) {
            const dubCode = normalizeLangCode(activeMirror?.language) || 'en';
            return {
                code: dubCode,
                label: `🎙️ ${getLanguageLabel(dubCode)} Dub`,
                source: 'dub_mirror',
            };
        }
        if (activeMirrorIdx === subMirrorIdx) {
            const subOrig = origCode || 'ja';
            return {
                code: subOrig,
                label: `🔊 Original (${getLanguageLabel(subOrig)})`,
                source: 'original',
            };
        }
    }

    const effectiveUrl = streamUrl || activeMirror?.url || activeMirror?.mirror || '';
    const urlDubLang = extractDubLangFromUrl(effectiveUrl);

    // 3. Dedicated dub mirror (e.g. AnimeSalt Hindi/Tamil/Telugu/English)
    const provider = String(activeMirror?.provider || activeMirror?.source || '').toLowerCase();
    const isVidStuck = provider.includes('vidstuck') || /vidstuck\.cc/i.test(effectiveUrl);
    if (activeMirror && !isVidStuck && (activeMirror.isDub || provider.includes('animesalt_'))) {
        const mirrorCode = normalizeLangCode(activeMirror.language);
        if (mirrorCode) {
            return {
                code: mirrorCode,
                label: `🎙️ ${getLanguageLabel(mirrorCode)} Dub`,
                source: 'dub_mirror',
            };
        }
    }

    // 4. Third-party embed URL carrying explicit ?dubLang=<code>
    if (urlDubLang) {
        return {
            code: urlDubLang,
            label: `🎙️ Requested: ${getLanguageLabel(urlDubLang)} (via server)`,
            source: 'embed_param',
        };
    }

    // 5. Default / original soundtrack
    return {
        code: origCode || 'native',
        label: origLabel ? `🔊 Original (${origLabel})` : '🔊 Original Audio',
        source: 'original',
    };
}
