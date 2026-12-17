import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { useProfileVaultConflict } from '@/hooks/useProfileVaultConflict';
import { sync } from '@/sync/sync';
import { t } from '@/text';

/**
 * Shown while profile-vault publishing is waiting on settings sync because another device
 * updated the same account. The conflict resolves automatically once settings sync lands; the
 * action asks for an immediate retry.
 */
export const ProfileVaultConflictNotice = React.memo(() => {
    const { theme } = useUnistyles();
    const conflict = useProfileVaultConflict();
    if (!conflict) return null;
    const message = conflict.reason === 'remote-newer'
        ? t('profiles.vaultConflict.remoteNewer')
        : t('profiles.vaultConflict.profilesDiffer');
    return (
        <View style={styles.container} testID="profile-vault-conflict">
            <View style={styles.row}>
                <Ionicons name="warning" size={18} color={theme.colors.box.warning.text} />
                <View style={styles.textColumn}>
                    <Text style={styles.title}>{t('profiles.vaultConflict.title')}</Text>
                    <Text style={styles.message}>{message}</Text>
                </View>
            </View>
            <Pressable
                testID="profile-vault-conflict-retry"
                onPress={() => sync.retryProfileVaultPublish()}
                style={styles.retry}
            >
                <Text style={styles.retryText}>{t('profiles.vaultConflict.retry')}</Text>
            </Pressable>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        marginHorizontal: 16,
        marginTop: 12,
        marginBottom: 8,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.box.warning.border,
        backgroundColor: theme.colors.box.warning.background,
        gap: 8,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
    },
    textColumn: {
        flex: 1,
        gap: 2,
    },
    title: {
        fontSize: 13,
        color: theme.colors.box.warning.text,
        ...Typography.default('semiBold'),
    },
    message: {
        fontSize: 12,
        color: theme.colors.box.warning.text,
        ...Typography.default(),
    },
    retry: {
        alignSelf: 'flex-start',
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.box.warning.border,
    },
    retryText: {
        fontSize: 12,
        color: theme.colors.box.warning.text,
        ...Typography.default('semiBold'),
    },
}));
