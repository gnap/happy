import React, { useEffect } from 'react';
import { ScrollView, View, Text } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getChangelogEntries, getLatestVersion, setLastViewedVersion } from '@/changelog';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { t } from '@/text';

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    content: {
        paddingHorizontal: 16,
        paddingTop: 24,
    },
    entryContainer: {
        backgroundColor: theme.colors.surface,
        borderRadius: 26,
        padding: 20,
        marginBottom: 24,
    },
    versionHeader: {
        ...Typography.default('semiBold'),
        fontSize: 17,
        lineHeight: 22,
        color: theme.colors.text,
    },
    dateText: {
        ...Typography.default('regular'),
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        marginTop: 2,
    },
    summaryText: {
        ...Typography.default('regular'),
        fontSize: 15,
        lineHeight: 22,
        color: theme.colors.textSecondary,
        marginTop: 12,
    },
    changesContainer: {
        marginTop: 8,
    },
    changeItem: {
        ...Typography.default('regular'),
        fontSize: 15,
        lineHeight: 22,
        color: theme.colors.text,
        paddingVertical: 6,
    },
    bulletPoint: {
        ...Typography.default('semiBold'),
        fontSize: 15,
        lineHeight: 22,
        color: theme.colors.textLink,
        marginRight: 10,
    },
    emptyState: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 40,
    },
    emptyText: {
        ...Typography.default('regular'),
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.textSecondary,
        textAlign: 'center',
    }
}));

export default function ChangelogScreen() {
    const insets = useSafeAreaInsets();
    const entries = getChangelogEntries();

    useEffect(() => {
        // Mark as viewed when component mounts
        const latestVersion = getLatestVersion();
        if (latestVersion > 0) {
            setLastViewedVersion(latestVersion);
        }
    }, []);

    if (entries.length === 0) {
        return (
            <View style={styles.container}>
                <View style={styles.emptyState}>
                    <Text style={styles.emptyText}>
                        {t('changelog.noEntriesAvailable')}
                    </Text>
                </View>
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <ScrollView
                style={styles.container}
                contentContainerStyle={[
                    styles.content,
                    {
                        paddingBottom: insets.bottom + 40,
                        maxWidth: layout.maxWidth,
                        alignSelf: 'center',
                        width: '100%'
                    }
                ]}
                showsVerticalScrollIndicator={false}
            >
                {entries.map((entry) => (
                    <View key={entry.version} style={styles.entryContainer}>
                        <Text style={styles.versionHeader}>
                            {t('changelog.version', { version: entry.version })}
                        </Text>
                        <Text style={styles.dateText}>
                            {entry.date}
                        </Text>
                        {entry.summary && (
                            <Text style={styles.summaryText}>
                                {entry.summary}
                            </Text>
                        )}
                        <View style={styles.changesContainer}>
                            {entry.changes.map((change, index) => (
                                <View key={index} style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                                    <Text style={styles.bulletPoint}>•</Text>
                                    <Text style={[styles.changeItem, { flex: 1 }]}>
                                        {change}
                                    </Text>
                                </View>
                            ))}
                        </View>
                    </View>
                ))}
            </ScrollView>
        </View>
    );
}
