// test_adshield.js — Comprehensive Unit tests for AdShield & 3rd-party link blocker
const assert = require('assert');

// Mock localStorage, window, and DOM environment for Node.js
const styleElements = {};
const mockHead = {
    children: [],
    appendChild(el) {
        if (el && el.id) styleElements[el.id] = el;
        this.children.push(el);
    },
};

function createFakeOpen() {
    return function fakeNativeOpen(url) {
        return { openedUrl: url, closed: false };
    };
}
const origOpenRef = createFakeOpen();
const origAnchorClickRef = () => 'anchor-clicked';
const origFormSubmitRef = () => 'form-submitted';
const origFormRequestSubmitRef = () => 'form-request-submitted';
const origDispatchRef = () => true;

global.window = {
    location: {
        origin: 'https://ssmoviestvs.site',
        hostname: 'ssmoviestvs.site',
        assign: () => {},
        replace: () => {},
    },
    open: origOpenRef,
    dispatchEvent: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
};
global.document = {
    head: mockHead,
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: (id) => styleElements[id] || null,
    createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        get parentNode() {
            return {
                removeChild: (node) => {
                    if (node && node.id) delete styleElements[node.id];
                },
            };
        },
    }),
};
global.HTMLAnchorElement = function () {};
global.HTMLAnchorElement.prototype = { click: origAnchorClickRef };
global.HTMLFormElement = function () {};
global.HTMLFormElement.prototype = {
    submit: origFormSubmitRef,
    requestSubmit: origFormRequestSubmitRef,
};
global.EventTarget = function () {};
global.EventTarget.prototype = { dispatchEvent: origDispatchRef };

const {
    isAllowed,
    isAllowedEmbedHost,
    isNoAdsActive,
    setNoAdsActive,
    toggleNoAds,
    getBlockedCount,
    onAdBlocked,
    installAdShield,
    uninstallAdShield,
    __adShield,
} = require('../frontend/src/utils/adShield');

console.log('====================================================');
console.log(' RUNNING ADSHIELD & 3RD-PARTY LINK BLOCKER TESTS');
console.log('====================================================');

// 1. Whitelist Verification (Navigation Context)
assert.strictEqual(isAllowed('https://ssmoviestvs.site'), true, 'ssmoviestvs.site should be allowed');
assert.strictEqual(isAllowed('https://ssmoviestvs.site/api/v1/titles'), true, 'ssmoviestvs.site API should be allowed');
assert.strictEqual(isAllowed('https://ssmoviestvs.site/movies'), true, 'ssmoviestvs.site/movies should be allowed');
assert.strictEqual(isAllowed('/movies/dune'), true, 'relative routes should be allowed');
assert.strictEqual(isAllowed('/watch/123'), true, 'relative watch routes should be allowed');
assert.strictEqual(isAllowed('blob:https://ssmoviestvs.site/1234'), true, 'blob: URLs should be allowed');
assert.strictEqual(isAllowed('https://archive.org/embed/movie'), true, 'archive.org should be allowed');
assert.strictEqual(isAllowed('https://themoviedb.org/movie/123'), true, 'themoviedb.org should be allowed');
assert.strictEqual(isAllowed('https://imdb.com/title/tt123'), true, 'imdb.com should be allowed');
assert.strictEqual(isAllowed('https://github.com/project'), true, 'github.com should be allowed');
assert.strictEqual(isAllowed('vlc://stream.m3u8'), true, 'vlc protocol should be allowed');

// 2. Hardened Security & Protocol-Relative / TLD / Scheme / Embed Split Verification
assert.strictEqual(isAllowed('//evil-ad.com/pop'), false, 'protocol-relative //evil-ad.com/pop must be BLOCKED');
assert.strictEqual(isAllowed('/\\evil-ad.com/pop'), false, 'backslash-relative /\\evil-ad.com/pop must be BLOCKED');
assert.strictEqual(isAllowed('https://promo.cfd'), false, 'bare .cfd origin without trailing slash must be BLOCKED');
assert.strictEqual(isAllowed('https://tracker.qpon'), false, 'bare .qpon origin without trailing slash must be BLOCKED');
assert.strictEqual(isAllowed('javascript:alert(1)'), false, 'javascript: scheme must be BLOCKED');
assert.strictEqual(isAllowed('https://doubleclick.net/ad'), false, 'doubleclick.net must be BLOCKED in nav context');
assert.strictEqual(isAllowed('https://googleadservices.com/pagead'), false, 'googleadservices.com must be BLOCKED in nav context');
assert.strictEqual(isAllowed('https://vidstuck.cc/pop'), false, 'vidstuck.cc popup must be BLOCKED in nav context');
assert.strictEqual(isAllowedEmbedHost('https://vidstuck.cc/embed/123'), true, 'vidstuck.cc embed host allowed in embed context');
assert.strictEqual(isAllowedEmbedHost('https://2embed.cc/embed/tt123'), true, '2embed.cc embed host allowed in embed context');
assert.strictEqual(isAllowedEmbedHost('https://www.youtube-nocookie.com/embed/0ZYscAm2xrA'), true, 'youtube-nocookie.com allowed in embed context');
assert.strictEqual(isAllowedEmbedHost('https://geo.dailymotion.com/player.html?video=xc1jnmq'), true, 'geo.dailymotion.com allowed in embed context');
assert.strictEqual(isAllowedEmbedHost('https://player.imdb.su/embed/movie/tt0137523'), true, 'player.imdb.su allowed in embed context');
assert.strictEqual(isAllowed('https://www.youtube-nocookie.com/embed/0ZYscAm2xrA'), false, 'youtube-nocookie.com blocked as popup/top-level nav');
assert.strictEqual(isAllowed('https://geo.dailymotion.com/player.html?video=xc1jnmq'), false, 'geo.dailymotion.com blocked as popup/top-level nav');
assert.strictEqual(isAllowed('https://player.imdb.su/embed/movie/tt0137523'), false, 'player.imdb.su blocked as popup/top-level nav');

// 3. Blacklist / Ad Verification
assert.strictEqual(isAllowed('https://evil-ads.com/popup'), false, 'evil-ads.com must be BLOCKED');
assert.strictEqual(isAllowed('https://betting-track.net/click'), false, 'betting-track.net must be BLOCKED');
assert.strictEqual(isAllowed('https://popunder.xyz'), false, 'popunder.xyz must be BLOCKED');
assert.strictEqual(isAllowed('https://betwinner.com/register'), false, 'betwinner must be BLOCKED');
assert.strictEqual(isAllowed('https://1xbet.com/live'), false, '1xbet must be BLOCKED');
assert.strictEqual(isAllowed('https://megapari.com/bonus'), false, 'megapari must be BLOCKED');
assert.strictEqual(isAllowed('https://adsterra.com/tag'), false, 'adsterra must be BLOCKED');
assert.strictEqual(isAllowed('https://monetag.com/click'), false, 'monetag must be BLOCKED');
assert.strictEqual(isAllowed('https://sodlessteargas.com/gateway'), false, 'sodlessteargas must be BLOCKED');
assert.strictEqual(isAllowed('https://trafficjunky.com/ad'), false, 'trafficjunky must be BLOCKED');
assert.strictEqual(isAllowed('https://vidsrc.xyz/popunder/zoneid=999'), false, 'zoneid query must be BLOCKED');
console.log('  [PASS] 1. Whitelist, protocol-relative, TLD, embed split, and ad checks passed.');

// 4. Toggle & State Verification + Install / CSS / Synthetic Dispatch / Uninstall Lifecycle
setNoAdsActive(true);
assert.strictEqual(isNoAdsActive(), true, 'Should be active when set to true');

const cleanup = installAdShield();
const shieldCss = document.getElementById('shadowstream-adshield-css');
assert.ok(shieldCss, 'AdSense suppression CSS must be injected when No Ads is ON');
assert.ok(shieldCss.textContent.includes('div.google-auto-placed'), 'Auto-ad popups/vignettes must stay suppressed when No Ads is ON');
assert.ok(shieldCss.textContent.includes('.shadowstream-sponsored-slot'), 'Explicit first-party sponsored slots must be exempted from suppression');

// window.open blocks protocol-relative & 3rd-party URLs
const blockedWin = global.window.open('//evil-ad.com/pop', '_blank');
assert.strictEqual(blockedWin.closed, true, 'window.open(//evil-ad.com) must return closed mock window');

// EventTarget.dispatchEvent blocks synthetic click on external anchor
const extAnchor = { tagName: 'A', href: 'https://evil-ad.com/out' };
const dispatchBlocked = global.EventTarget.prototype.dispatchEvent.call(extAnchor, { type: 'click' });
assert.strictEqual(dispatchBlocked, false, 'Synthetic dispatchEvent click on 3rd-party anchor must be BLOCKED');

// HTMLFormElement.requestSubmit blocks 3rd-party form action
const extForm = { tagName: 'FORM', action: 'https://evil-ad.com/submit', target: '_blank' };
assert.strictEqual(global.HTMLFormElement.prototype.requestSubmit.call(extForm), undefined, 'requestSubmit to 3rd-party action must be BLOCKED');

const toggled = toggleNoAds();
assert.strictEqual(toggled, false, 'toggleNoAds should flip to false');
assert.strictEqual(isNoAdsActive(), false, 'isNoAdsActive should return false');
assert.strictEqual(document.getElementById('shadowstream-adshield-css'), null, 'AdSense suppression CSS must be removed when No Ads is OFF');
assert.strictEqual(global.EventTarget.prototype.dispatchEvent.call(extAnchor, { type: 'click' }), true, 'dispatchEvent allowed when No Ads is OFF');
assert.strictEqual(global.HTMLFormElement.prototype.requestSubmit.call(extForm), 'form-request-submitted', 'requestSubmit allowed when No Ads is OFF');

const reToggled = toggleNoAds();
assert.strictEqual(reToggled, true, 'toggleNoAds should flip back to true');
assert.ok(document.getElementById('shadowstream-adshield-css'), 'AdSense suppression CSS re-injected when No Ads flipped back ON');
console.log('  [PASS] 2. Toggle, CSS suppression, dispatchEvent, requestSubmit & window.open checks passed.');

// Clean uninstall restores originals without throwing
cleanup();
assert.strictEqual(global.window.open, origOpenRef, 'uninstallAdShield must restore window.open');
assert.strictEqual(global.HTMLAnchorElement.prototype.click, origAnchorClickRef, 'uninstallAdShield must restore HTMLAnchorElement.prototype.click');
assert.strictEqual(global.HTMLFormElement.prototype.submit, origFormSubmitRef, 'uninstallAdShield must restore HTMLFormElement.prototype.submit');
assert.strictEqual(global.HTMLFormElement.prototype.requestSubmit, origFormRequestSubmitRef, 'uninstallAdShield must restore HTMLFormElement.prototype.requestSubmit');
assert.strictEqual(global.EventTarget.prototype.dispatchEvent, origDispatchRef, 'uninstallAdShield must restore EventTarget.prototype.dispatchEvent');
console.log('  [PASS] 3. Clean uninstallAdShield restoration verified.');

// 5. Blocked Event Listener Verification
let receivedBlockedUrl = null;
const unsub = onAdBlocked((event) => {
    receivedBlockedUrl = event.url;
});

__adShield.recordBlocked('https://popup-advert.com/track', 'popup attempt');

assert.strictEqual(receivedBlockedUrl, 'https://popup-advert.com/track', 'Listener should receive blocked URL');
assert.strictEqual(getBlockedCount() >= 1, true, 'Blocked count should increment');
unsub();
console.log('  [PASS] 4. Real-time blocked event listener & counter passed.');

console.log('====================================================');
console.log(' ALL ADSHIELD TESTS PASSED (100% SUCCESS)');
console.log('====================================================');
