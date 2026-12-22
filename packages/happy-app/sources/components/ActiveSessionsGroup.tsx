import React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Session, Machine } from '@/sync/storageTypes';
import { Ionicons } from '@expo/vector-icons';
import { getSessionName, getSessionSubtitle, useSessionStatus, getSessionAvatarId, formatPathRelativeToHome } from '@/utils/sessionUtils';
import { Avatar } from './Avatar';
import { Typography } from '@/constants/Typography';
import { SessionStatusDot } from './SessionStatusDot';
import { MachinePresenceBadge } from './MachinePresenceBadge';
import { useMachinesMap, useMachineBadgeInputsFor, useSessionNeedsRestart, useSessionUnread } from '@/sync/storage';
import { collectMachineChoices, machineChoiceFor } from '@/sync/machineChoices';
import { MACHINE_PRESENCE_COLORS } from '@/sync/machinePresence';
import { StyleSheet } from 'react-native-unistyles';
import { machineSpawnNewSession, sessionArchive } from '@/sync/ops';
import { storage } from '@/sync/storage';
import { CompactGitStatus } from './CompactGitStatus';
import { ProjectGitStatus } from './ProjectGitStatus';
import { t } from '@/text';
import { formatMessageTime } from '@/sync/messageDividers';
import { sessionLastTurnEndAt } from '@/sync/sessionActivity';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { useHasSidebar } from '@/utils/responsive';
import { useHappyAction } from '@/hooks/useHappyAction';
import { HappyError } from '@/utils/errors';
import { SessionRowStatusIndicators } from './SessionRowStatusIndicators';
import { SessionRowDot } from './SessionRowDot';
import { ShimmerText } from './ShimmerText';
import { contextActionAnchor, type ContextActionAnchor } from './ContextActionMenu';
import { SessionActionMenu } from './SessionActionMenu';

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        backgroundColor: theme.colors.groupped.background,
        paddingTop: 4,
    },
    /** The phone's home: cards on the page, as the new iOS client draws them. */
    containerCarded: {
        backgroundColor: theme.colors.surface,
        paddingTop: 8,
    },
    containerSidebar: {
        backgroundColor: 'transparent',
    },
    projectCard: {
        overflow: 'hidden',
        backgroundColor: theme.colors.surface,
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
        paddingTop: 18,
        paddingHorizontal: 16,
    },
    sectionHeaderSidebar: {
        paddingTop: 12,
        paddingBottom: 4,
        paddingHorizontal: 16,
    },
    sectionHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 8,
    },
    /** Git status (or machine name) with the reachability badge alongside it. */
    sectionHeaderRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    sectionHeaderPath: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
        fontSize: 13,
        lineHeight: 18,
        letterSpacing: -0.05,
        fontWeight: '600',
    },
    sectionHeaderPathSidebar: {
        // Sentence case, UI face: the same correction as the project headers in
        // SessionsList — the path names a place, it is not a system label.
        fontSize: 12,
        lineHeight: 16,
        letterSpacing: 0,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    sectionHeaderMachine: {
        ...Typography.default('regular'),
        color: theme.colors.textSecondary,
        fontSize: 11,
        lineHeight: 16,
        fontWeight: '400',
        maxWidth: 150,
        textAlign: 'right',
    },
    sessionRow: {
        minHeight: 64,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingVertical: 11,
        backgroundColor: theme.colors.surface,
    },
    sessionRowCarded: {
        minHeight: 68,
        marginHorizontal: 16,
        marginBottom: 8,
        paddingHorizontal: 16,
        borderRadius: 26,
        backgroundColor: theme.colors.groupped.background,
    },
    sessionRowSidebar: {
        minHeight: 32,
        marginHorizontal: 8,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: 'transparent',
    },
    cardDivider: {
        height: StyleSheet.hairlineWidth,
        marginLeft: 68,
        backgroundColor: theme.colors.divider,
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
        marginLeft: 14,
        justifyContent: 'center',
    },
    sessionContentSidebar: {
        marginLeft: 8,
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 2,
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
        flex: 1,
        fontSize: 16,
        lineHeight: 21,
        fontWeight: '600',
        letterSpacing: -0.15,
        ...Typography.default('semiBold'),
    },
    sessionTitleCarded: {
        fontSize: 15,
        lineHeight: 20,
    },
    sessionTitleSidebar: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '500',
        color: theme.dark ? '#CAC4D0' : '#49454F',
        ...Typography.ui('medium'),
    },
    sessionRowSelectedSidebar: {
        backgroundColor: theme.dark ? '#2C2C2E' : '#EAEAEA',
    },
    sessionTitleConnected: {
        color: theme.colors.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 3,
    },
    statusDotContainer: {
        alignItems: 'center',
        justifyContent: 'center',
        height: 16,
        marginRight: 4,
    },
    statusText: {
        fontSize: 12,
        fontWeight: '500',
        lineHeight: 16,
        ...Typography.default(),
    },
    avatarContainer: {
        position: 'relative',
        width: 42,
        height: 42,
    },
    avatarContainerSidebar: {
        width: 22,
        height: 22,
    },
    draftIconContainer: {
        position: 'absolute',
        bottom: -2,
        right: -2,
        width: 17,
        height: 17,
        alignItems: 'center',
        justifyContent: 'center',
    },
    draftIconOverlay: {
        color: theme.colors.textSecondary,
    },
    newSessionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 12,
        paddingHorizontal: 16,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    newSessionButtonDisabled: {
        opacity: 0.5,
    },
    newSessionButtonContent: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    newSessionButtonIcon: {
        marginRight: 6,
        width: 18,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    newSessionButtonText: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    newSessionButtonTextDisabled: {
        color: theme.colors.textSecondary,
    },
}));

interface ActiveSessionsGroupProps {
    sessions: Session[];
    selectedSessionId?: string;
}


export function ActiveSessionsGroup({ sessions, selectedSessionId }: ActiveSessionsGroupProps) {
    const styles = stylesheet;
    const hasSidebar = useHasSidebar();
    const carded = Platform.OS === 'ios' && !hasSidebar;
    // Unfiltered on purpose: `useAllMachines` drops server-inactive machines, but a machine that
    // is currently server-inactive may still be sitting on the LAN — and it still needs its real
    // name in the group header rather than a bare machineId.
    const machinesMap = useMachinesMap();
    /**
     * A computer that runs both the Happy CLI and Happy Agent is two registrations. Sessions on
     * both belong to one computer, so the list groups them by the sibling pair, not the raw id.
     */
    const machineChoices = React.useMemo(
        () => collectMachineChoices(Object.values(machinesMap)),
        [machinesMap],
    );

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
            const rawMachineId = session.metadata?.machineId || 'unknown';
            const choice = rawMachineId !== 'unknown'
                ? machineChoiceFor(rawMachineId, machineChoices)
                : undefined;
            const machineId = choice?.id ?? rawMachineId;

            // Get machine info (the computer's Happy CLI machine when the pair has one)
            const machine = choice
                ? choice.machines[0] ?? null
                : (rawMachineId !== 'unknown' ? machinesMap[rawMachineId] : null);
            const machineName = choice?.name
                ?? machine?.metadata?.displayName
                ?? machine?.metadata?.host
                ?? (machineId !== 'unknown' ? machineId : '<unknown>');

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
                // Get the first machine name from this project's machines
                const firstMachine = Array.from(projectGroup.machines.values())[0];
                const machineName = projectGroup.machines.size === 1
                    ? firstMachine?.machineName
                    : `${projectGroup.machines.size} machines`;
                // Presence is per machine, so only badge the header when the project maps to
                // exactly one; with several the header would have to pick one arbitrarily.
                const singleMachineId = projectGroup.machines.size === 1
                    ? Array.from(projectGroup.machines.keys())[0]
                    : undefined;

                return (
                    <View key={projectPath}>
                        {/* Section header on grouped background. The phone home does not
                            show a project path or its diff stats: the official home lists
                            sessions by date, not as project cards. */}
                        {!carded && <View style={[styles.sectionHeader, hasSidebar && styles.sectionHeaderSidebar]}>
                            <View style={styles.sectionHeaderLeft}>
                                <Text style={[styles.sectionHeaderPath, hasSidebar && styles.sectionHeaderPathSidebar]}>
                                    {projectGroup.displayPath}
                                </Text>
                            </View>
                            {/* Right side: git status (or machine name) plus how the machine is
                                reachable. The badge sits outside that either/or so it stays
                                visible even when git status takes the slot. */}
                            {!hasSidebar && <View style={styles.sectionHeaderRight}>
                                {(() => {
                                    // Get the first session from any machine in this project
                                    const firstSession = Array.from(projectGroup.machines.values())[0]?.sessions[0];
                                    return firstSession ? (
                                        <ProjectGitStatus sessionId={firstSession.id} />
                                    ) : (
                                        <Text style={styles.sectionHeaderMachine} numberOfLines={1}>
                                            {machineName}
                                        </Text>
                                    );
                                })()}
                                {singleMachineId ? (
                                    <MachineBadge
                                        machineId={singleMachineId}
                                        // Asked of the channels, not assembled here: this badge and
                                        // the settings row built their inputs separately and
                                        // disagreed about which machines had earned a relay glyph,
                                        // and neither counted a socket this App was holding.
                                    />
                                ) : null}
                            </View>}
                        </View>}

                        {/* Card with just the sessions */}
                        <View style={[styles.projectCard, carded && styles.projectCardCarded]}>
                            {/* Sessions grouped by machine within the card */}
                            {Array.from(projectGroup.machines.entries())
                                .sort(([, machineA], [, machineB]) => machineA.machineName.localeCompare(machineB.machineName))
                                .map(([machineId, machineGroup]) => (
                                    <View key={`${projectPath}-${machineId}`}>
                                        {machineGroup.sessions.map((session, index) => {
                                            const showBorder = index < machineGroup.sessions.length - 1 ||
                                                Array.from(projectGroup.machines.keys()).indexOf(machineId) < projectGroup.machines.size - 1;
                                            return (
                                                <React.Fragment key={session.id}>
                                                    <CompactSessionRow
                                                        session={session}
                                                        selected={!!selectedSessionId && (selectedSessionId === session.id
                                                            || selectedSessionId === session.sessionUid
                                                            || selectedSessionId === session.serverSessionId)}
                                                        carded={carded}
                                                        sidebar={hasSidebar}
                                                        showBorder={!carded && !hasSidebar && showBorder}
                                                    />
                                                </React.Fragment>
                                            );
                                        })}
                                    </View>
                                ))}
                        </View>
                    </View>
                );
            })}
        </View>
    );
}

/**
 * One machine's badge, subscribing to that machine alone.
 *
 * The group used to ask for every machine's inputs and hand them down, so a socket transition on
 * one host re-rendered the whole group — and this badge is the only thing in the header that reads
 * the channels.
 */
const MachineBadge = React.memo(({ machineId }: { machineId: string }) => {
    const inputs = useMachineBadgeInputsFor(machineId);
    return <MachinePresenceBadge machineId={machineId} {...inputs} />;
});

// Compact session row component with status line
const CompactSessionRow = React.memo(({ session, selected, showBorder, carded, sidebar }: { session: Session; selected?: boolean; showBorder?: boolean; carded?: boolean; sidebar?: boolean }) => {
    const styles = stylesheet;
    // The mark is asked here, from the machine, so a machine status update does not rebuild the group.
    const needsRestart = useSessionNeedsRestart(session);
    const sessionStatus = useSessionStatus(session);
    const unread = useSessionUnread(session.id);
    const working = sessionStatus.state === 'working';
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

    const [actionMenu, setActionMenu] = React.useState<{ anchor?: ContextActionAnchor } | null>(null);
    const handleLongPress = React.useCallback((event?: unknown) => {
        setActionMenu({ anchor: contextActionAnchor(event) });
    }, []);

    const avatarId = React.useMemo(() => {
        return getSessionAvatarId(session);
    }, [session]);

    const itemContent = (
        <Pressable
            style={[
                styles.sessionRow,
                carded && styles.sessionRowCarded,
                sidebar && styles.sessionRowSidebar,
                showBorder && styles.sessionRowWithBorder,
                selected && styles.sessionRowSelected,
                sidebar && selected && styles.sessionRowSelectedSidebar
            ]}
            testID={`session-row-${session.id}`}
            onPress={() => navigateToSession(session.id)}
            onLongPress={handleLongPress}
            delayLongPress={400}
        >
            <View style={[styles.avatarContainer, sidebar && styles.avatarContainerSidebar]}>
                <Avatar id={avatarId} size={carded ? 40 : sidebar ? 22 : 42} monochrome={!sessionStatus.isLive} flavor={session.metadata?.flavor} />
                {session.draft && (
                    <View style={styles.draftIconContainer}>
                        <Ionicons name="create-outline" size={12} style={styles.draftIconOverlay} />
                    </View>
                )}
            </View>
            <View style={[styles.sessionContent, sidebar && styles.sessionContentSidebar]}>
                {/* Title line */}
                <View style={styles.sessionTitleRow}>
                    {working ? (
                        <ShimmerText
                            style={[
                                styles.sessionTitle,
                                carded && styles.sessionTitleCarded,
                                sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected,
                                sidebar && styles.sessionTitleSidebar
                            ]}
                            numberOfLines={1}
                        >
                            {sessionName}
                        </ShimmerText>
                    ) : (
                        <Text
                            style={[
                                styles.sessionTitle,
                                carded && styles.sessionTitleCarded,
                                sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected,
                                sidebar && styles.sessionTitleSidebar
                            ]}
                            numberOfLines={1}
                        >
                            {sessionName}
                        </Text>
                    )}
                    <SessionRowStatusIndicators session={session} needsRestart={needsRestart} />
                    <SessionRowDot
                        sessionId={session.id}
                        background={sessionStatus.state === 'background'}
                        unread={unread}
                    />
                    {!sidebar
                        && (!sessionStatus.isLive || sessionStatus.state === 'idle')
                        && sessionLastTurnEndAt(session) !== undefined && (
                        <Text style={styles.sessionTime}>
                            {formatMessageTime(sessionLastTurnEndAt(session)!, undefined, t('time.yesterday'))}
                        </Text>
                    )}
                </View>

                {!sidebar && (
                    <Text style={styles.sessionSubtitle} numberOfLines={1}>
                        {getSessionSubtitle(session)}
                    </Text>
                )}

                {/* A healthy resting session says so through its avatar and title;
                    a state worth naming gets the line. */}
                {!sidebar && sessionStatus.shouldShowStatus
                    && !working
                    && sessionStatus.state !== 'background'
                    && !(carded && sessionStatus.state === 'disconnected') && (
                    <View style={styles.statusRow}>
                        <View style={styles.statusDotContainer}>
                            <SessionStatusDot sessionId={session.id} color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} />
                        </View>
                        <Text style={[
                            styles.statusText,
                            { color: sessionStatus.statusColor }
                        ]}>
                            {sessionStatus.statusText}
                        </Text>
                    </View>
                )}
            </View>
        </Pressable>
    );

    return (
        <>
            {itemContent}
            <SessionActionMenu
                visible={actionMenu !== null}
                anchor={actionMenu?.anchor}
                archived={false}
                onArchive={performArchive}
                onDelete={() => {}}
                onClose={() => setActionMenu(null)}
            />
        </>
    );
});
