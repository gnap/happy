import React from 'react';
import { View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Session } from '@/sync/storageTypes';
import { useSessionRuntimeEntry } from '@/sync/storage';
import { getSessionA2AUnreadCount } from '@/utils/sessionUtils';
import { sessionRuntimeDisplay } from '@/utils/sessionRuntimeStatus';
import type { SessionState } from '@/utils/sessionUtils';
import { StyleSheet } from 'react-native-unistyles';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    badge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    badgeText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));

export const SessionRowStatusIndicators = React.memo(({ session, needsRestart, state }: {
    session: Session;
    needsRestart?: boolean;
    state?: SessionState;
}) => {
    const styles = stylesheet;
    const a2aUnread = getSessionA2AUnreadCount(session);
    // A want the machine stopped retrying. The row's status line says which action failed; this is
    // the mark that makes it visible in a list scanned for what is running.
    const blocked = sessionRuntimeDisplay(useSessionRuntimeEntry(session.id))?.kind === 'blocked';
    // Background work with no foreground turn: the row names it with the activity glyph instead of
    // a status line, so a settled-looking row still says what is keeping the session alive.
    const background = state === 'background';

    if (a2aUnread === 0 && !needsRestart && !blocked && !background) {
        return null;
    }

    return (
        <View style={styles.container}>
            {a2aUnread > 0 ? (
                <View style={styles.badge}>
                    <Ionicons name="mail-unread-outline" size={10} color={styles.badgeText.color} />
                    <Text style={styles.badgeText}>{a2aUnread}</Text>
                </View>
            ) : null}
            {background ? (
                <Ionicons
                    testID={`session-background-${session.id}`}
                    name="sync-outline"
                    size={12}
                    color="#007AFF"
                />
            ) : null}
            {blocked ? (
                <Ionicons name="alert-circle" size={16} color="#FF3B30" />
            ) : null}
            {needsRestart ? (
                <Ionicons name="sync-circle-outline" size={10} color="#FF9500" />
            ) : null}
        </View>
    );
});
