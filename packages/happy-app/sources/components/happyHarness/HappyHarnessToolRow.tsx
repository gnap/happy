import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { hapticsLight } from '@/components/haptics';
import { sessionFileHref } from '@/utils/filePathParam';
import { parseSessionFileReference } from '@/utils/sessionFileLinks';
import { t } from '@/text';
import { toolTranslate } from './toolTranslate';
import { Typography } from '@/constants/Typography';
import type { HappyHarnessToolCallMessage } from './adapter';
import { HappyHarnessToolGlyph } from './HappyHarnessToolGlyph';
import {
    buildHappyHarnessToolWords,
    formatToolWordCount,
    happyHarnessToolWordsSpoken,
} from './toolWords';

/**
 * One untyped Happy Harness tool call as the official single-line ToolWords row:
 * a glyph or spinner, the verb and subject (commands/files in mono), and the
 * file-change counts. Pressing opens the call's own ToolDetail screen; the eye
 * button opens the workspace file when the call names one.
 */
export const HappyHarnessToolRow = React.memo(function HappyHarnessToolRow(props: {
    message: HappyHarnessToolCallMessage;
    sessionId?: string;
    subagentId?: string;
    onPress?: () => void;
}) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { tool } = props.message;
    const words = React.useMemo(
        () => buildHappyHarnessToolWords({ tool, presentation: props.message.presentation }, toolTranslate),
        [tool, props.message.presentation],
    );
    const running = tool.state === 'running';
    const failed = tool.state === 'error';
    const stillGlyph = running && words.glyph.name === 'time-outline';
    const ink = failed
        ? theme.colors.textDestructive
        : props.message.elevated
            ? theme.colors.box.warning.text
            : theme.colors.textSecondary;
    const spoken = React.useMemo(
        () => happyHarnessToolWordsSpoken(tool, words, toolTranslate),
        [tool, words],
    );
    const rowTestID = tool.callId ? `tool-call-${tool.callId}` : `happy-harness-tool-row-${props.message.id}`;
    const openTool = React.useCallback(() => {
        if (props.onPress) {
            props.onPress();
            return;
        }
        if (!props.sessionId) return;
        router.push((
            `/session/${props.sessionId}/message/${props.message.id}`
            + (props.subagentId ? `?subagent=${encodeURIComponent(props.subagentId)}` : '')
        ) as any);
    }, [props.onPress, props.sessionId, props.subagentId, props.message.id, router]);
    const openFile = React.useCallback((event: { stopPropagation?: () => void }) => {
        event.stopPropagation?.();
        if (!props.sessionId || !words.openableFilePath) return;
        const reference = parseSessionFileReference(words.openableFilePath);
        router.push(sessionFileHref(props.sessionId, reference.path, {
            line: reference.line,
            column: reference.column,
            subagentId: props.subagentId,
        }) as any);
    }, [props.sessionId, props.subagentId, words.openableFilePath, router]);
    const copySubject = React.useCallback(() => {
        if (words.subject.length === 0) return;
        hapticsLight();
        void Clipboard.setStringAsync(words.subject);
    }, [words.subject]);

    return (
        <View testID="happy-harness-tool-row" style={styles.container}>
            <Pressable
                testID={rowTestID}
                onPress={openTool}
                onLongPress={words.subject.length > 0 ? copySubject : undefined}
                accessibilityRole="button"
                accessibilityLabel={spoken}
                accessibilityState={running ? { busy: true } : undefined}
                style={({ pressed }) => [styles.header, pressed && { opacity: 0.6 }]}
            >
                <View style={styles.glyph}>
                    {running && !stillGlyph ? (
                        <ActivityIndicator
                            testID={`${rowTestID}-spinner`}
                            size="small"
                            color={theme.colors.textSecondary}
                            style={styles.spinner}
                        />
                    ) : (
                        <View testID={`${rowTestID}-glyph`}>
                            <HappyHarnessToolGlyph glyph={words.glyph} size={14} color={ink} />
                        </View>
                    )}
                </View>
                <View style={styles.line}>
                    {words.verb.length > 0 ? (
                        <Text
                            testID={`${rowTestID}-verb`}
                            style={[styles.verb, { color: ink }]}
                            numberOfLines={1}
                        >
                            {words.verb}
                        </Text>
                    ) : null}
                    {words.subject.length > 0 ? (
                        <Text
                            testID={`${rowTestID}-subject`}
                            style={[styles.subject, words.mono && styles.subjectMono, { color: ink }]}
                            numberOfLines={1}
                        >
                            {words.subject}
                        </Text>
                    ) : null}
                    {words.added !== undefined ? (
                        <Text
                            testID={`${rowTestID}-added`}
                            style={[styles.count, { color: failed ? ink : theme.colors.gitAddedText }]}
                            numberOfLines={1}
                        >
                            {`+${formatToolWordCount(words.added)}`}
                        </Text>
                    ) : null}
                    {words.deleted !== undefined ? (
                        <Text
                            testID={`${rowTestID}-deleted`}
                            style={[styles.count, { color: failed ? ink : theme.colors.gitRemovedText }]}
                            numberOfLines={1}
                        >
                            {`−${formatToolWordCount(words.deleted)}`}
                        </Text>
                    ) : null}
                </View>
            </Pressable>
            {props.sessionId && words.openableFilePath ? (
                <Pressable
                    testID={`${rowTestID}-open-file`}
                    onPress={openFile}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('files.openFile', { name: words.openableFilePath.split('/').pop() || words.openableFilePath })}
                    style={({ pressed }) => [styles.openFile, pressed && { opacity: 0.6 }]}
                >
                    <Ionicons name="eye-outline" size={15} color={theme.colors.textSecondary} />
                </Pressable>
            ) : null}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        marginVertical: 2,
        borderRadius: 4,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 28,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 4,
        flex: 1,
        minWidth: 0,
    },
    glyph: {
        width: 20,
        height: 20,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 10,
    },
    spinner: {
        transform: [{ scaleX: 0.6 }, { scaleY: 0.6 }],
    },
    line: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flex: 1,
        minWidth: 0,
    },
    verb: {
        flexShrink: 0,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('medium'),
    },
    subject: {
        flexShrink: 1,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('regular'),
    },
    subjectMono: {
        fontSize: 14,
        ...Typography.mono('regular'),
    },
    count: {
        flexShrink: 0,
        fontSize: 12,
        lineHeight: 20,
        ...Typography.mono('regular'),
    },
    openFile: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 2,
    },
}));
