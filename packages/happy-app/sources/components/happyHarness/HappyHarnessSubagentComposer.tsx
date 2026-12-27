import * as React from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/**
 * Small follow-up composer for a Happy Harness child agent.
 *
 * The sub-agent screen stays outside the shared session composer shell: a child has no
 * attachments, profile picker or model selector of its own, only a follow-up message (which the
 * daemon steers into the running child) and a stop action while it works.
 */
export const HappyHarnessSubagentComposer = React.memo(function HappyHarnessSubagentComposer(props: {
    value: string;
    onChangeText: (value: string) => void;
    onSend: () => void;
    onAbort?: () => void;
    sending?: boolean;
    working?: boolean;
    error?: string | null;
    bottomInset?: number;
}) {
    const { theme } = useUnistyles();
    const canSend = props.value.trim().length > 0 && !props.sending;
    return (
        <View
            testID="subagent-composer"
            style={[stylesheet.composerBar, { paddingBottom: Math.max(props.bottomInset ?? 0, 10) }]}
        >
            {props.error ? (
                <Text testID="subagent-composer-error" style={stylesheet.composerError}>
                    {props.error}
                </Text>
            ) : null}
            <View style={stylesheet.composerRow}>
                <TextInput
                    testID="subagent-composer-input"
                    value={props.value}
                    onChangeText={props.onChangeText}
                    placeholder={t('session.inputPlaceholder')}
                    placeholderTextColor={theme.colors.textSecondary}
                    multiline
                    editable={!props.sending}
                    style={[
                        stylesheet.composerInput,
                        {
                            color: theme.colors.text,
                            borderColor: theme.colors.divider,
                            backgroundColor: theme.colors.surfaceHigh,
                        },
                    ]}
                />
                {props.working && props.onAbort ? (
                    <Pressable
                        testID="subagent-composer-stop"
                        accessibilityRole="button"
                        accessibilityLabel={t('session.turnStopped')}
                        onPress={props.onAbort}
                        style={[
                            stylesheet.composerStop,
                            { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider },
                        ]}
                    >
                        <Ionicons name="stop" size={17} color={theme.colors.text} />
                    </Pressable>
                ) : null}
                <Pressable
                    testID="subagent-composer-send"
                    accessibilityRole="button"
                    accessibilityLabel={t('tools.names.sendMessage')}
                    onPress={props.onSend}
                    disabled={!canSend}
                    style={[
                        stylesheet.composerSend,
                        {
                            backgroundColor: theme.colors.button.primary.background,
                            opacity: canSend ? 1 : 0.4,
                        },
                    ]}
                >
                    {props.sending
                        ? <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                        : <Ionicons name="arrow-up" size={18} color={theme.colors.button.primary.tint} />}
                </Pressable>
            </View>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    composerBar: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 12,
        paddingTop: 10,
        gap: 6,
    },
    composerRow: {
        flexDirection: 'row',
        alignItems: 'flex-end',
        gap: 8,
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
    },
    composerInput: {
        flex: 1,
        minHeight: 40,
        maxHeight: 120,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 18,
        paddingHorizontal: 14,
        paddingTop: 10,
        paddingBottom: 10,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('regular'),
    },
    composerSend: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    composerStop: {
        width: 36,
        height: 36,
        borderRadius: 18,
        borderWidth: StyleSheet.hairlineWidth,
        alignItems: 'center',
        justifyContent: 'center',
    },
    composerError: {
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textDestructive,
        ...Typography.ui('regular'),
    },
}));
