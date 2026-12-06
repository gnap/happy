import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

type RowProps = {
    testID: string;
    icon: React.ComponentProps<typeof Ionicons>['name'];
    value: string;
    onPress?: () => void;
    disabled?: boolean;
    online?: boolean;
};

/** One place row: a 15pt glyph, one line of value, a chevron. */
function Row(props: RowProps) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    return (
        <Pressable
            testID={props.testID}
            onPress={props.disabled ? undefined : props.onPress}
            disabled={props.disabled}
            style={({ pressed }) => [
                styles.row,
                props.disabled ? styles.disabled : null,
                pressed && !props.disabled ? styles.pressed : null,
            ]}
            accessibilityRole="button"
            accessibilityLabel={props.value}
        >
            <Ionicons name={props.icon} size={15} color={theme.colors.textSecondary} />
            <Text style={styles.value} numberOfLines={1}>{props.value}</Text>
            {props.online !== undefined ? (
                <View style={[
                    styles.dot,
                    { backgroundColor: props.online ? theme.colors.success : theme.colors.textDestructive },
                ]} />
            ) : null}
            <Ionicons name="chevron-down" size={13} color={theme.colors.textSecondary} />
        </Pressable>
    );
}

/**
 * The machine, directory and worktree rows above the new-session composer.
 *
 * Mirrors the new iOS client's phone layout: the rows are places, not a second composer. They sit
 * at the foot of the scroll area, above the composer, and a tap opens the picker for that row.
 * An offline machine hides neither the machine row nor the reason: the machine row stays live so
 * the reader can switch, while path and worktree are dimmed and the offline help says what to do.
 */
export const NewSessionConfigRows = React.memo(function NewSessionConfigRows(props: {
    machineName: string;
    machineOnline: boolean;
    onMachinePress: () => void;
    pathLabel: string;
    onPathPress: () => void;
    worktreeLabel?: string;
    onWorktreePress?: () => void;
    offlineBody?: string;
}) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    return (
        <View testID="new-session-config" style={styles.container}>
            <Row
                testID="new-session-row-machine"
                icon="desktop-outline"
                value={props.machineName}
                onPress={props.onMachinePress}
                online={props.machineOnline}
            />
            {!props.machineOnline && props.offlineBody ? (
                <View testID="new-session-row-offline" style={styles.offline}>
                    <Ionicons name="cloud-offline-outline" size={14} color={theme.colors.textDestructive} />
                    <View style={styles.offlineText}>
                        <Text style={styles.offlineTitle}>{t('status.offline')}</Text>
                        <Text style={styles.offlineBody}>{props.offlineBody}</Text>
                    </View>
                </View>
            ) : null}
            <Row
                testID="new-session-row-path"
                icon="folder-outline"
                value={props.pathLabel}
                onPress={props.onPathPress}
                disabled={!props.machineOnline}
            />
            {props.worktreeLabel !== undefined && props.onWorktreePress ? (
                <Row
                    testID="new-session-row-worktree"
                    icon="git-branch-outline"
                    value={props.worktreeLabel}
                    onPress={props.onWorktreePress}
                    disabled={!props.machineOnline}
                />
            ) : null}
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        gap: 8,
        paddingBottom: 8,
    },
    row: {
        minHeight: 48,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        backgroundColor: theme.colors.surfacePressed,
    },
    pressed: {
        opacity: 0.65,
    },
    disabled: {
        opacity: 0.45,
    },
    value: {
        flex: 1,
        minWidth: 0,
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    dot: {
        width: 5,
        height: 5,
        borderRadius: 2.5,
    },
    offline: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    offlineText: {
        flex: 1,
        minWidth: 0,
    },
    offlineTitle: {
        fontSize: 13,
        color: theme.colors.textDestructive,
        marginBottom: 4,
        ...Typography.default('semiBold'),
    },
    offlineBody: {
        fontSize: 12,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));
