import * as React from 'react';
import { ActivityIndicator, Platform, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { AgentEvent } from '@/sync/typesRaw';
import { formatCompactionTokenCount } from '@/utils/compactionNotice';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';

type CompactionEvent = Extract<AgentEvent, { type: 'compaction' }>;

export function CompactionStatusIndicator({ status }: { status: CompactionEvent['status'] }) {
    if (status === 'running') {
        return <ActivityIndicator testID="compaction-detail-header-status" size="small" color="#007AFF" />;
    }
    if (status === 'completed') {
        return <Ionicons testID="compaction-detail-header-status" name="checkmark-circle" size={22} color="#34C759" />;
    }
    if (status === 'failed') {
        return <Ionicons testID="compaction-detail-header-status" name="close-circle" size={22} color="#FF3B30" />;
    }
    return <Ionicons testID="compaction-detail-header-status" name="remove-circle-outline" size={22} color="#8E8E93" />;
}

function statusLabel(status: CompactionEvent['status']): string {
    switch (status) {
        case 'running':
            return t('session.compaction.running');
        case 'completed':
            return t('session.compaction.completed');
        case 'cancelled':
            return t('session.compaction.cancelled');
        default:
            return t('session.compaction.failed');
    }
}

export const CompactionFullView = React.memo(function CompactionFullView(props: { event: CompactionEvent }) {
    const { theme } = useUnistyles();
    const { event } = props;
    const failed = event.status === 'failed';

    return (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
            <View testID="compaction-detail" style={styles.container}>
                <View style={styles.summaryRow}>
                    <View testID="compaction-detail-icon" style={styles.icon}>
                        <Ionicons
                            name={failed ? 'alert-circle-outline' : 'funnel-outline'}
                            size={20}
                            color={failed ? theme.colors.box.error.text : theme.colors.textSecondary}
                        />
                    </View>
                    <Text
                        testID="compaction-detail-status"
                        style={[styles.status, failed && { color: theme.colors.box.error.text }]}
                    >
                        {statusLabel(event.status)}
                    </Text>
                </View>

                {event.tokensBefore !== undefined && (
                    <View style={styles.factRow}>
                        <Text style={styles.label}>{t('tools.compactionDetail.before')}</Text>
                        <Text testID="compaction-detail-before" style={styles.value}>
                            {formatCompactionTokenCount(event.tokensBefore)} tokens
                        </Text>
                    </View>
                )}
                {event.tokensAfter !== undefined && (
                    <View style={styles.factRow}>
                        <Text style={styles.label}>{t('tools.compactionDetail.after')}</Text>
                        <Text testID="compaction-detail-after" style={styles.value}>
                            {formatCompactionTokenCount(event.tokensAfter)} tokens
                        </Text>
                    </View>
                )}
                {failed && event.failureReason ? (
                    <View style={styles.failureBox}>
                        <Text testID="compaction-detail-failure" style={styles.failureText}>{event.failureReason}</Text>
                    </View>
                ) : null}
            </View>
        </ScrollView>
    );
});

const styles = StyleSheet.create((theme) => ({
    scroll: { flex: 1 },
    content: { padding: 16 },
    container: { gap: 12 },
    summaryRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        marginBottom: 4,
    },
    icon: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    status: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    factRow: {
        flexDirection: 'row',
        alignItems: 'baseline',
        gap: 12,
    },
    label: {
        minWidth: 72,
        fontSize: 12,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
    },
    value: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
        ...Platform.select({
            ios: { fontFamily: 'Menlo' },
            android: { fontFamily: 'monospace' },
            default: { fontFamily: 'monospace' },
        }),
    },
    failureBox: {
        marginTop: 4,
        padding: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.box.error.background,
        borderWidth: 1,
        borderColor: theme.colors.box.error.border,
    },
    failureText: {
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.box.error.text,
    },
}));
