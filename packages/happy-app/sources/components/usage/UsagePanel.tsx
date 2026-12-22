import React from 'react';
import { useUsageOverview } from '@/hooks/useUsageOverview';
import { UsageOverviewView } from './UsageOverviewView';

/**
 * Settings › Usage. The data hook owns the provider RPC and daily-history reads; the view is a
 * presentational surface so the same page can be exercised with fixtures.
 */
export const UsagePanel = React.memo(function UsagePanel(_props: { sessionId?: string }) {
    const { overview, loading, now } = useUsageOverview();
    return <UsageOverviewView overview={overview} loading={loading} now={now} />;
});
