/**
 * ShadowStream AdShield — Ultra-Strict Popup, Popunder, and Third-Party Link Interceptor.
 *
 * Protects users while playing movies and TV shows by:
 *   1. User-controlled "No Ads" mode (ON by default).
 *   2. Overriding `window.open` to block and close unauthorized popup/popunder windows.
 *   3. Guarding `HTMLAnchorElement.prototype.click` to block hidden programmatic ad clicks.
 *   4. Guarding `EventTarget.prototype.dispatchEvent` to prevent synthetic ad click triggering.
 *   5. Global capture-phase click and auxclick interception to prevent invisible transparent overlay clickjacking.
 *   6. Guarding top-level window navigation against hostile ad redirects.
 *   7. Disarming background iframe blur/focus stealing popunders.
 *   8. Real-time event broadcasting to update player HUD badges and blocked counters.
 */

const STORAGE_KEY = 'no_ads_mode_v3';

function readStoredPreference() {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            // Clear legacy keys that defaulted AdShield ON globally so browsing
            // resets cleanly to OFF (auto-enabled only while streaming in Player).
            try {
                window.localStorage.removeItem('no_ads_mode');
            } catch (_) {}
            const val = window.localStorage.getItem(STORAGE_KEY);
            if (val !== null) return val === 'true' || val === '1';
        }
    } catch (_) {}
    return false; // Default OFF while browsing so site/app ads earn revenue; auto-enabled on stream start
}

function writeStoredPreference(val) {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.setItem(STORAGE_KEY, String(val));
        }
    } catch (_) {}
}

/** First-party origins and trusted metadata/CDN hosts allowed for top-level navigation and links. */
const FIRST_PARTY = [
    'ssmoviestvs.site',
    'localhost',
    '127.0.0.1',
    'streamapp.pages.dev',
    'shadowstream.pages.dev',
    'archive.org',
    'googleapis.com',
    'googleusercontent.com',
    'cloudflarestream.com',
    'r2.cloudflarestorage.com',
    'github.com',
    'themoviedb.org',
    'tmdb.org',
    'imdb.com',
    'opensubtitles.org',
    'opensubtitles.com',
];

/** Player embed hosts allowed ONLY inside player iframes (never as popup/link targets when AdShield is ON). */
const EMBED_HOSTS = [
    'vidstuck.cc',
    'vidy.st',
    'donkey.to',
    'vidsrc.to',
    'vidsrc.me',
    'vidsrc.rip',
    'vidsrc.sh',
    'vidsrc.pm',
    'vidsrc.net',
    'vidsrc.xyz',
    'vidsrc.in',
    '2embed.cc',
    '2embed.skin',
    '2embed.org',
    '2embed.to',
    'nontongo.win',
    'vidlink.pro',
    'vidlink.org',
    'multiembed.mov',
    'superembed.stream',
    'embed.su',
    'moviesapi.club',
    'autoembed.co',
    'autoembed.cc',
    'youtube.com',
    'youtube-nocookie.com',
    'dailymotion.com',
    'geo.dailymotion.com',
    'imdb.su',
    'player.imdb.su',
    'stellarconductornexus.com',
];

/** Google AdSense / DoubleClick domains blocked under Option B when No Ads is ON. */
const ADSENSE_HOSTS = [
    'googlesyndication.com',
    'googleadservices.com',
    'doubleclick.net',
    'adservice.google.com',
    'adtrafficquality.google',
];

// REMOVED from the trusted list on v2.4.41:
//
//   player.videasy.to / videasy.to / backend.videasy.to
//   smashystream.com / embed.smashystream.com
//   animesalt.cx
//
// player.videasy.to was trusted in v2.4.39 and it is actively harmful:
//   * it refuses to play inside a sandboxed iframe ("Iframe Sandbox Detected")
//   * it answers HTTP 200 with its own "We couldn't find that" page for any
//     title it does not host, which our client cannot detect as a failure
//   * it loads popunder + hostile-redirect trackers, and the hostile redirect
//     payload embeds OUR OWN domain (https://ssmoviestvs.site)
//
// embed.smashystream.com no longer resolves in DNS at all (NXDOMAIN), and
// animesalt.cx is the same class of hostile host.

/** Safe external player schemes (VLC, PotPlayer, MPV) */
const ALLOWED_SCHEMES = [
    'vlc:',
    'vlc-x-callback:',
    'potplayer:',
    'mpv:',
    'mailto:',
];

/** Fast rejection keywords for known ad, casino, and tracking networks */
const AD_KEYWORDS = [
    'adsterra', 'popcash', 'popads', 'monetag', 'propellerads', 'onclicktop', 'onclick',
    'exoclick', 'trafficjunky', 'hilltopads', 'clickadu', 'admaven', 'bet365', '1xbet',
    'highperformancegate', 'effectivegate', 'profitablegatetocontent', 'al5sm', 'whomeverwhistle',
    'deloton', 'galaksion', 'rollerads', 'richpush', 'evadav', 'juicyads', 'vdo.ai',
    'adnxs', 'criteo', 'taboola',
    'outbrain', 'melbet', 'mostbet', 'parimatch', 'dafabet', 'stake.com', 'betwinner',
    'megapari', 'linebet', 'pin-up.bet', 'sodlessteargas', 'yllix', 'adcash', 'pubfuture',
    'richaudience', 'infolinks', 'poppush', 'ad-maven', 'clicksor', 'zergnet', 'mgid',
    'revcontent', 'scorecardresearch', 'quantserve', 'adcolony',
    'onclickperformance', 'glispa', 'adkeep', 'creativecdn', 'cpmstar', 'adtrue',
    'inpagepush', 'pushame', 'propellerclick', 'propu.sh', 'onclickalgo', 'onclkds',
    'ad-delivery', 'trafficstars', 'bidgear', 'adsco.re', 'adexc', 'adkernel',
    'adxadserv', 'clickaine', 'coinhive', 'cryptoloot', 'jscache', 'adpushup',
    'ezoic', 'a-ads', 'realsrv', 'tsyndicate', 'serving-sys', 'rubiconproject',
    'openx', 'pubmatic', 'casalemedia', 'smartadserver', 'spotxchange', 'spotx.tv',
    'tremorhub', 'sovrn', 'lijit', 'yieldmo', 'sharethrough', 'teads.tv', 'unruly',
    'triplelift', 'gumgum', 'undertone', 'kargo', 'inmobi', 'ironsrc', 'applovin',
    'vungle', 'chartboost', 'fyber', 'mintegral', 'tapjoy', 'flurry', 'adjust.com',
    'appsflyer', 'branch.io', 'singular.net', 'kochava',
    'aclib', 'histats', 'llvpn', 'notix', 'webpushr', 'popmyads', 'bidvertiser',
    'pushwelcome', 'ad-score', 'adtelligent', 'pubmine', 'clickfair', 'adserver',
    'adnuntius', 'trafficjunky', 'cryptoloot', 'zergnet', 'adcash',
    'creative-serving', 'trackvoluum', 'propeller', 'unfortunatelyejectinflected',
    // Observed live on player.videasy.to and vidstuck.cc (v2.4.41):
    //   meatusbyway.cfd            -> popunder ("cuid") tracker
    //   wonnotscroganisoin.cyou    -> hostile redirect whose payload embeds
    //                                our own domain (https://ssmoviestvs.site)
    //   speedracelight.com         -> videasy's dead source API
    'meatusbyway', 'wonnotscroganisoin', 'speedracelight',
    // Videasy itself is no longer trusted, so its own hosts are rejected here
    // too rather than being reachable through a stale first-party entry.
    'videasy.to',
    // Measured live on the current rotation (v2.4.42):
    //   googletagmanager.com / google-analytics.com -> analytics
    //   static.cloudflareinsights.com                -> analytics
    //   soycdn.lol                                   -> vidsrc ad script
    //   adplox.com                                  -> 2embed ad link
    //   crwdcntrl.net / lotame.com                   -> ad iframe + pixel
    //   llvpn.com, histats.com, intelligenceadx.com,
    //   rtmark.net, luugy.com                        -> trackers
    //   *.cfd, *.qpon                                -> rotating ad hosts
    'googletagmanager', 'google-analytics', 'cloudflareinsights',
    'soycdn.lol', 'adplox', 'crwdcntrl', 'lotame',
    'intelligenceadx', 'rtmark.net', 'luugy.com', 'umami',
    // Observed live on vidstuck.cc / rotating ad redirects (v2.4.50):
    'turgitedioxan', 'mangatrafficpro', 'playstake', 'vinnyvower',
    'profnaivelyepulo', 'backhoemoya', 'dogfootpalmo', 'livejasmin', 'hai8g',
    // Provider-side ad injectors, identified by path.
    '/vidstuck.js', '/__ads/', '/cdn-cgi/rum', '/scripts/vidy.js', '/lt/shared/',
    '/api/script.js'
];

const BLOCKED_TLDS = ['.cfd', '.qpon', '.cyou', '.shop', '.pics'];
const SHIELD_STYLE_ID = 'shadowstream-adshield-css';

let noAdsActive = readStoredPreference();
let blockedCount = 0;
let installed = false;
let originalOpen = null;
let originalAnchorClick = null;
let originalFormSubmit = null;
let originalFormRequestSubmit = null;
let originalDispatchEvent = null;
let originalAssign = null;
let originalReplace = null;
let unloadGuardHandler = null;
let trackIframeFocusHandler = null;
let visibilityPopupGuardHandler = null;
let clickInterceptorAttached = false;
let beforeUnloadAttached = false;
let blurTrapAttached = false;

const blockedListeners = new Set();
const toggleListeners = new Set();

function matchesDomain(host, domain) {
    return host === domain || host.endsWith('.' + domain);
}

/**
 * Suppress Google Auto-Ad popups/vignettes when AdShield is ON while keeping
 * explicit first-party `.shadowstream-sponsored-slot` banners visible
 * (users dismiss those cleanly with their built-in X button).
 */
function syncAdSenseSuppressionCss(active) {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    try {
        const existing = document.getElementById(SHIELD_STYLE_ID);
        if (!active) {
            if (existing && existing.parentNode) {
                existing.parentNode.removeChild(existing);
            }
            return;
        }
        if (existing) return;
        const container = document.head || document.documentElement;
        if (!container || typeof document.createElement !== 'function') return;
        const styleEl = document.createElement('style');
        styleEl.id = SHIELD_STYLE_ID;
        styleEl.textContent = [
            'div.google-auto-placed, ins.adsbygoogle-noablate,',
            'iframe[id^="google_esf"], div[id^="google_vignette"],',
            '.adsbygoogle:not(.shadowstream-sponsored-slot .adsbygoogle),',
            'ins.adsbygoogle:not(.shadowstream-sponsored-slot ins.adsbygoogle),',
            'iframe[id^="aswift_"]:not(.shadowstream-sponsored-slot iframe),',
            'iframe[id^="google_ads_iframe"]:not(.shadowstream-sponsored-slot iframe) {',
            '  display: none !important;',
            '  visibility: hidden !important;',
            '  pointer-events: none !important;',
            '  height: 0 !important;',
            '  min-height: 0 !important;',
            '  max-height: 0 !important;',
            '  overflow: hidden !important;',
            '  margin: 0 !important;',
            '  padding: 0 !important;',
            '}'
        ].join('\n');
        container.appendChild(styleEl);
    } catch (_) {}
}

/**
 * Push current No Ads toggle state to Android, Electron, and iOS native containers.
 * Native dismissible first-party banners stay controlled by their own X button.
 */
function syncNativeAdShield(active) {
    const enabled = Boolean(active);
    if (typeof window === 'undefined') return;
    try {
        if (window.ShadowStreamNative) {
            if (typeof window.ShadowStreamNative.setNoAdsActive === 'function') {
                window.ShadowStreamNative.setNoAdsActive(enabled);
            }
        }
    } catch (_) {}
    try {
        if (window.ShadowStreamElectron && typeof window.ShadowStreamElectron.setNoAdsActive === 'function') {
            window.ShadowStreamElectron.setNoAdsActive(enabled);
        }
    } catch (_) {}
    try {
        if (window.webkit?.messageHandlers?.adShield?.postMessage) {
            window.webkit.messageHandlers.adShield.postMessage({ noAdsActive: enabled });
        }
    } catch (_) {}
}

/**
 * Check if a URL belongs to a first-party, allowed stream CDN, or internal route.
 * Pass { context: 'embed' } to also permit vetted embed hostnames for player iframes.
 */
export function isAllowed(rawUrl, options = {}) {
    if (typeof rawUrl !== 'string') return false;
    const url = rawUrl.trim();
    if (!url) return false;

    const lowerUrl = url.toLowerCase();

    // Explicitly block script/injection URI schemes upfront
    if (lowerUrl.startsWith('javascript:') || lowerUrl.startsWith('vbscript:')) {
        return false;
    }

    // Fast reject ad networks and tracker indicators
    if (AD_KEYWORDS.some((kw) => lowerUrl.includes(kw))) {
        return false;
    }

    // Reject known ad query patterns
    if (lowerUrl.includes('zoneid=') || lowerUrl.includes('bannerid=') || lowerUrl.includes('popunder') ||
        lowerUrl.includes('campaignid=') || lowerUrl.includes('aff_id=') || lowerUrl.includes('/pop/') ||
        lowerUrl.includes('clickid=') || lowerUrl.includes('tracking_id=')) {
        return false;
    }

    // blob:/data: URLs are generated by our own download + player code.
    if (lowerUrl.startsWith('blob:') || lowerUrl.startsWith('data:')) return true;

    // Guard intent:// URIs: only permit intents explicitly targeting trusted video players
    if (lowerUrl.startsWith('intent:')) {
        return lowerUrl.includes('videolan') || lowerUrl.includes('video/*') || lowerUrl.includes('mxtech');
    }

    // External player protocols (VLC, MPV, PotPlayer, mailto)
    if (ALLOWED_SCHEMES.some((s) => lowerUrl.startsWith(s))) return true;

    // Detect protocol-relative bypasses (e.g. //evil-ad.com or /\evil-ad.com) BEFORE relative route check
    const isProtocolRelative = url.startsWith('//') || url.startsWith('/\\') || url.startsWith('\\\\');

    // Genuine relative URLs are same-document / our own in-app routing.
    if (!isProtocolRelative && (url.startsWith('/') || url.startsWith('./') || url.startsWith('../') || url.startsWith('#') || url.startsWith('?'))) {
        return true;
    }

    const candidate = isProtocolRelative ? ('https:' + url.replace(/^[/\\]+/, '//')) : url;

    let parsed;
    try {
        const baseOrigin = typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'https://ssmoviestvs.site';
        parsed = new URL(candidate, baseOrigin);
    } catch (_) {
        return false;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
    }

    const host = parsed.hostname.toLowerCase();
    if (!host) return false;

    // Reject rotating throwaway ad TLDs even without trailing slash (e.g. https://promo.cfd)
    if (BLOCKED_TLDS.some((tld) => host === tld.slice(1) || host.endsWith(tld))) {
        return false;
    }

    // Explicitly block Google AdSense / DoubleClick domains unless AdShield is OFF
    if (ADSENSE_HOSTS.some((d) => matchesDomain(host, d))) {
        return false;
    }

    // Same-origin is always safe
    if (typeof window !== 'undefined' && window.location && parsed.origin === window.location.origin) {
        return true;
    }

    if (FIRST_PARTY.some((domain) => matchesDomain(host, domain))) {
        return true;
    }

    if (options && options.context === 'embed') {
        return EMBED_HOSTS.some((domain) => matchesDomain(host, domain));
    }

    return false;
}

/** Check if an iframe embed source host is vetted for in-app playback. */
export function isAllowedEmbedHost(rawUrl) {
    return isAllowed(rawUrl, { context: 'embed' });
}

/** Record a blocked ad attempt and notify UI */
export function recordBlocked(url, reason) {
    blockedCount += 1;
    if (typeof console !== 'undefined') {
        console.warn(`[AdShield] Blocked 3rd-party ${reason}:`, url);
    }

    const eventData = { url, reason, count: blockedCount, timestamp: Date.now() };

    blockedListeners.forEach((fn) => {
        try { fn(eventData); } catch (_) {}
    });

    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try {
            window.dispatchEvent(new CustomEvent('shadowstream:adshield-blocked', { detail: eventData }));
        } catch (_) {}
    }
}

/** Get current No Ads status */
export function isNoAdsActive() {
    return noAdsActive;
}

/** Get total ads blocked in this session */
export function getBlockedCount() {
    return blockedCount;
}

let streamingAutoShield = false;

/** Apply AdShield state internally (optionally without persisting browsing preference). */
function applyNoAdsState(enabled, persist = true) {
    const bool = Boolean(enabled);
    if (noAdsActive === bool) {
        if (persist) {
            try { writeStoredPreference(bool); } catch (_) {}
        }
        return;
    }
    noAdsActive = bool;

    if (persist) {
        try { writeStoredPreference(bool); } catch (_) {}
    }

    if (installed) {
        syncAdSenseSuppressionCss(bool);
        syncNativeAdShield(bool);
    }

    toggleListeners.forEach((fn) => {
        try { fn(bool); } catch (_) {}
    });

    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try {
            window.dispatchEvent(new CustomEvent('shadowstream:no-ads-toggle', { detail: { enabled: bool } }));
            window.dispatchEvent(new CustomEvent('shadowstream:noads-change', { detail: { enabled: bool } }));
        } catch (_) {}
    }
}

/** Automatically enable AdShield while user is actively streaming video/live TV. */
export function enterStreamingAdShield() {
    streamingAutoShield = true;
    applyNoAdsState(true, false);
}

/** Restore user's browsing AdShield preference (default OFF) after leaving the player. */
export function exitStreamingAdShield() {
    streamingAutoShield = false;
    const pinned = readStoredPreference();
    applyNoAdsState(pinned, false);
}

export function isStreamingAutoShieldActive() {
    return streamingAutoShield;
}

/** Set No Ads status and notify listeners */
export function setNoAdsActive(enabled) {
    applyNoAdsState(enabled, true);
}

/** Toggle No Ads mode between ON and OFF */
export function toggleNoAds() {
    const next = !noAdsActive;
    setNoAdsActive(next);
    return next;
}

/** Subscribe to blocked ad events */
export function onAdBlocked(callback) {
    if (typeof callback === 'function') {
        blockedListeners.add(callback);
        return () => blockedListeners.delete(callback);
    }
    return () => {};
}

/** Subscribe to No Ads toggle changes */
export function onNoAdsChange(callback) {
    if (typeof callback === 'function') {
        toggleListeners.add(callback);
        return () => toggleListeners.delete(callback);
    }
    return () => {};
}

/** Extract target URL from a form element (and optional submitter control) */
function getFormTargetUrl(form, submitter) {
    if (!form) return '';
    try {
        if (submitter && typeof submitter.getAttribute === 'function') {
            const subAction = submitter.getAttribute('formaction') || submitter.formAction;
            if (subAction) return subAction;
        }
        const rawAction = typeof form.getAttribute === 'function' ? form.getAttribute('action') : '';
        return rawAction || form.action || '';
    } catch (_) {
        return '';
    }
}

/** Global capture-phase click/auxclick handler (stops ads before reaching document listeners) */
function globalCaptureClickHandler(e) {
    if (!noAdsActive) return;

    try {
        const target = e.target;
        const linkEl = target && typeof target.closest === 'function'
            ? target.closest('a[href], area[href], [data-href]')
            : null;
        if (!linkEl) return;

        const rawHref = (typeof linkEl.getAttribute === 'function'
            ? (linkEl.getAttribute('href') || linkEl.getAttribute('data-href'))
            : '') || linkEl.href || '';

        if (rawHref && !isAllowed(rawHref)) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (typeof e.stopPropagation === 'function') e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
            if (e.type !== 'mousedown') {
                recordBlocked(rawHref, `${e.type || 'link'} click`);
            }
        }
    } catch (_) {}
}

/** Capture-phase form submit listener blocking native submit button clicks to 3rd-party actions */
function globalCaptureSubmitHandler(e) {
    if (!noAdsActive) return;
    try {
        const form = e.target;
        const actionUrl = getFormTargetUrl(form, e.submitter);
        if (actionUrl && !isAllowed(actionUrl)) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (typeof e.stopPropagation === 'function') e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
            recordBlocked(actionUrl, 'ad form submission');
        }
    } catch (_) {}
}

/** Mock window object returned when window.open is blocked to neutralize ad scripts */
function createMockWindow() {
    return {
        closed: true,
        close: () => {},
        focus: () => {},
        blur: () => {},
        postMessage: () => {},
        opener: null,
    };
}

/**
 * Install the AdShield interceptors on the global window.
 */
export function installAdShield() {
    if (installed) return uninstallAdShield;
    if (typeof window === 'undefined') {
        return () => undefined;
    }

    installed = true;
    try {
        window.__adShield = __adShield;
    } catch (_) {}

    // 1. Intercept window.open (keep configurable/writable so toggle & native interop work cleanly)
    if (typeof window.open === 'function') {
        originalOpen = window.open;
        const guardedOpen = function shadowStreamWindowOpen(url, target, features) {
            if (!noAdsActive) {
                return originalOpen.call(window, url, target, features);
            }
            if (!url || url === 'about:blank' || url === '' || !isAllowed(url)) {
                recordBlocked(url || 'blank popup', 'popup attempt');
                return createMockWindow();
            }
            return originalOpen.call(window, url, target, features);
        };
        try {
            Object.defineProperty(window, 'open', {
                value: guardedOpen,
                configurable: true,
                writable: true,
            });
        } catch (_) {
            try { window.open = guardedOpen; } catch (_2) {}
        }
    }

    // 2. Intercept programmatic HTMLAnchorElement.click
    const AnchorCls = (typeof window !== 'undefined' && window.HTMLAnchorElement) ? window.HTMLAnchorElement : ((typeof globalThis !== 'undefined' && globalThis.HTMLAnchorElement) ? globalThis.HTMLAnchorElement : null);
    if (AnchorCls && AnchorCls.prototype && typeof AnchorCls.prototype.click === 'function') {
        originalAnchorClick = AnchorCls.prototype.click;
        AnchorCls.prototype.click = function guardedClick(...args) {
            const href = (typeof this?.getAttribute === 'function' ? this.getAttribute('href') : '') || this?.href || '';
            if (noAdsActive && href && !isAllowed(href)) {
                recordBlocked(href, 'programmatic anchor click');
                return;
            }
            return originalAnchorClick ? originalAnchorClick.apply(this, args) : undefined;
        };
    }

    // 2b. Intercept EventTarget.prototype.dispatchEvent for synthetic anchor/area/form activations
    const EventTargetCls = (typeof window !== 'undefined' && window.EventTarget) ? window.EventTarget : ((typeof globalThis !== 'undefined' && globalThis.EventTarget) ? globalThis.EventTarget : null);
    if (EventTargetCls && EventTargetCls.prototype && typeof EventTargetCls.prototype.dispatchEvent === 'function') {
        originalDispatchEvent = EventTargetCls.prototype.dispatchEvent;
        EventTargetCls.prototype.dispatchEvent = function guardedDispatchEvent(event) {
            if (noAdsActive && event && this) {
                const evType = typeof event.type === 'string' ? event.type.toLowerCase() : '';
                const tag = typeof this.tagName === 'string' ? this.tagName.toUpperCase() : '';
                if ((evType === 'click' || evType === 'auxclick') && (tag === 'A' || tag === 'AREA')) {
                    const href = (typeof this.getAttribute === 'function' ? this.getAttribute('href') : '') || this.href || '';
                    if (href && !isAllowed(href)) {
                        recordBlocked(href, 'synthetic dispatchEvent');
                        return false;
                    }
                } else if (evType === 'submit' && tag === 'FORM') {
                    const actionUrl = getFormTargetUrl(this, event.submitter);
                    if (actionUrl && !isAllowed(actionUrl)) {
                        recordBlocked(actionUrl, 'synthetic form dispatchEvent');
                        return false;
                    }
                }
            }
            return originalDispatchEvent.call(this, event);
        };
    }

    // 2c. Intercept programmatic HTMLFormElement.submit & requestSubmit (used to bypass window.open)
    const FormCls = (typeof window !== 'undefined' && window.HTMLFormElement) ? window.HTMLFormElement : ((typeof globalThis !== 'undefined' && globalThis.HTMLFormElement) ? globalThis.HTMLFormElement : null);
    if (FormCls && FormCls.prototype) {
        if (typeof FormCls.prototype.submit === 'function') {
            originalFormSubmit = FormCls.prototype.submit;
            FormCls.prototype.submit = function guardedFormSubmit(...args) {
                if (noAdsActive && this) {
                    const targetAction = getFormTargetUrl(this);
                    const targetAttr = (typeof this.getAttribute === 'function' ? this.getAttribute('target') : '') || this.target || '';
                    if (targetAction && !isAllowed(targetAction)) {
                        recordBlocked(targetAction, 'ad form submission');
                        return;
                    }
                    if (targetAttr === '_blank' && !isAllowed(targetAction)) {
                        recordBlocked(targetAction || 'form_blank', 'popup form submission');
                        return;
                    }
                }
                return originalFormSubmit.apply(this, args);
            };
        }
        if (typeof FormCls.prototype.requestSubmit === 'function') {
            originalFormRequestSubmit = FormCls.prototype.requestSubmit;
            FormCls.prototype.requestSubmit = function guardedFormRequestSubmit(submitter) {
                if (noAdsActive && this) {
                    const targetAction = getFormTargetUrl(this, submitter);
                    const targetAttr = (submitter && typeof submitter.getAttribute === 'function' ? submitter.getAttribute('formtarget') : '')
                        || (typeof this.getAttribute === 'function' ? this.getAttribute('target') : '')
                        || this.target || '';
                    if (targetAction && !isAllowed(targetAction)) {
                        recordBlocked(targetAction, 'ad form requestSubmit');
                        return;
                    }
                    if (targetAttr === '_blank' && !isAllowed(targetAction)) {
                        recordBlocked(targetAction || 'form_blank', 'popup form requestSubmit');
                        return;
                    }
                }
                return originalFormRequestSubmit.apply(this, submitter !== undefined ? [submitter] : []);
            };
        }
    }

    // 3. Global capture-phase click, auxclick, mousedown & submit handlers
    if (typeof document !== 'undefined' && document.addEventListener && !clickInterceptorAttached) {
        document.addEventListener('click', globalCaptureClickHandler, true);
        document.addEventListener('auxclick', globalCaptureClickHandler, true);
        document.addEventListener('mousedown', globalCaptureClickHandler, true);
        document.addEventListener('submit', globalCaptureSubmitHandler, true);
        clickInterceptorAttached = true;
    }

    // 4. Guard against hostile top-level navigation / popunder redirects
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !beforeUnloadAttached) {
        unloadGuardHandler = () => {
            if (!noAdsActive) return;
            if (typeof document !== 'undefined' && document.activeElement && document.activeElement.tagName === 'IFRAME') {
                recordBlocked(document.activeElement.src || 'embed', 'top-navigation redirect');
            }
        };
        window.addEventListener('beforeunload', unloadGuardHandler);
        beforeUnloadAttached = true;
    }

    // 5. Window Blur & Visibility Focus Guardian
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !blurTrapAttached) {
        let lastIframeFocusTs = 0;
        trackIframeFocusHandler = () => {
            if (!noAdsActive) return;
            if (document.activeElement && document.activeElement.tagName === 'IFRAME') {
                lastIframeFocusTs = Date.now();
            }
        };
        visibilityPopupGuardHandler = () => {
            if (!noAdsActive) return;
            if (document.hidden && (Date.now() - lastIframeFocusTs < 1500)) {
                const src = (document.activeElement && document.activeElement.src) ? document.activeElement.src : 'embed-popup';
                recordBlocked(src, '3rd-party popup tab');
                try { if (typeof window.focus === 'function') window.focus(); } catch (_) {}
            }
        };
        window.addEventListener('blur', trackIframeFocusHandler);
        document.addEventListener('visibilitychange', visibilityPopupGuardHandler);
        blurTrapAttached = true;
    }

    // 6. Guard programmatic window.location assignment against hostile ad redirects
    if (typeof window !== 'undefined' && window.location) {
        try {
            const loc = window.location;
            if (typeof loc.assign === 'function') {
                originalAssign = loc.assign.bind(loc);
                loc.assign = function guardedAssign(url) {
                    if (noAdsActive && !isAllowed(url)) {
                        recordBlocked(url, 'location.assign redirect');
                        return;
                    }
                    return originalAssign(url);
                };
            }
            if (typeof loc.replace === 'function') {
                originalReplace = loc.replace.bind(loc);
                loc.replace = function guardedReplace(url) {
                    if (noAdsActive && !isAllowed(url)) {
                        recordBlocked(url, 'location.replace redirect');
                        return;
                    }
                    return originalReplace(url);
                };
            }
        } catch (_) {}
    }

    // 7. Apply Option B AdSense suppression CSS & sync native containers on mount
    syncAdSenseSuppressionCss(noAdsActive);
    syncNativeAdShield(noAdsActive);

    return uninstallAdShield;
}

/**
 * Remove all installed interceptors cleanly.
 */
export function uninstallAdShield() {
    if (!installed) return;
    if (typeof window !== 'undefined' && originalOpen) {
        try {
            Object.defineProperty(window, 'open', {
                value: originalOpen,
                configurable: true,
                writable: true,
            });
        } catch (_) {
            try { window.open = originalOpen; } catch (_2) {}
        }
        originalOpen = null;
    }

    const AnchorCls = (typeof window !== 'undefined' && window.HTMLAnchorElement) ? window.HTMLAnchorElement : ((typeof globalThis !== 'undefined' && globalThis.HTMLAnchorElement) ? globalThis.HTMLAnchorElement : null);
    if (AnchorCls && AnchorCls.prototype && originalAnchorClick) {
        AnchorCls.prototype.click = originalAnchorClick;
        originalAnchorClick = null;
    }

    const EventTargetCls = (typeof window !== 'undefined' && window.EventTarget) ? window.EventTarget : ((typeof globalThis !== 'undefined' && globalThis.EventTarget) ? globalThis.EventTarget : null);
    if (EventTargetCls && EventTargetCls.prototype && originalDispatchEvent) {
        EventTargetCls.prototype.dispatchEvent = originalDispatchEvent;
        originalDispatchEvent = null;
    }

    const FormCls = (typeof window !== 'undefined' && window.HTMLFormElement) ? window.HTMLFormElement : ((typeof globalThis !== 'undefined' && globalThis.HTMLFormElement) ? globalThis.HTMLFormElement : null);
    if (FormCls && FormCls.prototype) {
        if (originalFormSubmit) {
            FormCls.prototype.submit = originalFormSubmit;
            originalFormSubmit = null;
        }
        if (originalFormRequestSubmit) {
            FormCls.prototype.requestSubmit = originalFormRequestSubmit;
            originalFormRequestSubmit = null;
        }
    }

    if (typeof document !== 'undefined' && document.removeEventListener && clickInterceptorAttached) {
        document.removeEventListener('click', globalCaptureClickHandler, true);
        document.removeEventListener('auxclick', globalCaptureClickHandler, true);
        document.removeEventListener('mousedown', globalCaptureClickHandler, true);
        document.removeEventListener('submit', globalCaptureSubmitHandler, true);
        clickInterceptorAttached = false;
    }

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function' && beforeUnloadAttached && unloadGuardHandler) {
        window.removeEventListener('beforeunload', unloadGuardHandler);
        unloadGuardHandler = null;
        beforeUnloadAttached = false;
    }

    if (blurTrapAttached) {
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function' && trackIframeFocusHandler) {
            window.removeEventListener('blur', trackIframeFocusHandler);
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function' && visibilityPopupGuardHandler) {
            document.removeEventListener('visibilitychange', visibilityPopupGuardHandler);
        }
        trackIframeFocusHandler = null;
        visibilityPopupGuardHandler = null;
        blurTrapAttached = false;
    }

    if (typeof window !== 'undefined' && window.location) {
        try {
            if (originalAssign) {
                window.location.assign = originalAssign;
                originalAssign = null;
            }
            if (originalReplace) {
                window.location.replace = originalReplace;
                originalReplace = null;
            }
        } catch (_) {}
    }

    syncAdSenseSuppressionCss(false);
    installed = false;
}

/** Test seam: exposed for assertion without a browser click. */
export const __adShield = {
    isAllowed,
    isAllowedEmbedHost,
    isNoAdsActive,
    setNoAdsActive,
    enterStreamingAdShield,
    exitStreamingAdShield,
    isStreamingAutoShieldActive,
    toggleNoAds,
    getBlockedCount,
    recordBlocked,
    installAdShield,
    uninstallAdShield,
};
