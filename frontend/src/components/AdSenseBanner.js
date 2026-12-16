import React, { useEffect, useRef } from 'react';
import { Platform, View, Text, StyleSheet } from 'react-native';
import { COLORS } from '../theme/colors';

const ADSENSE_CLIENT = 'ca-pub-6153181915558699';
const ADMOB_APP_ID = 'ca-app-pub-6153181915558699~3081162043';
const ADMOB_BANNER_UNIT_ID = 'ca-app-pub-6153181915558699/4134243478';

/**
 * Renders a non-intrusive responsive Google AdSense / AdMob WebView display slot.
 * Native mobile/desktop WebView wrappers load https://ssmoviestvs.site, so Platform.OS === 'web'
 * covers the browser as well as Android APK (linked to AdMob App & Banner IDs), Electron, and iOS.
 */
export default function AdSenseBanner({ slot = '', format = 'auto', style = null, label = 'SPONSORED' }) {
    const containerRef = useRef(null);
    const pushedRef = useRef(false);

    useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined' || pushedRef.current) return;

        // If inside the Android APK wrapper, ensure its native AdMob banner is enabled on non-player views
        try {
            if (window.ShadowStreamNative && typeof window.ShadowStreamNative.setAdMobBannerVisible === 'function') {
                window.ShadowStreamNative.setAdMobBannerVisible(true);
            }
        } catch (_) {}

        // Ensure AdSense script is present if an offline wrapper didn't inject head script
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
            if (pushedRef.current) return;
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
    }, []);

    if (Platform.OS !== 'web') {
        return null;
    }

    const insProps = {
        className: 'adsbygoogle',
        style: { display: 'block', width: '100%', minHeight: '90px' },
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
        <View style={[styles.wrapper, style]}>
            <View style={styles.card}>
                <Text style={styles.label}>{label}</Text>
                <div ref={containerRef} style={{ width: '100%', minHeight: 90, overflow: 'hidden' }}>
                    {React.createElement('ins', insProps)}
                </div>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    wrapper: {
        paddingHorizontal: 20,
        marginVertical: 14,
        width: '100%',
    },
    card: {
        backgroundColor: 'rgba(255, 255, 255, 0.025)',
        borderWidth: 1,
        borderColor: COLORS.border,
        borderRadius: 10,
        paddingVertical: 8,
        paddingHorizontal: 10,
        minHeight: 112,
        justifyContent: 'center',
    },
    label: {
        color: COLORS.textMuted,
        fontSize: 9,
        fontWeight: '700',
        letterSpacing: 1,
        marginBottom: 4,
    },
});
