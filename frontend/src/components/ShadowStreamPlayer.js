import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
    View, Text, StyleSheet, TouchableOpacity,
    Platform, ActivityIndicator, useWindowDimensions, ScrollView, Linking
} from 'react-native';
import Hls from 'hls.js';
import { COLORS } from '../theme/colors';
import { availablePlayers } from '../utils/externalPlayer';
import { getApiBase } from '../utils/api';
import { isNoAdsActive, toggleNoAds, onNoAdsChange, onAdBlocked, getBlockedCount, recordBlocked } from '../utils/adShield';
import {
    LANGUAGE_NAMES,
    GLOBAL_WATCH_LANGUAGES,
    normalizeLangCode,
    getLanguageLabel,
    stripDubParamsFromUrl,
    buildVidStuckDubUrl,
    resolveActiveAudioState,
} from '../utils/audioLanguage';
import { convertSrtGzToVtt } from '../utils/subtitleFetcher';
import { subscribeScreenMode } from '../utils/assistantBridge';

// Providers that did not hand us a playable frame, with the time they failed.
//
// The rotation used to be blind: every provider was retried on every episode
// change, so a provider that was down cost the user a full timeout on every
// title. A provider that loads again clears its own mark, and the mark
// expires so a provider that recovers comes back on its own.
const DEAD_PROVIDER_TTL_MS = 5 * 60 * 1000;
const deadProviders = new Map();

function markProviderDead(provider) {
    if (!provider) return;
    deadProviders.set(provider, Date.now());
}

function clearProviderDead(provider) {
    if (!provider) return;
    deadProviders.delete(provider);
}

function isProviderDead(provider) {
    if (!provider) return false;
    const markedAt = deadProviders.get(provider);
    if (!markedAt) return false;
    if (Date.now() - markedAt > DEAD_PROVIDER_TTL_MS) {
        deadProviders.delete(provider);
        return false;
    }
    return true;
}

// Watchdog budget per provider. A provider that chains nested frames needs a
// longer leash than one that serves a single page: vidsrc.to -> vidsrc.sh ->
// stellarconductornexus.com measured ~19s cold (v2.4.42), so a flat 16s timer
// cut off a stream that was about to play.
const WATCHDOG_DEFAULT_MS = 20000;
const WATCHDOG_MULTIHOP_MS = 32000;

function watchdogBudgetFor(mirror) {
    const provider = String(mirror?.provider || '').toLowerCase();
    if (provider.startsWith('vidsrc')) return WATCHDOG_MULTIHOP_MS;
    return WATCHDOG_DEFAULT_MS;
}

function normalizeSubtitle(s) {
    if (!s) return null;
    if (typeof s === 'string') {
        const code = s.toLowerCase().trim();
        return {
            id: code,
            language: code,
            label: LANGUAGE_NAMES[code] || code.toUpperCase(),
            url: '',
        };
    }
    const code = String(s.language || s.code || s.iso || '').toLowerCase().trim();
    const label = s.label || s.name || LANGUAGE_NAMES[code] || (code ? code.toUpperCase() : 'Subtitles');
    return {
        id: s.id || code,
        language: code,
        label,
        url: s.url || '',
    };
}

function normalizeDub(d) {
    if (!d) return null;
    if (typeof d === 'string') {
        const code = d.toLowerCase().trim();
        return {
            code,
            label: LANGUAGE_NAMES[code] || code.toUpperCase(),
        };
    }
    const code = String(d.code || d.iso || d.language || '').toLowerCase().trim();
    const label = d.label || d.name || LANGUAGE_NAMES[code] || (code ? code.toUpperCase() : 'Unknown');
    return { code, label };
}

// Helper to format seconds into HH:MM:SS or MM:SS
function formatTime(seconds) {
    if (!seconds || isNaN(seconds) || seconds < 0 || !isFinite(seconds)) return '00:00';
    const s = Math.floor(seconds);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) {
        return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
    }
    return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

export default function ShadowStreamPlayer({
    title,
    season,
    episode,
    streamUrl,
    streamKind = 'direct', // 'direct' = our HLS/MP4 engine, 'embed' = sandboxed provider iframe
    sourceName = 'ShadowStream Ultra HD',
    seasons = [],
    mirrorList = [],
    activeMirrorIdx = 0,
    subtitles = [],
    dubs = [],
    onSelectMirror,
    onSelectEpisode,
    onNextEpisode,
    onBack,
    mediaId,
    tmdbId = null,
    imdbId = null,
    mediaType = 'movie',
    notice = null,
    posterUrl = null,
    renditions = [],
    onSelectRendition,
    targetLanguage = null,
    originalLanguage = null,
    isLive = false,
}) {
    const { width, height } = useWindowDimensions();
    const isMobile = width < 768;

    // Our own decoder is only in play for a resolved direct stream. Every other
    // provider renders inside a sandboxed iframe, but the chrome around it —
    // back, title, server switcher, episode drawer — is still ours in both modes.
    const isDirect = streamKind === 'direct';

    // --- Crop / stretch ------------------------------------------------------
    //
    // 'fit'     whole frame, letterboxed (never distorts)
    // 'fill'    crop the edges to remove black bars
    // 'stretch' force the frame to the container, distorting it
    //
    // Direct mode owns the <video>, so this is just objectFit. Embed mode does not:
    // the picture belongs to the provider page inside a cross-origin iframe and
    // cannot be reached. There we transform the frame itself, which crops and
    // stretches the picture just the same. ASSUMED_ASPECT is the ratio we assume
    // the provider renders at, since we cannot measure inside the frame.
    const ASSUMED_ASPECT = 16 / 9;
    const VIEW_MODES = ['fit', 'fill', 'full', 'crop', 'stretch'];
    const VIEW_LABEL = { fit: 'Fit', fill: 'Fill', full: 'Full', crop: 'Crop', stretch: 'Stretch' };
    const [viewMode, setViewMode] = useState('fit');
    const [frameSize, setFrameSize] = useState({ w: 0, h: 0 });
    const [viewModeToast, setViewModeToast] = useState(null);
    const viewToastTimerRef = useRef(null);

    const embedTransform = useMemo(() => {
        if (isDirect || viewMode === 'fit' || !frameSize.w || !frameSize.h) return null;
        const { w, h } = frameSize;
        const sx = w / (h * ASSUMED_ASPECT);
        const sy = h / (w / ASSUMED_ASPECT);
        if (viewMode === 'fill') {
            const k = Math.max(sx, sy, 1);
            return { transform: `scale(${k})` };
        }
        if (viewMode === 'full') {
            const k = Math.max(sx, sy, 1) * 1.08;
            return { transform: `scale(${k})` };
        }
        if (viewMode === 'crop') {
            const k = Math.max(sx, sy, 1) * 1.28;
            return { transform: `scale(${k})` };
        }
        // stretch: fill 100% width & height with zero cropping; expand vertically on exact 16:9 panels to stretch out cinema bars
        if (Math.abs(sx - 1) < 0.03 && Math.abs(sy - 1) < 0.03) {
            return { transform: 'scale(1, 1.25)' };
        }
        return { transform: `scale(${Math.max(1, sx)}, ${Math.max(1, sy)})` };
    }, [isDirect, viewMode, frameSize]);

    // Responsive 16:9 Viewport Fitting (Never distort into an oval!)
    const playerViewportStyle = useMemo(() => {
        if (viewMode !== 'fit' || !frameSize.w || !frameSize.h) {
            return {
                width: '100%',
                height: '100%',
                position: 'relative',
                backgroundColor: '#000000',
                overflow: 'hidden',
            };
        }
        const targetRatio = 16 / 9;
        const currentRatio = frameSize.w / frameSize.h;
        let w = frameSize.w;
        let h = frameSize.h;
        if (currentRatio > targetRatio) {
            // Container is wider than 16:9 (e.g. wide phone landscape) -> Pillarbox (bars left/right)
            h = frameSize.h;
            w = Math.round(frameSize.h * targetRatio);
        } else {
            // Container is taller than 16:9 (e.g. phone portrait) -> Letterbox (bars top/bottom)
            w = frameSize.w;
            h = Math.round(frameSize.w / targetRatio);
        }
        return {
            width: w,
            height: h,
            maxWidth: '100%',
            maxHeight: '100%',
            position: 'relative',
            backgroundColor: '#000000',
            overflow: 'hidden',
        };
    }, [viewMode, frameSize]);

    const videoObjectFit =
        (viewMode === 'fill' || viewMode === 'full' || viewMode === 'crop') ? 'cover'
            : viewMode === 'stretch' ? 'fill' : 'contain';

    const directVideoTransform =
        viewMode === 'full' ? 'scale(1.08)'
            : viewMode === 'crop' ? 'scale(1.28)'
                : 'none';

    const applyViewMode = useCallback((mode) => {
        setViewMode(mode);
        setViewModeToast(`⬚ Screen: ${VIEW_LABEL[mode] || mode}`);
        if (viewToastTimerRef.current) clearTimeout(viewToastTimerRef.current);
        viewToastTimerRef.current = setTimeout(() => setViewModeToast(null), 1600);
    }, []);

    useEffect(() => {
        return subscribeScreenMode((mode) => {
            if (VIEW_MODES.includes(mode)) {
                applyViewMode(mode);
            }
        });
    }, [applyViewMode]);

    const nextViewMode = useCallback(() => {
        setViewMode((prev) => {
            const idx = VIEW_MODES.indexOf(prev);
            const next = VIEW_MODES[(idx + 1) % VIEW_MODES.length];
            setViewModeToast(`⬚ Screen: ${VIEW_LABEL[next] || next}`);
            if (viewToastTimerRef.current) clearTimeout(viewToastTimerRef.current);
            viewToastTimerRef.current = setTimeout(() => setViewModeToast(null), 1600);
            return next;
        });
    }, []);

    // Video & Playback State
    const videoRef = useRef(null);
    const iframeRef = useRef(null);
    const hlsRef = useRef(null);
    const containerRef = useRef(null);
    const cssFullscreenRef = useRef(false);
    const autoHideTimerRef = useRef(null);
    const bingeTimerRef = useRef(null);
    const isHoveringTopBar = useRef(false);

    const [isPlaying, setIsPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [buffered, setBuffered] = useState(0);
    const [isBuffering, setIsBuffering] = useState(false);
    const [volume, setVolume] = useState(1);
    const [isMuted, setIsMuted] = useState(false);
    const [playbackRate, setPlaybackRate] = useState(1);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [fullscreenNote, setFullscreenNote] = useState(null);
    const [activeDubLang, setActiveDubLang] = useState('native'); // 'native' | lang code like 'hi', 'en', 'ar'
    const [dubToast, setDubToast] = useState(null);

    const [selectedSubtitle, setSelectedSubtitle] = useState('off');
    const [activeTrackBlobUrls, setActiveTrackBlobUrls] = useState({});
    const [availableAudioTracks, setAvailableAudioTracks] = useState([]);
    const [activeAudioIdx, setActiveAudioIdx] = useState(0);
    const hasAppliedTargetLangRef = useRef(false);

    // Reset per-title audio/subtitle state whenever the playing title changes
    const titleIdentityKey = `${mediaId || ''}|${tmdbId || ''}|${title || ''}`;
    const lastTitleKeyRef = useRef(titleIdentityKey);
    useEffect(() => {
        if (lastTitleKeyRef.current !== titleIdentityKey) {
            lastTitleKeyRef.current = titleIdentityKey;
            hasAppliedTargetLangRef.current = false;
            setActiveDubLang('native');
            setSelectedSubtitle('off');
            setActiveAudioIdx(0);
            setDubToast(null);
        }
    }, [titleIdentityKey]);

    // Auto-apply explicit targetLanguage on initial load (only toasts Dub when stream actually carries one)
    useEffect(() => {
        if (!targetLanguage || targetLanguage === 'auto' || hasAppliedTargetLangRef.current) return;
        if (!Array.isArray(mirrorList) || mirrorList.length === 0) return;
        hasAppliedTargetLangRef.current = true;
        const cleanLang = normalizeLangCode(targetLanguage);
        if (!cleanLang) return;

        const currentMirror = mirrorList[activeMirrorIdx] || mirrorList[0];
        const actual = resolveActiveAudioState({
            isDirect,
            availableAudioTracks,
            activeAudioIdx,
            activeMirror: currentMirror,
            streamUrl,
            originalLanguage,
        });
        const langLabel = getLanguageLabel(cleanLang);
        if (actual.source === 'dub_mirror' && actual.code === cleanLang) {
            setActiveDubLang(cleanLang);
            setDubToast(`🎙️ Playing ${currentMirror?.label || langLabel + ' Dub'}`);
            setTimeout(() => setDubToast(null), 4000);
        } else if (actual.source === 'embed_param' && actual.code === cleanLang) {
            setActiveDubLang(cleanLang);
            setDubToast(`🎙️ Requested: ${langLabel} Dub (via server)`);
            setTimeout(() => setDubToast(null), 4000);
        } else {
            setActiveDubLang('native');
            const origCode = normalizeLangCode(originalLanguage);
            if (!origCode || origCode !== cleanLang) {
                setSelectedSubtitle(cleanLang);
                setDubToast(`💬 Subtitles: ${langLabel} | ${actual.label}`);
                setTimeout(() => setDubToast(null), 5000);
            }
        }
    }, [targetLanguage, mirrorList, activeMirrorIdx, isDirect, availableAudioTracks, activeAudioIdx, streamUrl, originalLanguage]);

    // No Ads & 3rd-Party Link Blocker State
    const [noAdsEnabled, setNoAdsEnabled] = useState(isNoAdsActive());
    const [blockedCount, setBlockedCount] = useState(getBlockedCount());
    const [adBlockedToast, setAdBlockedToast] = useState(null);
    const adToastTimerRef = useRef(null);

    useEffect(() => {
        const unsubToggle = onNoAdsChange((enabled) => {
            setNoAdsEnabled(enabled);
        });
        const unsubBlocked = onAdBlocked((event) => {
            setBlockedCount(event.count);
            let domain = 'Ad Link';
            try {
                if (event.url) domain = new URL(event.url).hostname;
            } catch (_) {}
            setAdBlockedToast(`🛡️ Blocked 3rd-party ${event.reason || 'ad'}: ${domain}`);
            if (adToastTimerRef.current) clearTimeout(adToastTimerRef.current);
            adToastTimerRef.current = setTimeout(() => {
                setAdBlockedToast(null);
            }, 3000);
        });
        return () => {
            unsubToggle();
            unsubBlocked();
            if (adToastTimerRef.current) clearTimeout(adToastTimerRef.current);
            if (viewToastTimerRef.current) clearTimeout(viewToastTimerRef.current);
            // Hard stop media on unmount
            if (videoRef.current) {
                try {
                    videoRef.current.pause();
                    videoRef.current.removeAttribute('src');
                    videoRef.current.load();
                } catch (_) {}
            }
            if (hlsRef.current) {
                try {
                    hlsRef.current.stopLoad();
                    hlsRef.current.destroy();
                    hlsRef.current = null;
                } catch (_) {}
            }
            if (iframeRef.current) {
                try {
                    iframeRef.current.src = 'about:blank';
                } catch (_) {}
            }
            // Unlock orientation on unmount so phone returns to natural system rotation
            try {
                if (typeof window !== 'undefined') {
                    if (window.ShadowStreamNative && typeof window.ShadowStreamNative.unlockOrientation === 'function') {
                        window.ShadowStreamNative.unlockOrientation();
                    }
                    if (window.screen && window.screen.orientation && typeof window.screen.orientation.unlock === 'function') {
                        window.screen.orientation.unlock();
                    }
                }
            } catch (_) {}
        };
    }, []);

    // Live container measurement for Web/WKWebView/Android/Electron so Fit/Fill/Full/Crop/Stretch
    // always reflect real viewport dimensions across window resizes, fullscreen transitions, and phone rotations.
    useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return undefined;
        let settleTimer = null;
        const measureContainer = () => {
            const el = containerRef.current;
            if (!el || typeof el.getBoundingClientRect !== 'function') return;
            const rect = el.getBoundingClientRect();
            const w = Math.round(rect.width);
            const h = Math.round(rect.height);
            if (w > 0 && h > 0) {
                setFrameSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
            }
        };
        const scheduleMeasure = () => {
            measureContainer();
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(measureContainer, 120);
        };
        scheduleMeasure();

        let ro = null;
        if (typeof ResizeObserver !== 'undefined' && containerRef.current && typeof containerRef.current.getBoundingClientRect === 'function') {
            try {
                ro = new ResizeObserver(measureContainer);
                ro.observe(containerRef.current);
            } catch (_) {}
        }
        window.addEventListener('resize', scheduleMeasure);
        window.addEventListener('orientationchange', scheduleMeasure);
        document.addEventListener('fullscreenchange', scheduleMeasure);
        document.addEventListener('webkitfullscreenchange', scheduleMeasure);
        return () => {
            if (settleTimer) clearTimeout(settleTimer);
            if (ro) ro.disconnect();
            window.removeEventListener('resize', scheduleMeasure);
            window.removeEventListener('orientationchange', scheduleMeasure);
            document.removeEventListener('fullscreenchange', scheduleMeasure);
            document.removeEventListener('webkitfullscreenchange', scheduleMeasure);
        };
    }, [isFullscreen]);

    const handleToggleNoAds = useCallback(() => {
        const next = toggleNoAds();
        setNoAdsEnabled(next);
        setAdBlockedToast(next ? '🛡️ AdShield ON — Popups & ad redirects guarded' : '⚠️ AdShield OFF — 3rd-party links allowed');
        if (adToastTimerRef.current) clearTimeout(adToastTimerRef.current);
        adToastTimerRef.current = setTimeout(() => {
            setAdBlockedToast(null);
        }, 2500);
    }, []);

// Focus shifts naturally into player iframe for uninterrupted user playback gestures

    // Overlay & UI State
    const [controlsVisible, setControlsVisible] = useState(true);
    const [hoverTime, setHoverTime] = useState(null);
    const [hoverPos, setHoverPos] = useState(null);
    const [showSpeedMenu, setShowSpeedMenu] = useState(false);
    const [showQualityMenu, setShowQualityMenu] = useState(false);
    const [showSubtitleMenu, setShowSubtitleMenu] = useState(false);
    const [showDubMenu, setShowDubMenu] = useState(false);
    const [showServerMenu, setShowServerMenu] = useState(false);
    const [showLoadServerMenu, setShowLoadServerMenu] = useState(false);
    const [showPlayerMenu, setShowPlayerMenu] = useState(false);
    const [showDownloadMenu, setShowDownloadMenu] = useState(false);
    const [playerHandoffFailed, setPlayerHandoffFailed] = useState(false);
    const playerApps = availablePlayers();

    // Screen orientation & mobile landscape state
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [moreSubmenu, setMoreSubmenu] = useState(null); // null | 'server' | 'subtitles' | 'dub' | 'screen'
    const isCompactTopBar = width < 960;
    const isPortrait = height > width;

    const [adHelperDismissed, setAdHelperDismissed] = useState(true);

    // Embed failover.
    //
    // A cross-origin iframe gives us almost no signal: if a provider is down
    // or has changed its page, the frame either loads a dead page or a broken
    // player, and we cannot read inside it. What we can do is notice that it
    // loaded and then never became interactive, and move to the next mirror
    // on our own rather than leaving the user on a black rectangle.
    const [embedState, setEmbedState] = useState('loading'); // loading | ready | stalled
    const failoverAttemptsRef = useRef(0);
    const embedTimer = useRef(null);

    // Move to the next mirror that has not already failed. Returns the index,
    // or -1 when every provider in the list is marked dead - in that case the
    // user gets the failover bar instead of an endless loop.
    const tryNextMirror = useCallback(() => {
        if (!mirrorList || mirrorList.length < 2) return -1;
        setPlayerHandoffFailed(false);
        const current = mirrorList[activeMirrorIdx];
        markProviderDead(current?.provider);
        for (let step = 1; step <= mirrorList.length; step += 1) {
            const candidate = (activeMirrorIdx + step) % mirrorList.length;
            if (!isProviderDead(mirrorList[candidate]?.provider)) {
                if (onSelectMirror) onSelectMirror(mirrorList[candidate], candidate);
                return candidate;
            }
        }
        return -1;
    }, [mirrorList, activeMirrorIdx, onSelectMirror]);

    const handleEmbedLoaded = useCallback(() => {
        setEmbedState('ready');
        // It answered. Forget the earlier failure so the provider is offered
        // again for the next title.
        clearProviderDead(mirrorList?.[activeMirrorIdx]?.provider);
        if (embedTimer.current) { clearTimeout(embedTimer.current); embedTimer.current = null; }
    }, [mirrorList, activeMirrorIdx]);

    const handleEmbedFailed = useCallback(() => {
        if (mirrorList && mirrorList.length > 1 && failoverAttemptsRef.current < 3) {
            failoverAttemptsRef.current += 1;
            setDubToast('🔄 Optimizing playback stream (switching to backup mirror)...');
            setTimeout(() => setDubToast(null), 3000);
            tryNextMirror();
        } else {
            setEmbedState('stalled');
        }
    }, [mirrorList, tryNextMirror]);

    // Watchdog. The budget is per provider because the provider chains differ:
    // a single-page provider answers inside 20s, a multi-hop one needs longer.
    useEffect(() => {
        if (!streamUrl || isDirect) return;
        setEmbedState('loading');
        let cancelled = false;

        if (embedTimer.current) clearTimeout(embedTimer.current);
        const budget = watchdogBudgetFor(mirrorList?.[activeMirrorIdx]);
        embedTimer.current = setTimeout(() => {
            if (cancelled) return;
            const switched = tryNextMirror();
            if (switched === -1) {
                // Nothing left that has not already failed. Show the bar with
                // the two honest options instead of spinning forever.
                setEmbedState('stalled');
                return;
            }
            failoverAttemptsRef.current += 1;
            setDubToast('🔄 That server did not answer — switching to the next one...');
            setTimeout(() => setDubToast(null), 3000);
        }, budget);
        return () => {
            cancelled = true;
            if (embedTimer.current) { clearTimeout(embedTimer.current); embedTimer.current = null; }
        };
    }, [streamUrl, isDirect, mirrorList, activeMirrorIdx, tryNextMirror]);

    // The watchdog firing does not mean the stream is dead — on a three-hop
    // provider it usually just means we ran out of patience first. Give the
    // user a way to say "it's still coming" instead of only "give up".
    const keepWaiting = useCallback(() => {
        setEmbedState('loading');
        if (embedTimer.current) clearTimeout(embedTimer.current);
        embedTimer.current = setTimeout(() => {
            setEmbedState((prev) => (prev === 'loading' ? 'stalled' : prev));
        }, 20000);
    }, []);

    // Open the server picker straight from the failover bar.
    const openServerPicker = useCallback(() => {
        setShowMoreMenu(true);
        setMoreSubmenu('server');
    }, []);

    // A new title resets the retry budget. The dead-provider marks survive on
    // purpose, but they expire on their own.
    useEffect(() => {
        failoverAttemptsRef.current = 0;
    }, [mediaId, season, episode]);

    // True while the provider has not finished handing us a playable frame.
    // Covers both paths: our own decoder buffering, and the cross-origin
    // iframe still loading.
    //
    // The iframe's onLoad is NOT a readiness signal. Verified two ways: on Slow
    // 3G it fired while the provider was still showing "FETCHING DATA, PLEASE
    // WAIT", and with the network cut it fired for a chrome-error "No
    // internet" page. Neither tells us a frame ever arrived, and because the
    // frame is cross-origin we cannot read inside it to check. So the line is
    // driven by a fixed window on every source change rather than by a lie the
    // browser tells us.
    const [minLoading, setMinLoading] = useState(true);
    useEffect(() => {
        setMinLoading(true);
        // 8s floor: onLoad is not a readiness signal (it fires while the
        // provider is still showing "FETCHING DATA, PLEASE WAIT"), so the line
        // has to hold for a while on its own.
        const t = setTimeout(() => setMinLoading(false), 8000);
        return () => clearTimeout(t);
    }, [streamUrl]);

    // 'stalled' is deliberately excluded: that is the failover bar's job, and
    // showing both at once collided and blocked the Change button.
    //
    // The line also stays up past the 8s floor until the iframe finally loads,
    // so there is no silent gap between the line disappearing and the 12s
    // watchdog firing.
    const isLoadingContent = isDirect
        ? (isBuffering || minLoading)
        : ((minLoading || embedState === 'loading') && embedState !== 'stalled');

    // The picker lives INSIDE this bar, so the bar has to outlive the 6s timer
    // once it is open — otherwise a menu opened at 5.9s unmounts itself a
    // tenth of a second later, mid-tap.
    const loadBarVisible = isLoadingContent;

    // Elapsed seconds, so the line says "Loading… 12s" instead of a spinner
    // that could mean anything. Resets every time the source changes.
    const [loadSeconds, setLoadSeconds] = useState(0);
    useEffect(() => {
        if (!isLoadingContent) {
            setLoadSeconds(0);
            return undefined;
        }
        setLoadSeconds(0);
        const t = setInterval(() => setLoadSeconds(s => s + 1), 1000);
        return () => clearInterval(t);
    }, [isLoadingContent, streamUrl]);

    const normalizedSubtitles = useMemo(() => {
        if (!Array.isArray(subtitles)) return [];
        return subtitles.map(normalizeSubtitle).filter(Boolean);
    }, [subtitles]);

    // Expose the Subtitle menu on both direct (with tracks) and embed (with provider CC guidance)
    const canSelectSubtitles = (normalizedSubtitles.length > 0) || !isDirect;

    // Dub (audio language) picker — combines detected title dubs with common options
    const normalizedDubs = useMemo(() => {
        if (!Array.isArray(dubs)) return [];
        return dubs.map(normalizeDub).filter(Boolean);
    }, [dubs]);

    const availableDubs = useMemo(() => {
        const seen = new Set();
        const list = [];
        for (const d of normalizedDubs) {
            if (!seen.has(d.code)) {
                seen.add(d.code);
                list.push(d);
            }
        }
        return list;
    }, [normalizedDubs]);




    // Apply the chosen subtitle to the real media element.
    //
    // The menu sets `selectedSubtitle`, but without this the <video> keeps
    // showing whatever the browser picked by default — which is why the
    // Subtitles control looked like it did nothing.
    // Convert GZ/SRT remote subtitles into local WebVTT Blob URLs on selection
    useEffect(() => {
        if (selectedSubtitle === 'off' || !isDirect) return;
        const targetSub = normalizedSubtitles.find(s => s.language === selectedSubtitle || s.label === selectedSubtitle);
        if (!targetSub || !targetSub.url) return;
        if (activeTrackBlobUrls[targetSub.language]) return;

        if (targetSub.url.includes('.gz') || targetSub.url.includes('opensubtitles.org')) {
            convertSrtGzToVtt(targetSub.url).then(blobUrl => {
                if (blobUrl && blobUrl !== targetSub.url) {
                    setActiveTrackBlobUrls(prev => ({ ...prev, [targetSub.language]: blobUrl }));
                }
            });
        }
    }, [selectedSubtitle, normalizedSubtitles, isDirect, activeTrackBlobUrls]);

    useEffect(() => {
        if (!isDirect) return;
        const video = videoRef.current;
        if (!video || !video.textTracks) return;

        const wanted = selectedSubtitle;
        for (let i = 0; i < video.textTracks.length; i++) {
            const t = video.textTracks[i];
            const match = wanted !== 'off' && (t.language === wanted || t.label === wanted);
            t.mode = match ? 'showing' : 'disabled';
        }
    }, [selectedSubtitle, isDirect, streamUrl, subtitles.length, activeTrackBlobUrls]);


    // Dead code removed deliberately.
    //
    // This used to build `<iframe src={streamUrl}&lang=<code>>` when a dub was
    // picked. It never worked. `lang` is not a parameter VidLink recognises —
    // its API takes `multiLang`, and that flag only governs SUBTITLES: the
    // response for this title is byte-identical with multiLang=0 and multiLang=1,
    // and contains no audio track array at all, just one file per resolution.
    // The picker was a menu that could not change anything.
    //
    // Real audio switching is possible in exactly one mode: direct, where the
    // <video> is ours and hls.js exposes the manifest's audio tracks. Embed mode
    // has no handle on the track list. See AUDIO_TRACKS below.

    const selectAudioTrack = useCallback((idx) => {
        setActiveAudioIdx(idx);
        const hls = hlsRef.current;
        if (hls && Array.isArray(hls.audioTracks) && hls.audioTracks.length > idx) {
            hls.audioTrack = idx;
            const track = hls.audioTracks[idx];
            const name = track?.name || track?.lang || `Track ${idx + 1}`;
            setDubToast(`🔊 Switched audio to ${name}`);
            setTimeout(() => setDubToast(null), 3000);
            return;
        }
        // Progressive MP4 or Safari native video tracks
        const video = videoRef.current;
        if (video && video.audioTracks && video.audioTracks.length > idx) {
            for (let i = 0; i < video.audioTracks.length; i++) {
                video.audioTracks[i].enabled = (i === idx);
            }
            const track = video.audioTracks[idx];
            const name = track?.label || track?.language || `Track ${idx + 1}`;
            setDubToast(`🔊 Switched audio to ${name}`);
            setTimeout(() => setDubToast(null), 3000);
        }
    }, []);

    const handleDownloadVideo = useCallback(() => {
        if (!streamUrl) return;
        const cleanTitle = (title || 'Video').replace(/[^a-zA-Z0-9_\- ]/g, '').trim();
        const epSuffix = season != null && episode != null ? ` - S${season}E${episode}` : '';
        const filename = `${cleanTitle}${epSuffix} [HD].mp4`;

        // 1. Native Android APK
        if (typeof window !== 'undefined' && window.ShadowStreamNative) {
            const isDirect = /\.(mp4|webm|mkv)(\?|$)/i.test(streamUrl);
            if (isDirect && typeof window.ShadowStreamNative.downloadMedia === 'function') {
                window.ShadowStreamNative.downloadMedia(streamUrl, filename);
                setDubToast(`⬇ Downloading ${filename} via DownloadManager...`);
            } else if (typeof window.ShadowStreamNative.openExternalDownloader === 'function') {
                window.ShadowStreamNative.openExternalDownloader(streamUrl, filename);
                setDubToast('🚀 Opening in external downloader (1DM / ADM / VLC)...');
            } else if (typeof window.ShadowStreamNative.downloadMedia === 'function') {
                window.ShadowStreamNative.downloadMedia(streamUrl, filename);
                setDubToast(`⬇ Downloading ${filename}...`);
            }
            setTimeout(() => setDubToast(null), 3500);
            setShowDownloadMenu(false);
            return;
        }

        // 2. Direct playable file (e.g. mp4, webm)
        const isDirectFile = /\.(mp4|webm|mkv)(\?|$)/i.test(streamUrl);
        if (isDirectFile && typeof document !== 'undefined') {
            const a = document.createElement('a');
            a.href = streamUrl;
            a.download = filename;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => { if (document.body.contains(a)) document.body.removeChild(a); }, 300);
            setDubToast(`⬇ Downloading ${cleanTitle}${epSuffix}...`);
            setTimeout(() => setDubToast(null), 3500);
        } else {
            // For HLS streams & embeds: copy direct stream link without opening vulnerable 3rd-party tabs
            if (typeof navigator !== 'undefined' && navigator.clipboard) {
                navigator.clipboard.writeText(streamUrl);
            }
            setDubToast('📋 Direct stream link copied! Paste into 1DM, ADM, or VLC to download.');
            setTimeout(() => setDubToast(null), 4000);
        }
        setShowDownloadMenu(false);
    }, [streamUrl, title, season, episode]);

    const handleOpenExternalDownloader = useCallback(() => {
        if (!streamUrl) return;
        const cleanTitle = (title || 'Video').replace(/[^a-zA-Z0-9_\- ]/g, '').trim();
        const epSuffix = season != null && episode != null ? ` - S${season}E${episode}` : '';
        const filename = `${cleanTitle}${epSuffix} [HD].mp4`;

        if (typeof window !== 'undefined' && window.ShadowStreamNative && typeof window.ShadowStreamNative.openExternalDownloader === 'function') {
            window.ShadowStreamNative.openExternalDownloader(streamUrl, filename);
            setDubToast('🚀 Opening in external downloader (1DM / ADM / VLC)...');
        } else {
            // For web: copy stream link directly to clipboard for external downloaders without opening 3rd-party tab
            if (typeof navigator !== 'undefined' && navigator.clipboard) {
                navigator.clipboard.writeText(streamUrl);
            }
            setDubToast('🚀 Stream link copied! Open 1DM, ADM, or VLC and paste to download.');
            setTimeout(() => setDubToast(null), 4000);
        }
        setShowDownloadMenu(false);
    }, [streamUrl, title, season, episode]);

    const handleCopyStreamLink = useCallback(() => {
        if (!streamUrl) return;
        if (typeof navigator !== 'undefined' && navigator.clipboard) {
            navigator.clipboard.writeText(streamUrl);
            setDubToast('Stream link copied! Paste into 1DM, ADM, IDM, or VLC.');
            setTimeout(() => setDubToast(null), 3500);
        } else if (typeof window !== 'undefined') {
            window.prompt('Copy stream link:', streamUrl);
        }
        setShowDownloadMenu(false);
    }, [streamUrl]);

    const subMirrorIdx = useMemo(() => {
        return (mirrorList || []).findIndex(m => {
            const l = (m.label || m.provider || '').toLowerCase();
            return l.includes('sub') && !l.includes('dub');
        });
    }, [mirrorList]);

    const dubMirrorIdx = useMemo(() => {
        return (mirrorList || []).findIndex(m => {
            const l = (m.label || m.provider || '').toLowerCase();
            return l.includes('dub');
        });
    }, [mirrorList]);

    const hasSubAndDubMirrors = subMirrorIdx !== -1 && dubMirrorIdx !== -1;

    const availableLanguageMirrors = useMemo(() => {
        return (mirrorList || []).map((m, idx) => ({ ...m, originalIdx: idx })).filter(m => 
            (m.isDub || m.isSub || (m.language && m.language !== 'en' && m.language !== 'multi')) &&
            !m.provider?.startsWith('vidlink_') && !m.provider?.startsWith('vidsrc_')
        );
    }, [mirrorList]);

    const activeLanguageMirror = useMemo(() => {
        return (mirrorList && mirrorList[activeMirrorIdx]) || null;
    }, [mirrorList, activeMirrorIdx]);

    const hasLanguageDubOptions = availableLanguageMirrors.length > 0 || hasSubAndDubMirrors || (isDirect && availableAudioTracks.length > 1) || (Array.isArray(dubs) && dubs.length > 0);

    const activeAudioState = useMemo(() => resolveActiveAudioState({
        isDirect,
        availableAudioTracks,
        activeAudioIdx,
        activeMirror: activeLanguageMirror,
        streamUrl,
        originalLanguage,
        hasSubAndDubMirrors,
        activeMirrorIdx,
        subMirrorIdx,
        dubMirrorIdx,
    }), [
        isDirect,
        availableAudioTracks,
        activeAudioIdx,
        activeLanguageMirror,
        streamUrl,
        originalLanguage,
        hasSubAndDubMirrors,
        activeMirrorIdx,
        subMirrorIdx,
        dubMirrorIdx,
    ]);

    const selectLanguageMirror = useCallback((mirror, idx) => {
        if (!mirror) return;
        if (onSelectMirror) {
            onSelectMirror(mirror, idx);
        }
        // Keep in-player language selection scoped to this title (Settings controls global default)
        const mLang = normalizeLangCode(mirror.language);
        setActiveDubLang(mirror.isDub && mLang ? mLang : 'native');
        setDubToast(`🎙️ Switched to ${mirror.label || mirror.languageName || 'Selected Audio'}`);
        setTimeout(() => setDubToast(null), 3500);
        setShowDubMenu(false);
        setShowMoreMenu(false);
        setMoreSubmenu(null);
    }, [onSelectMirror]);

    const selectDubAudio = useCallback((dubCode) => {
        const extractNumericId = (val) => {
            if (!val) return null;
            const str = String(val).trim();
            if (/^\d+$/.test(str) && !/^(19\d\d|20\d\d)$/.test(str)) return str;
            const m = str.match(/(?:embed\/movie\/|embed\/tv\/|movie\/|tv\/|video_id=|tmdb=|tmdb\/(?:movie|tv)\?id=)(\d+)/i);
            if (m && m[1] && !/^(19\d\d|20\d\d)$/.test(m[1])) return m[1];
            return null;
        };
        const effectiveId = extractNumericId(tmdbId) || extractNumericId(streamUrl) || extractNumericId(mediaId);
        const isTvTitle = Boolean(season != null || episode != null || mediaType === 'tv');
        const origLabel = originalLanguage ? getLanguageLabel(originalLanguage) : null;

        if (!dubCode || dubCode === 'native') {
            setActiveDubLang('native');
            if (isDirect && availableAudioTracks.length > 0) {
                selectAudioTrack(0);
            }
            // Restore the original master mirror (e.g. official YouTube regional mirror or clean VidStuck)
            const firstMirror = Array.isArray(mirrorList) && mirrorList.length > 0 ? mirrorList[0] : null;
            if (firstMirror && onSelectMirror) {
                const rawUrl = firstMirror.url || firstMirror.mirror || firstMirror.playbackUrl || '';
                const cleanUrl = stripDubParamsFromUrl(rawUrl);
                onSelectMirror({ ...firstMirror, url: cleanUrl, mirror: cleanUrl, isDub: false }, 0);
            } else if (onSelectMirror) {
                const masterUrl = buildVidStuckDubUrl(streamUrl, {
                    tmdbId: effectiveId,
                    isTv: isTvTitle,
                    season: season || 1,
                    episode: episode || 1,
                    langCode: null,
                });
                if (masterUrl) {
                    onSelectMirror({
                        label: origLabel ? `Original (${origLabel})` : 'Original Audio',
                        provider: 'vidstuck',
                        url: masterUrl,
                        format: 'embed',
                        quality: '1080p',
                        language: normalizeLangCode(originalLanguage) || 'en',
                        languageName: origLabel ? `Original (${origLabel})` : 'Original Audio',
                        isDub: false,
                    }, 0);
                }
            }
            setSelectedSubtitle('off');
            setDubToast(origLabel ? `🔊 Audio: Original (${origLabel})` : '🔊 Audio: Original Audio');
            setTimeout(() => setDubToast(null), 3000);
            setShowDubMenu(false);
            setShowMoreMenu(false);
            setMoreSubmenu(null);
            return;
        }

        const cleanCode = normalizeLangCode(dubCode);
        if (!cleanCode) return;
        // Keep in-player dub switches per-title so picking Hindi on one title never hijacks future titles
        setActiveDubLang(cleanCode);
        const langLabel = getLanguageLabel(cleanCode);

        // 1. Direct Mode with multiple embedded audio tracks
        if (isDirect && availableAudioTracks.length > 1) {
            const match = availableAudioTracks.find(t =>
                (normalizeLangCode(t.lang || t.language) === cleanCode) ||
                (t.label && t.label.toLowerCase().includes(langLabel.toLowerCase()))
            );
            if (match) {
                selectAudioTrack(match.idx);
                setDubToast(`🔊 Audio: ${match.label}`);
                setTimeout(() => setDubToast(null), 3500);
                setShowDubMenu(false);
                setShowMoreMenu(false);
                setMoreSubmenu(null);
                return;
            }
        }

        // 2. Check if a mirror in mirrorList specifically matches this language (e.g. AnimeSalt)
        const mirrorMatchIdx = (mirrorList || []).findIndex(m =>
            (m.isDub || (m.provider && m.provider.includes('animesalt'))) &&
            (
                normalizeLangCode(m.language) === cleanCode ||
                (m.languageName && m.languageName.toLowerCase() === langLabel.toLowerCase()) ||
                (m.provider && m.provider.toLowerCase().includes(`_${cleanCode}`))
            )
        );
        if (mirrorMatchIdx !== -1) {
            if (onSelectMirror) {
                onSelectMirror(mirrorList[mirrorMatchIdx], mirrorMatchIdx);
            }
            setSelectedSubtitle(cleanCode);
            setDubToast(`🎙️ Audio: ${mirrorList[mirrorMatchIdx].label || langLabel + ' Dub'}`);
            setTimeout(() => setDubToast(null), 3500);
            setShowDubMenu(false);
            setShowMoreMenu(false);
            setMoreSubmenu(null);
            return;
        }

        // 3. Anime Sub/Dub quick switch
        if (hasSubAndDubMirrors) {
            if (cleanCode === 'ja') {
                if (onSelectMirror && subMirrorIdx !== -1) {
                    onSelectMirror(mirrorList[subMirrorIdx], subMirrorIdx);
                    setSelectedSubtitle('en');
                    setDubToast('🇯🇵 Audio: Japanese (Original SUB)');
                    setTimeout(() => setDubToast(null), 3500);
                    setShowDubMenu(false);
                    setShowMoreMenu(false);
                    setMoreSubmenu(null);
                    return;
                }
            } else if (cleanCode === 'en') {
                if (onSelectMirror && dubMirrorIdx !== -1) {
                    onSelectMirror(mirrorList[dubMirrorIdx], dubMirrorIdx);
                    setDubToast('🎙️ Audio: English DUB');
                    setTimeout(() => setDubToast(null), 3500);
                    setShowDubMenu(false);
                    setShowMoreMenu(false);
                    setMoreSubmenu(null);
                    return;
                }
            }
        }

        // 4. Universal Dub request via VidStuck (?dubLang=<code>&dubType=1)
        if (!isDirect && onSelectMirror) {
            const dubUrl = buildVidStuckDubUrl(streamUrl, {
                tmdbId: effectiveId,
                isTv: isTvTitle,
                season: season || 1,
                episode: episode || 1,
                langCode: cleanCode,
            });
            if (dubUrl) {
                const dubMirror = {
                    label: `🎙️ Requested: ${langLabel} (via server)`,
                    provider: 'vidstuck',
                    url: dubUrl,
                    format: 'embed',
                    quality: '1080p',
                    language: cleanCode,
                    languageName: `Requested: ${langLabel}`,
                    isDub: true,
                };
                onSelectMirror(dubMirror, activeMirrorIdx);
                setSelectedSubtitle(cleanCode);
                setDubToast(`🎙️ Requested: ${langLabel} Dub (via server)`);
                setTimeout(() => setDubToast(null), 3500);
                setShowDubMenu(false);
                setShowMoreMenu(false);
                setMoreSubmenu(null);
                return;
            }
        }

        setSelectedSubtitle(cleanCode);
        setDubToast(`💬 Subtitles: ${langLabel} (no separate dub track available)`);
        setTimeout(() => setDubToast(null), 3500);
        setShowDubMenu(false);
        setShowMoreMenu(false);
        setMoreSubmenu(null);
    }, [isDirect, availableAudioTracks, selectAudioTrack, hasSubAndDubMirrors, onSelectMirror, subMirrorIdx, dubMirrorIdx, mirrorList, activeMirrorIdx, tmdbId, mediaId, streamUrl, season, episode, mediaType, originalLanguage]);

    const setAudioTrackList = useCallback((tracks) => {
        setAvailableAudioTracks(tracks);
        setActiveAudioIdx(0);
    }, []);

    // The provider notice is informational, not an error. Fade it out after a
    // few seconds so it never sits over the video like a stuck subtitle.
    const [noticeVisible, setNoticeVisible] = useState(true);
    useEffect(() => {
        setNoticeVisible(true);
        if (!notice && !playerHandoffFailed) return undefined;
        const t = setTimeout(() => setNoticeVisible(false), 4000);
        return () => clearTimeout(t);
    }, [notice, playerHandoffFailed, streamUrl]);
    const [showEpisodeDrawer, setShowEpisodeDrawer] = useState(false);
    const [activeDrawerSeason, setActiveDrawerSeason] = useState(season || 1);

    // The drawer's highlighted season used to be seeded once and then never
    // followed the player, so switching episode by any other route (Next
    // Episode, deep link) left the drawer on a stale season.
    useEffect(() => {
        if (season != null) setActiveDrawerSeason(season);
    }, [season]);

    // Season rows as the API actually returns them. Episodes carry no
    // `season_number` of their own, so the season has to be resolved from the
    // row that owns them. Episodes from different titles vary, so tolerate the
    const rawDrawerSeasons = Array.isArray(seasons) ? seasons.filter(s => s && s.season_number != null) : [];
    const regularDrawer = rawDrawerSeasons.filter(s => s.season_number > 0).sort((a, b) => a.season_number - b.season_number);
    const specialDrawer = rawDrawerSeasons.filter(s => s.season_number === 0);
    const drawerSeasons = [...regularDrawer, ...specialDrawer];
    const drawerActiveSeasonRow =
        drawerSeasons.find(s => s.season_number === activeDrawerSeason) || drawerSeasons.find(s => s.season_number > 0) || drawerSeasons[0] || null;
    const drawerActiveSeasonNumber = drawerActiveSeasonRow ? drawerActiveSeasonRow.season_number : (season != null ? season : 1);
    const drawerEpisodes = (drawerActiveSeasonRow && Array.isArray(drawerActiveSeasonRow.episodes))
        ? drawerActiveSeasonRow.episodes.filter(ep => ep && ep.episode_number != null)
        : [];

    const drawerEpOffset = useMemo(() => {
        if (!drawerActiveSeasonRow || drawerActiveSeasonRow.season_number <= 0) return 0;
        let offset = 0;
        for (const s of drawerSeasons) {
            if (s.season_number > 0 && s.season_number < drawerActiveSeasonRow.season_number) {
                const count = (Array.isArray(s.episodes) && s.episodes.length > 0)
                    ? s.episodes.length
                    : (s.episode_count || 0);
                offset += count;
            }
        }
        return offset;
    }, [drawerSeasons, drawerActiveSeasonRow]);

    // HLS Quality levels
    const [qualityLevels, setQualityLevels] = useState([]);
    const [activeQualityIdx, setActiveQualityIdx] = useState(-1); // -1 = auto

    // Binge Next Episode state
    const [showBingeCard, setShowBingeCard] = useState(false);
    const [bingeCountdown, setBingeCountdown] = useState(10);
    const [bingeDismissed, setBingeDismissed] = useState(false);

    // Find next episode info
    const currentSeasonObj = seasons.find(s => s.season_number === (season || 1)) || seasons[0];
    const episodeList = currentSeasonObj?.episodes || [];
    const currentEpIdx = episodeList.findIndex(e => e.episode_number === episode);
    const hasNextEp = currentEpIdx !== -1 && currentEpIdx < episodeList.length - 1;
    const nextEpObj = hasNextEp ? episodeList[currentEpIdx + 1] : null;

    // Reset auto-hide timer for controls (both direct & embed modes)
    const resetAutoHide = useCallback(() => {
        setControlsVisible(true);
        if (autoHideTimerRef.current) {
            clearTimeout(autoHideTimerRef.current);
        }
        // Do not auto-hide if a menu is open or if user is hovering over top bar or if paused in direct mode
        const anyMenuOpen = showSpeedMenu || showQualityMenu || showSubtitleMenu || showDubMenu ||
            showServerMenu || showLoadServerMenu || showPlayerMenu || showDownloadMenu || showEpisodeDrawer;
        if (isHoveringTopBar.current || anyMenuOpen || (isDirect && !isPlaying)) {
            return;
        }
        autoHideTimerRef.current = setTimeout(() => {
            setControlsVisible(false);
        }, 3500);
    }, [
        isDirect, isPlaying, showSpeedMenu, showQualityMenu, showSubtitleMenu,
        showDubMenu, showServerMenu, showLoadServerMenu, showPlayerMenu,
        showDownloadMenu, showEpisodeDrawer
    ]);

    // Initial timer on stream load / change
    useEffect(() => {
        resetAutoHide();
    }, [resetAutoHide, streamUrl]);

    // Global desktop cursor movement and mobile touch activity listener
    useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return;
        const handleActivity = () => {
            resetAutoHide();
        };
        window.addEventListener('mousemove', handleActivity, { passive: true });
        window.addEventListener('touchstart', handleActivity, { passive: true });
        window.addEventListener('keydown', handleActivity, { passive: true });
        return () => {
            window.removeEventListener('mousemove', handleActivity);
            window.removeEventListener('touchstart', handleActivity);
            window.removeEventListener('keydown', handleActivity);
        };
    }, [resetAutoHide]);

    // Handle Play / Pause
    const togglePlay = useCallback(() => {
        if (!videoRef.current) return;
        if (videoRef.current.paused) {
            videoRef.current.play().catch(e => console.warn('Play error:', e));
            setIsPlaying(true);
        } else {
            videoRef.current.pause();
            setIsPlaying(false);
        }
        resetAutoHide();
    }, [resetAutoHide]);

    // Seek by delta seconds
    const seekRelative = useCallback((delta) => {
        if (!videoRef.current) return;
        const newTime = Math.max(0, Math.min(videoRef.current.duration || 0, videoRef.current.currentTime + delta));
        videoRef.current.currentTime = newTime;
        setCurrentTime(newTime);
        resetAutoHide();
    }, [resetAutoHide]);

    // Set Volume
    const handleVolumeChange = useCallback((newVol) => {
        if (!videoRef.current) return;
        const clamped = Math.max(0, Math.min(1, newVol));
        videoRef.current.volume = clamped;
        setVolume(clamped);
        if (clamped === 0) {
            videoRef.current.muted = true;
            setIsMuted(true);
        } else if (isMuted) {
            videoRef.current.muted = false;
            setIsMuted(false);
        }
    }, [isMuted]);

    // Toggle Mute
    const toggleMute = useCallback(() => {
        if (!videoRef.current) return;
        const nextMute = !isMuted;
        videoRef.current.muted = nextMute;
        setIsMuted(nextMute);
    }, [isMuted]);

    // Set Playback Speed
    const handleSetRate = useCallback((rate) => {
        if (!videoRef.current) return;
        videoRef.current.playbackRate = rate;
        setPlaybackRate(rate);
        setShowSpeedMenu(false);
    }, []);

    // Set Quality Level
    const handleSetQuality = useCallback((idx) => {
        const lvl = qualityLevels[idx];
        if (lvl && lvl.isRendition) {
            const opt = (renditions || [])[idx];
            if (!opt) return;
            if (opt.browserPlayable === false) {
                // e.g. an .mkv original — trigger clean download anchor rather than opening blank tab
                if (typeof document !== 'undefined' && opt.url) {
                    const a = document.createElement('a');
                    a.href = opt.url;
                    a.download = `${(title || 'Video').replace(/[^a-zA-Z0-9_\- ]/g, '')}.mkv`;
                    document.body.appendChild(a);
                    a.click();
                    setTimeout(() => { if (document.body.contains(a)) document.body.removeChild(a); }, 300);
                }
                setShowQualityMenu(false);
                return;
            }
            const video = videoRef.current;
            const wasPlaying = video && !video.paused ? video.currentTime : 0;
            if (video) {
                video.src = opt.url;
                video.load();
                if (wasPlaying) {
                    video.currentTime = wasPlaying;
                    video.play().catch(() => {});
                }
            }
            setActiveQualityIdx(idx);
            setShowQualityMenu(false);
            return;
        }
        if (hlsRef.current) {
            hlsRef.current.currentLevel = idx; // -1 for auto
            setActiveQualityIdx(idx);
        }
        setShowQualityMenu(false);
    }, []);

    // Fullscreen Toggle
    //
    // Three separate things used to break here, so the ladder is explicit:
    //
    // 1. iPhone Safari has no element fullscreen at all. `requestFullscreen()` on a
    //    <div> is simply absent there (Safari unprefixed it on macOS/iPadOS in 16.4,
    //    never on iPhone). The old code called `target.requestFullscreen().catch(warn)`,
    //    which silently did nothing on every phone.
    // 2. The only element iOS *will* fullscreen is a <video>, via webkitEnterFullscreen.
    // 3. Some browsers support none of it. A CSS fullscreen (fixed, 100vw/100vh, escaped
    //    out of the scroll containers) is the last resort so the button is never dead.
    const requestElementFullscreen = useCallback((el) => {
        if (!el) return false;
        try {
            if (typeof el.requestFullscreen === 'function') {
                el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
                return true;
            }
            if (typeof el.webkitRequestFullscreen === 'function') {
                el.webkitRequestFullscreen();
                return true;
            }
        } catch (e) {
            return false;
        }
        return false;
    }, []);

    const toggleFullscreen = useCallback(() => {
        if (Platform.OS !== 'web' || typeof document === 'undefined') return;

        const video = videoRef.current;
        const frame = iframeRef.current;
        const elementFsSupported =
            typeof document.documentElement.requestFullscreen === 'function' ||
            typeof document.documentElement.webkitRequestFullscreen === 'function';

        setFullscreenNote(null);

        // --- Exit ------------------------------------------------------------
        // iOS video fullscreen is invisible to document.fullscreenElement, so it has to
        // be checked first or the exit path never runs on a phone.
        if (video && video.webkitDisplayingFullscreen) {
            if (typeof video.webkitExitFullscreen === 'function') video.webkitExitFullscreen();
            else setIsFullscreen(false);
            return;
        }
        if (document.fullscreenElement) {
            if (typeof document.exitFullscreen === 'function') document.exitFullscreen().catch(() => {});
            else if (typeof document.webkitExitFullscreen === 'function') document.webkitExitFullscreen();
            else setIsFullscreen(false);
            return;
        }
        // CSS fallback is holding the screen — nothing in the document API to exit.
        if (cssFullscreenRef.current) {
            cssFullscreenRef.current = false;
            setIsFullscreen(false);
            return;
        }

        // --- Enter ------------------------------------------------------------
        if (isDirect) {
            // Container keeps our custom controls (seek, quality, subtitles, server switcher).
            if (elementFsSupported && requestElementFullscreen(containerRef.current)) return;
            // iPhone: the video element is the only thing that can go fullscreen.
            if (video && typeof video.webkitEnterFullscreen === 'function') {
                video.webkitEnterFullscreen();
                return;
            }
        } else {
            // Embed mode: fullscreen OUR container, not the provider frame.
            // The iframe already fills 100%x100%, so it looks identical — but the
            // top bar (and therefore the exit button) stays on top and reachable.
            // Putting the iframe itself in fullscreen buries our own chrome behind
            // it, and a touch user has no Esc key to get back out.
            if (elementFsSupported && requestElementFullscreen(containerRef.current)) return;
            if (elementFsSupported && requestElementFullscreen(frame)) return;
            if (frame && typeof frame.webkitRequestFullscreen === 'function') {
                frame.webkitRequestFullscreen();
                return;
            }
            setFullscreenNote(isMobile
                ? 'iPhone only fullscreens the video itself — use the player inside the frame.'
                : 'Provider blocked fullscreen — using app fullscreen.');
        }

        // Universal fallback: pure CSS fullscreen. Works everywhere, needs no API.
        cssFullscreenRef.current = true;
        setIsFullscreen(true);
    }, [isDirect, isMobile, requestElementFullscreen]);

    // Clear the fallback notice on its own — it is a hint, not a permanent banner.
    useEffect(() => {
        if (!fullscreenNote) return undefined;
        const t = setTimeout(() => setFullscreenNote(null), 5000);
        return () => clearTimeout(t);
    }, [fullscreenNote]);

    // Mobile / Tablet Screen Rotation Handler
    const handleToggleRotate = useCallback(() => {
        // 1. Native Android APK bridge
        if (typeof window !== 'undefined' && window.ShadowStreamNative) {
            if (typeof window.ShadowStreamNative.toggleOrientation === 'function') {
                try {
                    window.ShadowStreamNative.toggleOrientation();
                    setDubToast(isPortrait ? '📱 Switching to Landscape' : '📱 Switching to Portrait');
                    setTimeout(() => setDubToast(null), 2500);
                    return;
                } catch (_) {}
            }
        }

        // 2. Screen Orientation API (requires fullscreen on web browsers)
        if (typeof window !== 'undefined' && window.screen && window.screen.orientation) {
            try {
                const isCurrentlyLandscape = window.innerWidth > window.innerHeight;
                if (!isCurrentlyLandscape) {
                    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
                        toggleFullscreen();
                    }
                    if (typeof window.screen.orientation.lock === 'function') {
                        window.screen.orientation.lock('landscape').catch(() => {});
                    }
                    setDubToast('📱 Rotated to Landscape');
                } else {
                    if (typeof window.screen.orientation.unlock === 'function') {
                        window.screen.orientation.unlock();
                    }
                    if (document.fullscreenElement) {
                        toggleFullscreen();
                    }
                    setDubToast('📱 Rotated to Portrait');
                }
                setTimeout(() => setDubToast(null), 2500);
                return;
            } catch (_) {}
        }

        toggleFullscreen();
    }, [isPortrait, toggleFullscreen]);

    // Fullscreen change listener
    //
    // cssFullscreenRef tracks whether our CSS fallback is what is currently holding
    // the screen, because that mode never touches document.fullscreenElement. Without
    // that distinction the exit event cannot tell "user left fullscreen" from "CSS
    // fallback still on", and the toggle icon goes stale.
    useEffect(() => {
        if (Platform.OS !== 'web') return undefined;

        const onFsChange = () => {
            const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
            if (active) {
                cssFullscreenRef.current = false;
                setIsFullscreen(true);
                return;
            }
            if (!cssFullscreenRef.current) setIsFullscreen(false);
        };
        document.addEventListener('fullscreenchange', onFsChange);
        document.addEventListener('webkitfullscreenchange', onFsChange);
        return () => {
            document.removeEventListener('fullscreenchange', onFsChange);
            document.removeEventListener('webkitfullscreenchange', onFsChange);
        };
    }, []);

    // iOS video fullscreen fires its own events and never touches document.*.
    // Keyed on isDirect because the <video> only exists in direct mode.
    useEffect(() => {
        if (Platform.OS !== 'web' || !isDirect) return undefined;
        const video = videoRef.current;
        if (!video) return undefined;
        const onBegin = () => setIsFullscreen(true);
        const onEnd = () => setIsFullscreen(false);
        video.addEventListener('webkitbeginfullscreen', onBegin);
        video.addEventListener('webkitendfullscreen', onEnd);
        return () => {
            video.removeEventListener('webkitbeginfullscreen', onBegin);
            video.removeEventListener('webkitendfullscreen', onEnd);
        };
    }, [isDirect, streamUrl]);

    // NOTE: the global window.open guard lives in src/utils/adShield.js and is
    // installed once by App.js. This component used to install a second,
    // stricter override that blocked every popup including the app's own —
    // the duplicate is gone. The iframe `sandbox` attribute below is the
    // actual popup defence.

    // Restore saved playback position
    const storageKey = `shadowstream_pos_${mediaId || title}_s${season || 1}_e${episode || 1}`;
    useEffect(() => {
        if (Platform.OS === 'web' && typeof localStorage !== 'undefined') {
            try {
                const saved = localStorage.getItem(storageKey);
                if (saved && videoRef.current) {
                    const pos = parseFloat(saved);
                    if (pos > 10) {
                        videoRef.current.currentTime = pos;
                    }
                }
            } catch (_) {}
        }
    }, [storageKey, streamUrl]);

    // Save playback position periodically
    useEffect(() => {
        if (Platform.OS !== 'web' || typeof localStorage === 'undefined') return;
        if (currentTime > 5 && duration > 0 && currentTime < duration - 10) {
            try {
                localStorage.setItem(storageKey, String(Math.floor(currentTime)));
            } catch (_) {}
        }
    }, [currentTime, duration, storageKey]);

    // Keyboard Shortcuts
    useEffect(() => {
        if (Platform.OS !== 'web') return;
        const handleKeyDown = (e) => {
            // Ignore if active element is an input
            if (['input', 'textarea'].includes(document.activeElement?.tagName?.toLowerCase())) return;

            switch (e.key) {
                case ' ':
                case 'k':
                case 'K':
                    e.preventDefault();
                    togglePlay();
                    break;
                case 'ArrowLeft':
                case 'j':
                case 'J':
                    e.preventDefault();
                    seekRelative(-10);
                    break;
                case 'ArrowRight':
                case 'l':
                case 'L':
                    e.preventDefault();
                    seekRelative(10);
                    break;
                case 'ArrowUp':
                    e.preventDefault();
                    handleVolumeChange(volume + 0.1);
                    break;
                case 'ArrowDown':
                    e.preventDefault();
                    handleVolumeChange(volume - 0.1);
                    break;
                case 'm':
                case 'M':
                    e.preventDefault();
                    toggleMute();
                    break;
                case 'f':
                case 'F':
                    e.preventDefault();
                    toggleFullscreen();
                    break;
                case 'n':
                case 'N':
                    e.preventDefault();
                    if (hasNextEp && onNextEpisode) onNextEpisode();
                    break;
                case 'Escape':
                    setShowSpeedMenu(false);
                    setShowQualityMenu(false);
                    setShowSubtitleMenu(false);
                    setShowServerMenu(false);
                    setShowEpisodeDrawer(false);
                    break;
                default:
                    break;
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [togglePlay, seekRelative, handleVolumeChange, volume, toggleMute, toggleFullscreen, hasNextEp, onNextEpisode]);

    // Setup Video Engine (HLS or native MP4) — our own decoder, direct mode only.
    useEffect(() => {
        if (Platform.OS !== 'web' || streamKind !== 'direct' || !streamUrl) return;

        const video = videoRef.current;
        if (!video) return;

        setIsBuffering(true);

        const isHlsStream = streamUrl.includes('.m3u8') || streamUrl.includes('application/x-mpegURL');

        if (!isHlsStream) {
            // Progressive files have no HLS manifest, so no levels ever arrive
            // and the quality menu stayed empty even when the source shipped
            // several encodes. Fall back to the renditions recorded for the
            // title; selecting one swaps the media source.
            setQualityLevels(
                Array.isArray(renditions) && renditions.length > 1
                    ? renditions.map((r, idx) => ({
                        idx,
                        label: r.label || `Option ${idx + 1}`,
                        bitrate: 0,
                        isRendition: true,
                        playable: r.browserPlayable !== false,
                    }))
                    : []
            );
        }

        if (isHlsStream && Hls.isSupported()) {
            if (hlsRef.current) {
                hlsRef.current.destroy();
            }

            const hls = new Hls({
                enableWorker: true,
                lowLatencyMode: true,
                backBufferLength: 90,
            });

            hlsRef.current = hls;
            hls.loadSource(streamUrl);
            hls.attachMedia(video);

            hls.on(Hls.Events.MANIFEST_PARSED, (event, data) => {
                setIsBuffering(false);
                const levels = data.levels.map((lvl, idx) => ({
                    idx,
                    height: lvl.height,
                    label: lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`,
                    bitrate: Math.round(lvl.bitrate / 1000)
                }));
                setQualityLevels(levels);
                video.play().catch(() => {});

                // Alternate audio tracks ship in the manifest or populate via AUDIO_TRACKS_UPDATED
                const syncAudioTracks = (tracksList) => {
                    const list = (tracksList && tracksList.length > 0) ? tracksList : (hls.audioTracks || []);
                    if (Array.isArray(list) && list.length > 0) {
                        const audioTracks = list.map((t, i) => {
                            const code = (t.lang || '').toLowerCase().trim();
                            const langName = LANGUAGE_NAMES[code] || t.name || t.groupId || `Track ${i + 1}`;
                            const label = t.name && !t.name.includes(langName) ? `${t.name} (${langName})` : langName;
                            return {
                                idx: i,
                                label,
                                lang: code,
                            };
                        });
                        setAudioTrackList(audioTracks);
                    }
                };

                syncAudioTracks(data.audioTracks);

                hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (ev, trackData) => {
                    syncAudioTracks(trackData?.audioTracks);
                });
            });

            hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (event, data) => {
                setActiveAudioIdx(data.id);
            });

            hls.on(Hls.Events.LEVEL_SWITCHED, (event, data) => {
                setActiveQualityIdx(hls.autoLevelEnabled ? -1 : data.level);
            });

            hls.on(Hls.Events.ERROR, (event, data) => {
                if (data.fatal) {
                    switch (data.type) {
                        case Hls.ErrorTypes.NETWORK_ERROR:
                            console.warn('[ShadowStreamPlayer] Fatal network error, recovering...');
                            hls.startLoad();
                            break;
                        case Hls.ErrorTypes.MEDIA_ERROR:
                            console.warn('[ShadowStreamPlayer] Fatal media error, recovering...');
                            hls.recoverMediaError();
                            break;
                        default:
                            console.warn('[ShadowStreamPlayer] Fatal unrecoverable error:', data);
                            hls.destroy();
                            break;
                    }
                }
            });
        } else {
            // Direct MP4 or Safari Native HLS
            video.src = streamUrl;
            video.load();
            video.play().catch(() => {});

            if (video.audioTracks) {
                const syncNativeAudioTracks = () => {
                    const tracks = video.audioTracks;
                    if (tracks && tracks.length > 0) {
                        const list = [];
                        for (let i = 0; i < tracks.length; i++) {
                            const t = tracks[i];
                            const code = (t.language || '').toLowerCase().trim();
                            const langName = LANGUAGE_NAMES[code] || t.label || `Track ${i + 1}`;
                            const label = t.label && !t.label.includes(langName) ? `${t.label} (${langName})` : langName;
                            list.push({
                                idx: i,
                                label,
                                lang: code,
                                enabled: t.enabled,
                            });
                            if (t.enabled) setActiveAudioIdx(i);
                        }
                        setAudioTrackList(list);
                    }
                };
                syncNativeAudioTracks();
                video.audioTracks.addEventListener('addtrack', syncNativeAudioTracks);
                video.audioTracks.addEventListener('removetrack', syncNativeAudioTracks);
                video.audioTracks.addEventListener('change', syncNativeAudioTracks);
            }
        }

        // HTML5 Video Event Listeners
        const onPlay = () => {
            setIsPlaying(true);
        };
        const onPause = () => {
            setIsPlaying(false);
        };
        const onWaiting = () => {
            setIsBuffering(true);
        };
        const onPlaying = () => {
            setIsBuffering(false);
        };
        const onTimeUpdate = () => {
            setCurrentTime(video.currentTime);
            if (video.buffered.length > 0) {
                setBuffered(video.buffered.end(video.buffered.length - 1));
            }
        };
        const onLoadedMetadata = () => {
            setDuration(video.duration);
            setIsBuffering(false);
        };
        const onEnded = () => {
            setIsPlaying(false);
            if (hasNextEp && onNextEpisode) {
                onNextEpisode();
            }
        };

        video.addEventListener('play', onPlay);
        video.addEventListener('pause', onPause);
        video.addEventListener('waiting', onWaiting);
        video.addEventListener('playing', onPlaying);
        video.addEventListener('timeupdate', onTimeUpdate);
        video.addEventListener('loadedmetadata', onLoadedMetadata);
        video.addEventListener('ended', onEnded);

        return () => {
            if (hlsRef.current) {
                hlsRef.current.destroy();
                hlsRef.current = null;
            }
            video.removeEventListener('play', onPlay);
            video.removeEventListener('pause', onPause);
            video.removeEventListener('waiting', onWaiting);
            video.removeEventListener('playing', onPlaying);
            video.removeEventListener('timeupdate', onTimeUpdate);
            video.removeEventListener('loadedmetadata', onLoadedMetadata);
            video.removeEventListener('ended', onEnded);
        };
    }, [streamUrl, streamKind, hasNextEp, onNextEpisode]);

    // Binge Next Episode Countdown Detection (45s before end)
    useEffect(() => {
        if (!hasNextEp || bingeDismissed || duration <= 60) return;

        if (currentTime >= duration - 45 && !showBingeCard) {
            setShowBingeCard(true);
            setBingeCountdown(10);

            let remaining = 10;
            bingeTimerRef.current = setInterval(() => {
                remaining -= 1;
                setBingeCountdown(remaining);
                if (remaining <= 0) {
                    clearInterval(bingeTimerRef.current);
                    setShowBingeCard(false);
                    if (onNextEpisode) onNextEpisode();
                }
            }, 1000);
        }

        return () => {
            if (bingeTimerRef.current) clearInterval(bingeTimerRef.current);
        };
    }, [currentTime, duration, hasNextEp, bingeDismissed, showBingeCard, onNextEpisode]);

    // Scrubber click/drag handler
    const handleScrub = (e) => {
        if (!videoRef.current || duration <= 0) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const clientX = e.clientX || (e.touches && e.touches[0]?.clientX) || 0;
        const pos = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const newTime = pos * duration;
        videoRef.current.currentTime = newTime;
        setCurrentTime(newTime);
        resetAutoHide();
    };

    // Scrubber hover preview
    const handleScrubHover = (e) => {
        if (duration <= 0) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        setHoverPos(pos * 100);
        setHoverTime(pos * duration);
    };

    return (
        <View
            ref={containerRef}
            style={[
                styles.container,
                isFullscreen && styles.containerFullscreen,

                !controlsVisible && styles.cursorHidden
            ]}
            onMouseMove={resetAutoHide}
            onTouchStart={resetAutoHide}
            onLayout={(e) => {
                const { width: w, height: h } = e.nativeEvent.layout;
                setFrameSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
            }}
        >
            {/* Playback Area: Centered Letterbox/Pillarbox preserving true 16:9 ratio */}
            <View style={styles.playbackContainer}>
                <View style={playerViewportStyle}>
                    {isDirect ? (
                        <div style={{ position: 'relative', width: '100%', height: '100%', backgroundColor: '#000000', overflow: 'hidden' }}>
                            <video
                                ref={videoRef}
                                playsInline
                                style={{
                                    width: '100%',
                                    height: '100%',
                                    objectFit: videoObjectFit,
                                    transform: directVideoTransform,
                                    transformOrigin: 'center center',
                                    transition: 'transform 0.2s ease',
                                    backgroundColor: '#000000',
                                    display: 'block',
                                }}
                            >
                                {normalizedSubtitles.filter((s) => Boolean(s.url && s.url.trim())).map((s) => (
                                    <track
                                        key={s.id || s.language}
                                        kind="subtitles"
                                        src={activeTrackBlobUrls[s.language] || s.url}
                                        srcLang={s.language}
                                        label={s.label || s.language}
                                        default={selectedSubtitle === s.language}
                                    />
                                ))}
                            </video>
                        </div>
                    ) : (
                        <View style={{ width: '100%', height: '100%', position: 'relative', overflow: 'hidden' }}>
                            <iframe
                                key={`${streamUrl}_${noAdsEnabled ? 'shield' : 'raw'}`}
                                ref={iframeRef}
                                src={streamUrl}
                                title="ShadowStream Built-in Player"
                                onLoad={handleEmbedLoaded}
                                onError={handleEmbedFailed}
                                style={{
                                    width: '100%',
                                    height: '100%',
                                    border: 'none',
                                    backgroundColor: '#000000',
                                    transform: embedTransform ? embedTransform.transform : 'none',
                                    transformOrigin: 'center center',
                                    transition: 'transform 0.2s ease',
                                }}
                                allowFullScreen
                                referrerPolicy="origin"
                                // Smart Dynamic Sandbox Matrix:
                                // Apply strict HTML5 iframe sandbox (omitting allow-popups and allow-top-navigation)
                                // whenever AdShield is ON and the provider supports sandboxed playback
                                // (VidLink, VidSrc, NontonGo, Archive.org, EmbedSu, etc.), physically blocking
                                // 100% of 3rd-party popups and redirects in Web browsers.
                                // Only vidstuck.cc, 2embed.cc, and player.imdb.su actively check document.domain and reject sandbox.
                                {...(noAdsEnabled && !/vidstuck\.cc|2embed\.cc|player\.imdb\.su|imdb\.su/i.test(streamUrl || '')
                                    ? { sandbox: 'allow-scripts allow-same-origin allow-forms allow-presentation' }
                                    : {})}
                                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
                            />
                        </View>
                    )}
                </View>
            </View>

            {/* In-Player Episode Drawer */}
            {showEpisodeDrawer && (
                <View style={styles.episodeDrawer}>
                    <View style={styles.drawerHeader}>
                        <Text style={styles.drawerTitle}>Seasons & Episodes</Text>
                        <TouchableOpacity
                            style={styles.drawerCloseBtn}
                            onPress={() => setShowEpisodeDrawer(false)}
                        >
                            <Text style={styles.drawerCloseText}>✕</Text>
                        </TouchableOpacity>
                    </View>

                    {/* Season Tabs */}
                    {drawerSeasons.length > 1 && (
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.drawerSeasonTabs}>
                            {drawerSeasons.map(s => {
                                const active = s.season_number === drawerActiveSeasonNumber;
                                return (
                                    <TouchableOpacity
                                        key={s.season_number}
                                        style={[styles.drawerSeasonTab, active && styles.drawerSeasonTabActive]}
                                        onPress={() => setActiveDrawerSeason(s.season_number)}
                                    >
                                        <Text style={[styles.drawerSeasonTabText, active && styles.drawerSeasonTabTextActive]}>
                                            {s.season_number === 0 ? (s.name || 'Specials') : (s.name && !/^Season\s+\d+$/i.test(s.name) ? `${s.name} (S${s.season_number})` : (s.name || `Season ${s.season_number}`))}
                                            {Array.isArray(s.episodes) && s.episodes.length > 0
                                                ? `  (${s.episodes.length})`
                                                : ''}
                                        </Text>
                                    </TouchableOpacity>
                                );
                            })}
                        </ScrollView>
                    )}

                    {/* Episodes List */}
                    <ScrollView style={styles.drawerEpisodeList}>
                        {drawerEpisodes.length === 0 ? (
                            <Text style={styles.drawerEmpty}>
                                No episode list came back for this season.
                            </Text>
                        ) : null}
                        {drawerEpisodes.map(ep => {
                            const epSeason = ep.season_number != null ? ep.season_number : drawerActiveSeasonNumber;
                            const isCurrent = epSeason === season && ep.episode_number === episode;
                            const epAbsNum = (drawerActiveSeasonRow?.season_number > 0 && drawerEpOffset > 0) ? (drawerEpOffset + ep.episode_number) : null;
                            return (
                                <TouchableOpacity
                                    key={`${epSeason}-${ep.episode_number}`}
                                    style={[styles.drawerEpCard, isCurrent && styles.drawerEpCardActive]}
                                    onPress={() => {
                                        setShowEpisodeDrawer(false);
                                        if (onSelectEpisode) {
                                            onSelectEpisode(epSeason, ep.episode_number);
                                        }
                                    }}
                                >
                                    <View style={styles.drawerEpBadge}>
                                        <Text style={styles.drawerEpBadgeText}>EP {ep.episode_number}{epAbsNum ? ` (#${epAbsNum})` : ''}</Text>
                                    </View>
                                    <View style={{ flex: 1, paddingLeft: 10 }}>
                                        <Text style={[styles.drawerEpName, isCurrent && { color: COLORS.brand }]} numberOfLines={1}>
                                            {ep.name || ep.title || `Episode ${ep.episode_number}`}
                                        </Text>
                                        {ep.overview ? (
                                            <Text style={styles.drawerEpOverview} numberOfLines={2}>
                                                {ep.overview}
                                            </Text>
                                        ) : null}
                                    </View>
                                    {isCurrent && <Text style={styles.nowPlayingText}>▶ Playing</Text>}
                                </TouchableOpacity>
                            );
                        })}
                    </ScrollView>
                </View>
            )}

            {/* In-Player Offline Download & Handoff Modal */}
            {showDownloadMenu && (
                <View style={styles.downloadModalBackdrop}>
                    <TouchableOpacity
                        style={styles.downloadModalBackdropTap}
                        activeOpacity={1}
                        onPress={() => setShowDownloadMenu(false)}
                    />
                    <View style={styles.downloadModalCard}>
                        <View style={styles.downloadModalHeader}>
                            <View style={{ flex: 1, marginRight: 12 }}>
                                <Text style={styles.downloadModalTitle}>⬇ Offline Media Download</Text>
                                <Text style={styles.downloadModalSubtitle} numberOfLines={1}>
                                    {title || 'Media'} {season != null && episode != null ? `· Season ${season}, Episode ${episode}` : ''}
                                </Text>
                            </View>
                            <TouchableOpacity
                                style={styles.drawerCloseBtn}
                                onPress={() => setShowDownloadMenu(false)}
                            >
                                <Text style={styles.drawerCloseText}>✕</Text>
                            </TouchableOpacity>
                        </View>

                        <ScrollView style={styles.downloadModalBody} contentContainerStyle={{ paddingBottom: 20 }}>
                            {/* Option 1: Direct File Download */}
                            <TouchableOpacity
                                style={styles.downloadModalItem}
                                onPress={handleDownloadVideo}
                            >
                                <View style={styles.downloadModalIconBox}>
                                    <Text style={{ fontSize: 20 }}>⬇</Text>
                                </View>
                                <View style={{ flex: 1 }}>
                                    <Text style={styles.downloadModalHeading}>Direct Video Download (MP4/MKV)</Text>
                                    <Text style={styles.downloadModalDesc}>
                                        Save media directly to device storage, Gallery, or Downloads folder.
                                    </Text>
                                </View>
                            </TouchableOpacity>

                            {/* Option 2: External Downloader (1DM / ADM / VLC) */}
                            <TouchableOpacity
                                style={styles.downloadModalItem}
                                onPress={handleOpenExternalDownloader}
                            >
                                <View style={[styles.downloadModalIconBox, { backgroundColor: 'rgba(59, 130, 246, 0.2)' }]}>
                                    <Text style={{ fontSize: 20 }}>🚀</Text>
                                </View>
                                <View style={{ flex: 1 }}>
                                    <Text style={[styles.downloadModalHeading, { color: '#60A5FA' }]}>
                                        Open in Downloader App (1DM / ADM / VLC)
                                    </Text>
                                    <Text style={styles.downloadModalDesc}>
                                        Maximum multi-threaded speed with background pause & resume.
                                    </Text>
                                </View>
                            </TouchableOpacity>

                            {/* Option 3: Copy Stream URL */}
                            <TouchableOpacity
                                style={styles.downloadModalItem}
                                onPress={handleCopyStreamLink}
                            >
                                <View style={styles.downloadModalIconBox}>
                                    <Text style={{ fontSize: 20 }}>📋</Text>
                                </View>
                                <View style={{ flex: 1 }}>
                                    <Text style={styles.downloadModalHeading}>Copy Direct Stream URL</Text>
                                    <Text style={styles.downloadModalDesc}>
                                        Copy URL to clipboard to paste into IDM on PC or 1DM/ADM on mobile.
                                    </Text>
                                </View>
                            </TouchableOpacity>

                            {/* Torrent & Multi-Thread Guidance */}
                            <View style={styles.downloadTipCard}>
                                <Text style={styles.downloadTipHeading}>💡 How to Download with Torrent / Multi-Connection Speeds:</Text>
                                <Text style={styles.downloadTipText}>
                                    ShadowStream serves direct high-speed HTTP/HLS video streams. On Android, install <Text style={{ fontWeight: '700', color: '#93C5FD' }}>1DM (Video & Torrent Downloader)</Text>. Tapping "Open in Downloader App" or pasting the copied stream link into 1DM downloads the video with multi-connection acceleration and pause/resume support, just like µTorrent!
                                </Text>
                            </View>
                        </ScrollView>
                    </View>
                </View>
            )}

            {/* Minimized Trigger & Mini-Pill Bar (Visible when controls are minimized) */}
            {!controlsVisible && (
                <View style={styles.topTriggerZone} pointerEvents="box-none">
                    <TouchableOpacity
                        style={styles.minimizedPill}
                        onPress={resetAutoHide}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel="Show all player controls"
                    >
                        <Text style={styles.minimizedPillText}>‹ Back · ⌄ Controls</Text>
                    </TouchableOpacity>
                </View>
            )}

            {/* Shared Top Bar — mounted in BOTH direct and embed mode so the
                server switcher and episode drawer are always reachable. */}
            <View
                style={[
                    styles.topControlBar,
                    controlsVisible ? styles.topControlBarVisible : styles.topControlBarHidden
                ]}
                onMouseEnter={() => { isHoveringTopBar.current = true; resetAutoHide(); }}
                onMouseLeave={() => { isHoveringTopBar.current = false; resetAutoHide(); }}
                pointerEvents={controlsVisible ? 'auto' : 'none'}
            >
                <TouchableOpacity style={styles.backBtn} onPress={onBack}>
                    <Text style={styles.backBtnText}>‹ Back</Text>
                </TouchableOpacity>

                <View style={styles.titleInfo}>
                    <Text style={styles.titleText} numberOfLines={1}>{title}</Text>
                    {season ? (
                        <Text style={styles.episodeBadge}>S{typeof season === "object" && season !== null ? (season.season_number || 1) : (Number(season) || 1)}:E{typeof episode === "object" && episode !== null ? (episode.episode_number || 1) : (Number(episode) || 1)}</Text>
                    ) : null}
                    {!isCompactTopBar && (
                        <TouchableOpacity
                            style={[
                                styles.noAdsToggleBtn,
                                noAdsEnabled ? styles.noAdsToggleBtnOn : styles.noAdsToggleBtnOff
                            ]}
                            onPress={handleToggleNoAds}
                            activeOpacity={0.7}
                            accessibilityRole="switch"
                            accessibilityState={{ checked: noAdsEnabled }}
                            accessibilityLabel={`Toggle No Ads protection, currently ${noAdsEnabled ? 'ON' : 'OFF'}`}
                        >
                            <Text style={styles.noAdsToggleIcon}>🛡️</Text>
                            <Text style={[
                                styles.noAdsToggleText,
                                noAdsEnabled ? styles.noAdsToggleTextOn : styles.noAdsToggleTextOff
                            ]}>
                                {noAdsEnabled ? 'No Ads: ON' : 'No Ads: OFF'}
                            </Text>
                            {blockedCount > 0 && noAdsEnabled && (
                                <View style={styles.blockedBadge}>
                                    <Text style={styles.blockedBadgeText}>{blockedCount}</Text>
                                </View>
                            )}
                        </TouchableOpacity>
                    )}
                </View>

                <View style={styles.topRightControls}>
                    {/* Fullscreen lives in the SHARED top bar, not in the transport
                        controls. The transport bar is gated behind isDirect, and embed
                        mode is what nearly every title actually plays in — so the old
                        button was rendered for almost nobody, and phones have no
                        keyboard to fall back on the F shortcut. */}
                    <TouchableOpacity
                        style={styles.iconBtn}
                        onPress={toggleFullscreen}
                        accessibilityLabel="Toggle fullscreen"
                    >
                        <Text style={styles.iconBtnText}>{isFullscreen ? '⛷' : '⛶'}</Text>
                    </TouchableOpacity>

                    {/* Mobile Screen Rotate Button */}
                    <TouchableOpacity
                        style={[styles.pillButton, !isPortrait && styles.pillButtonActive]}
                        onPress={handleToggleRotate}
                        accessibilityLabel="Rotate screen orientation"
                    >
                        <Text style={styles.pillButtonText}>🔄 Rotate</Text>
                    </TouchableOpacity>

                    {/* Compact View: More Options Dropdown for small screens */}
                    {isCompactTopBar && (
                        <View style={{ position: 'relative' }}>
                            <TouchableOpacity
                                style={[styles.pillButton, (showMoreMenu || showDownloadMenu) && styles.pillButtonActive]}
                                onPress={() => {
                                    setShowMoreMenu(!showMoreMenu);
                                    setMoreSubmenu(null);
                                }}
                                accessibilityLabel="More playback options"
                            >
                                <Text style={styles.pillButtonText}>⋯ More</Text>
                            </TouchableOpacity>
                            {showMoreMenu && (
                                <View style={[styles.popupMenu, { width: moreSubmenu === 'dub' ? 280 : 250, maxWidth: '92vw', right: 0, maxHeight: 420 }]}>
                                    {moreSubmenu === null ? (
                                        <>
                                            <Text style={styles.popupMenuHeader}>Playback Options</Text>
                                            <TouchableOpacity
                                                style={styles.popupMenuItem}
                                                onPress={handleToggleNoAds}
                                            >
                                                <Text style={styles.popupMenuText}>🛡️ AdShield Protection: {noAdsEnabled ? 'ON' : 'OFF'}</Text>
                                            </TouchableOpacity>
                                            <TouchableOpacity
                                                style={styles.popupMenuItem}
                                                onPress={() => setMoreSubmenu('dub')}
                                            >
                                                <Text style={styles.popupMenuText}>🌐 Audio & Dubs: {activeDubLang !== 'native' ? (LANGUAGE_NAMES[activeDubLang] || activeDubLang).toUpperCase() : (hasSubAndDubMirrors ? (activeMirrorIdx === dubMirrorIdx ? 'DUB' : 'SUB') : 'Original')} ›</Text>
                                            </TouchableOpacity>
                                            {/* Manual playback source.
                                                Kept out of the top bar on purpose - the
                                                player should never make the user pick a
                                                server in the normal path. But a provider
                                                that answers HTTP 200 with its own
                                                "not found" page is invisible to us
                                                (cross-origin iframes expose no playback
                                                signal), so without this the user can be
                                                stranded on a dead source with no way out. */}
                                            {mirrorList && mirrorList.length > 1 ? (
                                                <TouchableOpacity
                                                    style={styles.popupMenuItem}
                                                    onPress={() => setMoreSubmenu('server')}
                                                >
                                                    <Text style={styles.popupMenuText}>🔁 Playback source: {activeMirrorIdx + 1}/{mirrorList.length} ›</Text>
                                                </TouchableOpacity>
                                            ) : null}
                                            <TouchableOpacity
                                                style={styles.popupMenuItem}
                                                onPress={() => setMoreSubmenu('screen')}
                                            >
                                                <Text style={styles.popupMenuText}>⬚ Screen Mode: {VIEW_LABEL[viewMode]} ›</Text>
                                            </TouchableOpacity>
                                            {canSelectSubtitles && (
                                                <TouchableOpacity
                                                    style={styles.popupMenuItem}
                                                    onPress={() => setMoreSubmenu('subtitles')}
                                                >
                                                    <Text style={styles.popupMenuText}>💬 Subtitles ({selectedSubtitle === 'off' ? 'Off' : selectedSubtitle}) ›</Text>
                                                </TouchableOpacity>
                                            )}
                                            {streamUrl ? (
                                                <TouchableOpacity
                                                    style={styles.popupMenuItem}
                                                    onPress={() => {
                                                        setShowMoreMenu(false);
                                                        setMoreSubmenu(null);
                                                        setShowDownloadMenu(true);
                                                    }}
                                                >
                                                    <Text style={[styles.popupMenuText, { color: '#60A5FA', fontWeight: '700' }]}>⬇ Download & Offline</Text>
                                                </TouchableOpacity>
                                            ) : null}
                                            {drawerSeasons && drawerSeasons.length > 0 ? (
                                                <TouchableOpacity
                                                    style={styles.popupMenuItem}
                                                    onPress={() => {
                                                        setShowMoreMenu(false);
                                                        setMoreSubmenu(null);
                                                        setShowEpisodeDrawer(true);
                                                    }}
                                                >
                                                    <Text style={styles.popupMenuText}>📚 Seasons & Episodes</Text>
                                                </TouchableOpacity>
                                            ) : null}
                                        </>
                                    ) : moreSubmenu === 'subtitles' ? (
                                        <>
                                            <TouchableOpacity
                                                style={[styles.popupMenuItem, { borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.1)', marginBottom: 4 }]}
                                                onPress={() => setMoreSubmenu(null)}
                                            >
                                                <Text style={[styles.popupMenuText, { color: '#60A5FA', fontWeight: '700' }]}>‹ Back to Options</Text>
                                            </TouchableOpacity>
                                            <Text style={styles.popupMenuHeader}>Subtitles</Text>
                                            <TouchableOpacity
                                                style={[styles.popupMenuItem, selectedSubtitle === 'off' && styles.popupMenuItemActive]}
                                                onPress={() => {
                                                    setSelectedSubtitle('off');
                                                    setShowMoreMenu(false);
                                                    setMoreSubmenu(null);
                                                }}
                                            >
                                                <Text style={styles.popupMenuText}>Off</Text>
                                            </TouchableOpacity>
                                            {normalizedSubtitles.map(sub => (
                                                <TouchableOpacity
                                                    key={sub.id || sub.language}
                                                    style={[styles.popupMenuItem, selectedSubtitle === sub.language && styles.popupMenuItemActive]}
                                                    onPress={() => {
                                                        setSelectedSubtitle(sub.language);
                                                        setShowMoreMenu(false);
                                                        setMoreSubmenu(null);
                                                    }}
                                                >
                                                    <Text style={[styles.popupMenuText, selectedSubtitle === sub.language && styles.popupMenuTextActive]}>
                                                        {sub.label || sub.language}
                                                    </Text>
                                                </TouchableOpacity>
                                            ))}
                                        </>
                                    ) : moreSubmenu === 'dub' ? (
                                        <>
                                            <TouchableOpacity
                                                style={[styles.popupMenuItem, { borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.1)', marginBottom: 4 }]}
                                                onPress={() => setMoreSubmenu(null)}
                                            >
                                                <Text style={[styles.popupMenuText, { color: '#60A5FA', fontWeight: '700' }]}>‹ Back to Options</Text>
                                            </TouchableOpacity>
                                            <Text style={styles.popupMenuHeader}>Audio & Dubbing</Text>
                                            <ScrollView style={{ maxHeight: 330 }}>
                                                {/* Active Audio State Box */}
                                                <View style={styles.audioActiveBox}>
                                                    <Text style={styles.audioActiveLabel}>CURRENT AUDIO</Text>
                                                    <Text style={styles.audioActiveValue}>
                                                        {activeAudioState.label}
                                                    </Text>
                                                </View>

                                                {/* Regional & Anime Multi-Language Dubs (AnimeSalt / Regional) */}
                                                {availableLanguageMirrors.length > 0 && (
                                                    <>
                                                        <Text style={styles.popupMenuSubheader}>Regional & Anime Voice Dubs</Text>
                                                        {availableLanguageMirrors.map((m) => (
                                                            <TouchableOpacity
                                                                key={m.originalIdx}
                                                                style={[styles.popupMenuItem, activeMirrorIdx === m.originalIdx && styles.popupMenuItemActive]}
                                                                onPress={() => selectLanguageMirror(m, m.originalIdx)}
                                                            >
                                                                <Text style={[styles.popupMenuText, activeMirrorIdx === m.originalIdx && styles.popupMenuTextActive]}>
                                                                    {activeMirrorIdx === m.originalIdx ? '▶ ' : ''}{m.flag ? `${m.flag} ` : ''}{m.label || m.languageName}
                                                                </Text>
                                                            </TouchableOpacity>
                                                        ))}
                                                        <View style={styles.popupMenuDivider} />
                                                    </>
                                                )}

                                                {/* Sub / Dub Quick Switcher (Anime & Series) */}
                                                {hasSubAndDubMirrors && (
                                                    <>
                                                        <Text style={styles.popupMenuSubheader}>Anime Audio Switcher</Text>
                                                        <View style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 4, marginVertical: 4 }}>
                                                            <TouchableOpacity
                                                                style={[styles.subDubPill, activeMirrorIdx === subMirrorIdx && styles.subDubPillActive]}
                                                                onPress={() => {
                                                                    if (onSelectMirror) onSelectMirror(mirrorList[subMirrorIdx], subMirrorIdx);
                                                                    setDubToast('🇯🇵 Audio: Japanese (Original)');
                                                                    setTimeout(() => setDubToast(null), 3000);
                                                                    setShowDubMenu(false);
                                                                    setShowMoreMenu(false);
                                                                    setMoreSubmenu(null);
                                                                }}
                                                            >
                                                                <Text style={[styles.subDubPillText, activeMirrorIdx === subMirrorIdx && styles.subDubPillTextActive]}>
                                                                    🇯🇵 Japanese (Sub)
                                                                </Text>
                                                            </TouchableOpacity>
                                                            <TouchableOpacity
                                                                style={[styles.subDubPill, activeMirrorIdx === dubMirrorIdx && styles.subDubPillActive]}
                                                                onPress={() => {
                                                                    if (onSelectMirror) onSelectMirror(mirrorList[dubMirrorIdx], dubMirrorIdx);
                                                                    setDubToast('🎙️ Audio: English DUB');
                                                                    setTimeout(() => setDubToast(null), 3000);
                                                                    setShowDubMenu(false);
                                                                    setShowMoreMenu(false);
                                                                    setMoreSubmenu(null);
                                                                }}
                                                            >
                                                                <Text style={[styles.subDubPillText, activeMirrorIdx === dubMirrorIdx && styles.subDubPillTextActive]}>
                                                                    🎙️ English Dub
                                                                </Text>
                                                            </TouchableOpacity>
                                                        </View>
                                                        <View style={styles.popupMenuDivider} />
                                                    </>
                                                )}

                                                {/* Native Embedded Audio Tracks in HLS/Direct */}
                                                {isDirect && availableAudioTracks.length > 1 && (
                                                    <>
                                                        <Text style={styles.popupMenuSubheader}>Audio Tracks</Text>
                                                        {availableAudioTracks.map((tr, idx) => (
                                                            <TouchableOpacity
                                                                key={idx}
                                                                style={[styles.popupMenuItem, activeAudioIdx === idx && styles.popupMenuItemActive]}
                                                                onPress={() => {
                                                                    selectAudioTrack(idx);
                                                                    setShowMoreMenu(false);
                                                                    setMoreSubmenu(null);
                                                                }}
                                                            >
                                                                <Text style={[styles.popupMenuText, activeAudioIdx === idx && styles.popupMenuTextActive]}>
                                                                    {activeAudioIdx === idx ? '▶ ' : ''}{tr.label || tr.language || `Track ${idx + 1}`}
                                                                </Text>
                                                            </TouchableOpacity>
                                                        ))}
                                                        <View style={styles.popupMenuDivider} />
                                                    </>
                                                )}

                                                {/* Universal Voice Dub & Language Selector */}
                                                <Text style={styles.popupMenuSubheader}>🎙️ Select Audio Dub Language</Text>
                                                <Text style={styles.popupMenuHint}>
                                                    Instant seamless audio track switching. Subtitles are automatically synchronized with your selected language.
                                                </Text>
                                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 6, paddingHorizontal: 4 }}>
                                                    <TouchableOpacity
                                                        key="native"
                                                        style={[
                                                            styles.subDubPill,
                                                            activeAudioState.source === 'original' && styles.subDubPillActive,
                                                            { marginBottom: 4 }
                                                        ]}
                                                        onPress={() => selectDubAudio('native')}
                                                    >
                                                        <Text style={[styles.subDubPillText, activeAudioState.source === 'original' && styles.subDubPillTextActive]}>
                                                            🔊 Original{originalLanguage ? ` (${getLanguageLabel(originalLanguage)})` : ' (Default)'}
                                                        </Text>
                                                    </TouchableOpacity>
                                                    {GLOBAL_WATCH_LANGUAGES.map((l) => {
                                                        const isSelected = activeAudioState.source !== 'original' && activeAudioState.code === l.code;
                                                        return (
                                                            <TouchableOpacity
                                                                key={l.code}
                                                                style={[
                                                                    styles.subDubPill,
                                                                    isSelected && styles.subDubPillActive,
                                                                    { marginBottom: 4 }
                                                                ]}
                                                                onPress={() => selectDubAudio(l.code)}
                                                            >
                                                                <Text style={[styles.subDubPillText, isSelected && styles.subDubPillTextActive]}>
                                                                    {l.flag} {l.label}
                                                                </Text>
                                                            </TouchableOpacity>
                                                        );
                                                    })}
                                                </View>
                                            </ScrollView>
                                        </>
                                    ) : moreSubmenu === 'server' ? (
                                        <>
                                            <TouchableOpacity
                                                style={styles.popupMenuItem}
                                                onPress={() => setMoreSubmenu(null)}
                                            >
                                                <Text style={styles.popupMenuText}>‹ Back</Text>
                                            </TouchableOpacity>
                                            <Text style={styles.popupMenuHeader}>Playback source</Text>
                                            {(mirrorList || []).map((m, idx) => (
                                                <TouchableOpacity
                                                    key={`${m.provider || 'src'}-${idx}`}
                                                    style={[styles.popupMenuItem, activeMirrorIdx === idx && styles.popupMenuItemActive]}
                                                    onPress={() => {
                                                        setShowMoreMenu(false);
                                                        setMoreSubmenu(null);
                                                        if (onSelectMirror) onSelectMirror(m, idx);
                                                    }}
                                                >
                                                    <Text style={[styles.popupMenuText, activeMirrorIdx === idx && styles.popupMenuTextActive]}>
                                                        {activeMirrorIdx === idx ? '▶ ' : ''}{m.label || m.sourceName || m.provider || `Source ${idx + 1}`}
                                                    </Text>
                                                </TouchableOpacity>
                                            ))}
                                        </>
                                    ) : moreSubmenu === 'screen' ? (
                                        <>
                                            <TouchableOpacity
                                                style={[styles.popupMenuItem, { borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.1)', marginBottom: 4 }]}
                                                onPress={() => setMoreSubmenu(null)}
                                            >
                                                <Text style={[styles.popupMenuText, { color: '#60A5FA', fontWeight: '700' }]}>‹ Back to Options</Text>
                                            </TouchableOpacity>
                                            <Text style={styles.popupMenuHeader}>Screen Fit & Aspect</Text>
                                            {VIEW_MODES.map((mode) => (
                                                <TouchableOpacity
                                                    key={mode}
                                                    style={[styles.popupMenuItem, viewMode === mode && styles.popupMenuItemActive]}
                                                    onPress={() => {
                                                        applyViewMode(mode);
                                                        setShowMoreMenu(false);
                                                        setMoreSubmenu(null);
                                                    }}
                                                >
                                                    <Text style={[styles.popupMenuText, viewMode === mode && styles.popupMenuTextActive]}>
                                                        {viewMode === mode ? '▶ ' : ''}{VIEW_LABEL[mode]}
                                                    </Text>
                                                </TouchableOpacity>
                                            ))}
                                        </>
                                    ) : null}
                                </View>
                            )}
                        </View>
                    )}

                    {/* Screen mode — cycles Fit → Fill → Full → Crop → Stretch */}
                    <TouchableOpacity
                        style={[styles.pillButton, viewMode !== 'fit' && styles.pillButtonActive, isCompactTopBar && { display: 'none' }]}
                        onPress={nextViewMode}
                        accessibilityLabel={`Video fit: ${VIEW_LABEL[viewMode]}`}
                    >
                        <Text style={styles.pillButtonText}>⬚ {VIEW_LABEL[viewMode]}</Text>
                    </TouchableOpacity>

                    {/* Subtitles — only when the track list is real */}
                    {canSelectSubtitles && (
                        <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                            <TouchableOpacity
                                style={styles.pillButton}
                                onPress={() => setShowSubtitleMenu(!showSubtitleMenu)}
                            >
                                <Text style={styles.pillButtonText}>💬 Subtitles</Text>
                            </TouchableOpacity>
                            {showSubtitleMenu && (
                                <View style={styles.popupMenu}>
                                    <Text style={styles.popupMenuHeader}>Subtitles</Text>
                                    <TouchableOpacity
                                        style={[styles.popupMenuItem, selectedSubtitle === 'off' && styles.popupMenuItemActive]}
                                        onPress={() => { setSelectedSubtitle('off'); setShowSubtitleMenu(false); }}
                                    >
                                        <Text style={styles.popupMenuText}>Off</Text>
                                    </TouchableOpacity>
                                    {normalizedSubtitles.map(sub => (
                                        <TouchableOpacity
                                            key={sub.id || sub.language}
                                            style={[styles.popupMenuItem, selectedSubtitle === sub.language && styles.popupMenuItemActive]}
                                            onPress={() => { setSelectedSubtitle(sub.language); setShowSubtitleMenu(false); }}
                                        >
                                            <Text style={styles.popupMenuText}>{sub.label || sub.language}</Text>
                                        </TouchableOpacity>
                                    ))}
                                    {!isDirect && (
                                        <View style={{ paddingHorizontal: 10, paddingVertical: 8, borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.08)' }}>
                                            <Text style={styles.popupMenuHint}>
                                                💡 In embed mode, toggle 💬/CC inside the player frame for synchronous localized subtitles.
                                            </Text>
                                        </View>
                                    )}
                                </View>
                            )}
                        </View>
                    )}

                    {/* Audio.
                        A real switcher appears only when the source genuinely
                        carries more than one audio track (direct mode, via the
                        HLS manifest). Embed mode gets the truth instead of a
                        list of languages it cannot act on. */}
                    <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                        <TouchableOpacity
                            style={[
                                styles.pillButton,
                                (hasSubAndDubMirrors || (isDirect && availableAudioTracks.length > 1)) && styles.pillButtonActive
                            ]}
                            onPress={() => setShowDubMenu(!showDubMenu)}
                        >
                            <Text style={styles.pillButtonText}>
                                {hasSubAndDubMirrors
                                    ? (activeMirrorIdx === dubMirrorIdx ? '🎙️ DUB' : '🇯🇵 SUB')
                                    : (availableLanguageMirrors.length > 0
                                        ? '🎙️ Dubs'
                                        : (isDirect && availableAudioTracks.length > 1
                                            ? `🎙️ Audio (${availableAudioTracks.length})`
                                            : '🎙️ Dubs'))}
                            </Text>
                        </TouchableOpacity>
                        {showDubMenu && (
                            <View style={[styles.popupMenu, styles.audioPopupMenu]}>
                                <Text style={styles.popupMenuHeader}>Audio & Dubbing</Text>
                                <ScrollView style={{ maxHeight: 380 }}>
                                    {/* Active Audio State Box */}
                                    <View style={styles.audioActiveBox}>
                                        <Text style={styles.audioActiveLabel}>CURRENT AUDIO</Text>
                                        <Text style={styles.audioActiveValue}>
                                            {activeAudioState.label}
                                        </Text>
                                    </View>

                                    {/* Multi-Language Dubs List (AnimeSalt & Regional) */}
                                    {availableLanguageMirrors.length > 0 && (
                                        <>
                                            <Text style={styles.popupMenuSubheader}>Regional & Anime Voice Dubs</Text>
                                            {availableLanguageMirrors.map((m) => (
                                                <TouchableOpacity
                                                    key={m.originalIdx}
                                                    style={[styles.popupMenuItem, activeMirrorIdx === m.originalIdx && styles.popupMenuItemActive]}
                                                    onPress={() => selectLanguageMirror(m, m.originalIdx)}
                                                >
                                                    <Text style={[styles.popupMenuText, activeMirrorIdx === m.originalIdx && styles.popupMenuTextActive]}>
                                                        {activeMirrorIdx === m.originalIdx ? '▶ ' : ''}{m.flag ? `${m.flag} ` : ''}{m.label || m.languageName}
                                                    </Text>
                                                </TouchableOpacity>
                                            ))}
                                            <View style={styles.popupMenuDivider} />
                                        </>
                                    )}

                                    {/* Sub / Dub Quick Switcher (Anime & Series) */}
                                    {hasSubAndDubMirrors && (
                                        <>
                                            <Text style={styles.popupMenuSubheader}>Anime Audio Switcher</Text>
                                            <View style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 4, marginVertical: 4 }}>
                                                <TouchableOpacity
                                                    style={[styles.subDubPill, activeMirrorIdx === subMirrorIdx && styles.subDubPillActive]}
                                                    onPress={() => {
                                                        if (onSelectMirror) onSelectMirror(mirrorList[subMirrorIdx], subMirrorIdx);
                                                        setDubToast('🇯🇵 Audio: Japanese (Original)');
                                                        setTimeout(() => setDubToast(null), 3000);
                                                        setShowDubMenu(false);
                                                    }}
                                                >
                                                    <Text style={[styles.subDubPillText, activeMirrorIdx === subMirrorIdx && styles.subDubPillTextActive]}>
                                                        🇯🇵 Japanese (Sub)
                                                    </Text>
                                                </TouchableOpacity>
                                                <TouchableOpacity
                                                    style={[styles.subDubPill, activeMirrorIdx === dubMirrorIdx && styles.subDubPillActive]}
                                                    onPress={() => {
                                                        if (onSelectMirror) onSelectMirror(mirrorList[dubMirrorIdx], dubMirrorIdx);
                                                        setDubToast('🎙️ Audio: English DUB');
                                                        setTimeout(() => setDubToast(null), 3000);
                                                        setShowDubMenu(false);
                                                    }}
                                                >
                                                    <Text style={[styles.subDubPillText, activeMirrorIdx === dubMirrorIdx && styles.subDubPillTextActive]}>
                                                        🎙️ English Dub
                                                    </Text>
                                                </TouchableOpacity>
                                            </View>
                                            <View style={styles.popupMenuDivider} />
                                        </>
                                    )}

                                    {/* Native Embedded Audio Tracks in HLS/Direct */}
                                    {isDirect && availableAudioTracks.length > 1 && (
                                        <>
                                            <Text style={styles.popupMenuSubheader}>Audio Tracks</Text>
                                            {availableAudioTracks.map(t => (
                                                <TouchableOpacity
                                                    key={t.idx}
                                                    style={[styles.popupMenuItem, activeAudioIdx === t.idx && styles.popupMenuItemActive]}
                                                    onPress={() => {
                                                        selectAudioTrack(t.idx);
                                                        setShowDubMenu(false);
                                                    }}
                                                >
                                                    <Text style={[styles.popupMenuText, activeAudioIdx === t.idx && styles.popupMenuTextActive]}>
                                                        {activeAudioIdx === t.idx ? '▶ ' : ''}{t.label}
                                                    </Text>
                                                </TouchableOpacity>
                                            ))}
                                            <View style={styles.popupMenuDivider} />
                                        </>
                                    )}

                                    {/* Universal Voice Dub & Language Selector */}
                                    <Text style={styles.popupMenuSubheader}>🎙️ Select Audio Dub Language</Text>
                                    <Text style={styles.popupMenuHint}>
                                        Instant seamless audio track switching. Subtitles are automatically synchronized with your selected language.
                                    </Text>
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 6, paddingHorizontal: 4 }}>
                                        <TouchableOpacity
                                            key="native"
                                            style={[
                                                styles.subDubPill,
                                                activeAudioState.source === 'original' && styles.subDubPillActive,
                                                { marginBottom: 4 }
                                            ]}
                                            onPress={() => selectDubAudio('native')}
                                        >
                                            <Text style={[styles.subDubPillText, activeAudioState.source === 'original' && styles.subDubPillTextActive]}>
                                                🔊 Original{originalLanguage ? ` (${getLanguageLabel(originalLanguage)})` : ' (Default)'}
                                            </Text>
                                        </TouchableOpacity>
                                        {GLOBAL_WATCH_LANGUAGES.map((l) => {
                                            const isSelected = activeAudioState.source !== 'original' && activeAudioState.code === l.code;
                                            return (
                                                <TouchableOpacity
                                                    key={l.code}
                                                    style={[
                                                        styles.subDubPill,
                                                        isSelected && styles.subDubPillActive,
                                                        { marginBottom: 4 }
                                                    ]}
                                                    onPress={() => selectDubAudio(l.code)}
                                                >
                                                    <Text style={[styles.subDubPillText, isSelected && styles.subDubPillTextActive]}>
                                                        {l.flag} {l.label}
                                                    </Text>
                                                </TouchableOpacity>
                                            );
                                        })}
                                    </View>
                                </ScrollView>
                            </View>
                        )}
                    </View>

                    {/* Playback Source / Server Switcher (Desktop & Non-compact) */}
                    {mirrorList && mirrorList.length > 1 && (
                        <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                            <TouchableOpacity
                                style={[styles.pillButton, showServerMenu && styles.pillButtonActive]}
                                onPress={() => setShowServerMenu(!showServerMenu)}
                                accessibilityLabel="Switch playback source"
                            >
                                <Text style={styles.pillButtonText}>🔁 Source ({activeMirrorIdx + 1}/{mirrorList.length})</Text>
                            </TouchableOpacity>
                            {showServerMenu && (
                                <View style={[styles.popupMenu, { width: 230, right: 0 }]}>
                                    <Text style={styles.popupMenuHeader}>Playback Source</Text>
                                    <ScrollView style={{ maxHeight: 300 }}>
                                        {mirrorList.map((m, idx) => (
                                            <TouchableOpacity
                                                key={`${m.provider || 'src'}-${idx}`}
                                                style={[styles.popupMenuItem, activeMirrorIdx === idx && styles.popupMenuItemActive]}
                                                onPress={() => {
                                                    setShowServerMenu(false);
                                                    if (onSelectMirror) onSelectMirror(m, idx);
                                                }}
                                            >
                                                <Text style={[styles.popupMenuText, activeMirrorIdx === idx && styles.popupMenuTextActive]}>
                                                    {activeMirrorIdx === idx ? '▶ ' : ''}{m.label || m.sourceName || m.provider || `Source ${idx + 1}`}
                                                </Text>
                                            </TouchableOpacity>
                                        ))}
                                    </ScrollView>
                                </View>
                            )}
                        </View>
                    )}

                    {/* External player handoff — VLC and friends */}
                    {isDirect && streamUrl ? (
                        <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                            <TouchableOpacity
                                style={styles.pillButton}
                                onPress={() => setShowPlayerMenu(!showPlayerMenu)}
                            >
                                <Text style={styles.pillButtonText}>⏏ External</Text>
                            </TouchableOpacity>
                            {showPlayerMenu && (
                                <View style={styles.popupMenu}>
                                    <Text style={styles.popupMenuHeader}>Open in</Text>
                                    {playerApps.map((p) => (
                                        <TouchableOpacity
                                            key={p.id}
                                            style={styles.popupMenuItem}
                                            onPress={async () => {
                                                setShowPlayerMenu(false);
                                                const ok = await p.run(streamUrl, title);
                                                if (!ok) setPlayerHandoffFailed(true);
                                            }}
                                        >
                                            <Text style={styles.popupMenuText}>{p.label}</Text>
                                        </TouchableOpacity>
                                    ))}
                                    <TouchableOpacity
                                        style={styles.popupMenuItem}
                                        onPress={() => { setShowPlayerMenu(false); setShowPlayerMenu(false); }}
                                    >
                                        <Text style={[styles.popupMenuText, { color: COLORS.textMuted }]}>Cancel</Text>
                                    </TouchableOpacity>
                                </View>
                            )}
                        </View>
                    ) : null}

                    {/* Offline Media Download Button (Desktop View) */}
                    {streamUrl ? (
                        <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                            <TouchableOpacity
                                style={[styles.pillButton, showDownloadMenu && styles.pillButtonActive]}
                                onPress={() => setShowDownloadMenu(!showDownloadMenu)}
                                accessibilityLabel="Download video or audio for offline watching"
                            >
                                <Text style={styles.pillButtonText}>⬇ Download</Text>
                            </TouchableOpacity>
                        </View>
                    ) : null}
{/* Episodes Drawer */}
                    {seasons.length > 0 && width >= 520 && (
                        <TouchableOpacity
                            style={styles.pillButton}
                            onPress={() => setShowEpisodeDrawer(true)}
                        >
                            <Text style={styles.pillButtonText}>{width < 700 ? '📑 Ep' : '📑 Episodes'}</Text>
                        </TouchableOpacity>
                    )}
                </View>

                {/* Honest feedback when the browser took the fallback path, instead of
                    the old behaviour where a rejected requestFullscreen vanished into a
                    console.warn and the button just looked broken. */}
                {fullscreenNote ? (
                    <View style={styles.fullscreenNoteWrap} pointerEvents="none">
                        <Text style={styles.fullscreenNote}>{fullscreenNote}</Text>
                    </View>
                ) : null}
                {dubToast ? (
                    <View style={styles.fullscreenNoteWrap} pointerEvents="none">
                        <Text style={[styles.fullscreenNote, { backgroundColor: 'rgba(20, 20, 28, 0.95)', borderColor: COLORS.brand, borderWidth: 1 }]}>
                            {dubToast}
                        </Text>
                    </View>
                ) : null}
                {adBlockedToast ? (
                    <View style={styles.fullscreenNoteWrap} pointerEvents="none">
                        <Text style={[styles.fullscreenNote, { backgroundColor: 'rgba(15, 23, 42, 0.95)', borderColor: noAdsEnabled ? '#10B981' : '#EF4444', borderWidth: 1, shadowColor: noAdsEnabled ? '#10B981' : '#EF4444', shadowOpacity: 0.4, shadowRadius: 6 }]}>
                            {adBlockedToast}
                        </Text>
                    </View>
                ) : null}
                {viewModeToast ? (
                    <View style={styles.fullscreenNoteWrap} pointerEvents="none">
                        <Text style={[styles.fullscreenNote, { backgroundColor: 'rgba(20, 20, 28, 0.95)', borderColor: 'rgba(255, 255, 255, 0.35)', borderWidth: 1 }]}>
                            {viewModeToast}
                        </Text>
                    </View>
                ) : null}
            </View>

            {/* AdShield Sandbox Helper Line — allows user to bypass sandbox if embed stalls, then toggle back on */}
            {!isDirect && !adHelperDismissed && (
                <View
                    style={[
                        styles.adShieldHelperBar,
                        !noAdsEnabled && styles.adShieldHelperBarOff
                    ]}
                    pointerEvents="box-none"
                >
                    <View style={styles.adShieldHelperLeft}>
                        <Text style={styles.adShieldHelperText}>
                            {noAdsEnabled
                                ? "🛡️ AdShield Active — Popups, popunders & ad redirects guarded."
                                : "⚠️ AdShield OFF — Third-party links and popups allowed."}
                        </Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <TouchableOpacity
                            style={[
                                styles.adShieldHelperBtn,
                                !noAdsEnabled && styles.adShieldHelperBtnOn
                            ]}
                            onPress={handleToggleNoAds}
                            activeOpacity={0.8}
                        >
                            <Text style={styles.adShieldHelperBtnText}>
                                {noAdsEnabled ? 'Pause AdShield' : 'Enable AdShield'}
                            </Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={styles.adShieldHelperDismissBtn}
                            onPress={() => setAdHelperDismissed(true)}
                            accessibilityLabel="Dismiss notice"
                        >
                            <Text style={styles.adShieldHelperDismissText}>✕</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            )}

            {/* Loading line — sits directly under the title bar so a slow provider is
                never a silent black rectangle. It carries the switcher with it,
                so the user can bail to another server without waiting out the
                timeout or going back to the title bar. */}
            {loadBarVisible ? (
                <View style={styles.loadStatusBar} pointerEvents="box-none">
                    <View style={styles.loadStatusLeft}>
                        {isLoadingContent ? <ActivityIndicator size="small" color={COLORS.brand} /> : null}
                        <Text style={styles.loadStatusText} numberOfLines={1}>
                            {isLoadingContent
                                ? `Optimizing HD stream… ${loadSeconds}s`
                                : 'HD Stream Ready'}
                        </Text>
                    </View>
                </View>
            ) : null}

            {/* Failover bar. Shown when the active server ran out of time or
                every server in the list has already failed, so the user gets
                the two honest choices instead of a silent black rectangle. */}
            {embedState === 'stalled' && !isDirect ? (
                <View style={styles.failoverBar} pointerEvents="box-none">
                    <Text style={styles.failoverText} numberOfLines={2}>
                        This server is not responding.
                    </Text>
                    <TouchableOpacity
                        style={styles.failoverBtn}
                        onPress={keepWaiting}
                        accessibilityLabel="Keep waiting for this server"
                    >
                        <Text style={styles.failoverBtnText}>Keep waiting</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                        style={styles.failoverBtn}
                        onPress={openServerPicker}
                        accessibilityLabel="Choose another server"
                    >
                        <Text style={styles.failoverBtnText}>Change server</Text>
                    </TouchableOpacity>
                </View>
            ) : null}

            {(notice || playerHandoffFailed) && noticeVisible ? (
                <View style={styles.noticeBar} pointerEvents="none">
                    <View style={styles.noticePill}>
                        <Text style={styles.noticeText}>
                            {playerHandoffFailed
                                ? "Couldn't find a player app for this stream."
                                : 'Provider player · no direct stream available'}
                        </Text>
                    </View>
                </View>
            ) : null}

            {/* Transport controls — only meaningful when we own the decode.
                A cross-origin iframe keeps its own controls. */}
            {isDirect && (
                <View
                    style={[
                        styles.controlsOverlay,
                        controlsVisible ? styles.controlsOverlayVisible : styles.controlsOverlayHidden
                    ]}
                >
                    {/* Center Action Controls */}
                    <View style={styles.centerControlArea}>
                        {isBuffering ? (
                            <ActivityIndicator size="large" color={COLORS.brand} style={{ transform: [{ scale: 1.5 }] }} />
                        ) : (
                            <View style={styles.centerButtonRow}>
                                <TouchableOpacity
                                    style={styles.skipButton}
                                    onPress={() => seekRelative(-10)}
                                    accessibilityLabel="Rewind 10 seconds"
                                >
                                    <Text style={styles.skipButtonText}>↺ 10</Text>
                                </TouchableOpacity>

                                <TouchableOpacity
                                    style={styles.playPauseButton}
                                    onPress={togglePlay}
                                    accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
                                >
                                    <Text style={styles.playPauseIcon}>
                                        {isPlaying ? '❚❚' : '▶'}
                                    </Text>
                                </TouchableOpacity>

                                <TouchableOpacity
                                    style={styles.skipButton}
                                    onPress={() => seekRelative(10)}
                                    accessibilityLabel="Fast forward 10 seconds"
                                >
                                    <Text style={styles.skipButtonText}>10 ↻</Text>
                                </TouchableOpacity>
                            </View>
                        )}
                    </View>

                    {/* Bottom Control Bar */}
                    <View style={styles.bottomControlBar}>
                        {/* Interactive Scrubber Bar */}
                        <div
                            style={{
                                width: '100%',
                                height: 24,
                                position: 'relative',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                            }}
                            onClick={handleScrub}
                            onMouseMove={handleScrubHover}
                            onMouseLeave={() => { setHoverTime(null); setHoverPos(null); }}
                        >
                            {/* Track background */}
                            <div style={{
                                width: '100%',
                                height: 4,
                                backgroundColor: 'rgba(255, 255, 255, 0.25)',
                                borderRadius: 2,
                                position: 'relative',
                            }}>
                                {/* Buffered Bar */}
                                <div style={{
                                    position: 'absolute',
                                    left: 0,
                                    top: 0,
                                    bottom: 0,
                                    width: `${duration > 0 ? (buffered / duration) * 100 : 0}%`,
                                    backgroundColor: 'rgba(255, 255, 255, 0.4)',
                                    borderRadius: 2,
                                }} />

                                {/* Played Progress Bar */}
                                <div style={{
                                    position: 'absolute',
                                    left: 0,
                                    top: 0,
                                    bottom: 0,
                                    width: `${isLive || !isFinite(duration) || duration <= 0 ? 100 : (duration > 0 ? (currentTime / duration) * 100 : 0)}%`,
                                    backgroundColor: COLORS.brand,
                                    borderRadius: 2,
                                }}>
                                    {/* Thumb Handle */}
                                    <div style={{
                                        position: 'absolute',
                                        right: -6,
                                        top: -4,
                                        width: 12,
                                        height: 12,
                                        borderRadius: '50%',
                                        backgroundColor: '#FFFFFF',
                                        boxShadow: '0 0 6px rgba(0, 0, 0, 0.8)',
                                    }} />
                                </div>
                            </div>

                            {/* Hover Tooltip */}
                            {hoverTime !== null && hoverPos !== null && (
                                <div style={{
                                    position: 'absolute',
                                    left: `${hoverPos}%`,
                                    transform: 'translateX(-50%)',
                                    bottom: 22,
                                    backgroundColor: 'rgba(20, 20, 20, 0.95)',
                                    color: '#FFFFFF',
                                    padding: '3px 8px',
                                    borderRadius: 4,
                                    fontSize: 11,
                                    fontWeight: 'bold',
                                    pointerEvents: 'none',
                                    border: '1px solid rgba(255, 255, 255, 0.2)',
                                }}>
                                    {formatTime(hoverTime)}
                                </div>
                            )}
                        </div>

                        {/* Controls Bottom Row */}
                        <View style={styles.bottomControlsRow}>
                            <View style={styles.bottomLeftControls}>
                                <TouchableOpacity onPress={togglePlay} style={styles.iconBtn}>
                                    <Text style={styles.iconBtnText}>{isPlaying ? '❚❚' : '▶'}</Text>
                                </TouchableOpacity>

                                <TouchableOpacity onPress={toggleMute} style={styles.iconBtn}>
                                    <Text style={styles.iconBtnText}>{isMuted ? '🔇' : volume > 0.5 ? '🔊' : '🔉'}</Text>
                                </TouchableOpacity>

                                {/* Volume Slider */}
                                <div style={{ width: 70, display: 'flex', alignItems: 'center', marginRight: 12 }}>
                                    <input
                                        type="range"
                                        min="0"
                                        max="1"
                                        step="0.05"
                                        value={isMuted ? 0 : volume}
                                        onChange={(e) => handleVolumeChange(parseFloat(e.target.value))}
                                        style={{ width: '100%', accentColor: COLORS.brand, cursor: 'pointer' }}
                                    />
                                </div>

                                <Text style={styles.timeDisplay}>
                                    {isLive || !isFinite(duration) || duration <= 0 ? '🔴 LIVE' : `${formatTime(currentTime)} / ${formatTime(duration)}`}
                                </Text>
                            </View>

                            <View style={styles.bottomRightControls}>
                                {/* Playback Speed Selector */}
                                <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                                    <TouchableOpacity
                                        style={styles.textOptionBtn}
                                        onPress={() => setShowSpeedMenu(!showSpeedMenu)}
                                    >
                                        <Text style={styles.textOptionBtnText}>{playbackRate}x</Text>
                                    </TouchableOpacity>
                                    {showSpeedMenu && (
                                        <View style={[styles.popupMenu, { bottom: 40, right: 0 }]}>
                                            <Text style={styles.popupMenuHeader}>Playback Speed</Text>
                                            {[0.5, 0.75, 1.0, 1.25, 1.5, 2.0].map(rate => (
                                                <TouchableOpacity
                                                    key={rate}
                                                    style={[styles.popupMenuItem, playbackRate === rate && styles.popupMenuItemActive]}
                                                    onPress={() => handleSetRate(rate)}
                                                >
                                                    <Text style={[styles.popupMenuText, playbackRate === rate && styles.popupMenuTextActive]}>
                                                        {rate === 1 ? '1.0x (Normal)' : `${rate}x`}
                                                    </Text>
                                                </TouchableOpacity>
                                            ))}
                                        </View>
                                    )}
                                </View>

                                {/* Quality Selector */}
                                {qualityLevels.length > 0 && (
                                    <View style={[{ position: 'relative' }, isCompactTopBar && { display: 'none' }]}>
                                        <TouchableOpacity
                                            style={styles.textOptionBtn}
                                            onPress={() => setShowQualityMenu(!showQualityMenu)}
                                        >
                                            <Text style={styles.textOptionBtnText}>
                                                {activeQualityIdx === -1 ? 'Auto' : `${qualityLevels[activeQualityIdx]?.height}p`}
                                            </Text>
                                        </TouchableOpacity>
                                        {showQualityMenu && (
                                            <View style={[styles.popupMenu, { bottom: 40, right: 0 }]}>
                                                <Text style={styles.popupMenuHeader}>Quality</Text>
                                                <TouchableOpacity
                                                    style={[styles.popupMenuItem, activeQualityIdx === -1 && styles.popupMenuItemActive]}
                                                    onPress={() => handleSetQuality(-1)}
                                                >
                                                    <Text style={[styles.popupMenuText, activeQualityIdx === -1 && styles.popupMenuTextActive]}>
                                                        Auto (Adaptive)
                                                    </Text>
                                                </TouchableOpacity>
                                                {qualityLevels.map(lvl => (
                                                    <TouchableOpacity
                                                        key={lvl.idx}
                                                        style={[styles.popupMenuItem, activeQualityIdx === lvl.idx && styles.popupMenuItemActive]}
                                                        onPress={() => handleSetQuality(lvl.idx)}
                                                    >
                                                        <Text style={[styles.popupMenuText, activeQualityIdx === lvl.idx && styles.popupMenuTextActive]}>
                                                            {lvl.label}
                                                        </Text>
                                                    </TouchableOpacity>
                                                ))}
                                            </View>
                                        )}
                                    </View>
                                )}

                                {/* Next Episode Button */}
                                {hasNextEp && (
                                    <TouchableOpacity
                                        style={styles.nextEpBtn}
                                        onPress={onNextEpisode}
                                    >
                                        <Text style={styles.nextEpBtnText}>Next Ep ⏭</Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                        </View>
                    </View>
                </View>
            )}
            {/* Netflix-Style Binge Watch Next Episode Countdown Card */}
            {showBingeCard && nextEpObj && (
                <View style={styles.bingeCard}>
                    <View style={styles.bingeHeaderRow}>
                        <Text style={styles.bingeTag}>NEXT EPISODE IN {bingeCountdown}s</Text>
                        <TouchableOpacity onPress={() => { setShowBingeCard(false); setBingeDismissed(true); }}>
                            <Text style={styles.bingeDismissText}>✕</Text>
                        </TouchableOpacity>
                    </View>
                    <Text style={styles.bingeTitle} numberOfLines={1}>
                        S{nextEpObj.season_number || season}:E{nextEpObj.episode_number} - {nextEpObj.name || 'Next Episode'}
                    </Text>
                    <View style={styles.bingeBtnRow}>
                        <TouchableOpacity
                            style={styles.bingePlayNowBtn}
                            onPress={() => {
                                setShowBingeCard(false);
                                if (onNextEpisode) onNextEpisode();
                            }}
                        >
                            <Text style={styles.bingePlayNowText}>▶ Play Now</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={styles.bingeCreditsBtn}
                            onPress={() => {
                                setShowBingeCard(false);
                                setBingeDismissed(true);
                            }}
                        >
                            <Text style={styles.bingeCreditsText}>Watch Credits</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        width: '100%',
        height: '100%',
        backgroundColor: '#000000',
        position: 'relative',
        overflow: 'hidden',
    },
    playbackContainer: {
        width: '100%',
        height: '100%',
        backgroundColor: '#000000',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        overflow: 'hidden',
    },
    containerFullscreen: {
        /* position:fixed is the point of this rule — the player normally sits inside
           several overflow:hidden navigation wrappers, so 100vw/100vh alone would be
           clipped. This is the fallback for browsers with no fullscreen API (iPhone). */
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: '100vw',
        height: '100dvh',
        zIndex: 9999,
    },
    controlsOverlay: {
        ...StyleSheet.absoluteFillObject,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
        justifyContent: 'space-between',
        padding: 20,
        transition: 'opacity 0.3s ease',
        zIndex: 10,
    },
    controlsOverlayVisible: {
        opacity: 1,
        pointerEvents: 'auto',
    },
    controlsOverlayHidden: {
        opacity: 0,
        pointerEvents: 'none',
    },
    failoverBar: {
        position: 'absolute',
        top: 60,
        left: 16,
        right: 16,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(20, 20, 24, 0.96)',
        borderRadius: 8,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.2)',
        paddingVertical: 10,
        paddingHorizontal: 14,
        zIndex: 35,
        boxShadow: '0 4px 20px rgba(0, 0, 0, 0.6)',
    },
    failoverText: { color: '#E6E6EC', fontSize: 13, flex: 1 },
    failoverBtn: {
        backgroundColor: COLORS.brand,
        borderRadius: 6,
        paddingHorizontal: 14,
        paddingVertical: 8,
        marginLeft: 8,
    },
    failoverBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },

    // Slim line under the title bar. Deliberately not the failover bar: that
    // one is a modal-looking block that only appears on timeout, and it sits at
    // top:60 which collides with this. This is the "still working on it" line.
    loadStatusBar: {
        position: 'absolute',
        top: 56,
        left: 12,
        right: 12,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        backgroundColor: 'rgba(16, 16, 20, 0.92)',
        borderRadius: 8,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.14)',
        paddingVertical: 7,
        paddingLeft: 12,
        paddingRight: 7,
        zIndex: 30,
    },
    loadStatusLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        minWidth: 0,
        marginRight: 10,
    },
    loadStatusText: {
        color: '#E6E6EC',
        fontSize: 12,
        fontWeight: '600',
        marginLeft: 8,
        flexShrink: 1,
    },
    loadStatusMenuWrap: {
        position: 'relative',
        flexShrink: 0,
    },
    loadStatusBtn: {
        backgroundColor: COLORS.brand,
        borderRadius: 6,
        paddingHorizontal: 12,
        paddingVertical: 6,
    },
    loadStatusBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
    noticeBar: {
        position: 'absolute',
        top: 10,
        left: 0,
        right: 0,
        alignItems: 'center',
        zIndex: 25,
    },
    // A small pill rather than a full-width black bar. The old version spanned
    // the whole player and read as a broken subtitle track.
    noticePill: {
        backgroundColor: 'rgba(14, 14, 18, 0.72)',
        borderRadius: 999,
        paddingVertical: 5,
        paddingHorizontal: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255,255,255,0.14)',
    },
    noticeText: {
        color: '#B9B9C4',
        fontSize: 11,
        lineHeight: 15,
    },
    topControlBar: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 35,
        backgroundColor: 'rgba(10, 10, 14, 0.88)',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: Platform.OS === 'web' ? 'max(12px, env(safe-area-inset-left, 12px))' : 12,
        paddingTop: Platform.OS === 'web' ? 'max(10px, env(safe-area-inset-top, 10px))' : 10,
        paddingBottom: 8,
        transition: 'transform 0.32s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.32s ease',
    },
    topControlBarVisible: {
        transform: [{ translateY: 0 }],
        opacity: 1,
    },
    topControlBarHidden: {
        transform: [{ translateY: -70 }],
        opacity: 0,
    },
    topTriggerZone: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: 52,
        zIndex: 34,
        alignItems: 'center',
        justifyContent: 'flex-start',
        paddingTop: 8,
    },
    minimizedPill: {
        backgroundColor: 'rgba(15, 16, 23, 0.78)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.22)',
        borderRadius: 20,
        paddingHorizontal: 14,
        paddingVertical: 6,
        backdropFilter: 'blur(8px)',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.5,
        shadowRadius: 6,
        elevation: 6,
    },
    minimizedPillText: {
        color: 'rgba(255, 255, 255, 0.95)',
        fontSize: 12,
        fontWeight: '700',
        letterSpacing: 0.4,
    },
    cursorHidden: {
        cursor: 'none',
    },
    backBtn: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        backgroundColor: 'rgba(20, 20, 20, 0.75)',
        borderRadius: 6,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.15)',
    },
    backBtnText: {
        color: '#FFFFFF',
        fontSize: 14,
        fontWeight: '700',
    },
    titleInfo: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 10,
        gap: 6,
        overflow: 'hidden',
    },
    titleText: {
        color: '#FFFFFF',
        fontSize: 16,
        fontWeight: '800',
        textShadowColor: 'rgba(0,0,0,0.8)',
        textShadowOffset: { width: 0, height: 1 },
        textShadowRadius: 4,
        flexShrink: 1,
    },
    episodeBadge: {
        color: COLORS.brand,
        backgroundColor: 'rgba(229, 9, 20, 0.15)',
        borderColor: 'rgba(229, 9, 20, 0.4)',
        borderWidth: 1,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 4,
        fontSize: 12,
        fontWeight: '800',
    },
    noAdsToggleBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 5,
        alignSelf: 'center',
        borderWidth: 1,
        gap: 4,
    },
    noAdsToggleBtnOn: {
        backgroundColor: 'rgba(16, 185, 129, 0.22)',
        borderColor: '#10B981',
    },
    noAdsToggleBtnOff: {
        backgroundColor: 'rgba(239, 68, 68, 0.18)',
        borderColor: 'rgba(239, 68, 68, 0.5)',
    },
    noAdsToggleIcon: {
        fontSize: 10,
    },
    noAdsToggleText: {
        fontSize: 10,
        fontWeight: '700',
        letterSpacing: 0.3,
    },
    noAdsToggleTextOn: {
        color: '#34D399',
    },
    noAdsToggleTextOff: {
        color: '#FCA5A5',
    },
    blockedBadge: {
        backgroundColor: '#10B981',
        borderRadius: 8,
        paddingHorizontal: 5,
        paddingVertical: 1,
        marginLeft: 2,
    },
    blockedBadgeText: {
        color: '#000000',
        fontSize: 9,
        fontWeight: '900',
    },
    fullscreenNoteWrap: {
        position: 'absolute',
        top: 64,
        left: 16,
        right: 16,
        alignItems: 'center',
        zIndex: 20,
    },
    fullscreenNote: {
        color: '#ffffff',
        backgroundColor: 'rgba(20, 20, 24, 0.92)',
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
        fontSize: 12,
        overflow: 'hidden',
    },
    topRightControls: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        /* Never let the title squeeze these controls — this is what collapsed
           the fullscreen button to a sliver. */
        flexShrink: 0,
        marginLeft: 8,
    },
    pillButton: {
        backgroundColor: 'rgba(20, 20, 20, 0.75)',
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.15)',
        flexShrink: 0,
    },
    pillButtonActive: {
        borderColor: COLORS.brand,
        backgroundColor: 'rgba(229, 9, 20, 0.25)',
    },
    pillButtonText: {
        color: '#FFFFFF',
        fontSize: 12,
        fontWeight: '700',
    },
    popupMenu: {
        position: 'absolute',
        top: 40,
        right: 0,
        width: 200,
        backgroundColor: 'rgba(20, 20, 20, 0.95)',
        borderRadius: 8,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.15)',
        padding: 8,
        zIndex: 50,
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.6)',
    },
    audioPopupMenu: {
        width: 290,
        maxWidth: '92vw',
        maxHeight: 400,
    },
    audioActiveBox: {
        backgroundColor: 'rgba(255, 255, 255, 0.06)',
        borderRadius: 6,
        padding: 8,
        marginVertical: 4,
        borderLeftWidth: 3,
        borderLeftColor: COLORS.brand,
    },
    audioActiveLabel: {
        color: '#8A8A98',
        fontSize: 9,
        fontWeight: '800',
        letterSpacing: 0.5,
    },
    audioActiveValue: {
        color: '#FFFFFF',
        fontSize: 12,
        fontWeight: '700',
        marginTop: 2,
    },
    subDubPill: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.15)',
        minWidth: 80,
    },
    subDubPillActive: {
        backgroundColor: 'rgba(229, 9, 20, 0.25)',
        borderColor: COLORS.brand,
    },
    subDubPillText: {
        color: '#CCCCCC',
        fontSize: 11,
        fontWeight: '700',
    },
    subDubPillTextActive: {
        color: '#FFFFFF',
        fontWeight: '800',
    },
    popupMenuSubheader: {
        color: '#8A8A98',
        fontSize: 10,
        fontWeight: '700',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
        paddingHorizontal: 8,
        paddingTop: 8,
        paddingBottom: 3,
    },
    dubAudioDownloadItem: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 4,
        backgroundColor: 'rgba(255, 255, 255, 0.05)',
        marginVertical: 3,
    },
    dubAudioDownloadItemLabel: {
        color: '#E0E0E0',
        fontSize: 11,
        fontWeight: '600',
    },
    dubAudioDownloadBadge: {
        color: '#60A5FA',
        fontSize: 10,
        fontWeight: '700',
        backgroundColor: 'rgba(59, 130, 246, 0.18)',
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 3,
    },
    audioChipRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
        paddingHorizontal: 4,
        marginVertical: 4,
    },
    audioChip: {
        paddingVertical: 5,
        paddingHorizontal: 8,
        borderRadius: 4,
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.12)',
    },
    audioChipActive: {
        backgroundColor: 'rgba(229, 9, 20, 0.25)',
        borderColor: COLORS.brand,
    },
    audioChipText: {
        color: '#CCCCCC',
        fontSize: 11,
        fontWeight: '600',
    },
    audioChipTextActive: {
        color: '#FFFFFF',
        fontWeight: '800',
    },
    popupMenuDivider: {
        height: 1,
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        marginVertical: 6,
    },
    popupMenuHint: {
        color: '#8A8A98',
        fontSize: 10,
        fontStyle: 'italic',
        paddingHorizontal: 8,
        paddingVertical: 4,
        lineHeight: 14,
    },
    embedAudioInfoBox: {
        backgroundColor: 'rgba(255, 255, 255, 0.04)',
        borderRadius: 6,
        padding: 10,
        marginVertical: 6,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.08)',
    },
    embedAudioInfoTitle: {
        color: '#F59E0B',
        fontSize: 11,
        fontWeight: '800',
        marginBottom: 4,
    },
    embedAudioInfoText: {
        color: '#CCCCCC',
        fontSize: 11,
        lineHeight: 16,
        marginBottom: 6,
    },
    embedAudioTip: {
        color: '#9CA3AF',
        fontSize: 10,
        lineHeight: 15,
        marginTop: 4,
    },
    popupMenuHeader: {
        color: COLORS.textMuted,
        fontSize: 11,
        fontWeight: '700',
        textTransform: 'uppercase',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderBottomWidth: 1,
        borderBottomColor: 'rgba(255, 255, 255, 0.1)',
        marginBottom: 4,
    },
    popupMenuItem: {
        paddingVertical: 8,
        paddingHorizontal: 8,
        borderRadius: 4,
    },
    popupMenuItemActive: {
        backgroundColor: 'rgba(229, 9, 20, 0.25)',
    },
    popupMenuText: {
        color: COLORS.textSecondary,
        fontSize: 12,
        fontWeight: '600',
    },
    popupMenuTextActive: {
        color: '#FFFFFF',
        fontWeight: '800',
    },
    centerControlArea: {
        alignItems: 'center',
        justifyContent: 'center',
    },
    centerButtonRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 36,
    },
    skipButton: {
        width: 52,
        height: 52,
        borderRadius: 26,
        backgroundColor: 'rgba(20, 20, 20, 0.65)',
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.15)',
    },
    skipButtonText: {
        color: '#FFFFFF',
        fontSize: 13,
        fontWeight: '800',
    },
    playPauseButton: {
        width: 72,
        height: 72,
        borderRadius: 36,
        backgroundColor: COLORS.brand,
        alignItems: 'center',
        justifyContent: 'center',
        boxShadow: '0 4px 20px rgba(229, 9, 20, 0.6)',
    },
    playPauseIcon: {
        color: '#FFFFFF',
        fontSize: 26,
        fontWeight: '900',
        marginLeft: 2,
    },
    bottomControlBar: {
        paddingHorizontal: 8,
        paddingBottom: 8,
    },
    bottomControlsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 6,
    },
    bottomLeftControls: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    bottomRightControls: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    iconBtn: {
        /* Explicit size + flexShrink:0. Without these the button collapses to a
           few pixels wide inside topRightControls whenever the title is long —
           it was rendering, but crushed to an untappable sliver. */
        width: 36,
        height: 36,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
    },
    iconBtnText: {
        color: '#FFFFFF',
        fontSize: 16,
        lineHeight: 20,
        textAlign: 'center',
    },
    timeDisplay: {
        color: '#CCCCCC',
        fontSize: 12,
        fontWeight: '600',
        marginLeft: 6,
    },
    textOptionBtn: {
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
    },
    textOptionBtnText: {
        color: '#FFFFFF',
        fontSize: 11,
        fontWeight: '700',
    },
    nextEpBtn: {
        backgroundColor: COLORS.brand,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 4,
    },
    nextEpBtnText: {
        color: '#FFFFFF',
        fontSize: 11,
        fontWeight: '800',
    },
    downloadModalBackdrop: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.78)',
        justifyContent: 'center',
        alignItems: 'center',
        zIndex: 120,
        padding: 16,
    },
    downloadModalBackdropTap: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
    },
    downloadModalCard: {
        width: '100%',
        maxWidth: 480,
        maxHeight: '88%',
        backgroundColor: 'rgba(20, 20, 24, 0.98)',
        borderRadius: 14,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.16)',
        boxShadow: '0 16px 40px rgba(0, 0, 0, 0.85)',
        overflow: 'hidden',
    },
    downloadModalHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 20,
        paddingVertical: 16,
        borderBottomWidth: 1,
        borderBottomColor: 'rgba(255, 255, 255, 0.1)',
    },
    downloadModalTitle: {
        color: '#FFFFFF',
        fontSize: 16,
        fontWeight: '800',
    },
    downloadModalSubtitle: {
        color: COLORS.textMuted,
        fontSize: 12,
        fontWeight: '600',
        marginTop: 2,
    },
    downloadModalBody: {
        paddingHorizontal: 16,
        paddingTop: 12,
    },
    downloadModalItem: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(255, 255, 255, 0.05)',
        borderRadius: 10,
        padding: 12,
        marginVertical: 5,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.08)',
    },
    downloadModalIconBox: {
        width: 42,
        height: 42,
        borderRadius: 8,
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
        justifyContent: 'center',
        alignItems: 'center',
        marginRight: 14,
    },
    downloadModalHeading: {
        color: '#FFFFFF',
        fontSize: 14,
        fontWeight: '700',
    },
    downloadModalDesc: {
        color: '#9CA3AF',
        fontSize: 11,
        marginTop: 2,
        lineHeight: 15,
    },
    downloadTipCard: {
        backgroundColor: 'rgba(30, 58, 138, 0.25)',
        borderRadius: 10,
        padding: 14,
        marginTop: 10,
        borderWidth: 1,
        borderColor: 'rgba(59, 130, 246, 0.4)',
    },
    downloadTipHeading: {
        color: '#93C5FD',
        fontSize: 12,
        fontWeight: '700',
        marginBottom: 4,
    },
    downloadTipText: {
        color: '#CBD5E1',
        fontSize: 11,
        lineHeight: 16,
    },
    episodeDrawer: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        width: 340,
        backgroundColor: 'rgba(15, 15, 15, 0.96)',
        backdropFilter: 'blur(16px)',
        zIndex: 100,
        borderLeftWidth: 1,
        borderLeftColor: 'rgba(255, 255, 255, 0.12)',
        display: 'flex',
        flexDirection: 'column',
    },
    drawerHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: 16,
        borderBottomWidth: 1,
        borderBottomColor: 'rgba(255, 255, 255, 0.1)',
    },
    drawerTitle: {
        color: '#FFFFFF',
        fontSize: 16,
        fontWeight: '800',
    },
    drawerCloseBtn: {
        padding: 6,
    },
    drawerCloseText: {
        color: COLORS.textMuted,
        fontSize: 18,
        fontWeight: '700',
    },
    drawerSeasonTabs: {
        flexDirection: 'row',
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
        borderBottomWidth: 1,
        borderBottomColor: 'rgba(255, 255, 255, 0.08)',
    },
    drawerSeasonTab: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
    },
    drawerSeasonTabActive: {
        backgroundColor: COLORS.brand,
    },
    drawerSeasonTabText: {
        color: COLORS.textSecondary,
        fontSize: 12,
        fontWeight: '700',
    },
    drawerSeasonTabTextActive: {
        color: '#FFFFFF',
    },
    drawerEpisodeList: {
        flex: 1,
        padding: 12,
    },
    drawerEmpty: {
        color: COLORS.textMuted,
        fontSize: 12,
        paddingVertical: 18,
        textAlign: 'center',
    },
    drawerEpCard: {
        flexDirection: 'row',
        alignItems: 'center',
        padding: 12,
        borderRadius: 8,
        backgroundColor: 'rgba(255, 255, 255, 0.04)',
        marginBottom: 8,
        borderWidth: 1,
        borderColor: 'transparent',
    },
    drawerEpCardActive: {
        borderColor: COLORS.brand,
        backgroundColor: 'rgba(229, 9, 20, 0.12)',
    },
    drawerEpBadge: {
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
    },
    drawerEpBadgeText: {
        color: '#FFFFFF',
        fontSize: 11,
        fontWeight: '800',
    },
    drawerEpName: {
        color: '#FFFFFF',
        fontSize: 13,
        fontWeight: '700',
    },
    drawerEpOverview: {
        color: COLORS.textMuted,
        fontSize: 11,
        marginTop: 2,
    },
    nowPlayingText: {
        color: COLORS.brand,
        fontSize: 11,
        fontWeight: '800',
    },
    bingeCard: {
        position: 'absolute',
        bottom: 80,
        right: 24,
        width: 300,
        backgroundColor: 'rgba(15, 15, 15, 0.95)',
        borderRadius: 8,
        padding: 16,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.2)',
        zIndex: 50,
        boxShadow: '0 8px 30px rgba(0, 0, 0, 0.7)',
    },
    bingeHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 6,
    },
    bingeTag: {
        color: COLORS.brand,
        fontSize: 11,
        fontWeight: '800',
        letterSpacing: 0.5,
    },
    bingeDismissText: {
        color: COLORS.textMuted,
        fontSize: 14,
        fontWeight: '700',
    },
    bingeTitle: {
        color: '#FFFFFF',
        fontSize: 13,
        fontWeight: '700',
        marginBottom: 12,
    },
    bingeBtnRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    bingePlayNowBtn: {
        flex: 1,
        backgroundColor: COLORS.brand,
        paddingVertical: 8,
        borderRadius: 4,
        alignItems: 'center',
    },
    bingePlayNowText: {
        color: '#FFFFFF',
        fontSize: 12,
        fontWeight: '800',
    },
    bingeCreditsBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 4,
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
    },
    bingeCreditsText: {
        color: COLORS.textSecondary,
        fontSize: 11,
        fontWeight: '600',
    },
    adShieldHelperBar: {
        position: 'absolute',
        top: 56,
        left: 12,
        right: 12,
        zIndex: 45,
        backgroundColor: 'rgba(15, 23, 42, 0.94)',
        borderRadius: 8,
        borderWidth: 1,
        borderColor: 'rgba(234, 179, 8, 0.5)',
        paddingVertical: 6,
        paddingHorizontal: 12,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 8,
    },
    adShieldHelperBarOff: {
        borderColor: 'rgba(16, 185, 129, 0.5)',
        backgroundColor: 'rgba(6, 78, 59, 0.94)',
    },
    adShieldHelperLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        minWidth: 200,
        gap: 6,
    },
    adShieldHelperText: {
        color: '#F9FAFB',
        fontSize: 12,
        fontWeight: '600',
        lineHeight: 16,
    },
    adShieldHelperBtn: {
        backgroundColor: '#EAB308',
        paddingVertical: 5,
        paddingHorizontal: 12,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    adShieldHelperBtnOn: {
        backgroundColor: '#10B981',
    },
    adShieldHelperBtnText: {
        color: '#000000',
        fontSize: 11,
        fontWeight: '800',
    },
    adShieldHelperDismissBtn: {
        padding: 4,
        marginLeft: 4,
    },
    adShieldHelperDismissText: {
        color: '#9CA3AF',
        fontSize: 14,
        fontWeight: '700',
    },
});
