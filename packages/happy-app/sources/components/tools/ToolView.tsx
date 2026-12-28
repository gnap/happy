import * as React from 'react';
import { Platform, Text, View, TouchableOpacity, Pressable, ActivityIndicator, useWindowDimensions } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { sessionFileHref } from '@/utils/filePathParam';
import { parseSessionFileReference } from '@/utils/sessionFileLinks';
import { Image } from 'expo-image';
import { getToolViewComponent } from './views/_all';
import { FileView } from './views/FileView';
import { Message, ToolCall } from '@/sync/typesMessage';
import { CodeView } from '../CodeView';
import { ToolSectionView } from './ToolSectionView';
import { useElapsedTime } from '@/hooks/useElapsedTime';
import { ToolError } from './ToolError';
import { knownTools } from '@/components/tools/knownTools';
import { formatToolActivityCount, humanizeToolActivityName, toolActivityMissingFileSubject, toolActivityMono, toolActivityOpenableFilePath, toolActivityStats, toolActivityStillGlyph, toolActivitySummarySubject, toolActivityTerminalInputSummary, toolActivityVerbKey, toolActivityWaitSubject } from './toolActivity';
import { parseViewImagePayload } from './views/viewImagePayload';
import { Metadata } from '@/sync/storageTypes';
import { useRouter } from 'expo-router';
import { PermissionFooter } from './PermissionFooter';
import { foreignPermissionPresentation } from './foreignPermission';
import { parseToolUseError } from '@/utils/toolErrorParser';
import { formatMCPSubject, formatMCPTitle } from './views/MCPToolView';
import { askUserQuestionAnswers } from './askUserQuestionResult';
import { toolErrorMessage } from './toolErrorText';
import { sync } from '@/sync/sync';
import { useSession } from '@/sync/storage';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';

interface ToolViewProps {
    metadata: Metadata | null;
    tool: ToolCall;
    messages?: Message[];
    onPress?: () => void;
    sessionId?: string;
    messageId?: string;
    compact?: boolean;
    /** Hold-to-copy from the transcript row, mirroring the official client's tool-row long press. */
    onLongPressCopy?: (text: string, event: any) => void;
}

export const ToolView = ((props: ToolViewProps) => {
    const { tool, onPress, sessionId, messageId, compact } = props;
    const router = useRouter();
    const { theme } = useUnistyles();
    const { width: screenWidth } = useWindowDimensions();
    const session = useSession(sessionId ?? '');

    // Create default onPress handler for navigation
    const handlePress = React.useCallback(() => {
        if (onPress) {
            onPress();
            return;
        }
        // A sub-agent's card opens its own stream, not the inline transcript inside the message
        // detail: the stream is read from the machine's log and paged on its own. The canonical
        // agentState record already carries both ids and works on every channel; the machine's
        // listing only fills in a stream the record does not know, and when nothing maps (an older
        // machine, or a call that never started a stream) the detail page is where this card
        // always went.
        if ((tool.name === 'Task' || tool.name === 'Agent' || tool.name === 'create_agent') && sessionId && tool.callId) {
            const canonical = session?.agentState?.subagents?.find((item) => item.taskCall === tool.callId);
            if (canonical) {
                router.push(`/session/${sessionId}/agent/${canonical.id}`);
                return;
            }
            void (async () => {
                try {
                    const subagents = await sync.listSessionSubagents(sessionId);
                    const match = subagents?.find((item) => item.taskCall === tool.callId);
                    if (match) {
                        router.push(`/session/${sessionId}/agent/${match.subagent}`);
                        return;
                    }
                } catch {
                    // Fall through: the detail page still has whatever this build can show.
                }
                if (messageId) {
                    router.push(`/session/${sessionId}/message/${messageId}`);
                }
            })();
            return;
        }
        if (sessionId && messageId) {
            router.push(`/session/${sessionId}/message/${messageId}`);
        }
    }, [onPress, session, sessionId, messageId, router, tool.name, tool.callId]);

    // Enable pressable if either onPress is provided or we have navigation params
    const isPressable = !!(onPress || (sessionId && messageId));
    // A stable anchor for the detail flow, keyed by the envelope's call id.
    const rowTestID = tool.callId ? `tool-call-${tool.callId}` : undefined;

    // A user attachment is shown as a bare picture, not inside a tool card.
    if (tool.name === 'file') {
        return (
            <View testID={rowTestID} style={styles.inlineAttachmentContainer}>
                <FileView
                    tool={tool}
                    metadata={props.metadata}
                    messages={props.messages ?? []}
                    sessionId={sessionId}
                />
            </View>
        );
    }

    let knownTool = knownTools[tool.name as keyof typeof knownTools] as any;
    const foreignPermission = foreignPermissionPresentation(
        tool.name,
        tool.input as Record<string, unknown> | undefined,
        t('status.permissionRequired'),
    );
    const isForeignPermission = foreignPermission.isForeignPermission;

    let description: string | null = null;
    let status: string | null = null;
    let icon = <Ionicons name="construct-outline" size={18} color={theme.colors.textSecondary} />;
    let noStatus = false;
    let hideDefaultError = false;
    
    // Extract status first to potentially use as title
    if (knownTool && typeof knownTool.extractStatus === 'function') {
        const state = knownTool.extractStatus({ tool, metadata: props.metadata });
        if (typeof state === 'string' && state) {
            status = state;
        }
    }

    // Handle optional title and function type. A harness that names what the
    // call is doing (ACP `title`/`description`, a shell's description, an MCP
    // call's `arguments.title`) reads better than the tool's internal name;
    // the known-tool mapping below still has the last word.
    const titleInput = tool.input as Record<string, unknown> | undefined;
    const argTitle = typeof titleInput?.title === 'string' ? titleInput.title.trim() : '';
    const argDescription = typeof titleInput?.description === 'string' ? titleInput.description.trim() : '';
    let toolTitle = tool.title?.trim() || tool.description?.trim() || argTitle || argDescription || tool.name;
    
    // Special handling for MCP tools
    if (tool.name.startsWith('mcp__')) {
        toolTitle = Platform.OS === 'web' || Platform.OS === 'macos'
            ? formatMCPSubject(tool.name)
            : (tool.title?.trim() || tool.description?.trim() || argTitle || formatMCPTitle(tool.name));
        icon = <Ionicons name="extension-puzzle-outline" size={18} color={theme.colors.textSecondary} />;
    } else if (knownTool?.title) {
        if (typeof knownTool.title === 'function') {
            toolTitle = knownTool.title({ tool, metadata: props.metadata });
        } else {
            toolTitle = knownTool.title;
        }
    }

    if (knownTool && typeof knownTool.extractSubtitle === 'function') {
        const subtitle = knownTool.extractSubtitle({ tool, metadata: props.metadata });
        if (typeof subtitle === 'string' && subtitle) {
            description = subtitle;
        }
    }
    if (isForeignPermission) {
        toolTitle = foreignPermission.title!;
        description = foreignPermission.detail!;
        icon = <Ionicons name="shield-checkmark-outline" size={18} color={theme.colors.text} />;
    }
    // One flat activity row, as desktop and the native client's one-line
    // form: read, write and shell calls all read the same way, with the
    // tool's own screen behind a press. A pending approval and the question
    // form keep their own surface because they are asking, not reporting.
    const pendingApproval = tool.permission?.status === 'pending';
    const isQuestion = tool.name === 'AskUserQuestion'
        || tool.name === 'request_user_input'
        || tool.name === 'ask_user_question';
    const isAttachment = tool.name === 'file';
    const isCompact = !pendingApproval && !isQuestion && !isAttachment;
    const openableFilePath = isCompact && sessionId ? toolActivityOpenableFilePath(tool) : null;
    const hasOpenFileButton = isCompact && !!sessionId && !!openableFilePath;
    const isToolUseError = tool.state === 'error' && !!tool.result && parseToolUseError(tool.result).isToolUseError;
    const compactStopped = isCompact && (
        isToolUseError
        || tool.permission?.status === 'denied'
        || tool.permission?.status === 'canceled'
    );
    const verbKey = isCompact
        ? toolActivityVerbKey(tool.name, tool.state, { stopped: compactStopped })
        : null;
    const explicitToolLabel = tool.title?.trim() || tool.description?.trim() || argTitle || argDescription;
    const hasExplicitToolLabel = !!explicitToolLabel
        && explicitToolLabel.trim().toLowerCase() !== tool.name.toLowerCase()
        && explicitToolLabel.trim().toLowerCase() !== humanizeToolActivityName(tool.name).toLowerCase();
    const genericToolVerb = isCompact
        && !isForeignPermission
        && !knownTool
        && !tool.name.startsWith('mcp__')
        && (verbKey === 'tools.activity.used' || verbKey === 'tools.activity.tool')
        ? humanizeToolActivityName(tool.name)
        : null;
    const activityVerb = isCompact && !isForeignPermission && verbKey
        ? (genericToolVerb ?? t(verbKey))
        : null;
    const activityMono = toolActivityMono(tool.name);
    const activityStats = isCompact ? toolActivityStats(tool) : {};
    const partTestID = (part: string) => rowTestID ? `${rowTestID}-${part}` : undefined;
    const waitSubject = isCompact ? toolActivityWaitSubject(tool) : null;
    const terminalInputSubject = isCompact ? toolActivityTerminalInputSummary(tool) : null;
    const spawnTool = /^(task|agent|create_agent|spawn_agent|create_subtask)$/.test(tool.name.toLowerCase());
    const fallbackSubject = description ?? toolTitle;
    const summarySubject = isCompact && !knownTool && !tool.name.startsWith('mcp__')
        ? toolActivitySummarySubject(tool.name, tool.input)
        : null;
    const unknownToolSubject = isCompact
        && !isForeignPermission
        && !knownTool
        && !tool.name.startsWith('mcp__')
        && !hasExplicitToolLabel
        && !genericToolVerb
        ? (summarySubject ?? humanizeToolActivityName(tool.name))
        : null;
    const fileFallbackSubject = isCompact
        && !isForeignPermission
        && !hasExplicitToolLabel
        && toolActivityMissingFileSubject(tool)
        ? t('tools.activity.file')
        : null;
    const compactSubject = waitSubject ?? terminalInputSubject ?? fileFallbackSubject ?? (genericToolVerb
        ? (summarySubject ?? (hasExplicitToolLabel ? fallbackSubject : ''))
        : (unknownToolSubject ?? (spawnTool ? (toolTitle || description || '') : fallbackSubject)));
    const compactAccessibilityLabel = isCompact
        ? [
            activityVerb,
            compactSubject,
            activityStats.added !== undefined ? `+${formatToolActivityCount(activityStats.added)}` : null,
            activityStats.deleted !== undefined ? `−${formatToolActivityCount(activityStats.deleted)}` : null,
        ].filter((value): value is string => value !== null && value.length > 0).join(' ')
        : undefined;

    // Special handling for CodexBash to determine icon based on parsed_cmd
    if (tool.name === 'CodexBash' && tool.input?.parsed_cmd && Array.isArray(tool.input.parsed_cmd) && tool.input.parsed_cmd.length > 0) {
        const parsedCmd = tool.input.parsed_cmd[0];
        if (parsedCmd.type === 'read') {
            icon = <Octicons name="eye" size={18} color={theme.colors.text} />;
        } else if (parsedCmd.type === 'write') {
            icon = <Octicons name="file-diff" size={18} color={theme.colors.text} />;
        } else {
            icon = <Octicons name="terminal" size={18} color={theme.colors.text} />;
        }
    } else if (knownTool && typeof knownTool.icon === 'function') {
        icon = knownTool.icon(18, theme.colors.text);
    }
    
    if (knownTool && typeof knownTool.noStatus === 'boolean') {
        noStatus = knownTool.noStatus;
    }
    if (knownTool && typeof knownTool.hideDefaultError === 'boolean') {
        hideDefaultError = knownTool.hideDefaultError;
    }

    let statusIcon = null;

    // A question that was answered has its answer in `result.answers`, and its own view already
    // shows it. If the card later reads as canceled/error (a restart racing the answer), the
    // result object must not also be shown as a failure line — `String(object)` is the
    // "[object Object]" that tells the reader nothing.
    const answeredQuestion = isQuestion && askUserQuestionAnswers(tool.result) !== null;
    const errorText = tool.state === 'error' ? toolErrorMessage(tool.result) : null;

    // Check permission status first for denied/canceled states
    if (tool.permission && (tool.permission.status === 'denied' || tool.permission.status === 'canceled')) {
        statusIcon = <Ionicons name="remove-circle-outline" size={20} color={theme.colors.textSecondary} />;
    } else if (isToolUseError) {
        statusIcon = <Ionicons name="remove-circle-outline" size={20} color={theme.colors.textSecondary} />;
        hideDefaultError = true;
    } else {
        switch (tool.state) {
            case 'running':
                if (!noStatus) {
                    statusIcon = <ActivityIndicator size="small" color={theme.colors.text} style={{ transform: [{ scaleX: 0.8 }, { scaleY: 0.8 }] }} />;
                }
                break;
            case 'completed':
                // if (!noStatus) {
                //     statusIcon = <Ionicons name="checkmark-circle" size={20} color="#34C759" />;
                // }
                break;
            case 'error':
                statusIcon = <Ionicons name="alert-circle-outline" size={20} color={theme.colors.warning} />;
                break;
        }
    }

    const compactFailed = isCompact && (tool.state === 'error' || compactStopped);
    const compactStillGlyph = isCompact && toolActivityStillGlyph(tool.name) === 'clock';
    const compactGlyph = isCompact && tool.state === 'running' && !compactStillGlyph
        ? (
            <View testID={partTestID('spinner')} style={styles.compactSpinner}>
                <ActivityIndicator
                    size="small"
                    color={theme.colors.textSecondary}
                    style={{ transform: [{ scaleX: 0.6 }, { scaleY: 0.6 }] }}
                />
            </View>
        )
        : compactFailed
            ? (
                <Ionicons
                    testID={partTestID('status-glyph')}
                    name={compactStopped ? 'remove-circle-outline' : 'alert-circle-outline'}
                    size={18}
                    color={compactStopped ? theme.colors.textSecondary : theme.colors.warning}
                />
            )
            : compactStillGlyph
                ? (
                    <Ionicons
                        testID={partTestID('still-glyph')}
                        name="time-outline"
                        size={18}
                        color={theme.colors.textSecondary}
                    />
                )
                : icon;

    const headerBody = (
        <View style={isCompact ? styles.compactHeaderLeft : styles.headerLeft}>
            <View style={isCompact ? styles.compactIconContainer : styles.iconContainer}>
                {compactGlyph}
            </View>
            <View style={styles.titleContainer}>
                {isCompact ? (
                    <View style={styles.activityLine}>
                        {activityVerb !== null ? (
                            <Text testID={partTestID('verb')} style={styles.activityVerb} numberOfLines={1}>
                                {activityVerb}
                            </Text>
                        ) : null}
                        <Text
                            testID={partTestID('subject')}
                            style={[styles.activityLabel, activityMono && styles.activityMono]}
                            numberOfLines={1}
                        >
                            {compactSubject}
                        </Text>
                        {activityStats.added !== undefined ? (
                            <Text testID={partTestID('added')} style={styles.activityAdded} numberOfLines={1}>
                                +{formatToolActivityCount(activityStats.added)}
                            </Text>
                        ) : null}
                        {activityStats.deleted !== undefined ? (
                            <Text testID={partTestID('deleted')} style={styles.activityDeleted} numberOfLines={1}>
                                −{formatToolActivityCount(activityStats.deleted)}
                            </Text>
                        ) : null}
                    </View>
                ) : (
                    <>
                        <Text style={styles.toolName} numberOfLines={1}>{toolTitle}{status ? <Text style={styles.status}>{` ${status}`}</Text> : null}</Text>
                        {description && (
                            <Text style={styles.toolDescription} numberOfLines={1}>
                                {description}
                            </Text>
                        )}
                    </>
                )}
            </View>
            {!isCompact && tool.state === 'running' && (
                <View style={styles.elapsedContainer}>
                    <ElapsedView from={tool.createdAt} />
                </View>
            )}
            {!isCompact ? statusIcon : null}
        </View>
    );

    const rowHeader = isPressable ? (
        <TouchableOpacity
            testID={rowTestID}
            style={isCompact ? [styles.compactHeader, hasOpenFileButton && styles.compactHeaderFlex] : styles.header}
            onPress={handlePress}
            onLongPress={isCompact && props.onLongPressCopy && compactSubject.length > 0
                ? (event) => props.onLongPressCopy!(compactSubject, event)
                : undefined}
            accessibilityLabel={compactAccessibilityLabel}
            activeOpacity={isCompact ? 0.6 : 0.8}
        >
            {headerBody}
        </TouchableOpacity>
    ) : (
        <View
            testID={rowTestID}
            style={isCompact ? [styles.compactHeader, hasOpenFileButton && styles.compactHeaderFlex] : styles.header}
        >
            {headerBody}
        </View>
    );

    return (
        <View style={isCompact ? styles.compactContainer : styles.container}>
            {hasOpenFileButton ? (
                <View style={styles.compactRow}>
                    {rowHeader}
                    <Pressable
                        testID={partTestID('open-file')}
                        style={styles.compactOpenFile}
                        onPress={() => {
                            if (sessionId && openableFilePath) {
                                const reference = parseSessionFileReference(openableFilePath);
                                router.push(sessionFileHref(sessionId, reference.path, {
                                    line: reference.line,
                                    column: reference.column,
                                }) as any);
                            }
                        }}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={t('files.openFile', { name: openableFilePath!.split('/').pop() || openableFilePath! })}
                    >
                        <Ionicons name="eye-outline" size={15} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
            ) : rowHeader}

            {/* Content area - either custom children or tool-specific view */}
            {(() => {
                // A compact row is its label; its detail lives on the tool's
                // own screen, which pressing the row opens.
                if (isCompact) {
                    const image = parseViewImagePayload(tool.input, tool.result);
                    if (!image.data) {
                        return null;
                    }
                    const imageWidth = Math.min(320, Math.max(140, screenWidth - 96));
                    return (
                        <View
                            testID={partTestID('image-preview')}
                            style={[styles.compactImagePreview, { backgroundColor: theme.colors.surfaceHigh }]}
                        >
                            <Image
                                testID={partTestID('image-preview-image')}
                                source={{ uri: `data:${image.mimeType ?? 'image/png'};base64,${image.data}` }}
                                style={{ width: imageWidth, height: 180, borderRadius: 8 }}
                                contentFit="contain"
                                accessibilityLabel={image.path ?? t('tools.fullView.file')}
                            />
                        </View>
                    );
                }

                if (isForeignPermission) {
                    return (
                        <View style={styles.content}>
                            <Text selectable style={styles.foreignPermissionAction}>{foreignPermission.detail}</Text>
                        </View>
                    );
                }

                // Try to use a specific tool view component first
                const SpecificToolView = getToolViewComponent(tool.name);
                if (SpecificToolView) {
                    // A sub-agent's messages live in their own stream now. The chat card is the
                    // header — status, title, spinner — and pressing it opens that stream; drawing
                    // the transcript inline as well is the mixing this split exists to undo. The
                    // message detail page still has the inline view for a reader who asks for it.
                    const isSubagentCard = tool.name === 'Task' || tool.name === 'Agent';
                    const hasChildren = !isSubagentCard && (props.messages && props.messages.length > 0);
                    // Suppress the content area when there are no children tool calls
                    // to display, unless the tool has an error to show.  Workflow/Agent
                    // cards without sub-agents would otherwise render an empty padded
                    // <View style={styles.content}> (visible as a white bar below the header).
                    // The header spinner, elapsed timer, and status icon are sufficient;
                    // full results are available in the detail page on press.
                    //
                    // AskUserQuestion always shows its interactive form — it has no
                    // children but its content IS the user-facing question UI. ListAgents is the
                    // same shape of thing: its answer is the content, and a card that hid it would
                    // make the reader open the message page to learn nothing happened.
                    // The scheduling and watch cards are the same shape: their content is the
                    // answer (a countdown), not a list of child calls. A card that hid it would
                    // leave the reader with a title and no idea when anything happens.
                    const drawsOwnContent = tool.name === 'AskUserQuestion'
                        || tool.name === 'request_user_input'
                        || tool.name === 'ask_user_question'
                        || tool.name === 'ListAgents'
                        || tool.name === 'ScheduleWakeup'
                        || tool.name === 'CronCreate'
                        || tool.name === 'Monitor';
                    // A pending permission shows what the reader is deciding on (official
                    // awaitingDecision body = full.inputOnly), even when the call has no output yet.
                    if (!hasChildren && !drawsOwnContent && tool.state !== 'error' && tool.permission?.status !== 'pending') {
                        return null;
                    }
                    return (
                        <View style={styles.content}>
                            <SpecificToolView tool={tool} metadata={props.metadata} messages={props.messages ?? []} sessionId={sessionId} compact />
                            {errorText && !answeredQuestion &&
                                !(tool.permission && (tool.permission.status === 'denied' || tool.permission.status === 'canceled')) &&
                                !hideDefaultError && (
                                    <ToolError message={errorText} />
                                )}
                        </View>
                    );
                }

                // Show error state if present (but not for denied/canceled permissions and not when hideDefaultError is true)
                if (errorText &&
                    !(tool.permission && (tool.permission.status === 'denied' || tool.permission.status === 'canceled')) &&
                    !isToolUseError) {
                    return (
                        <View style={styles.content}>
                            <ToolError message={errorText} />
                        </View>
                    );
                }

                // Fall back to default view
                return (
                    <View style={styles.content}>
                        {/* Default content when no custom view available */}
                        {tool.input && (
                            <ToolSectionView title={t('toolView.input')}>
                                <CodeView code={JSON.stringify(tool.input, null, 2)} />
                            </ToolSectionView>
                        )}

                        {tool.state === 'completed' && tool.result && (
                            <ToolSectionView title={t('toolView.output')}>
                                <CodeView
                                    code={typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result, null, 2)}
                                />
                            </ToolSectionView>
                        )}
                    </View>
                );
            })()}

            {/* Permission footer - always renders when permission exists to maintain consistent height */}
            {/* AskUserQuestion has its own Submit button UI - no permission footer needed */}
            {tool.permission && sessionId && tool.name !== 'AskUserQuestion' && tool.name !== 'request_user_input' && tool.name !== 'ask_user_question' && (
                <PermissionFooter permission={tool.permission} sessionId={sessionId} toolName={tool.name} toolInput={tool.input} metadata={props.metadata} />
            )}
        </View>
    );
});

function ElapsedView(props: { from: number }) {
    const { from } = props;
    const elapsed = useElapsedTime(from);
    return <Text style={styles.elapsedText}>{elapsed.toFixed(1)}s</Text>;
}

const styles = StyleSheet.create((theme) => ({
    /** A card: the calls that carry a view of their own. */
    container: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 8,
        marginVertical: 8,
        overflow: 'hidden'
    },
    inlineAttachmentContainer: {
        marginVertical: 1,
    },
    /** A one-line activity row: transparent, quiet, 2 above and below. */
    compactContainer: {
        marginVertical: 2,
        borderRadius: 4,
    },
    foreignPermissionAction: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
    },
    compactRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    compactHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 28,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 4,
    },
    compactHeaderFlex: {
        flex: 1,
        minWidth: 0,
    },
    compactOpenFile: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 2,
    },
    compactHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        flex: 1,
    },
    compactIconContainer: {
        width: 20,
        height: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    compactImagePreview: {
        marginTop: 6,
        marginLeft: 28,
        marginRight: 8,
        padding: 6,
        borderRadius: 10,
        alignItems: 'flex-start',
        overflow: 'hidden',
    },
    compactSpinner: {
        width: 20,
        height: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    activityLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flex: 1,
        minWidth: 0,
    },
    activityVerb: {
        flexShrink: 0,
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    activityLabel: {
        flexShrink: 1,
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    activityMono: {
        fontSize: 14,
        ...Typography.mono('regular'),
    },
    activityAdded: {
        flexShrink: 0,
        fontSize: 12,
        lineHeight: 20,
        color: theme.colors.gitAddedText,
        ...Typography.mono('regular'),
    },
    activityDeleted: {
        flexShrink: 0,
        fontSize: 12,
        lineHeight: 20,
        color: theme.colors.gitRemovedText,
        ...Typography.mono('regular'),
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: 12,
        backgroundColor: theme.colors.surfaceHighest,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
    },
    iconContainer: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    titleContainer: {
        flex: 1,
    },
    elapsedContainer: {
        marginLeft: 8,
    },
    elapsedText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.mono('regular'),
    },
    toolName: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    status: {
        opacity: 0.3,
        fontSize: 15,
        ...Typography.ui('regular'),
    },
    toolDescription: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.ui('regular'),
    },
    content: {
        paddingHorizontal: 12,
        paddingTop: 8,
        overflow: 'visible'
    },
}));
