/**
 * Gemma4Assistant.js
 * Cross-Platform AI Assistant UI for ShadowStream (Web, Android, iOS, Desktop)
 * Powered by Groq Cloud AI Gateway (/api/v1/ai/frontend-gateway)
 *
 * Uses pure React Native primitives (no DOM elements or CSS imports) so it
 * renders cleanly across Expo Web, Android APK, iOS IPA, and Electron.
 */
import React, { useState, useRef, useEffect } from 'react';
import {
    View,
    Text,
    TouchableOpacity,
    TextInput,
    ScrollView,
    StyleSheet,
    Platform,
    KeyboardAvoidingView,
    useWindowDimensions,
} from 'react-native';
import {
    getCurrentScreenMode,
    setScreenModeFromAssistant,
} from '../utils/assistantBridge';

export default function Gemma4Assistant({ onSetScreenMode, currentScreenMode }) {
    const { width, height } = useWindowDimensions();
    const [isOpen, setIsOpen] = useState(false);
    const [isScrolling, setIsScrolling] = useState(false);
    const [isHovered, setIsHovered] = useState(false);
    const [input, setInput] = useState('');
    const [messages, setMessages] = useState([
        {
            role: 'assistant',
            content:
                "Hi! I'm ShadowStream Copilot. Ask me for movies, TV shows, anime, live sports, cast info, or explicit screen controls like \"switch to fill screen\".",
        },
    ]);
    const [isLoading, setIsLoading] = useState(false);
    const scrollViewRef = useRef(null);
    const scrollTimerRef = useRef(null);

    useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return;
        const onScroll = () => {
            setIsScrolling(true);
            if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
            scrollTimerRef.current = setTimeout(() => setIsScrolling(false), 650);
        };
        window.addEventListener('scroll', onScroll, { passive: true });
        return () => {
            window.removeEventListener('scroll', onScroll);
            if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
        };
    }, []);

    useEffect(() => {
        if (isOpen && scrollViewRef.current) {
            setTimeout(() => {
                scrollViewRef.current?.scrollToEnd?.({ animated: true });
            }, 60);
        }
    }, [messages, isOpen]);

    const resolveApiBase = () => {
        if (
            Platform.OS === 'web' &&
            typeof window !== 'undefined' &&
            window.location &&
            window.location.origin
        ) {
            const origin = window.location.origin;
            if (origin.includes('localhost') || origin.includes('127.0.0.1')) {
                return 'http://localhost:5000';
            }
            return '';
        }
        return 'https://ssmoviestvs.site';
    };

    const handleScreenModeCommand = (mode, description) => {
        setScreenModeFromAssistant(mode);
        if (typeof onSetScreenMode === 'function') {
            onSetScreenMode(mode);
        }
        setMessages((prev) => [
            ...prev,
            { role: 'assistant', content: description },
        ]);
        setIsLoading(false);
    };

    const sanitizeReplyText = (raw) => {
        if (!raw || typeof raw !== 'string') return '';
        return raw
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/?[^>]+(>|$)/g, '')
            .replace(/^\s*\|[\s:\-|]+\|\s*$/gm, '')
            .replace(/^\s*\|\s*(.*?)\s*\|\s*$/gm, (_, row) =>
                '• ' + row.split('|').map(c => c.trim()).filter(Boolean).join(' — ')
            )
            .replace(/\*\*(.*?)\*\*/g, '$1')
            .replace(/__(.*?)__/g, '$1')
            .replace(/^\s*#{1,6}\s*/gm, '')
            .replace(/^\s*---\s*$/gm, '')
            .replace(/^\s*[-*]\s+/gm, '• ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    };

    const handleSend = async () => {
        const query = input.trim();
        if (!query || isLoading) return;

        const newMessages = [...messages, { role: 'user', content: query }];
        setMessages(newMessages);
        setInput('');
        setIsLoading(true);

        // Only intercept EXPLICIT player screen-mode commands so normal queries
        // like "tell me the full cast" or "full episodes" go to the AI.
        const lower = query.toLowerCase().trim();
        const explicitCmdMatch =
            lower.match(/^(?:please\s+)?(?:switch|set|change|put|make)(?:\s+(?:the\s+)?(?:player|video|screen|aspect(?:\s+ratio)?|mode))*\s+(?:to\s+|mode\s+)?(fill|full|crop|stretch|fit)(?:\s+(?:screen|mode|ratio))?[.!]?$/i) ||
            lower.match(/^(fill|full|crop|stretch|fit)(?:\s+(?:screen|mode))?[.!]?$/i);
        if (explicitCmdMatch) {
            const cmd = explicitCmdMatch[1].toLowerCase();
            const modeDescriptions = {
                fill: 'Switched player screen mode to Fill (content fills viewport, zero black bars).',
                full: 'Switched player screen mode to Full (immersive 1.08x full viewport overscan).',
                crop: 'Switched player screen mode to Crop (2.39:1 scope cinema crop).',
                stretch: 'Switched player screen mode to Stretch (full viewport anamorphic stretch).',
                fit: 'Switched player screen mode to Fit (original aspect ratio with letterboxing).',
            };
            return handleScreenModeCommand(cmd, modeDescriptions[cmd]);
        }

        try {
            const apiBase = resolveApiBase();
            const res = await fetch(`${apiBase}/api/v1/ai/frontend-gateway`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    prompt: query,
                    conversation: newMessages.slice(-6),
                    context: {
                        currentScreenMode: currentScreenMode || getCurrentScreenMode(),
                        platform: Platform.OS,
                    },
                }),
            });

            if (!res.ok) {
                throw new Error(`Gateway returned HTTP ${res.status}`);
            }

            const data = await res.json();
            const cleanReply = sanitizeReplyText(data.reply);
            setMessages((prev) => [
                ...prev,
                {
                    role: 'assistant',
                    content:
                        cleanReply ||
                        "I couldn't process that right now, but feel free to search titles directly above!",
                },
            ]);
        } catch (err) {
            setMessages((prev) => [
                ...prev,
                {
                    role: 'assistant',
                    content:
                        "Connection hiccup — please try again in a moment, or use the Search bar above to jump straight to any movie, series, anime, or live sport.",
                },
            ]);
        } finally {
            setIsLoading(false);
        }
    };

    const windowCard = (
        <View
            style={[
                styles.window,
                {
                    width: Math.min(350, Math.max(260, width - 32)),
                    height: Math.min(460, Math.max(300, height - 110)),
                },
            ]}
        >
            <View style={styles.header}>
                <View style={styles.headerTitleRow}>
                    <View style={styles.statusDot} />
                    <Text style={styles.headerTitle}>
                        ShadowStream Copilot • Groq AI
                    </Text>
                </View>
                <TouchableOpacity
                    onPress={() => setIsOpen(false)}
                    style={styles.closeBtn}
                    accessibilityLabel="Close Assistant"
                >
                    <Text style={styles.closeBtnText}>✕</Text>
                </TouchableOpacity>
            </View>

            <ScrollView
                ref={scrollViewRef}
                style={styles.messagesScroll}
                contentContainerStyle={styles.messagesContainer}
            >
                {messages.map((m, idx) => {
                    const isUser = m.role === 'user';
                    return (
                        <View
                            key={idx}
                            style={[
                                styles.msgRow,
                                isUser ? styles.msgRowUser : styles.msgRowAssistant,
                            ]}
                        >
                            <View
                                style={[
                                    styles.msgBubble,
                                    isUser
                                        ? styles.msgBubbleUser
                                        : styles.msgBubbleAssistant,
                                ]}
                            >
                                <Text
                                    style={[
                                        styles.msgText,
                                        isUser
                                            ? styles.msgTextUser
                                            : styles.msgTextAssistant,
                                    ]}
                                >
                                    {m.content}
                                </Text>
                            </View>
                        </View>
                    );
                })}
                {isLoading && (
                    <View style={[styles.msgRow, styles.msgRowAssistant]}>
                        <View style={[styles.msgBubble, styles.msgBubbleAssistant]}>
                            <Text style={styles.thinkingText}>
                                Searching ShadowStream catalog with Groq AI...
                            </Text>
                        </View>
                    </View>
                )}
            </ScrollView>

            <View style={styles.inputBar}>
                <TextInput
                    style={styles.input}
                    placeholder="Ask for movies, series, or screen modes..."
                    placeholderTextColor="#6b7280"
                    value={input}
                    onChangeText={setInput}
                    editable={!isLoading}
                    onSubmitEditing={handleSend}
                    returnKeyType="send"
                />
                <TouchableOpacity
                    style={[
                        styles.sendBtn,
                        (isLoading || !input.trim()) && styles.sendBtnDisabled,
                    ]}
                    onPress={handleSend}
                    disabled={isLoading || !input.trim()}
                    accessibilityLabel="Send Message"
                >
                    <Text style={styles.sendBtnText}>➤</Text>
                </TouchableOpacity>
            </View>
        </View>
    );

    return (
        <View
            pointerEvents="box-none"
            style={[
                styles.container,
                Platform.OS === 'web' && styles.webFixedContainer,
            ]}
        >
            {!isOpen && (
                <TouchableOpacity
                    style={[
                        styles.bubble,
                        {
                            opacity: isHovered ? 0.96 : (isScrolling ? 0.26 : 0.55),
                        },
                    ]}
                    onPress={() => setIsOpen(true)}
                    activeOpacity={0.9}
                    accessibilityRole="button"
                    accessibilityLabel="Open ShadowStream AI Assistant"
                    {...(Platform.OS === 'web'
                        ? {
                              onMouseEnter: () => setIsHovered(true),
                              onMouseLeave: () => setIsHovered(false),
                          }
                        : {})}
                >
                    <Text style={styles.bubbleIcon}>✦</Text>
                </TouchableOpacity>
            )}

            {isOpen &&
                (Platform.OS === 'ios' ? (
                    <KeyboardAvoidingView behavior="padding">
                        {windowCard}
                    </KeyboardAvoidingView>
                ) : (
                    windowCard
                ))}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        position: 'absolute',
        bottom: 18,
        right: 16,
        zIndex: 99999,
        elevation: 16,
    },
    webFixedContainer: {
        position: 'fixed',
    },
    bubble: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(99, 102, 241, 0.32)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.28)',
        borderRadius: 19,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.28,
        shadowRadius: 6,
    },
    badge: {
        display: 'none',
    },
    badgeText: {
        color: '#ffffff',
        fontSize: 10,
        fontWeight: '700',
    },
    bubbleIcon: {
        color: 'rgba(255, 255, 255, 0.92)',
        fontSize: 15,
        fontWeight: '700',
    },
    window: {
        width: 340,
        height: 460,
        backgroundColor: '#11141c',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.14)',
        borderRadius: 16,
        overflow: 'hidden',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 12 },
        shadowOpacity: 0.75,
        shadowRadius: 24,
    },
    header: {
        backgroundColor: '#1a1e29',
        paddingVertical: 12,
        paddingHorizontal: 14,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        borderBottomWidth: 1,
        borderBottomColor: 'rgba(255, 255, 255, 0.08)',
    },
    headerTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    statusDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: '#10b981',
    },
    headerTitle: {
        color: '#f3f4f6',
        fontSize: 13,
        fontWeight: '600',
    },
    closeBtn: {
        padding: 4,
    },
    closeBtnText: {
        color: '#9ca3af',
        fontSize: 16,
        fontWeight: '600',
    },
    messagesScroll: {
        flex: 1,
    },
    messagesContainer: {
        padding: 12,
        gap: 10,
    },
    msgRow: {
        maxWidth: '86%',
    },
    msgRowUser: {
        alignSelf: 'flex-end',
    },
    msgRowAssistant: {
        alignSelf: 'flex-start',
    },
    msgBubble: {
        paddingVertical: 9,
        paddingHorizontal: 13,
        borderRadius: 14,
    },
    msgBubbleUser: {
        backgroundColor: '#6366f1',
        borderBottomRightRadius: 3,
    },
    msgBubbleAssistant: {
        backgroundColor: '#232838',
        borderBottomLeftRadius: 3,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.06)',
    },
    msgText: {
        fontSize: 13,
        lineHeight: 19,
    },
    msgTextUser: {
        color: '#ffffff',
    },
    msgTextAssistant: {
        color: '#e5e7eb',
    },
    thinkingText: {
        fontSize: 13,
        fontStyle: 'italic',
        color: '#9ca3af',
    },
    inputBar: {
        flexDirection: 'row',
        alignItems: 'center',
        padding: 10,
        backgroundColor: '#181d27',
        borderTopWidth: 1,
        borderTopColor: 'rgba(255, 255, 255, 0.08)',
        gap: 8,
    },
    input: {
        flex: 1,
        backgroundColor: '#0f131a',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.12)',
        color: '#ffffff',
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        fontSize: 13,
    },
    sendBtn: {
        backgroundColor: '#6366f1',
        borderRadius: 8,
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
    },
    sendBtnDisabled: {
        backgroundColor: '#374151',
        opacity: 0.6,
    },
    sendBtnText: {
        color: '#ffffff',
        fontSize: 14,
        fontWeight: '700',
    },
});
