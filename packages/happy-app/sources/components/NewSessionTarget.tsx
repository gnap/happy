import * as React from 'react';
import { View, Text } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/**
 * The target a new session will start on, kept in one place while the composer below changes.
 *
 * The composer's chips say the same values, but they move with the composer and a step can cover
 * them. This row is the stable answer to "where will this run, with which agent", and it carries
 * the one reason the action is disabled so the reader does not have to press the button to learn
 * the machine is offline or the CLI is missing.
 */
export const NewSessionTarget = React.memo(function NewSessionTarget(props: {
    machineName?: string | null;
    machineOnline: boolean;
    pathLabel: string;
    agentLabel: string;
    sessionTypeLabel?: string;
    blockReason?: string;
}) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    return (
        <View testID="new-session-target" style={styles.container}>
            <View style={styles.topRow}>
                <Ionicons name="desktop-outline" size={15} color={theme.colors.textSecondary} />
                <Text style={styles.machine} numberOfLines={1}>
                    {props.machineName || t('newSession.noMachineSelected')}
                </Text>
                <View style={[
                    styles.dot,
                    { backgroundColor: props.machineOnline ? theme.colors.success : theme.colors.textDestructive },
                ]} />
                <Text style={[
                    styles.status,
                    { color: props.machineOnline ? theme.colors.success : theme.colors.textDestructive },
                ]}>
                    {props.machineOnline ? t('status.online') : t('status.offline')}
                </Text>
                <View style={styles.spacer} />
                <Text style={styles.agent} numberOfLines={1}>{props.agentLabel}</Text>
                {props.sessionTypeLabel ? (
                    <View style={styles.typeChip}>
                        <Text style={styles.typeText}>{props.sessionTypeLabel}</Text>
                    </View>
                ) : null}
            </View>
            <Text testID="new-session-target-path" style={styles.path} numberOfLines={1}>
                {props.pathLabel}
            </Text>
            {props.blockReason ? (
                <Text testID="new-session-blocked" style={styles.blocked}>{props.blockReason}</Text>
            ) : null}
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        backgroundColor: theme.colors.surfacePressed,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 9,
        marginBottom: 10,
        gap: 3,
    },
    topRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    machine: {
        flexShrink: 1,
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    dot: {
        width: 5,
        height: 5,
        borderRadius: 2.5,
    },
    status: {
        fontSize: 11,
        ...Typography.default(),
    },
    spacer: {
        flex: 1,
        minWidth: 8,
    },
    agent: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    typeChip: {
        borderRadius: 6,
        paddingHorizontal: 6,
        paddingVertical: 1,
        backgroundColor: theme.colors.surface,
    },
    typeText: {
        fontSize: 10,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    path: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.mono('regular'),
    },
    blocked: {
        marginTop: 2,
        fontSize: 12,
        color: theme.colors.textDestructive,
        ...Typography.default(),
    },
}));
