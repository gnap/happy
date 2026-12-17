import React from 'react';
import { View, ActivityIndicator } from 'react-native';
import { Text } from '@/components/StyledText';
import { useArtifacts } from '@/sync/storage';
import { DecryptedArtifact } from '@/sync/artifactTypes';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useRouter } from 'expo-router';
import { t } from '@/text';
import { sync } from '@/sync/sync';
import { FAB } from '@/components/FAB';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    loadingContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    emptyContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
    },
    emptyIcon: {
        marginBottom: 16,
        color: theme.colors.textSecondary,
    },
    emptyTitle: {
        fontSize: 18,
        fontWeight: '600',
        color: theme.colors.text,
        marginBottom: 8,
        textAlign: 'center',
    },
    emptyDescription: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        lineHeight: 20,
    },
}));

export default function ArtifactsScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const artifacts = useArtifacts();
    const [isLoading, setIsLoading] = React.useState(false);

    // Fetch artifacts on mount
    React.useEffect(() => {
        let cancelled = false;

        (async () => {
            try {
                if (!sync.getCredentials()) {
                    return;
                }

                setIsLoading(true);
                await sync.fetchArtifactsList();
            } catch (error) {
                console.error('Failed to fetch artifacts:', error);
            } finally {
                if (!cancelled) {
                    setIsLoading(false);
                }
            }
        })();

        return () => {
            cancelled = true;
        };
    }, []);

    const renderArtifact = (item: DecryptedArtifact) => (
        <Item
            key={item.id}
            title={item.title || t('artifacts.untitled')}
            subtitle={new Date(item.updatedAt).toLocaleDateString()}
            icon={<Ionicons name="document-text-outline" size={20} color={theme.colors.header.tint} />}
            onPress={() => router.push(`/artifacts/${item.id}`)}
        />
    );

    if (artifacts.length === 0) {
        return (
            <View style={styles.container}>
                {isLoading ? (
                    <View style={styles.loadingContainer}>
                        <ActivityIndicator size="large" />
                        <Text style={[styles.emptyDescription, { marginTop: 16 }]}>
                            {t('artifacts.loading')}
                        </Text>
                    </View>
                ) : (
                    <View style={styles.emptyContainer}>
                        <Ionicons
                            name="document-text-outline"
                            size={64}
                            style={styles.emptyIcon}
                            color={theme.colors.textSecondary}
                        />
                        <Text style={styles.emptyTitle}>
                            {t('artifacts.empty')}
                        </Text>
                        <Text style={styles.emptyDescription}>
                            {t('artifacts.emptyDescription')}
                        </Text>
                    </View>
                )}
                <FAB onPress={() => router.push('/artifacts/new')} />
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <ItemList contentContainerStyle={{ paddingBottom: 100 }}>
                <ItemGroup>
                    {artifacts.map(renderArtifact)}
                </ItemGroup>
            </ItemList>
            <FAB onPress={() => router.push('/artifacts/new')} />
        </View>
    );
}
