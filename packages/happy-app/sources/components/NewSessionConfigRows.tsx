import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

export type ConfigRowAnchor = { x: number; y: number; width: number; height: number };

type RowProps = {
    testID: string;
    icon: React.ComponentProps<typeof Ionicons>['name'];
    label: string;
    value: string;
    onPress?: (anchor: ConfigRowAnchor) => void;
    disabled?: boolean;
    /** The machine row's presence chip, straddling the row's top edge. */
    online?: boolean;
    /** Paths read better from their start; names from their end. */
    truncate?: 'tail' | 'middle';
};

/**
 * One target row of the official new-session screen.
 *
 * A 44pt capsule in the input's fill, with the glyph and the row's name in the secondary colour
 * and the chosen value in the primary one, exactly as the native client draws Machine, Project,
 * Worktree and Harness in the middle of an empty conversation. The machine's status chip sits on
 * the capsule's top edge and takes no part in its layout.
 */
function Row(props: RowProps) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const rowRef = React.useRef<View>(null);
    const press = React.useCallback(() => {
        if (!props.onPress) return;
        const node = rowRef.current;
        if (!node) {
            props.onPress({ x: 0, y: 0, width: 0, height: 0 });
            return;
        }
        node.measureInWindow((x, y, width, height) => {
            props.onPress!({ x, y, width, height });
        });
    }, [props.onPress]);
    return (
        <View style={styles.rowWrap}>
            <Pressable
                ref={rowRef}
                testID={props.testID}
                onPress={props.disabled ? undefined : press}
                disabled={props.disabled}
                style={({ pressed }) => [
                    styles.row,
                    props.disabled ? styles.disabled : null,
                    pressed && !props.disabled ? styles.pressed : null,
                ]}
                accessibilityRole="button"
                accessibilityLabel={props.label + ' ' + props.value}
            >
                <Ionicons name={props.icon} size={16} color={theme.colors.text} />
                <Text style={styles.label} numberOfLines={1}>{props.label}</Text>
                <Text
                    style={styles.value}
                    numberOfLines={1}
                    ellipsizeMode={props.truncate ?? 'tail'}
                >
                    {props.value}
                </Text>
            </Pressable>
            {props.online !== undefined ? (
                <View
                    testID="new-session-row-machine-status"
                    pointerEvents="none"
                    style={[styles.statusChip, { borderColor: theme.colors.divider }]}
                >
                    <Text style={[
                        styles.statusText,
                        { color: props.online ? theme.colors.success : theme.colors.textSecondary },
                    ]}>
                        {props.online ? t('status.online') : t('status.offline')}
                    </Text>
                </View>
            ) : null}
        </View>
    );
}

/**
 * The machine, project, worktree and harness rows of the new-session composer.
 *
 * The native App Store client centres these capsule rows between the bar and the composer, one
 * column of labels lined up across the rows. This is that block, not a form under an input.
 */
export const NewSessionConfigRows = React.memo(function NewSessionConfigRows(props: {
    machineName: string;
    machineOnline: boolean;
    onMachinePress: (anchor: ConfigRowAnchor) => void;
    pathLabel: string;
    onPathPress: (anchor: ConfigRowAnchor) => void;
    worktreeLabel?: string;
    onWorktreePress?: (anchor: ConfigRowAnchor) => void;
    agentLabel?: string;
    onAgentPress?: (anchor: ConfigRowAnchor) => void;
    sandboxLabel?: string;
    onSandboxPress?: (anchor: ConfigRowAnchor) => void;
    desktopSessionLabel?: string;
    onDesktopSessionPress?: (anchor: ConfigRowAnchor) => void;
}) {
    return (
        <View testID="new-session-config" style={stylesheet.container}>
            <Row
                testID="new-session-row-machine"
                icon="desktop-outline"
                label={t('machine.machineGroup')}
                value={props.machineName}
                onPress={props.onMachinePress}
                online={props.machineOnline}
            />
            <Row
                testID="new-session-row-path"
                icon="folder-outline"
                label={t('newSession.projectLabel')}
                value={props.pathLabel}
                onPress={props.onPathPress}
                disabled={!props.machineOnline}
                truncate="middle"
            />
            {props.worktreeLabel !== undefined && props.onWorktreePress ? (
                <Row
                    testID="new-session-row-worktree"
                    icon="git-branch-outline"
                    label={t('newSession.worktreeLabel')}
                    value={props.worktreeLabel}
                    onPress={props.onWorktreePress}
                    disabled={!props.machineOnline}
                />
            ) : null}
            {props.agentLabel !== undefined && props.onAgentPress ? (
                <Row
                    testID="new-session-row-agent"
                    icon="hardware-chip-outline"
                    label={t('newSession.harnessLabel')}
                    value={props.agentLabel}
                    onPress={props.onAgentPress}
                />
            ) : null}
            {props.sandboxLabel !== undefined && props.onSandboxPress ? (
                <Row
                    testID="new-session-row-sandbox"
                    icon="shield-outline"
                    label={t('sandbox.label')}
                    value={props.sandboxLabel}
                    onPress={props.onSandboxPress}
                />
            ) : null}
            {props.desktopSessionLabel !== undefined && props.onDesktopSessionPress ? (
                <Row
                    testID="new-session-row-desktop"
                    icon="desktop-outline"
                    label={t('newSession.desktopSession')}
                    value={props.desktopSessionLabel}
                    onPress={props.onDesktopSessionPress}
                />
            ) : null}
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    /** Native `NewWorkLayout` rows: 8 apart, one column of labels. */
    container: {
        width: '100%',
        gap: 8,
    },
    rowWrap: {
        position: 'relative',
    },
    row: {
        height: 44,
        borderRadius: 22,
        paddingHorizontal: 16,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        backgroundColor: theme.colors.input.background,
    },
    pressed: {
        opacity: 0.7,
    },
    disabled: {
        opacity: 0.45,
    },
    label: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    value: {
        flex: 1,
        minWidth: 0,
        marginLeft: 8,
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    /** Native `NewWorkStatusLayout`: 18 tall, overhanging the row by half. */
    statusChip: {
        position: 'absolute',
        top: -9,
        right: 16,
        height: 18,
        borderRadius: 9,
        paddingHorizontal: 7,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
    },
    statusText: {
        fontSize: 11,
        ...Typography.ui('medium'),
    },
}));
