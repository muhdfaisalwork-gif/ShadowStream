import React, { useEffect, useRef, useState } from 'react';
import { Platform, View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { COLORS } from '../theme/colors';

const ADSENSE_CLIENT = 'ca-pub-6153181915558699';
const ADMOB_APP_ID = 'ca-app-pub-6153181915558699~3081162043';
const ADMOB_BANNER_UNIT_ID = 'ca-app-pub-6153181915558699/4134243478';

function isSlotDismissed(slotId) {
    try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
            return window.sessionStorage.getItem(`ss_dismissed_ad_${slotId}`) === '1';
        }
    } catch (_) {}
    return false;
}

function markSlotDismissed(slotId) {
    try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
            window.sessionStorage.setItem(`ss_dismissed_ad_${slotId}`, '1');
        }
    } catch (_) {}
}

/**
 * Renders a non-intrusive, dismissible first-party Sponsored Ad slot
 * (Google AdSense on Web/Desktop/WebView + AdMob IDs on Android).
 *
 * Runs EVEN while AdShield ("No Ads") is ON — AdShield continues blocking
 * 100% of 3rd-party popups, popunders, hostile redirects, throwaway TLDs,
 * and Google Auto-Ad vignettes. Users can dismiss any slot with the X button
 * in the clearly separated SPONSORED header bar above the ad frame.
 */
export default function AdSenseBanner({
    slot = '',
    slotId = 'default',
    format = 'auto',
    style = null,
    label = 'SPONSORED',
    compact = false,
}) {
    const containerRef = useRef(null);
    const pushedRef = useRef(false);
    const [dismissed, setDismissed] = useState(() => isSlotDismissed(slotId));

    useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return;
        if (dismissed) {
            pushedRef.current = false;
            try {
                if (slotId === 'player-below' && window.ShadowStreamNative && typeof window.ShadowStreamNative.setAdMobBannerVisible === 'function') {
                    window.ShadowStreamNative.setAdMobBannerVisible(false);
                }
            } catch (_) {}
            return;
        }
        if (pushedRef.current) return;

        // Notify Android wrapper to show native AdMob banner when available (dismissible with X)
        try {
            if (window.ShadowStreamNative && typeof window.ShadowStreamNative.setAdMobBannerVisible === 'function') {
                window.ShadowStreamNative.setAdMobBannerVisible(true);
            }
        } catch (_) {}

        // Ensure AdSense script is loaded on web/offline wrappers
        if (typeof document !== 'undefined' && !document.querySelector('script[src*="adsbygoogle.js"]')) {
            const s = document.createElement('script');
            s.async = true;
            s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`;
            s.crossOrigin = 'anonymous';
            document.head.appendChild(s);
        }

        let attempts = 0;
        let timer = null;
        const tryPush = () => {
            if (pushedRef.current || dismissed) return;
            const width = containerRef.current ? containerRef.current.offsetWidth : 0;
            if (width <= 0 && attempts < 10) {
                attempts += 1;
                timer = setTimeout(tryPush, 200);
                return;
            }
            if (width <= 0) return;
            try {
                if (typeof window !== 'undefined') {
                    window.adsbygoogle = window.adsbygoogle || [];
                    window.adsbygoogle.push({});
                    pushedRef.current = true;
                }
            } catch (_) {}
        };

        timer = setTimeout(tryPush, 120);

        return () => {
            if (timer) clearTimeout(timer);
        };
    }, [dismissed, slotId]);

    if (Platform.OS !== 'web' || dismissed) {
        return null;
    }

    const handleDismiss = () => {
        markSlotDismissed(slotId);
        setDismissed(true);
        try {
            if (window.ShadowStreamNative && typeof window.ShadowStreamNative.setAdMobBannerVisible === 'function') {
                window.ShadowStreamNative.setAdMobBannerVisible(false);
            }
        } catch (_) {}
    };

    const insHeight = compact ? '56px' : '90px';
    const insProps = {
        className: 'adsbygoogle',
        style: { display: 'block', width: '100%', minHeight: insHeight },
        'data-ad-client': ADSENSE_CLIENT,
        'data-admob-app-id': (typeof window !== 'undefined' && window.ShadowStreamNative?.getAdMobAppId?.()) || ADMOB_APP_ID,
        'data-admob-unit-id': (typeof window !== 'undefined' && window.ShadowStreamNative?.getAdMobBannerUnitId?.()) || ADMOB_BANNER_UNIT_ID,
        'data-ad-format': format,
        'data-full-width-responsive': 'true',
    };
    if (slot) {
        insProps['data-ad-slot'] = slot;
    }

    return (
        <div
            className="shadowstream-sponsored-slot"
            data-sponsored-slot="true"
            data-slot-id={slotId}
            style={{ width: '100%' }}
        >
            <View style={[styles.wrapper, compact && styles.wrapperCompact, style]}>
                <View style={[styles.card, compact && styles.cardCompact]}>
                    <View style={styles.headerRow}>
                        <View style={styles.labelBadge}>
                            <Text style={styles.label}>{label}</Text>
                        </View>
                        <TouchableOpacity
                            style={styles.closeBtn}
                            onPress={handleDismiss}
                            activeOpacity={0.75}
                            accessibilityRole="button"
                            accessibilityLabel="Dismiss sponsored ad"
                            testID={`dismiss-sponsored-ad-${slotId}`}
                        >
                            <Text style={styles.closeBtnText}>✕</Text>
                        </TouchableOpacity>
                    </View>
                    <div ref={containerRef} style={{ width: '100%', minHeight: compact ? 56 : 90, overflow: 'hidden' }}>
                        {React.createElement('ins', insProps)}
                    </div>
                </View>
            </View>
        </div>
    );
}

const styles = StyleSheet.create({
    wrapper: {
        paddingHorizontal: 20,
        marginVertical: 14,
        width: '100%',
    },
    wrapperCompact: {
        paddingHorizontal: 14,
        marginVertical: 6,
    },
    card: {
        backgroundColor: 'rgba(255, 255, 255, 0.03)',
        borderWidth: 1,
        borderColor: COLORS.border,
        borderRadius: 10,
        paddingVertical: 8,
        paddingHorizontal: 10,
        minHeight: 116,
        justifyContent: 'center',
    },
    cardCompact: {
        minHeight: 82,
        paddingVertical: 5,
        paddingHorizontal: 8,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 6,
    },
    labelBadge: {
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 4,
    },
    label: {
        color: COLORS.textMuted,
        fontSize: 9,
        fontWeight: '700',
        letterSpacing: 1,
    },
    closeBtn: {
        width: 22,
        height: 22,
        borderRadius: 11,
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.18)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    closeBtnText: {
        color: '#E5E7EB',
        fontSize: 11,
        fontWeight: '700',
        lineHeight: 13,
    },
});
