import React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { Text } from '@/components/StyledText';
import { router, useRouter } from 'expo-router';
import { Session, Machine } from '@/sync/storageTypes';
import { Ionicons } from '@expo/vector-icons';
import { getSessionName, getSessionSubtitle, useSessionStatus, getSessionAvatarId, formatPathRelativeToHome } from '@/utils/sessionUtils';
import { Avatar } from './Avatar';
import { Typography } from '@/constants/Typography';
import { SessionStatusDot } from './SessionStatusDot';
import { useAllMachines, useSetting, useSessionUnread } from '@/sync/storage';
import { collectMachineChoices, machineChoiceFor } from '@/sync/machineChoices';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { machineSpawnNewSession, sessionArchive } from '@/sync/ops';
import { resolveAbsolutePath } from '@/utils/pathUtils';
import { storage } from '@/sync/storage';
import { Modal } from '@/modal';
import { t } from '@/text';
import { formatMessageTime } from '@/sync/messageDividers';
import { sessionLastTurnEndAt } from '@/sync/sessionActivity';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { useHasSidebar } from '@/utils/responsive';
import { ProjectGitStatus } from './ProjectGitStatus';
import { useHappyAction } from '@/hooks/useHappyAction';
import { HappyError } from '@/utils/errors';
import { ShimmerText } from './ShimmerText';

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        backgroundColor: theme.colors.groupped.background,
        paddingTop: 4,
    },
    containerCarded: {
        backgroundColor: theme.colors.surface,
        paddingTop: 8,
    },
    containerSidebar: {
        backgroundColor: 'transparent',
    },
    projectCard: {
        overflow: 'hidden',
        backgroundColor: theme.colors.groupped.background,
    },
    projectCardCarded: {
        backgroundColor: 'transparent',
    },
    sectionHeader: {
        paddingTop: 16,
        paddingBottom: 7,
        paddingHorizontal: 20,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    sectionHeaderCarded: {
        paddingTop: 24,
        paddingHorizontal: 16,
    },
    sectionHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 8,
    },
    sectionHeaderAvatar: {
        marginRight: 8,
    },
    sectionHeaderPath: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
        fontSize: 13,
        lineHeight: 18,
        letterSpacing: -0.05,
        fontWeight: '600',
        flex: 1,
    },
    sessionRow: {
        height: 56,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        backgroundColor: theme.colors.surface,
    },
    sessionRowCarded: {
        backgroundColor: 'transparent',
    },
    sessionRowWithBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    sessionRowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    sessionContent: {
        flex: 1,
        justifyContent: 'center',
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    sessionTime: {
        marginLeft: 8,
        fontSize: 13,
        lineHeight: 22,
        color: theme.colors.textSecondary,
        ...Typography.default('regular'),
    },
    sessionSubtitle: {
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    sessionTitle: {
        fontSize: 15,
        flex: 1,
        ...Typography.default('regular'),
    },
    sessionTitleConnected: {
        color: theme.colors.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    unreadDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        marginLeft: 6,
        backgroundColor: theme.colors.textLink,
        flexShrink: 0,
    },
    statusDotContainer: {
        alignItems: 'center',
        justifyContent: 'center',
        width: 16,
        height: 16,
    },
    newSessionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-start',
        height: 56,
        paddingHorizontal: 16,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    newSessionButtonDisabled: {
        opacity: 0.4,
    },
    newSessionButtonContent: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    newSessionButtonIcon: {
        marginRight: 8,
        width: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    newSessionButtonText: {
        fontSize: 15,
        color: theme.colors.textSecondary,
        ...Typography.default('regular'),
    },
}));

interface ActiveSessionsGroupProps {
    sessions: Session[];
    selectedSessionId?: string;
}


export function ActiveSessionsGroupCompact({ sessions, selectedSessionId }: ActiveSessionsGroupProps) {
    const styles = stylesheet;
    const hasSidebar = useHasSidebar();
    const carded = Platform.OS === 'ios' && !hasSidebar;
    const machines = useAllMachines();

    const machinesMap = React.useMemo(() => {
        const map: Record<string, Machine> = {};
        machines.forEach(machine => {
            map[machine.id] = machine;
        });
        return map;
    }, [machines]);
    const machineChoices = React.useMemo(() => collectMachineChoices(machines), [machines]);

    // Group sessions by project, then associate with machine
    const projectGroups = React.useMemo(() => {
        const groups = new Map<string, {
            path: string;
            displayPath: string;
            machines: Map<string, {
                machine: Machine | null;
                machineName: string;
                sessions: Session[];
            }>;
        }>();

        sessions.forEach(session => {
            const projectPath = session.metadata?.path || '';
            const unknownText = t('status.unknown');
            const rawMachineId = session.metadata?.machineId || unknownText;
            const choice = rawMachineId !== unknownText
                ? machineChoiceFor(rawMachineId, machineChoices)
                : undefined;
            const machineId = choice?.id ?? rawMachineId;

            // Get machine info (the computer's Happy CLI machine when the pair has one)
            const machine = choice
                ? choice.machines[0] ?? null
                : (rawMachineId !== unknownText ? machinesMap[rawMachineId] : null);
            const machineName = choice?.name
                ?? machine?.metadata?.displayName
                ?? machine?.metadata?.host
                ?? (machineId !== unknownText ? machineId : `<${unknownText}>`);

            // Get or create project group
            let projectGroup = groups.get(projectPath);
            if (!projectGroup) {
                const displayPath = formatPathRelativeToHome(projectPath, session.metadata?.homeDir);
                projectGroup = {
                    path: projectPath,
                    displayPath,
                    machines: new Map()
                };
                groups.set(projectPath, projectGroup);
            }

            // Get or create machine group within project
            let machineGroup = projectGroup.machines.get(machineId);
            if (!machineGroup) {
                machineGroup = {
                    machine,
                    machineName,
                    sessions: []
                };
                projectGroup.machines.set(machineId, machineGroup);
            }

            // Add session to machine group
            machineGroup.sessions.push(session);
        });

        // Sort sessions within each machine group by creation time (newest first)
        groups.forEach(projectGroup => {
            projectGroup.machines.forEach(machineGroup => {
                machineGroup.sessions.sort((a, b) => b.createdAt - a.createdAt);
            });
        });

        return groups;
    }, [sessions, machinesMap, machineChoices]);

    // Sort project groups by display path
    const sortedProjectGroups = React.useMemo(() => {
        return Array.from(projectGroups.entries()).sort(([, groupA], [, groupB]) => {
            return groupA.displayPath.localeCompare(groupB.displayPath);
        });
    }, [projectGroups]);

    return (
        <View style={[styles.container, carded && styles.containerCarded, hasSidebar && styles.containerSidebar]}>
            {sortedProjectGroups.map(([projectPath, projectGroup]) => {

                // Get the avatar ID from the first session
                const firstSession = Array.from(projectGroup.machines.values())[0]?.sessions[0];
                const avatarId = firstSession ? getSessionAvatarId(firstSession) : undefined;

                return (
                    <View key={projectPath}>
                        {/* The phone home lists by date, not by project path. */}
                        {!carded && <View style={styles.sectionHeader}>
                            <View style={styles.sectionHeaderLeft}>
                                {avatarId && (
                                    <View style={styles.sectionHeaderAvatar}>
                                        <Avatar id={avatarId} size={24} flavor={firstSession?.metadata?.flavor} />
                                    </View>
                                )}
                                <Text style={styles.sectionHeaderPath}>
                                    {projectGroup.displayPath}
                                </Text>
                            </View>
                            {/* Show git status instead of machine name */}
                            {firstSession ? (
                                <ProjectGitStatus sessionId={firstSession.id} />
                            ) : null}
                        </View>}

                        {/* Card with just the sessions */}
                        <View style={[styles.projectCard, carded && styles.projectCardCarded]}>
                            {/* Sessions grouped by machine within the card */}
                            {Array.from(projectGroup.machines.entries())
                                .sort(([, machineA], [, machineB]) => machineA.machineName.localeCompare(machineB.machineName))
                                .map(([machineId, machineGroup]) => (
                                    <View key={`${projectPath}-${machineId}`}>
                                        {machineGroup.sessions.map((session, index) => (
                                            <CompactSessionRow
                                                key={session.id}
                                                session={session}
                                                selected={selectedSessionId === session.id}
                                                carded={carded}
                                                showBorder={!carded && (index < machineGroup.sessions.length - 1 ||
                                                    Array.from(projectGroup.machines.keys()).indexOf(machineId) < projectGroup.machines.size - 1)}
                                            />
                                        ))}
                                    </View>
                                ))}
                        </View>
                    </View>
                );
            })}
        </View>
    );
}

// Compact session row component with status line
const CompactSessionRow = React.memo(({ session, selected, showBorder, carded }: { session: Session; selected?: boolean; showBorder?: boolean; carded?: boolean }) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const sessionStatus = useSessionStatus(session);
    const unread = useSessionUnread(session.id);
    const thinking = sessionStatus.state === 'thinking';
    const sessionName = getSessionName(session);
    const navigateToSession = useNavigateToSession();
    const hasSidebar = useHasSidebar();

    const [archivingSession, performArchive] = useHappyAction(async () => {
        const result = await sessionArchive(session.id, session.metadata?.machineId!);
        if (!result.success) {
            throw new HappyError(
                result.message
                    ?? (result.reason === 'unsupported'
                        ? t('sessionInfo.archiveUnsupported')
                        : t('sessionInfo.failedToArchiveSession')),
                false,
            );
        }
    });

    const handleArchive = React.useCallback(() => {
        Modal.alert(
            t('sessionInfo.archiveSession'),
            t('sessionInfo.archiveSessionConfirm'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.archiveSession'),
                    style: 'default',
                    onPress: performArchive
                }
            ]
        );
    }, [performArchive]);

    const itemContent = (
        <Pressable
            style={[
                styles.sessionRow,
                carded && styles.sessionRowCarded,
                showBorder && styles.sessionRowWithBorder,
                selected && styles.sessionRowSelected
            ]}
            onPress={() => navigateToSession(session.id)}
            onLongPress={handleArchive}
            delayLongPress={400}
        >
            <View style={styles.sessionContent}>
                {/* Title line with status */}
                <View style={styles.sessionTitleRow}>
                    {/* Status dot or draft icon on the left */}
                    {(() => {
                        // Show draft icon when online with draft
                        if (sessionStatus.state === 'waiting' && session.draft) {
                            return (
                                <Ionicons
                                    name="create-outline"
                                    size={14}
                                    color={theme.colors.textSecondary}
                                    style={{ marginRight: 8 }}
                                />
                            );
                        }
                        
                        // Show the dot for the states the compact row has no line of text for:
                        // something is asked of the reader (permission), something is happening
                        // (thinking, applying), or the machine gave up (blocked).
                        if (sessionStatus.state === 'permission_required'
                            || sessionStatus.state === 'thinking'
                            || sessionStatus.state === 'applying'
                            || sessionStatus.state === 'blocked') {
                            return (
                                <View style={[styles.statusDotContainer, { marginRight: 8 }]}>
                                    <SessionStatusDot sessionId={session.id} color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} />
                                </View>
                            );
                        }
                        
                        // Show grey dot for online without draft
                        if (sessionStatus.state === 'waiting') {
                            return (
                                <View style={[styles.statusDotContainer, { marginRight: 8 }]}>
                                    <SessionStatusDot sessionId={session.id} color={theme.colors.textSecondary} isPulsing={false} />
                                </View>
                            );
                        }
                        
                        return null;
                    })()}
                    
                    {thinking ? (
                        <ShimmerText
                            style={[
                                styles.sessionTitle,
                                sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected
                            ]}
                            numberOfLines={2}
                        >
                            {sessionName}
                        </ShimmerText>
                    ) : (
                        <Text
                            style={[
                                styles.sessionTitle,
                                sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected
                            ]}
                            numberOfLines={2}
                        >
                            {sessionName}
                        </Text>
                    )}
                    {sessionStatus.state === 'background' ? (
                        <Ionicons
                            testID={`session-background-${session.id}`}
                            name="sync-outline"
                            size={12}
                            color="#007AFF"
                        />
                    ) : null}
                    {unread && <View testID={`session-unread-${session.id}`} style={styles.unreadDot} />}
                    {(!sessionStatus.isLive || sessionStatus.state === 'waiting')
                        && sessionLastTurnEndAt(session) !== undefined && (
                        <Text style={styles.sessionTime}>
                            {formatMessageTime(sessionLastTurnEndAt(session)!, undefined, t('time.yesterday'))}
                        </Text>
                    )}
                </View>
                <Text style={styles.sessionSubtitle} numberOfLines={1}>
                    {getSessionSubtitle(session)}
                </Text>
            </View>
        </Pressable>
    );

    return itemContent;
});
