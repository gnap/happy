import React from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Text } from '@/components/StyledText';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { formatUsageCompact, formatUsageDayCallout, type UsageActivityDayModel } from './usageModel';

const CELL = 10;
const GAP = 2;
const STEP = CELL + GAP;
const LEVEL_ALPHA: Record<number, number | undefined> = {
    0: undefined,
    1: 0.25,
    2: 0.45,
    3: 0.7,
    4: 1,
};
const CALLOUT_WIDTH = 196;
const CALLOUT_HEIGHT = 44;

function rgba(hex: string, alpha: number): string {
    const normalized = hex.replace('#', '');
    if (normalized.length !== 6) return hex;
    const r = Number.parseInt(normalized.slice(0, 2), 16);
    const g = Number.parseInt(normalized.slice(2, 4), 16);
    const b = Number.parseInt(normalized.slice(4, 6), 16);
    if (![r, g, b].every(Number.isFinite)) return hex;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function dayOf(date: string): Date {
    return new Date(`${date}T00:00:00Z`);
}

function weekdayOf(date: string): number {
    return (dayOf(date).getUTCDay() + 6) % 7;
}

function monthName(date: string): string {
    return dayOf(date).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' });
}

function levelsOf(days: readonly UsageActivityDayModel[]): number[] {
    const used = days
        .map((day) => day.tokens)
        .filter((tokens) => tokens > 0)
        .sort((left, right) => left - right);
    if (used.length === 0) return days.map(() => 0);
    const at = (share: number) => used[Math.min(used.length - 1, Math.floor(share * used.length))]!;
    const cuts = [at(0.25), at(0.5), at(0.75)];
    return days.map((day) => {
        if (day.tokens <= 0) return 0;
        if (day.tokens <= cuts[0]!) return 1;
        if (day.tokens <= cuts[1]!) return 2;
        if (day.tokens <= cuts[2]!) return 3;
        return 4;
    });
}

const styles = StyleSheet.create((theme) => ({
    wrapper: {
        width: '100%',
    },
    outer: {
        flexDirection: 'row',
        maxWidth: '100%',
    },
    weekdayColumn: {
        flexShrink: 0,
        marginRight: 6,
        paddingTop: 20,
    },
    weekdayLabel: {
        height: CELL,
        ...Typography.ui('regular'),
        fontSize: 9,
        lineHeight: CELL,
        color: theme.colors.textSecondary,
    },
    scroll: {
        flexShrink: 1,
    },
    plot: {
        flexDirection: 'column',
    },
    monthRow: {
        height: 16,
        position: 'relative',
        marginBottom: 4,
    },
    monthLabel: {
        position: 'absolute',
        top: 0,
        ...Typography.ui('regular'),
        fontSize: 11,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        whiteSpace: 'nowrap',
    },
    cells: {
        position: 'relative',
    },
    cell: {
        position: 'absolute',
        width: CELL,
        height: CELL,
        borderRadius: 2,
    },
    cellSelected: {
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
    },
    callout: {
        zIndex: 10,
        elevation: 6,
        width: CALLOUT_WIDTH,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.modal.border,
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 8,
        paddingVertical: 6,
        shadowColor: '#000000',
        shadowOpacity: 0.16,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 2 },
    },
    calloutOverlay: {
        position: 'absolute',
    },
    calloutInline: {
        alignSelf: 'flex-start',
    },
    calloutTitle: {
        ...Typography.ui('semiBold'),
        fontSize: 13,
        lineHeight: 16,
        color: theme.colors.text,
    },
    calloutText: {
        ...Typography.ui('regular'),
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
    },
    calloutModelRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        gap: 12,
    },
    calloutModelId: {
        ...Typography.mono('regular'),
        fontSize: 11,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        flexShrink: 1,
    },
    calloutModelValue: {
        ...Typography.ui('regular'),
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
    },
    stripCalloutWrap: {
        marginTop: 6,
    },
}));

export const UsageActivityGrid = React.memo(function UsageActivityGrid(props: {
    days: readonly UsageActivityDayModel[];
    variant?: 'year' | 'strip';
    testID?: string;
}) {
    const { theme } = useUnistyles();
    const variant = props.variant ?? 'year';
    const days = props.days;
    const [selectedIndex, setSelectedIndex] = React.useState<number | null>(null);
    const scrollRef = React.useRef<ScrollView>(null);
    const widthRef = React.useRef(0);
    const openedWidthRef = React.useRef(-1);
    const contentReadyRef = React.useRef(false);
    const daysKey = `${days[0]?.date ?? ''}:${days[days.length - 1]?.date ?? ''}:${days.length}`;

    React.useEffect(() => {
        openedWidthRef.current = -1;
    }, [daysKey]);

    React.useEffect(() => {
        if (selectedIndex !== null && selectedIndex >= days.length) setSelectedIndex(null);
    }, [days.length, selectedIndex]);

    const levels = React.useMemo(() => levelsOf(days), [days]);
    const first = days[0];
    const offset = variant === 'year' && first ? weekdayOf(first.date) : 0;
    const position = React.useCallback((index: number) => (
        variant === 'year'
            ? { column: Math.floor((index + offset) / 7), row: (index + offset) % 7 }
            : { column: index, row: 0 }
    ), [offset, variant]);
    const columns = days.length === 0 ? 0 : position(days.length - 1).column + 1;
    const rows = variant === 'year' ? 7 : 1;
    const contentWidth = Math.max(0, columns * STEP - GAP);
    const contentHeight = Math.max(0, rows * STEP - GAP);

    const months = React.useMemo(() => {
        if (variant !== 'year') return [];
        const starts = days.flatMap((day, index) => {
            const { column } = position(index);
            const startsMonth = index === 0 || day.date.endsWith('-01');
            return startsMonth ? [{ column, label: monthName(day.date) }] : [];
        });
        return starts.filter((month, index) => (
            starts[index + 1] === undefined || starts[index + 1]!.column - month.column >= 3
        ));
    }, [days, position, variant]);

    const weekdayLabels = React.useMemo(() => (
        variant === 'year'
            ? [1, 3, 5].map((day) => new Date(Date.UTC(2024, 0, day)).toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' }))
            : []
    ), [variant]);

    const selected = selectedIndex !== null ? days[selectedIndex] : undefined;
    const selectedPosition = selectedIndex !== null ? position(selectedIndex) : null;

    const calloutLeft = selectedPosition
        ? Math.max(0, Math.min(Math.max(0, contentWidth - CALLOUT_WIDTH), selectedPosition.column * STEP + CELL / 2 - CALLOUT_WIDTH / 2))
        : 0;
    const calloutTop = selectedPosition
        ? (selectedPosition.row >= 2
            ? selectedPosition.row * STEP - CALLOUT_HEIGHT - 6
            : selectedPosition.row * STEP + CELL + 6)
        : 0;

    const scrollToToday = React.useCallback((viewportWidth: number) => {
        if (viewportWidth <= 0 || days.length === 0) return;
        if (openedWidthRef.current === viewportWidth) return;
        if (contentWidth <= viewportWidth) {
            openedWidthRef.current = viewportWidth;
            return;
        }
        openedWidthRef.current = viewportWidth;
        scrollRef.current?.scrollToEnd({ animated: false });
    }, [contentWidth, days.length]);

    const callout = selected ? (
        <View
            style={[
                styles.callout,
                variant === 'strip'
                    ? styles.calloutInline
                    : [styles.calloutOverlay, { left: calloutLeft, top: calloutTop }],
            ]}
            testID={props.testID ? `${props.testID}-callout` : undefined}
        >
            <Text style={styles.calloutTitle}>{formatUsageDayCallout(selected.date)}</Text>
            <Text style={styles.calloutText}>
                {selected.tokens > 0
                    ? t('usage.tokensCount', { tokens: formatUsageCompact(selected.tokens) })
                    : t('usage.noUsage')}
            </Text>
            {selected.models?.slice(0, 3).map((model) => (
                <View key={model.id} style={styles.calloutModelRow}>
                    <Text style={styles.calloutModelId} numberOfLines={1}>{model.id}</Text>
                    <Text style={styles.calloutModelValue}>{formatUsageCompact(model.tokens)}</Text>
                </View>
            ))}
        </View>
    ) : null;

    return (
        <View style={styles.wrapper} testID={props.testID}>
            <View style={styles.outer}>
                {variant === 'year' ? (
                    <View style={styles.weekdayColumn}>
                        {Array.from({ length: 7 }).map((_, row) => (
                            <Text key={row} style={styles.weekdayLabel} numberOfLines={1}>
                                {row === 1 ? weekdayLabels[0] : row === 3 ? weekdayLabels[1] : row === 5 ? weekdayLabels[2] : ''}
                            </Text>
                        ))}
                    </View>
                ) : null}
                <ScrollView
                    ref={scrollRef}
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    bounces={false}
                    style={styles.scroll}
                    onLayout={(event) => {
                        const nextWidth = event.nativeEvent.layout.width;
                        widthRef.current = nextWidth;
                        if (contentReadyRef.current) scrollToToday(nextWidth);
                    }}
                    onContentSizeChange={() => {
                        contentReadyRef.current = true;
                        scrollToToday(widthRef.current);
                    }}
                    contentContainerStyle={styles.plot}
                >
                    {variant === 'year' ? (
                        <View style={[styles.monthRow, { width: contentWidth }]}>
                            {months.map((month) => (
                                <Text
                                    key={`${month.column}-${month.label}`}
                                    style={[styles.monthLabel, { left: month.column * STEP }]}
                                >
                                    {month.label}
                                </Text>
                            ))}
                        </View>
                    ) : null}
                    <View
                        style={[styles.cells, { width: contentWidth, height: contentHeight }]}
                        testID={props.testID ? `${props.testID}-cells` : undefined}
                    >
                        {days.map((day, index) => {
                            const { column, row } = position(index);
                            const level = levels[index] ?? 0;
                            const noneColor = theme.dark ? '#2C2C2E' : '#EAEAEA';
                            const backgroundColor = level === 0
                                ? noneColor
                                : LEVEL_ALPHA[level] === 1
                                    ? theme.colors.textLink
                                    : rgba(theme.colors.textLink, LEVEL_ALPHA[level] ?? 1);
                            return (
                                <Pressable
                                    key={day.date}
                                    accessibilityRole="button"
                                    accessibilityLabel={`${formatUsageDayCallout(day.date)} ${day.tokens > 0 ? t('usage.tokensCount', { tokens: formatUsageCompact(day.tokens) }) : t('usage.noUsage')}`}
                                    hitSlop={Platform.OS === 'web' ? undefined : 4}
                                    onPress={() => setSelectedIndex((current) => (current === index ? null : index))}
                                    style={[
                                        styles.cell,
                                        {
                                            left: column * STEP,
                                            top: row * STEP,
                                            backgroundColor,
                                        },
                                        selectedIndex === index && styles.cellSelected,
                                    ]}
                                    testID={props.testID ? `${props.testID}-cell-${day.date}` : undefined}
                                />
                            );
                        })}
                        {variant === 'year' ? callout : null}
                    </View>
                </ScrollView>
            </View>
            {variant === 'strip' && selected ? (
                <View style={styles.stripCalloutWrap}>{callout}</View>
            ) : null}
        </View>
    );
});
