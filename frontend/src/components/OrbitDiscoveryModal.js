import React, { useMemo, useState, useEffect, useCallback } from 'react';
import {
    View,
    Text,
    Modal,
    TouchableOpacity,
    StyleSheet,
    useWindowDimensions,
    Platform,
    Alert,
} from 'react-native';
import Poster from './Poster';
import { WatchlistAPI } from '../utils/storage';

const ORBIT_MOODS = [
    { id: 'all', label: 'All Moods', color: '#c4f82a', match: () => true },
    { id: 'crimson', label: 'Action & Thriller', color: '#ef4444', match: (t) => /action|thriller|crime|war|combat|fight|revenge|heist|mission/i.test(t) },
    { id: 'amber', label: 'Sci-Fi & Adventure', color: '#f59e0b', match: (t) => /sci-fi|science|space|future|adventure|epic|dune|star|alien|robot/i.test(t) },
    { id: 'emerald', label: 'Drama & Family', color: '#22c55e', match: (t) => /drama|family|life|love|story|comedy|heart|home|music/i.test(t) },
    { id: 'cyan', label: 'Anime & Fantasy', color: '#22d3ee', match: (t) => /anime|fantasy|magic|dragon|demon|one piece|naruto|wizard|quest|animation/i.test(t) },
    { id: 'violet', label: 'Mystery & Horror', color: '#a855f7', match: (t) => /mystery|horror|dark|ghost|night|shadow|secret|witch|dead|curse/i.test(t) },
    { id: 'silver', label: 'Classics & Top Rated', color: '#e2e8f0', match: (t, item) => Number(item?.rating || 0) >= 7.5 || Number(item?.year || 9999) <= 2012 },
];

export default function OrbitDiscoveryModal({ visible, onClose, items = [], onWatch, onDetails }) {
    const { width, height } = useWindowDimensions();
    const [moodId, setMoodId] = useState('all');
    const [activeIdx, setActiveIdx] = useState(0);
    const [spinOffset, setSpinOffset] = useState(0);
    const [savedMap, setSavedMap] = useState({});

    const activeMood = useMemo(
        () => ORBIT_MOODS.find((m) => m.id === moodId) || ORBIT_MOODS[0],
        [moodId]
    );

    const uniquePool = useMemo(() => {
        const seen = new Set();
        const out = [];
        for (const it of items) {
            if (!it || !(it.title || it.name) || !(it.poster || it.backdrop)) continue;
            const key = String(it.slug || it.id || (it.title || it.name)).toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(it);
        }
        out.sort((a, b) => (Number(b.popularity || 0) - Number(a.popularity || 0)) || (Number(b.rating || 0) - Number(a.rating || 0)));
        return out;
    }, [items]);

    const filteredPool = useMemo(() => {
        if (moodId === 'all') return uniquePool;
        const matched = uniquePool.filter((it) => {
            const text = `${it.title || it.name || ''} ${it.overview || it.description || ''} ${(it.genres || []).join(' ')} ${it.type || ''}`;
            return activeMood.match(text, it);
        });
        return matched.length >= 6 ? matched : uniquePool;
    }, [uniquePool, moodId, activeMood]);

    useEffect(() => {
        setActiveIdx(0);
        setSpinOffset(0);
    }, [moodId, visible]);

    const safeIdx = filteredPool.length > 0 ? ((activeIdx % filteredPool.length) + filteredPool.length) % filteredPool.length : 0;
    const centerItem = filteredPool[safeIdx] || null;

    const ringItems = useMemo(() => {
        if (filteredPool.length <= 1) return [];
        const maxRing = Math.min(12, filteredPool.length - 1);
        const list = [];
        for (let i = 1; i <= maxRing; i++) {
            const idx = (safeIdx + i) % filteredPool.length;
            list.push({ item: filteredPool[idx], idx, slot: i - 1, total: maxRing });
        }
        return list;
    }, [filteredPool, safeIdx]);

    const handleNext = useCallback(() => {
        if (filteredPool.length === 0) return;
        setActiveIdx((p) => (p + 1) % filteredPool.length);
        setSpinOffset((p) => p + 1);
    }, [filteredPool.length]);

    const handlePrev = useCallback(() => {
        if (filteredPool.length === 0) return;
        setActiveIdx((p) => (p - 1 + filteredPool.length) % filteredPool.length);
        setSpinOffset((p) => p - 1);
    }, [filteredPool.length]);

    const handleShuffle = useCallback(() => {
        if (filteredPool.length <= 1) return;
        const next = Math.floor(Math.random() * filteredPool.length);
        setActiveIdx(next);
        setSpinOffset((p) => p + 3);
    }, [filteredPool.length]);

    const handleToggleWatchlist = useCallback(() => {
        if (!centerItem) return;
        const id = centerItem.id || centerItem.slug;
        const currentlySaved = WatchlistAPI.isSaved(id);
        if (currentlySaved) {
            WatchlistAPI.remove(id);
            setSavedMap((p) => ({ ...p, [id]: false }));
            if (Platform.OS !== 'web') Alert.alert('Removed', `${centerItem.title} removed from Watchlist`);
        } else {
            WatchlistAPI.add(centerItem);
            setSavedMap((p) => ({ ...p, [id]: true }));
            if (Platform.OS !== 'web') Alert.alert('Saved', `${centerItem.title} added to Watchlist`);
        }
    }, [centerItem]);

    if (!visible) return null;

    const isCompact = width < 680;
    const stageSize = Math.min(width - 28, isCompact ? 360 : 720);
    const stageHeight = Math.min(height - 230, isCompact ? 340 : 410);
    const centerW = isCompact ? 156 : 196;
    const centerH = Math.round(centerW * 1.48);
    const rx = stageSize * (isCompact ? 0.39 : 0.42);
    const ry = stageHeight * 0.36;
    const satW = isCompact ? 64 : 88;
    const satH = Math.round(satW * 1.45);
    const isSaved = centerItem ? (savedMap[centerItem.id || centerItem.slug] ?? WatchlistAPI.isSaved(centerItem.id || centerItem.slug)) : false;

    return (
        <Modal
            visible={visible}
            transparent
            animationType="fade"
            onRequestClose={onClose}
        >
            <View style={[styles.backdrop, { backgroundColor: '#05060b' }]}>
                {/* Subtle mood tint glow */}
                <View
                    pointerEvents="none"
                    style={[
                        styles.glowOrb,
                        {
                            backgroundColor: activeMood.color,
                            width: stageSize * 0.72,
                            height: stageSize * 0.72,
                            borderRadius: stageSize * 0.36,
                        },
                        Platform.OS === 'web' ? { filter: 'blur(80px)', opacity: 0.18 } : { opacity: 0.06 },
                    ]}
                />

                {/* Top Header */}
                <View style={styles.topBar}>
                    <View>
                        <Text style={styles.brand}>◎ Orbit</Text>
                        <Text style={styles.tagline}>Pick a color. Spin the posters.</Text>
                    </View>
                    <TouchableOpacity
                        style={styles.closeBtn}
                        onPress={onClose}
                        accessibilityRole="button"
                        accessibilityLabel="Close Orbit discovery"
                    >
                        <Text style={styles.closeBtnText}>✕</Text>
                    </TouchableOpacity>
                </View>

                {/* Orbital Poster Stage */}
                <View style={[styles.stage, { width: stageSize, height: stageHeight }]}>
                    {ringItems.map(({ item, idx, slot, total }) => {
                        const angle = ((slot + spinOffset * 0.35) / total) * Math.PI * 2 - Math.PI / 2;
                        const x = stageSize / 2 + Math.cos(angle) * rx - satW / 2;
                        const y = stageHeight / 2 + Math.sin(angle) * ry - satH / 2;
                        const depth = (Math.sin(angle) + 1) / 2;
                        return (
                            <TouchableOpacity
                                key={`${item.slug || item.id}-${slot}`}
                                style={[
                                    styles.satellite,
                                    {
                                        left: x,
                                        top: y,
                                        width: satW,
                                        height: satH,
                                        opacity: 0.28 + depth * 0.42,
                                        transform: [{ scale: 0.8 + depth * 0.2 }],
                                        zIndex: Math.round(depth * 10),
                                    },
                                ]}
                                onPress={() => setActiveIdx(idx)}
                                activeOpacity={0.85}
                            >
                                <Poster
                                    url={item.poster || item.backdrop}
                                    title={item.title || item.name}
                                    style={StyleSheet.absoluteFill}
                                />
                            </TouchableOpacity>
                        );
                    })}

                    {/* Center Focused Poster */}
                    {centerItem && (
                        <View
                            style={[
                                styles.centerCard,
                                {
                                    width: centerW,
                                    height: centerH,
                                    left: stageSize / 2 - centerW / 2,
                                    top: stageHeight / 2 - centerH / 2,
                                    borderColor: activeMood.color,
                                },
                            ]}
                        >
                            <TouchableOpacity
                                style={StyleSheet.absoluteFill}
                                onPress={() => onWatch && onWatch(centerItem)}
                                activeOpacity={0.9}
                            >
                                <Poster
                                    url={centerItem.poster || centerItem.backdrop}
                                    title={centerItem.title || centerItem.name}
                                    style={StyleSheet.absoluteFill}
                                />
                            </TouchableOpacity>
                        </View>
                    )}

                    {/* Left / Right Spin Arrows */}
                    <TouchableOpacity
                        style={[styles.navArrow, { left: Math.max(8, stageSize / 2 - centerW / 2 - 56) }]}
                        onPress={handlePrev}
                        accessibilityLabel="Previous title"
                    >
                        <Text style={styles.navArrowText}>‹</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                        style={[styles.navArrow, { right: Math.max(8, stageSize / 2 - centerW / 2 - 56) }]}
                        onPress={handleNext}
                        accessibilityLabel="Next title"
                    >
                        <Text style={styles.navArrowText}>›</Text>
                    </TouchableOpacity>
                </View>

                {/* Focused Title Metadata + Mood Color Dots + Actions */}
                {centerItem && (
                    <View style={styles.footer}>
                        <Text style={styles.centerTitle} numberOfLines={2}>
                            {centerItem.title || centerItem.name}
                        </Text>
                        <Text style={styles.centerMeta}>
                            {[
                                centerItem.year,
                                centerItem.type === 'anime' ? 'Anime' : centerItem.type === 'tv' ? 'TV Series' : 'Movie',
                                activeMood.id !== 'all' ? activeMood.label : null,
                                centerItem.rating ? `★ ${Number(centerItem.rating).toFixed(1)}` : null,
                            ]
                                .filter(Boolean)
                                .join('  •  ')}
                        </Text>

                        {/* Mood Color Dots */}
                        <View style={styles.moodRow}>
                            {ORBIT_MOODS.map((m) => {
                                const selected = m.id === moodId;
                                return (
                                    <TouchableOpacity
                                        key={m.id}
                                        style={[
                                            styles.moodDotWrap,
                                            selected && { borderColor: '#ffffff', transform: [{ scale: 1.15 }] },
                                        ]}
                                        onPress={() => setMoodId(m.id)}
                                        accessibilityRole="button"
                                        accessibilityLabel={`Orbit mood ${m.label}`}
                                    >
                                        <View style={[styles.moodDot, { backgroundColor: m.color }]} />
                                    </TouchableOpacity>
                                );
                            })}
                        </View>

                        {/* Action Buttons */}
                        <View style={styles.actionsRow}>
                            <TouchableOpacity
                                style={[styles.watchBtn, { backgroundColor: activeMood.color }]}
                                onPress={() => onWatch && onWatch(centerItem)}
                                activeOpacity={0.85}
                            >
                                <Text style={styles.watchBtnText}>▶ Watch Now</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.iconActionBtn}
                                onPress={() => onDetails && onDetails(centerItem)}
                                accessibilityLabel="View title details"
                            >
                                <Text style={styles.iconActionText}>ℹ Details</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[styles.iconActionBtn, isSaved && { borderColor: activeMood.color }]}
                                onPress={handleToggleWatchlist}
                                accessibilityLabel="Toggle watchlist"
                            >
                                <Text style={styles.iconActionText}>{isSaved ? '✓ Saved' : '🔖 Save'}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.iconActionBtn}
                                onPress={handleShuffle}
                                accessibilityLabel="Spin to random poster"
                            >
                                <Text style={styles.iconActionText}>⇄ Spin</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                )}
            </View>
        </Modal>
    );
}

const styles = StyleSheet.create({
    backdrop: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 22,
        paddingHorizontal: 16,
    },
    glowOrb: {
        position: 'absolute',
        top: '20%',
        opacity: 0.12,
    },
    topBar: {
        width: '100%',
        maxWidth: 960,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        zIndex: 30,
    },
    brand: {
        color: '#ffffff',
        fontSize: 22,
        fontWeight: '800',
        letterSpacing: 0.3,
    },
    tagline: {
        color: 'rgba(255,255,255,0.62)',
        fontSize: 12,
        marginTop: 2,
    },
    closeBtn: {
        width: 38,
        height: 38,
        borderRadius: 19,
        backgroundColor: 'rgba(255,255,255,0.1)',
        borderWidth: 1,
        borderColor: 'rgba(255,255,255,0.18)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    closeBtnText: {
        color: '#ffffff',
        fontSize: 16,
        fontWeight: '600',
    },
    stage: {
        position: 'relative',
        alignItems: 'center',
        justifyContent: 'center',
    },
    satellite: {
        position: 'absolute',
        borderRadius: 10,
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: 'rgba(255,255,255,0.14)',
        backgroundColor: '#11141c',
    },
    centerCard: {
        position: 'absolute',
        borderRadius: 14,
        overflow: 'hidden',
        borderWidth: 2,
        backgroundColor: '#11141c',
        zIndex: 25,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 14 },
        shadowOpacity: 0.85,
        shadowRadius: 28,
        elevation: 18,
    },
    navArrow: {
        position: 'absolute',
        top: '44%',
        width: 40,
        height: 40,
        borderRadius: 20,
        backgroundColor: 'rgba(15, 20, 30, 0.78)',
        borderWidth: 1,
        borderColor: 'rgba(255,255,255,0.2)',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 30,
    },
    navArrowText: {
        color: '#ffffff',
        fontSize: 24,
        fontWeight: '400',
        lineHeight: 26,
    },
    footer: {
        alignItems: 'center',
        width: '100%',
        maxWidth: 680,
        zIndex: 30,
    },
    centerTitle: {
        color: '#ffffff',
        fontSize: 24,
        fontWeight: '800',
        textAlign: 'center',
    },
    centerMeta: {
        color: 'rgba(255,255,255,0.72)',
        fontSize: 13,
        marginTop: 4,
        textAlign: 'center',
    },
    moodRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        marginTop: 14,
    },
    moodDotWrap: {
        width: 30,
        height: 30,
        borderRadius: 15,
        padding: 3,
        borderWidth: 2,
        borderColor: 'transparent',
        alignItems: 'center',
        justifyContent: 'center',
    },
    moodDot: {
        width: 20,
        height: 20,
        borderRadius: 10,
    },
    actionsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        marginTop: 16,
    },
    watchBtn: {
        paddingHorizontal: 20,
        paddingVertical: 11,
        borderRadius: 999,
    },
    watchBtnText: {
        color: '#0a0b0f',
        fontSize: 13,
        fontWeight: '800',
    },
    iconActionBtn: {
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 999,
        backgroundColor: 'rgba(255,255,255,0.08)',
        borderWidth: 1,
        borderColor: 'rgba(255,255,255,0.18)',
    },
    iconActionText: {
        color: '#ffffff',
        fontSize: 13,
        fontWeight: '600',
    },
});
