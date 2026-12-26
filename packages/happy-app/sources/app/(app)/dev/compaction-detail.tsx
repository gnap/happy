import * as React from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { CompactionFullView } from '@/components/tools/CompactionFullView';
import { t } from '@/text';

export default React.memo(function CompactionDetailFixture() {
    const { status } = useLocalSearchParams<{ status?: string }>();
    const failed = status === 'failed';
    const event = failed
        ? {
            type: 'compaction' as const,
            compactionId: 'fixture-compaction-failed',
            status: 'failed' as const,
            trigger: 'automatic' as const,
            tokensBefore: 249_234,
            failureReason: 'The provider refused to summarize this context.',
            startedAt: 1_000,
            completedAt: 2_000,
        }
        : {
            type: 'compaction' as const,
            compactionId: 'fixture-compaction-completed',
            status: 'completed' as const,
            trigger: 'manual' as const,
            tokensBefore: 249_234,
            tokensAfter: 5_330,
            startedAt: 1_000,
            completedAt: 2_000,
        };
    return (
        <>
            <Stack.Screen options={{ headerTitle: t('tools.compactionDetail.title') }} />
            <CompactionFullView event={event} />
        </>
    );
});
