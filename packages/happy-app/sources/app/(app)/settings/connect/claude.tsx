import React from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { t } from '@/text';

/**
 * Claude OAuth is not wired into the App yet. The supported path is the CLI connection, so this
 * page is only the exact command to run; it is styled as one iOS inset card rather than a
 * separate terminal page.
 */
export default function ClaudeOAuth() {
    const { theme } = useUnistyles();
    const command = 'happy connect claude';

    return (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
            <View style={styles.column}>
                <Text style={styles.instruction}>{t('settings.connectCommandInstruction')}</Text>
                <View testID="connect-claude-card" style={[styles.card, { borderColor: theme.colors.divider }]}>
                    <View style={styles.tile}>
                        <Ionicons name="terminal-outline" size={20} color="#FFFFFF" />
                    </View>
                    <Text selectable style={[styles.command, { color: theme.colors.text }]}>
                        <Text style={styles.prompt}>$ </Text>
                        {command}
                    </Text>
                    <Pressable
                        testID="connect-claude-copy"
                        accessibilityRole="button"
                        accessibilityLabel={t('common.copy')}
                        onPress={() => {
                            void Clipboard.setStringAsync(command);
                        }}
                        hitSlop={10}
                        style={({ pressed }) => [styles.copy, { opacity: pressed ? 0.5 : 0.7 }]}
                    >
                        <Ionicons name="copy-outline" size={20} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
            </View>
        </ScrollView>
    );
}

const styles = StyleSheet.create((theme) => ({
    scroll: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    content: {
        flexGrow: 1,
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 24,
    },
    column: {
        width: '100%',
        maxWidth: layout.maxWidth,
    },
    instruction: {
        ...Typography.default(),
        fontSize: 17,
        lineHeight: 24,
        color: theme.colors.textSecondary,
        marginBottom: 24,
    },
    card: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        padding: 16,
        borderRadius: 26,
        borderWidth: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.surface,
    },
    tile: {
        width: 30,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#1F1E1C',
    },
    command: {
        flex: 1,
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
        fontSize: 14,
        lineHeight: 20,
    },
    prompt: {
        color: '#00A86B',
    },
    copy: {
        padding: 4,
    },
}));
