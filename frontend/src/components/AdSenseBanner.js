import React, { useEffect, useRef } from 'react';
import { Platform, View, Text, StyleSheet } from 'react-native';
import { COLORS } from '../theme/colors';

const ADSENSE_CLIENT = 'ca-pub-6153181915558699';

/**
 * Renders a non-intrusive responsive Google AdSense display slot on web/PWA/wrapper builds.
 * Native mobile/desktop WebView wrappers load https://ssmoviestvs.site, so Platform.OS === 'web'
 * covers the browser as well as Android APK, Electron Windows/Linux/macOS, and iOS WKWebView apps.
 */
export default function AdSenseBanner({ slot = '', format = 'auto', style = null, label = 'SPONSORED' }) {
    const containerRef = useRef(null);
    const pushedRef = useRef(false);

    useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined' || pushedRef.current) return;

        // Ensure AdSense script is present if an offline wrapper didn't inject head script
        if (typeof document !== 'undefined' && !document.querySelector('script[src*="adsbygoogle.js"]')) {
            const s = document.createElement('script');
            s.async = true;
            s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`;
            s.crossOrigin = 'anonymous';
            document.head.appendChild(s);
        }

        const timer = setTimeout(() => {
            try {
                if (typeof window !== 'undefined') {
                    window.adsbygoogle = window.adsbygoogle || [];
                    window.adsbygoogle.push({});
                    pushedRef.current = true;
                }
            } catch (_) {}
        }, 120);

        return () => clearTimeout(timer);
    }, []);

    if (Platform.OS !== 'web') {
        return null;
    }

    const insProps = {
        className: 'adsbygoogle',
        style: { display: 'block', width: '100%', minHeight: '90px' },
        'data-ad-client': ADSENSE_CLIENT,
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
