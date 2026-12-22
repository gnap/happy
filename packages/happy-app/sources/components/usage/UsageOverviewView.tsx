import React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Text } from '@/components/StyledText';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { UsageActivityGrid } from './UsageActivityGrid';
import { UsageRing, usageTone } from './UsageRing';
import {
    formatUsageCompact,
    formatUsageResetTime,
    usageAgeLabel,
    type UsageAccountModel,
    type UsageOverviewModel,
    type UsageVendorModel,
    type UsageWindowModel,
} from './usageModel';

function testIdPart(value: string): string {
    return value.replace(/[^A-Za-z0-9_-]/g, '-');
}

const styles = StyleSheet.create((theme) => ({
    root: {
        width: '100%',
        alignItems: 'center',
        paddingBottom: 32,
    },
    column: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: 16,
        paddingTop: 16,
    },
    section: {
        marginBottom: 24,
    },
    sectionHeading: {
        marginBottom: 8,
        gap: 2,
    },
    sectionTitle: {
        ...Typography.ui('semiBold'),
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
    },
    sectionSubtitle: {
        ...Typography.ui('regular'),
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
    },
    card: {
        backgroundColor: theme.colors.surface,
        borderRadius: 26,
    },
    activityCard: {
        padding: 16,
    },
    accountCard: {
        paddingHorizontal: 16,
    },
    account: {
        paddingVertical: 16,
    },
    accountWithDivider: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    accountHeader: {
        flexDirection: 'row',
        alignItems: 'baseline',
        gap: 8,
        minWidth: 0,
    },
    accountName: {
        ...Typography.ui('semiBold'),
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
        flexShrink: 1,
    },
    accountPlan: {
        ...Typography.ui('regular'),
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        flexShrink: 0,
    },
    stripWrap: {
        marginTop: 6,
    },
    details: {
        marginTop: 6,
        gap: 4,
    },
    windowRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minHeight: 20,
    },
    windowLabel: {
        ...Typography.ui('regular'),
        width: 52,
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors.text,
    },
    windowResets: {
        ...Typography.ui('regular'),
        flex: 1,
        minWidth: 0,
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors.text,
    },
    windowGauge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        flexShrink: 0,
    },
    windowPercent: {
        ...Typography.ui('regular'),
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
    },
    windowPercentLow: {
        color: theme.colors.box.warning.text,
    },
    windowPercentCritical: {
        color: theme.colors.warningCritical,
    },
    updated: {
        ...Typography.ui('regular'),
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        marginTop: 2,
    },
    loading: {
        minHeight: 240,
        alignItems: 'center',
        justifyContent: 'center',
    },
    empty: {
        minHeight: 280,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        gap: 6,
    },
    emptyTitle: {
        ...Typography.ui('semiBold'),
        fontSize: 17,
        lineHeight: 22,
        color: theme.colors.text,
        textAlign: 'center',
    },
    emptyBody: {
        ...Typography.ui('regular'),
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
    },
}));

function windowLabel(window: UsageWindowModel): string {
    if (window.label) return window.label;
    switch (window.kind) {
        case 'week':
            return t('usage.week');
        case 'session':
            return t('usage.session');
        case 'month':
            return t('usage.month');
        default:
            return window.label ?? window.scope ?? t('usage.limitWindow');
    }
}

function windowResetLabel(window: UsageWindowModel, now: number): string | null {
    if (window.resetsAt === undefined) return null;
    return t('usage.resets', { time: formatUsageResetTime(window.resetsAt, now) });
}

function updatedLabel(refreshedAt: number, now: number): string {
    const age = usageAgeLabel(refreshedAt, now);
    switch (age.kind) {
        case 'justNow':
            return t('usage.updated', { age: t('usage.justNow') });
        case 'minutes':
            return t('usage.updated', { age: t('usage.minutesAgo', { count: age.count }) });
        case 'hours':
            return t('usage.updated', { age: t('usage.hoursAgo', { count: age.count }) });
        default:
            return t('usage.updated', { age: t('usage.daysAgo', { count: age.count }) });
    }
}

const UsageWindowRow = React.memo(function UsageWindowRow(props: {
    accountId: string;
    window: UsageWindowModel;
    now: number;
}) {
    const { window } = props;
    const tone = usageTone(window.left, window.blocking);
    return (
        <View
            style={styles.windowRow}
            testID={`usage-window-${testIdPart(props.accountId)}-${testIdPart(window.id)}`}
        >
            <Text style={styles.windowLabel}>{windowLabel(window)}</Text>
            <Text style={styles.windowResets} numberOfLines={1}>
                {windowResetLabel(window, props.now) ?? ''}
            </Text>
            <View style={styles.windowGauge}>
                <Text
                    style={[
                        styles.windowPercent,
                        tone === 'low' && styles.windowPercentLow,
                        tone === 'critical' && styles.windowPercentCritical,
                    ]}
                >
                    {t('usage.percentLeft', { percent: window.left })}
                </Text>
                <UsageRing left={window.left} tone={tone} />
            </View>
        </View>
    );
});

const UsageAccountView = React.memo(function UsageAccountView(props: {
    account: UsageAccountModel;
    divided: boolean;
    now: number;
}) {
    const { account } = props;
    return (
        <View
            style={[styles.account, props.divided && styles.accountWithDivider]}
            testID={`usage-account-${testIdPart(account.id)}`}
        >
            <View style={styles.accountHeader}>
                <Text style={styles.accountName} numberOfLines={1}>{account.name}</Text>
                {account.planName ? (
                    <Text style={styles.accountPlan} numberOfLines={1}>{account.planName}</Text>
                ) : null}
            </View>
            {account.strip ? (
                <View style={styles.stripWrap}>
                    <UsageActivityGrid
                        days={account.strip}
                        variant="strip"
                        testID={`usage-strip-${testIdPart(account.id)}`}
                    />
                </View>
            ) : null}
            {account.windows.length > 0 || account.refreshedAt !== undefined ? (
                <View style={styles.details}>
                    {account.windows.map((window) => (
                        <UsageWindowRow
                            key={window.id}
                            accountId={account.id}
                            window={window}
                            now={props.now}
                        />
                    ))}
                    {account.refreshedAt !== undefined ? (
                        <Text style={styles.updated}>
                            {updatedLabel(account.refreshedAt, props.now)}
                        </Text>
                    ) : null}
                </View>
            ) : null}
        </View>
    );
});

const UsageVendorSection = React.memo(function UsageVendorSection(props: {
    vendor: UsageVendorModel;
    now: number;
}) {
    const { vendor } = props;
    return (
        <View style={styles.section} testID={`usage-vendor-${vendor.id}`}>
            <View style={styles.sectionHeading}>
                <Text style={styles.sectionTitle}>{vendor.name}</Text>
            </View>
            <View style={[styles.card, styles.accountCard]}>
                {vendor.accounts.map((account, index) => (
                    <UsageAccountView
                        key={account.id}
                        account={account}
                        divided={index < vendor.accounts.length - 1}
                        now={props.now}
                    />
                ))}
            </View>
        </View>
    );
});

export const UsageOverviewView = React.memo(function UsageOverviewView(props: {
    overview: UsageOverviewModel;
    loading: boolean;
    now: number;
}) {
    const { theme } = useUnistyles();
    const { overview, loading, now } = props;
    const hasData = overview.activity !== undefined || overview.vendors.length > 0;

    if (loading && !hasData) {
        return (
            <View style={styles.root} testID="usage-screen">
                <View style={[styles.column, styles.loading]} testID="usage-loading">
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            </View>
        );
    }

    if (!hasData) {
        return (
            <View style={styles.root} testID="usage-screen">
                <View style={styles.column}>
                    <View style={styles.empty} testID="usage-empty">
                        <Text style={styles.emptyTitle}>{t('usage.emptyTitle')}</Text>
                        <Text style={styles.emptyBody}>{t('usage.emptyBody')}</Text>
                    </View>
                </View>
            </View>
        );
    }

    return (
        <View style={styles.root} testID="usage-screen">
            <View style={styles.column}>
                {overview.activity ? (
                    <View style={styles.section} testID="usage-activity-section">
                        <View style={styles.sectionHeading}>
                            <Text style={styles.sectionTitle}>{t('usage.activity')}</Text>
                            <Text style={styles.sectionSubtitle}>
                                {t('usage.activityLastYear', {
                                    tokens: formatUsageCompact(overview.activity.tokens),
                                })}
                            </Text>
                        </View>
                        <View style={[styles.card, styles.activityCard]} testID="usage-activity-card">
                            <UsageActivityGrid
                                days={overview.activity.days}
                                variant="year"
                                testID="usage-activity"
                            />
                        </View>
                    </View>
                ) : null}
                {overview.vendors.map((vendor) => (
                    <UsageVendorSection key={vendor.id} vendor={vendor} now={now} />
                ))}
            </View>
        </View>
    );
});
