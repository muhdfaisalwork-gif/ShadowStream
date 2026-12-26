/**
 * regionalResolver.ts — Full-length official YouTube & Dailymotion resolver
 * for regional/country-wise dramas, movies, and animations, plus PlayIMDb
 * (player.imdb.su) IMDb-backed fallback mirror builder.
 *
 * Non-regional Hollywood/Western/Anime releases keep their existing mirror
 * order untouched; regional-first titles (e.g., PK/BD/TR/EG/TH/PH/ID/NG or
 * official YouTube drama networks) prepend verified full-length embeds.
 */

export interface RegionalStreamMirror {
    label: string;
    provider: "youtube_official" | "dailymotion_regional" | "playimdb";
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

export const YOUTUBE_DRAMA_NETWORKS: string[] = [
    "ary digital",
    "hum tv",
    "har pal geo",
    "geo entertainment",
    "green entertainment",
    "express tv",
    "trt",
    "atv",
    "gmmtv",
    "abs-cbn",
    "mbc",
    "zee tv",
    "colors",
    "sony",
    "muse asia",
    "ani-one",
];

const YOUTUBE_CONSENT_COOKIE = "SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg";
const CHROME_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const REJECT_TITLE_REGEX =
    /\b(promo|teaser|trailer|highlights?|review|reaction|ost|bts|behind the scenes|shorts|recap|explained|making of)\b/i;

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
    return 900; // 15 min for TV drama episodes
}

function tokenize(text: string): string[] {
    return (String(text || "").toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => w.length >= 2);
}

export interface VideoCandidate {
    id: string;
    title: string;
    channel: string;
    durationSeconds: number;
    allowEmbed?: boolean;
}

export function scoreVideoCandidate(
    cand: VideoCandidate,
    opts: { title: string; type: string; episode?: number; network?: string }
): number | null {
    if (!cand || !cand.id || !cand.title) return null;
    if (cand.allowEmbed === false) return null;

    const mediaType = String(opts.type || "tv").toLowerCase();
    const minSec = getMinDurationSeconds(mediaType);
    if (!Number.isFinite(cand.durationSeconds) || cand.durationSeconds < minSec) {
        return null;
    }

    const tl = cand.title.toLowerCase();
    if (REJECT_TITLE_REGEX.test(tl)) return null;

    const titleTokens = tokenize(opts.title);
    if (titleTokens.length === 0) return null;
    const matched = titleTokens.filter((w) => tl.includes(w)).length;
    const overlap = matched / titleTokens.length;
    if (overlap < 0.6) return null;

    let score = overlap * 100;

    if (mediaType === "movie") {
        if (cand.durationSeconds >= 5100) score += 30; // >= 85 min feature length
        if (/\bfull\s*movie\b/i.test(tl)) score += 15;
    } else {
        const ep = Number(opts.episode || 1);
        const exactEpRe = new RegExp(`\\b(?:ep|episode)\\s*0*${ep}\\b`, "i");
        if (exactEpRe.test(cand.title)) {
            score += 60;
        } else if (/\b(?:ep|episode)\s*\d+\b/i.test(cand.title)) {
            score -= 80;
        }
    }

    const netLower = String(opts.network || "").trim().toLowerCase();
    const chLower = String(cand.channel || "").trim().toLowerCase();
    if (netLower && chLower && (chLower.includes(netLower) || netLower.includes(chLower))) {
        score += 40;
    } else if (YOUTUBE_DRAMA_NETWORKS.some((known) => chLower.includes(known))) {
        score += 25;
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

export async function resolveYouTubeFullVideo(opts: {
    title: string;
    type?: string;
    season?: number;
    episode?: number;
    network?: string;
    year?: number | string | null;
    fetchImpl?: typeof fetch;
}): Promise<RegionalStreamMirror | null> {
    const title = String(opts.title || "").trim();
    if (!title) return null;
    const fetchImpl = opts.fetchImpl || fetch;
    const mediaType = String(opts.type || "tv").toLowerCase();
    const isMovie = mediaType === "movie";
    const ep = Math.max(1, Number(opts.episode || 1) || 1);
    const net = String(opts.network || "").trim();
    const yearStr = opts.year ? String(opts.year).trim() : "";

    const query = isMovie
        ? `"${title}" ${yearStr} full movie`.trim()
        : `"${title}" Episode ${ep} ${net} full episode`.trim();

    try {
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
            4000,
            fetchImpl
        );
        if (!res.ok) return null;
        const html = await res.text();
        const rawCands = extractYtInitialDataCandidates(html);
        const scored = rawCands
            .map((cand) => ({ cand, score: scoreVideoCandidate(cand, { title, type: mediaType, episode: ep, network: net }) }))
            .filter((x): x is { cand: VideoCandidate; score: number } => x.score !== null && x.score >= 60)
            .sort((a, b) => b.score - a.score);

        // Verify top 3 candidates via YouTube oEmbed to confirm embeddability
        for (const { cand } of scored.slice(0, 3)) {
            try {
                const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${cand.id}`)}&format=json`;
                const oeRes = await fetchWithTimeout(oembedUrl, { headers: { "User-Agent": CHROME_UA } }, 2500, fetchImpl);
                if (oeRes.ok) {
                    return {
                        label: "▶ Official YouTube (HD)",
                        provider: "youtube_official",
                        url: `https://www.youtube-nocookie.com/embed/${cand.id}?autoplay=1&rel=0`,
                        format: "embed",
                        quality: "1080p",
                        language: "en",
                        languageName: cand.channel || "Official YouTube",
                        isRegional: true,
                        channel: cand.channel,
                        durationSeconds: cand.durationSeconds,
                    };
                }
            } catch {
                // try next candidate
            }
        }
        return null;
    } catch {
        return null;
    }
}

export async function resolveDailymotionFullVideo(opts: {
    title: string;
    type?: string;
    season?: number;
    episode?: number;
    fetchImpl?: typeof fetch;
}): Promise<RegionalStreamMirror | null> {
    const title = String(opts.title || "").trim();
    if (!title) return null;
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
                return { cand, score: scoreVideoCandidate(cand, { title, type: mediaType, episode: ep }) };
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
