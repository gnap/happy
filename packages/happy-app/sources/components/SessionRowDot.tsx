import * as React from 'react';
import { View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

/**
 * The small blue marks at the end of a session row's title.
 *
 * They answer two different questions and never replace each other: the unread dot says the
 * conversation has history the reader has not seen; the sync glyph says the session has background
 * work and no foreground turn. Both use the same 8px footprint and blue hue, and the background
 * mark appears only in the no-active-turn state.
 */
export const SessionRowDot = React.memo(({ sessionId, background, unread }: {
    sessionId: string;
    /** Background work with no active turn. */
    background: boolean;
    unread: boolean;
}) => {
    const { theme } = useUnistyles();
    if (!background && !unread) {
        return null;
    }
    return (
        <>
            {background ? (
                <View style={stylesheet.slot}>
                    <Ionicons
                        testID={`session-background-${sessionId}`}
                        name="sync-outline"
                        size={8}
                        color={theme.colors.textLink}
                    />
                </View>
            ) : null}
            {unread ? (
                <View
                    testID={`session-unread-${sessionId}`}
                    style={[stylesheet.dot, { backgroundColor: theme.colors.textLink }]}
                />
            ) : null}
        </>
    );
});

const stylesheet = StyleSheet.create({
    slot: {
        width: 8,
        height: 8,
        marginLeft: 6,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    dot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        marginLeft: 6,
        flexShrink: 0,
    },
});
