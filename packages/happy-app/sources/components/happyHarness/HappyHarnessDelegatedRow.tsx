import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { useElapsedTime } from '@/hooks/useElapsedTime';
import { t } from '@/text';
import { formatSubagentDuration, resolveSubagentModel, subagentStatusKey } from '@/utils/subagents';
import type { AgentState } from '@/sync/storageTypes';
import type { HappyHarnessToolCallMessage } from './adapter';
import { HappyHarnessToolGlyph } from './HappyHarnessToolGlyph';

type SubagentInfo = NonNullable<AgentState['subagents']>[number];

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function firstLine(value: string | undefined): string | undefined {
    const line = value?.split(/\r?\n/).find((part) => part.trim().length > 0)?.trim();
    if (!line) return undefined;
    return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

function normalizedStatus(message: HappyHarnessToolCallMessage, info: SubagentInfo | undefined): string {
    if (info?.status) return info.status;
    if (message.tool.state === 'running') return 'running';
    if (message.tool.state === 'error') return 'failed';
    // A background spawn completes the tool call as soon as the child starts. Until the child's
    // own state arrives, the launch must read as running rather than completed.
    if (asRecord(message.presentation)?.background === true) return 'running';
    return 'completed';
}

/**
 * A delegated child in the transcript. This is the same compact two-line row desktop draws for a
 * delegation — the call's own words and model above, its state and time below — rather than the
 * bordered rich-result card used for media or a file diff. Pressing it opens the child's stream.
 */
export const HappyHarnessDelegatedRow = React.memo(function HappyHarnessDelegatedRow(props: {
    message: HappyHarnessToolCallMessage;
    info?: SubagentInfo;
    onPress?: () => void;
}) {
    const { theme } = useUnistyles();
    const { message, info } = props;
    const presentation = asRecord(message.presentation);
    const input = asRecord(message.tool.input);
    const model = asRecord(presentation?.model);
    const launchModel = stringValue(info?.startModel)
        ?? stringValue(model?.name)
        ?? stringValue(model?.modelId)
        ?? stringValue(input?.model);
    const resolvedModel = resolveSubagentModel({
        model: stringValue(info?.model),
        startModel: launchModel,
    });
    const modelName = resolvedModel.label;
    const modelFallback = resolvedModel.fallback;
    const description = stringValue(input?.description)
        ?? stringValue(input?.title)
        ?? stringValue(input?.name)
        ?? stringValue(info?.description)
        ?? firstLine(stringValue(input?.prompt))
        ?? modelName
        ?? t('tools.activity.subAgent');
    const status = normalizedStatus(message, info);
    const statusKey = subagentStatusKey(status);
    const statusLabel = statusKey ? t(statusKey) : status;
    const startedAt = info?.startedAt ?? message.tool.startedAt ?? message.createdAt;
    const liveSeconds = useElapsedTime(status === 'running' ? startedAt : null);
    const elapsedMs = status === 'running'
        ? (startedAt ? Math.max(0, liveSeconds * 1000) : undefined)
        : info?.updatedAt !== undefined && info.updatedAt >= startedAt
            ? info.updatedAt - startedAt
            : message.tool.completedAt !== null && message.tool.completedAt >= startedAt
                ? message.tool.completedAt - startedAt
                : undefined;
    const meta = [
        statusLabel,
        elapsedMs !== undefined ? formatSubagentDuration(elapsedMs) : undefined,
    ].filter(Boolean).join(' · ');
    const accessibilityLabel = [
        t('tools.names.agent'),
        description,
        modelName,
        meta,
    ].filter(Boolean).join(' · ');
    return (
        <View testID="happy-harness-delegated-agent" style={styles.container}>
            <Pressable
                testID={message.tool.callId ? `tool-call-${message.tool.callId}` : `happy-harness-delegated-${message.id}`}
                onPress={props.onPress}
                accessibilityRole="button"
                accessibilityLabel={accessibilityLabel}
                accessibilityState={status === 'running' ? { busy: true } : undefined}
                style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}
            >
                <View style={styles.glyph}>
                    <HappyHarnessToolGlyph
                        glyph={{ family: 'ionicons', name: 'hardware-chip-outline' }}
                        size={14}
                        color={status === 'running' ? theme.colors.box.warning.text : theme.colors.textSecondary}
                    />
                </View>
                <View style={styles.content}>
                    <View style={styles.primary}>
                        <Text style={styles.verb} numberOfLines={1}>{t('tools.names.agent')}</Text>
                        <Text style={styles.task} numberOfLines={1}>{description}</Text>
                        {modelName && modelName !== description ? (
                            <>
                                <Text style={styles.dot} numberOfLines={1}>·</Text>
                                <Text
                                    testID="happy-harness-delegated-model"
                                    style={[
                                        styles.model,
                                        modelFallback ? { color: theme.colors.box.warning.text } : null,
                                    ]}
                                    numberOfLines={1}
                                >
                                    {modelName}
                                </Text>
                                {modelFallback ? (
                                    <Text
                                        testID="happy-harness-delegated-model-fallback"
                                        style={[styles.model, { color: theme.colors.box.warning.text }]}
                                        numberOfLines={1}
                                    >
                                        · {t('session.subagentModelFallbackShort')}
                                    </Text>
                                ) : null}
                            </>
                        ) : null}
                    </View>
                    <Text testID="happy-harness-delegated-meta" style={styles.meta} numberOfLines={1}>
                        {meta}
                    </Text>
                </View>
            </Pressable>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        marginVertical: 2,
        borderRadius: 4,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        minHeight: 44,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 4,
    },
    glyph: {
        width: 20,
        height: 20,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 10,
    },
    content: {
        flex: 1,
        minWidth: 0,
        gap: 0,
    },
    primary: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: 20,
        minWidth: 0,
    },
    verb: {
        flexShrink: 0,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    task: {
        flexShrink: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    dot: {
        flexShrink: 0,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    model: {
        flexShrink: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    meta: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
}));
