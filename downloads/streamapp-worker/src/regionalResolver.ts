/**
 * regionalResolver.ts — Full-length official YouTube & Dailymotion resolver
 * for regional/country-wise dramas, movies, and animations, TMDB-ID collision
 * self-healing (e.g., older pre-2023 PK/TR/IN/KR/global dramas whose static
 * catalog tmdbId collided with a completely different show), plus PlayIMDb
 * (player.imdb.su) IMDb-backed fallback mirror builder.
 *
 * Non-regional Hollywood/Western/Anime releases keep their existing mirror
 * order untouched.
 */

export interface RegionalStreamMirror {
    label: string;
    provider: "youtube_official" | "youtube_alt" | "dailymotion_regional" | "playimdb";
    url: string;
    format: "embed";
    quality: string;
    language: string;
    languageName: string;
    isRegional?: boolean;
    channel?: string;
    durationSeconds?: number;
}

export const REGIONAL_YOUTUBE_FIRST_COUNTRIES = new Set<string>([
    "PK", "BD", "NG", "TR", "EG", "SA", "AE", "TH", "PH", "ID", "IR", "LK", "NP", "MY",
]);

/** Secondary regional countries: keep VidStuck #1 for modern hits, auto-attach YT/DM for pre-2023 titles. */
export const SECONDARY_REGIONAL_COUNTRIES = new Set<string>([
    "IN", "KR", "CN", "TW", "HK", "VN", "JP", "BR", "MX", "ES", "FR", "IT", "DE", "RU",
    "AR", "CO", "PE", "CL", "PL", "UA", "KZ", "UZ", "DZ", "MA", "TN", "JO", "LB", "KW",
    "QA", "GH", "KE", "ZA",
]);

export const YOUTUBE_DRAMA_NETWORKS: string[] = [
    "ary digital",
    "ary zindagi",
    "ary films",
    "ary news",
    "hum tv",
    "hum classics",
    "hum films",
    "har pal geo",
    "geo entertainment",
    "geo news",
    "green entertainment",
    "express tv",
    "a-plus",
    "urdu 1",
    "ptv home",
    "ptv sports",
    "bol entertainment",
    "see prime",
    "trt",
    "tabii",
    "kanal d",
    "atv",
    "show tv",
    "star tv",
    "gmmtv",
    "abs-cbn",
    "gma network",
    "mbc",
    "zee tv",
    "colors",
    "sony",
    "star plus",
    "muse asia",
    "ani-one",
];

const YOUTUBE_CONSENT_COOKIE = "SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg";
const CHROME_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const REJECT_TITLE_REGEX =
    /\b(promo|teaser|trailer|highlights?|review|reaction|ost|bts|behind the scenes|shorts|recap|explained|making of|special show|talk show|interview|press conference|mega episode|compilation|all episodes|full drama|best scenes?|last scene|scene|viewers? choice|clip|cut|best of|dialogue|monologue|moments|mashup|whatsapp|status|episode preview|song|lyrical|jukebox)\b/i;

export function normalizeTitle(text: string): string {
    return String(text || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

export function stripYearSuffix(text: string): { clean: string; year: string | null } {
    const raw = String(text || "").trim();
    if (!raw) return { clean: "", year: null };
    const m = raw.match(/^(.+?)\s*(?:\(\s*((?:19|20)\d{2})\s*\)|[-–:]\s*((?:19|20)\d{2})|\s+((?:19|20)\d{2}))\s*$/);
    if (m && m[1].trim().length >= 3) {
        return { clean: m[1].trim(), year: m[2] || m[3] || m[4] || null };
    }
    return { clean: raw, year: null };
}

export function generateTitleVariants(title: string): string[] {
    const base = stripYearSuffix(title).clean || String(title || "").trim();
    if (!base) return [];
    const set = new Set<string>([base]);
    const spaced = base.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    if (spaced) set.add(spaced);
    // Common Urdu/South-Asian transliteration variants
    if (/\bmeray\b/i.test(spaced)) set.add(spaced.replace(/\bmeray\b/gi, "Mere"));
    if (/\bmere\b/i.test(spaced)) set.add(spaced.replace(/\bmere\b/gi, "Meray"));
    if (/\bshehr\b/i.test(spaced)) set.add(spaced.replace(/\bshehr\b/gi, "Sheher"));
    if (/\bsheher\b/i.test(spaced)) set.add(spaced.replace(/\bsheher\b/gi, "Shehr"));
    if (/\bdiyar\b/i.test(spaced)) set.add(spaced.replace(/\bdiyar\b/gi, "Dayar"));
    if (/\bask\s+i\b/i.test(spaced)) set.add(spaced.replace(/\bask\s+i\b/gi, "Aşk-ı"));
    return Array.from(set);
}

export function titlesMatch(expected: string, actual: string): boolean {
    const normA = normalizeTitle(expected);
    const normB = normalizeTitle(actual);
    if (!normA || !normB) return false;
    if (normA === normB) return true;
    // Check transliteration-normalized equality (e.g., "meray" vs "mere", "shehr" vs "sheher")
    const canon = (s: string) =>
        s.replace(/\bmeray\b/g, "mere").replace(/\bsheher\b/g, "shehr").replace(/\bdiyar\b/g, "dayar");
    const cA = canon(normA);
    const cB = canon(normB);
    if (cA === cB) return true;
    if (cA.includes(cB) && cB.length >= 5) return true;
    if (cB.includes(cA) && cA.length >= 5) return true;

    const tokA = cA.split(" ").filter((w) => w.length >= 2);
    const tokB = new Set(cB.split(" ").filter((w) => w.length >= 2));
    if (tokA.length === 0 || tokB.size === 0) return false;
    const overlap = tokA.filter((w) => tokB.has(w)).length / tokA.length;
    return overlap >= 0.6;
}

export function pickBestTmdbMatch(
    results: any[],
    opts: { title: string; year?: number | null; originCountries?: string[] }
): any | null {
    if (!Array.isArray(results) || results.length === 0) return null;
    const expectedYear = opts.year && Number.isFinite(Number(opts.year)) ? Number(opts.year) : null;
    const wantCountries = new Set((opts.originCountries || []).map((c) => String(c || "").toUpperCase()));

    let best: any = null;
    let bestScore = -1;

    for (const r of results) {
        if (!r || !r.id) continue;
        const candName = String(r.name || r.title || "");
        const origName = String(r.original_name || r.original_title || "");
        const matchedTitle = titlesMatch(opts.title, candName) || titlesMatch(opts.title, origName);
        if (!matchedTitle) continue;

        let score = 50;
        const normExp = normalizeTitle(opts.title);
        if (normalizeTitle(candName) === normExp || normalizeTitle(origName) === normExp) {
            score += 40;
        }
        const candDate = String(r.first_air_date || r.release_date || "");
        const candYear = candDate.length >= 4 ? Number.parseInt(candDate.slice(0, 4), 10) : null;
        if (expectedYear && candYear) {
            const diff = Math.abs(candYear - expectedYear);
            if (diff === 0) score += 35;
            else if (diff <= 1) score += 20;
            else if (diff <= 2) score += 10;
            else score -= 30;
        }
        if (wantCountries.size > 0 && Array.isArray(r.origin_country)) {
            if (r.origin_country.some((c: string) => wantCountries.has(String(c || "").toUpperCase()))) {
                score += 30;
            }
        }
        score += Math.min(10, (Number(r.popularity) || 0) / 10);

        if (score > bestScore) {
            bestScore = score;
            best = r;
        }
    }

    return bestScore >= 60 ? best : null;
}

export function shouldPrioritizeRegional(
    originCountries: string[] = [],
    networks: string[] = [],
    mediaType: string = "tv"
): boolean {
    for (const c of originCountries || []) {
        if (REGIONAL_YOUTUBE_FIRST_COUNTRIES.has(String(c || "").trim().toUpperCase())) {
            return true;
        }
    }
    if (String(mediaType || "").toLowerCase() !== "movie") {
        for (const net of networks || []) {
            const nl = String(net || "").trim().toLowerCase();
            if (!nl) continue;
            if (YOUTUBE_DRAMA_NETWORKS.some((known) => nl.includes(known))) {
                return true;
            }
        }
    }
    return false;
}

export function shouldAttachSecondaryRegionalFallback(
    originCountries: string[] = [],
    year?: number | string | null
): boolean {
    const y = year ? Number.parseInt(String(year).slice(0, 4), 10) : null;
    if (y && Number.isFinite(y) && y < 2023) {
        return originCountries.some((c) => {
            const code = String(c || "").trim().toUpperCase();
            return REGIONAL_YOUTUBE_FIRST_COUNTRIES.has(code) || SECONDARY_REGIONAL_COUNTRIES.has(code);
        });
    }
    return false;
}

export function parseDurationSeconds(text: string): number {
    if (!text) return 0;
    const parts = String(text)
        .trim()
        .split(":")
        .map((p) => Number.parseInt(p, 10));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
    return 0;
}

function getMinDurationSeconds(mediaType: string): number {
    const t = String(mediaType || "tv").toLowerCase();
    if (t === "movie") return 3000; // 50 min
    if (t === "anime") return 720; // 12 min
    return 1200; // 20 min for TV drama episodes (filters out 15m scenes/clips)
}

function tokenize(text: string): string[] {
    return (normalizeTitle(text).match(/[a-z0-9]+/g) || []).filter((w) => w.length >= 2);
}

export interface VideoCandidate {
    id: string;
    title: string;
    channel: string;
    durationSeconds: number;
    allowEmbed?: boolean;
}

function matchesWordToken(haystackNorm: string, token: string): boolean {
    const re = new RegExp(`(?:^|\\s)${token}(?:$|\\s)`);
    if (re.test(haystackNorm)) return true;
    // Allow minor transliteration mismatch ("meray" <-> "mere", "sheher" <-> "shehr")
    if (token === "meray" && /(?:^|\s)mere(?:$|\s)/.test(haystackNorm)) return true;
    if (token === "mere" && /(?:^|\s)meray(?:$|\s)/.test(haystackNorm)) return true;
    if (token === "shehr" && /(?:^|\s)sheher(?:$|\s)/.test(haystackNorm)) return true;
    if (token === "sheher" && /(?:^|\s)shehr(?:$|\s)/.test(haystackNorm)) return true;
    return false;
}

export function scoreVideoCandidate(
    cand: VideoCandidate,
    opts: { title: string; type: string; episode?: number; totalEpisodes?: number; network?: string }
): number | null {
    if (!cand || !cand.id || !cand.title) return null;
    if (cand.allowEmbed === false) return null;

    const mediaType = String(opts.type || "tv").toLowerCase();
    const minSec = getMinDurationSeconds(mediaType);
    if (!Number.isFinite(cand.durationSeconds) || cand.durationSeconds < minSec) {
        return null;
    }

    const tl = cand.title.toLowerCase();
    const normTitle = normalizeTitle(cand.title);
    if (REJECT_TITLE_REGEX.test(tl)) return null;

    // Prevent 3-hour mega-compilations from beating real 35-60m TV episodes (allow longer for Turkish bölüm)
    if (mediaType !== "movie") {
        const isTurkishLong = /b[öo]l[üu]m/i.test(tl);
        const maxTvSec = isTurkishLong ? 10800 : 6600;
        if (cand.durationSeconds > maxTvSec) return null;
    }

    const cleanExpected = stripYearSuffix(opts.title).clean || opts.title;
    const titleTokens = tokenize(cleanExpected);
    if (titleTokens.length === 0) return null;
    const matched = titleTokens.filter((w) => matchesWordToken(normTitle, w)).length;
    const overlap = matched / titleTokens.length;
    if (overlap < 0.6) return null;

    let score = overlap * 100;

    // Single-token titles like "Humsafar" must NOT accidentally prefer "Mere Humsafar"
    if (titleTokens.length === 1) {
        const tok = titleTokens[0];
        if (new RegExp(`\\bmere\\s+${tok}\\b|\\bmeray\\s+${tok}\\b|\\bmy\\s+${tok}\\b`, "i").test(normTitle)) {
            score -= 60;
        }
    }

    if (mediaType === "movie") {
        if (cand.durationSeconds >= 5100) score += 30;
        if (/\bfull\s*movie\b/i.test(tl)) score += 15;
    } else {
        const ep = Number(opts.episode || 1);
        const isFinal = Boolean(opts.totalEpisodes && ep >= opts.totalEpisodes);
        // Handles "Episode #01", "EP 1", "Ep. 02", "Ep-02", "Ep:02", "Qist 1", "1. Bölüm", "S01E02"
        const exactEpRe = new RegExp(
            `(?:\\b(?:ep|episode|qist|kist|b[öo]l[üu]m)\\s*[#:\\-._]?\\s*0*${ep}\\b|\\b0*${ep}\\s*\\.?\\s*b[öo]l[üu]m\\b|\\bs0*\\d+\\s*e0*${ep}\\b)`,
            "i"
        );
        const anyEpRe = /\b(?:ep|episode|qist|kist|b[öo]l[üu]m)\s*[#:\-._]?\s*\d+\b|\b\d+\s*\.?\s*b[öo]l[üu]m\b|\bs\d+\s*e\d+\b/i;

        if (exactEpRe.test(cand.title)) {
            score += 65;
        } else if (isFinal && /\blast\s+episode\b|\bfinale\b/i.test(cand.title)) {
            score += 55;
        } else if (anyEpRe.test(cand.title)) {
            score -= 80;
        }

        // Standard episode length bonus (25–75 min)
        if (cand.durationSeconds >= 1500 && cand.durationSeconds <= 4500) {
            score += 20;
        }
    }

    const netLower = String(opts.network || "").trim().toLowerCase();
    const chLower = String(cand.channel || "").trim().toLowerCase();
    if (netLower && chLower && (chLower.includes(netLower) || netLower.includes(chLower))) {
        score += 55;
    } else if (YOUTUBE_DRAMA_NETWORKS.some((known) => chLower.includes(known))) {
        score += 45;
    }

    if (/\beng(?:lish)?\s*sub\b/i.test(tl)) score += 10;

    return score;
}

function extractYtInitialDataCandidates(html: string): VideoCandidate[] {
    const m = html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
    if (!m) return [];
    let data: any;
    try {
        data = JSON.parse(m[1]);
    } catch {
        return [];
    }
    const out: VideoCandidate[] = [];
    const seen = new Set<string>();
    const walk = (node: any): void => {
        if (!node || typeof node !== "object" || out.length >= 25) return;
        if (Array.isArray(node)) {
            for (const x of node) walk(x);
            return;
        }
        if (node.videoRenderer) {
            const vr = node.videoRenderer;
            const id = String(vr.videoId || "");
            if (id && /^[A-Za-z0-9_-]{6,15}$/.test(id) && !seen.has(id)) {
                seen.add(id);
                const title = Array.isArray(vr.title?.runs)
                    ? vr.title.runs.map((r: any) => String(r?.text || "")).join("")
                    : String(vr.title?.simpleText || "");
                const channel = Array.isArray(vr.ownerText?.runs)
                    ? vr.ownerText.runs.map((r: any) => String(r?.text || "")).join("")
                    : String(vr.ownerText?.simpleText || "");
                const durText = String(vr.lengthText?.simpleText || "");
                out.push({
                    id,
                    title,
                    channel,
                    durationSeconds: parseDurationSeconds(durText),
                    allowEmbed: true,
                });
            }
        }
        for (const v of Object.values(node)) {
            walk(v);
        }
    };
    walk(data);
    return out;
}

async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    fetchImpl: typeof fetch
): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        return await fetchImpl(url, { ...init, signal: ctrl.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function runYouTubeQuery(
    query: string,
    opts: { title: string; type: string; episode: number; totalEpisodes?: number; network: string },
    fetchImpl: typeof fetch
): Promise<Array<{ cand: VideoCandidate; score: number }>> {
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&gl=US&hl=en`;
    const res = await fetchWithTimeout(
        searchUrl,
        {
            headers: {
                "User-Agent": CHROME_UA,
                "Accept-Language": "en-US,en;q=0.9",
                Cookie: YOUTUBE_CONSENT_COOKIE,
            },
        },
        6000,
        fetchImpl
    );
    if (!res.ok) return [];
    const html = await res.text();
    const rawCands = extractYtInitialDataCandidates(html);
    return rawCands
        .map((cand) => ({
            cand,
            score: scoreVideoCandidate(cand, {
                title: opts.title,
                type: opts.type,
                episode: opts.episode,
                totalEpisodes: opts.totalEpisodes,
                network: opts.network,
            }),
        }))
        .filter((x): x is { cand: VideoCandidate; score: number } => x.score !== null && x.score >= 60)
        .sort((a, b) => b.score - a.score);
}

/**
 * Detects BOTH uploader-disabled embeds AND Content-ID domain-level embed blocks
 * (e.g., "Hum Network, who has blocked it from display on this website or application").
 * Falls back to oEmbed only when PLAYER_VARS is absent (e.g. unit test mocks).
 */
export async function checkYouTubeEmbeddable(
    videoId: string,
    fetchImpl: typeof fetch = fetch
): Promise<boolean> {
    const embedUrl = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?rel=0`;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await fetchWithTimeout(
                embedUrl,
                {
                    headers: {
                        "User-Agent": CHROME_UA,
                        Referer: "https://ssmoviestvs.site/",
                        "Accept-Language": "en-US,en;q=0.9",
                    },
                },
                4500,
                fetchImpl
            );
            if (res.ok) {
                const html = await res.text();
                const eprMatch = html.match(/"embedded_player_response"\s*:\s*("(?:\\.|[^"\\])*")/);
                if (eprMatch) {
                    try {
                        const epr = JSON.parse(JSON.parse(eprMatch[1]));
                        const pps = epr?.previewPlayabilityStatus;
                        if (pps && typeof pps.status === "string") {
                            return pps.status === "OK" && pps.playableInEmbed !== false;
                        }
                    } catch {
                        // fall through to oEmbed check below
                    }
                }
                break;
            }
        } catch {
            // retry once on transient network error / timeout
        }
    }
    try {
        const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
        const oeRes = await fetchWithTimeout(oembedUrl, { headers: { "User-Agent": CHROME_UA } }, 3500, fetchImpl);
        return oeRes.ok;
    } catch {
        return false;
    }
}

export async function resolveYouTubeFullVideos(opts: {
    title: string;
    type?: string;
    season?: number;
    episode?: number;
    totalEpisodes?: number;
    network?: string;
    year?: number | string | null;
    maxResults?: number;
    fetchImpl?: typeof fetch;
}): Promise<RegionalStreamMirror[]> {
    const rawTitle = String(opts.title || "").trim();
    if (!rawTitle) return [];
    const stripped = stripYearSuffix(rawTitle);
    const title = stripped.clean || rawTitle;
    const fetchImpl = opts.fetchImpl || fetch;
    const mediaType = String(opts.type || "tv").toLowerCase();
    const isMovie = mediaType === "movie";
    const ep = Math.max(1, Number(opts.episode || 1) || 1);
    const net = String(opts.network || "").trim();
    const yearStr = opts.year ? String(opts.year).trim() : (stripped.year || "");
    const maxResults = Math.max(1, Math.min(2, Number(opts.maxResults || 2)));

    const mergeCandidates = (
        dest: Array<{ cand: VideoCandidate; score: number }>,
        seen: Set<string>,
        incoming: Array<{ cand: VideoCandidate; score: number }>
    ) => {
        for (const item of incoming) {
            if (!seen.has(item.cand.id)) {
                dest.push(item);
                seen.add(item.cand.id);
            }
        }
        dest.sort((a, b) => b.score - a.score);
    };

    const verifyPool = async (
        pool: Array<{ cand: VideoCandidate; score: number }>,
        checkedIds: Set<string>,
        verified: RegionalStreamMirror[]
    ) => {
        const unchecked = pool.filter((p) => !checkedIds.has(p.cand.id));
        for (let i = 0; i < unchecked.length && verified.length < maxResults; i += 4) {
            const batch = unchecked.slice(i, i + 4);
            for (const b of batch) checkedIds.add(b.cand.id);
            const checks = await Promise.all(
                batch.map(async ({ cand }) => ({
                    cand,
                    ok: await checkYouTubeEmbeddable(cand.id, fetchImpl),
                }))
            );
            for (const { cand, ok } of checks) {
                if (!ok) continue;
                verified.push({
                    label: verified.length === 0 ? "▶ Official YouTube (HD)" : "▶ YouTube Alt Mirror (HD)",
                    provider: verified.length === 0 ? "youtube_official" : "youtube_alt",
                    url: `https://www.youtube-nocookie.com/embed/${cand.id}?autoplay=1&rel=0`,
                    format: "embed",
                    quality: "1080p",
                    language: "en",
                    languageName: cand.channel || "YouTube",
                    isRegional: true,
                    channel: cand.channel,
                    durationSeconds: cand.durationSeconds,
                });
                if (verified.length >= maxResults) break;
            }
        }
    };

    const safeQuery = async (query: string) => {
        try {
            return await runYouTubeQuery(
                query,
                { title, type: mediaType, episode: ep, totalEpisodes: opts.totalEpisodes, network: net },
                fetchImpl
            );
        } catch {
            return [];
        }
    };

    const scored: Array<{ cand: VideoCandidate; score: number }> = [];
    const seen = new Set<string>();
    const checkedIds = new Set<string>();
    const verified: RegionalStreamMirror[] = [];

    const primaryQuery = isMovie
        ? `"${title}" ${yearStr} full movie`.trim()
        : `"${title}" Episode ${ep} ${net} full episode`.trim();

    mergeCandidates(scored, seen, await safeQuery(primaryQuery));

    // Retry with unquoted / alternate spelling query if fewer than 2 strong candidates
    if (scored.length < 2 || scored[0].score < 120) {
        const altTitle = generateTitleVariants(title).find((v) => v !== title) || title;
        const retryQuery = isMovie
            ? `${altTitle} full movie`.trim()
            : opts.totalEpisodes && ep >= opts.totalEpisodes
                ? `${altTitle} Last Episode ${net}`.trim()
                : `${altTitle} Episode ${ep} ${net}`.trim();
        mergeCandidates(scored, seen, await safeQuery(retryQuery));
    }

    // Verify top 12 candidates in parallel batches of 4 using real embed HTML playability check
    await verifyPool(scored.slice(0, 12), checkedIds, verified);

    // If still zero verified embeddable mirrors and a network name biased the query toward
    // Content-ID blocked official uploads, retry cleanly WITHOUT the network name.
    if (verified.length === 0 && !isMovie && net) {
        const broadQuery = opts.totalEpisodes && ep >= opts.totalEpisodes
            ? `${title} Last Episode full episode`.trim()
            : `${title} Episode ${ep} full episode`.trim();
        mergeCandidates(scored, seen, await safeQuery(broadQuery));
        await verifyPool(scored.slice(0, 12), checkedIds, verified);
    }

    return verified;
}

export async function resolveYouTubeFullVideo(opts: {
    title: string;
    type?: string;
    season?: number;
    episode?: number;
    totalEpisodes?: number;
    network?: string;
    year?: number | string | null;
    fetchImpl?: typeof fetch;
}): Promise<RegionalStreamMirror | null> {
    const list = await resolveYouTubeFullVideos({ ...opts, maxResults: 1 });
    return list[0] || null;
}

export async function resolveDailymotionFullVideo(opts: {
    title: string;
    type?: string;
    season?: number;
    episode?: number;
    totalEpisodes?: number;
    fetchImpl?: typeof fetch;
}): Promise<RegionalStreamMirror | null> {
    const rawTitle = String(opts.title || "").trim();
    if (!rawTitle) return null;
    const title = stripYearSuffix(rawTitle).clean || rawTitle;
    const fetchImpl = opts.fetchImpl || fetch;
    const mediaType = String(opts.type || "tv").toLowerCase();
    const isMovie = mediaType === "movie";
    const ep = Math.max(1, Number(opts.episode || 1) || 1);

    const query = isMovie ? `${title} full movie` : `${title} Episode ${ep}`;
    const apiUrl = `https://api.dailymotion.com/videos?fields=id,title,duration,owner.screenname,allow_embed&limit=8&search=${encodeURIComponent(query)}`;

    try {
        const res = await fetchWithTimeout(
            apiUrl,
            { headers: { "User-Agent": "ShadowStream/2.4", Accept: "application/json" } },
            4000,
            fetchImpl
        );
        if (!res.ok) return null;
        const data: any = await res.json();
        const list = Array.isArray(data?.list) ? data.list : [];
        const scored = list
            .map((v: any) => {
                const cand: VideoCandidate = {
                    id: String(v?.id || ""),
                    title: String(v?.title || ""),
                    channel: String(v?.["owner.screenname"] || v?.owner?.screenname || "Dailymotion"),
                    durationSeconds: Number(v?.duration || 0),
                    allowEmbed: Boolean(v?.allow_embed),
                };
                return {
                    cand,
                    score: scoreVideoCandidate(cand, {
                        title,
                        type: mediaType,
                        episode: ep,
                        totalEpisodes: opts.totalEpisodes,
                    }),
                };
            })
            .filter((x): x is { cand: VideoCandidate; score: number } => x.score !== null && x.score >= 60)
            .sort((a, b) => b.score - a.score);

        if (scored.length === 0) return null;
        const best = scored[0].cand;
        return {
            label: "▶ Dailymotion Regional (HD)",
            provider: "dailymotion_regional",
            url: `https://geo.dailymotion.com/player.html?video=${encodeURIComponent(best.id)}`,
            format: "embed",
            quality: "HD",
            language: "en",
            languageName: best.channel || "Dailymotion",
            isRegional: true,
            channel: best.channel,
            durationSeconds: best.durationSeconds,
        };
    } catch {
        return null;
    }
}

export function buildPlayImdbMirror(
    imdbId: string,
    isTv: boolean,
    season: string | number = 1,
    episode: string | number = 1
): RegionalStreamMirror {
    const cleanImdb = String(imdbId || "").trim();
    const url = isTv
        ? `https://player.imdb.su/embed/tv/${cleanImdb}/${season}/${episode}`
        : `https://player.imdb.su/embed/movie/${cleanImdb}`;
    return {
        label: "⚡ PlayIMDb (IMDb.su Server)",
        provider: "playimdb",
        url,
        format: "embed",
        quality: "1080p",
        language: "en",
        languageName: "English",
    };
}

export interface PublicPkDramaEntry {
    title: string;
    slug: string;
    network: "HUM TV" | "Har Pal Geo";
    sourceUrl: string;
}

function slugToTitle(slug: string): string {
    return String(slug || "")
        .replace(/[-_]+/g, " ")
        .trim()
        .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Lightweight, non-fatal HTML extractor for active Pakistani drama listings
 * on public non-challenged pages (hum.tv/latest-dramas/ and harpalgeo.tv/).
 */
export async function fetchPublicPkDramaTitles(
    fetchImpl: typeof fetch = fetch
): Promise<PublicPkDramaEntry[]> {
    const out: PublicPkDramaEntry[] = [];
    const seen = new Set<string>();
    const pushEntry = (network: "HUM TV" | "Har Pal Geo", slug: string, sourceUrl: string) => {
        const cleanSlug = String(slug || "").trim().toLowerCase().replace(/^\/+|\/+$/g, "");
        if (!cleanSlug || cleanSlug.length < 3 || /^\d+$/.test(cleanSlug)) return;
        const key = `${network}:${cleanSlug}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({
            title: slugToTitle(cleanSlug),
            slug: cleanSlug,
            network,
            sourceUrl,
        });
    };

    const [geoRes, humRes] = await Promise.allSettled([
        fetchWithTimeout("https://harpalgeo.tv/", { headers: { "User-Agent": CHROME_UA } }, 4000, fetchImpl),
        fetchWithTimeout("https://hum.tv/latest-dramas/", { headers: { "User-Agent": CHROME_UA } }, 4000, fetchImpl),
    ]);

    if (geoRes.status === "fulfilled" && geoRes.value.ok) {
        try {
            const html = await geoRes.value.text();
            for (const m of html.matchAll(/href="https:\/\/harpalgeo\.tv\/program\/([^"/?#]+)(?:\/[^"]*)?"/gi)) {
                pushEntry("Har Pal Geo", m[1], `https://harpalgeo.tv/program/${m[1]}`);
            }
        } catch {
            // non-fatal
        }
    }

    if (humRes.status === "fulfilled" && humRes.value.ok) {
        try {
            const html = await humRes.value.text();
            for (const m of html.matchAll(/href="https:\/\/hum\.tv\/dramas\/([^"/?#]+)\/?"/gi)) {
                pushEntry("HUM TV", m[1], `https://hum.tv/dramas/${m[1]}/`);
            }
        } catch {
            // non-fatal
        }
    }

    return out;
}
