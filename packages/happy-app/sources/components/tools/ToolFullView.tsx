import * as React from 'react';
import { Text, View, ScrollView, Platform, useWindowDimensions, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ToolCall, Message } from '@/sync/typesMessage';
import { CodeView } from '../CodeView';
import { Metadata } from '@/sync/storageTypes';
import { getToolFullViewComponent } from './views/_all';
import { layout } from '../layout';
import { useLocalSetting } from '@/sync/storage';
import { StyleSheet } from 'react-native-unistyles';
import { t } from '@/text';
import { useLazyToolInput } from './views/useLazyToolInput';
import { toolErrorMessage } from './toolErrorText';

const OUTCOME_TOOL_NAMES = new Set([
    'Edit', 'search_replace', 'edit_file',
    'Write', 'write_file', 'write',
    'MultiEdit',
    'apply_patch', 'CodexPatch', 'GeminiPatch',
    'CodexDiff', 'GeminiDiff',
    'CursorEdit', 'CursorWrite',
]);
/** TaskView/AgentViewFull show a completed result themselves; an error still needs its outcome. */
const ERROR_OUTCOME_TOOL_NAMES = new Set(['Task', 'Agent', 'Workflow', 'workflow']);

interface ToolFullViewProps {
    tool: ToolCall;
    metadata?: Metadata | null;
    messages?: Message[];
    sessionId?: string;
    messageId?: string;
}

export function ToolFullView({ tool, metadata, messages = [], sessionId, messageId }: ToolFullViewProps) {
    // Check if there's a specialized content view for this tool
    const SpecializedFullView = getToolFullViewComponent(tool.name);
    const screenWidth = useWindowDimensions().width;
    const devModeEnabled = (useLocalSetting('devModeEnabled') || __DEV__);

    return (
        <ScrollView style={[styles.container, { paddingHorizontal: screenWidth > 700 ? 16 : 0 }]}>
            <View style={styles.contentWrapper}>
                {/* Tool-specific content or generic fallback */}
                {SpecializedFullView ? (
                    <>
                        <SpecializedFullView tool={tool} metadata={metadata || null} messages={messages} sessionId={sessionId} messageId={messageId} />
                        {(OUTCOME_TOOL_NAMES.has(tool.name) || ERROR_OUTCOME_TOOL_NAMES.has(tool.name)) && (
                            <ToolFullOutcome
                                tool={tool}
                                sessionId={sessionId}
                                messageId={messageId}
                                errorOnly={ERROR_OUTCOME_TOOL_NAMES.has(tool.name)}
                            />
                        )}
                    </>
                ) : (
                    <GenericToolBody tool={tool} sessionId={sessionId} messageId={messageId} />
                )}
                
                {/* Raw JSON View (Dev Mode Only) */}
                {devModeEnabled && (
                    <View style={styles.section}>
                        <View style={styles.sectionHeader}>
                            <Ionicons name="code-slash" size={20} color="#FF9500" />
                            <Text style={styles.sectionTitle}>{t('tools.fullView.rawJsonDevMode')}</Text>
                        </View>
                        <CodeView 
                            code={JSON.stringify({
                                name: tool.name,
                                state: tool.state,
                                description: tool.description,
                                input: tool.input,
                                result: tool.result,
                                createdAt: tool.createdAt,
                                startedAt: tool.startedAt,
                                completedAt: tool.completedAt,
                                permission: tool.permission,
                                messages
                            }, null, 2)} 
                        />
                    </View>
                )}
            </View>
        </ScrollView>
    );
}


/**
 * Official ToolFullPresentation outcome: after a specialized diff/patch body, show how the run
 * ended — its error, or the output returned by the tool.
 */
function ToolFullOutcome(props: {
    tool: ToolCall;
    sessionId?: string;
    messageId?: string;
    errorOnly?: boolean;
}) {
    const { tool } = props;
    const { loading, resolvedResult } = useLazyToolInput(tool, props.sessionId, props.messageId);
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    if (loading) {
        return <ActivityIndicator size="small" style={styles.lazyLoading} />;
    }
    if (tool.state === 'error') {
        if (tool.name === 'apply_patch') return null;
        const errorText = toolErrorMessage(result) ?? t('tools.fullView.error');
        return (
            <View testID="tool-full-outcome-error" style={toolFullViewStyles.section}>
                <View style={styles.sectionHeader}>
                    <Ionicons name="close-circle" size={20} color="#FF3B30" />
                    <Text style={styles.sectionTitle}>{t('tools.fullView.error')}</Text>
                </View>
                <View style={toolFullViewStyles.errorContainer}>
                    <Text style={toolFullViewStyles.errorText}>{errorText}</Text>
                </View>
            </View>
        );
    }
    if (props.errorOnly) return null;
    if (tool.state !== 'completed' || result === undefined || result === null) return null;
    const output = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    if (!output) return null;
    return (
        <View testID="tool-full-outcome-output" style={toolFullViewStyles.section}>
            <View style={styles.sectionHeader}>
                <Ionicons name="log-out" size={20} color="#34C759" />
                <Text style={styles.sectionTitle}>{t('tools.fullView.output')}</Text>
            </View>
            <CodeView code={output} />
        </View>
    );
}

/**
 * The shape of a tool card whose detail view has no specialised component.
 *
 * It is also where "the transcript previews, the detail view loads" is enforced for those tools: a
 * result the CLI truncated carries a lazy marker, and opening this view is the moment to fetch the
 * rest. A specialised view does the same on its own; this one covers everything that does not have
 * one — a file read's contents, an unfamiliar tool's output.
 */
function GenericToolBody(props: { tool: ToolCall; sessionId?: string; messageId?: string }) {
    const { tool } = props;
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, props.sessionId, props.messageId);
    // The resolved copies live for this view only; the tool in the store keeps its preview.
    const input = resolvedInput;
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    // A structured result is not text: `String()` on it would print "[object Object]".
    const errorText = tool.state === 'error' ? toolErrorMessage(result) : null;
    // Official ToolFullGeneric: a provider-named call stands in for a missing description.
    const title = tool.title?.trim();
    const description = tool.description?.trim()
        || (title && title.toLowerCase() !== tool.name.toLowerCase() ? title : null);
    return (
        <>
            {loading && (
                <ActivityIndicator size="small" style={styles.lazyLoading} />
            )}
            {/* Tool Description */}
            {description && (
                <View testID="tool-full-description" style={styles.section}>
                    <View style={styles.sectionHeader}>
                        <Ionicons name="information-circle" size={20} color="#5856D6" />
                        <Text style={styles.sectionTitle}>{t('tools.fullView.description')}</Text>
                    </View>
                    <Text style={styles.description}>{description}</Text>
                </View>
            )}
            {/* Input Parameters */}
            {input && (
                <View style={styles.section}>
                    <View style={styles.sectionHeader}>
                        <Ionicons name="log-in" size={20} color="#5856D6" />
                        <Text style={styles.sectionTitle}>{t('tools.fullView.inputParams')}</Text>
                    </View>
                    <CodeView code={JSON.stringify(input, null, 2)} />
                </View>
            )}

            {/* Result/Output */}
            {tool.state === 'completed' && result && (
                <View style={styles.section}>
                    <View style={styles.sectionHeader}>
                        <Ionicons name="log-out" size={20} color="#34C759" />
                        <Text style={styles.sectionTitle}>{t('tools.fullView.output')}</Text>
                    </View>
                    <CodeView
                        code={typeof result === 'string' ? result : JSON.stringify(result, null, 2)}
                    />
                </View>
            )}

            {/* Error Details */}
            {errorText && (
                <View style={styles.section}>
                    <View style={styles.sectionHeader}>
                        <Ionicons name="close-circle" size={20} color="#FF3B30" />
                        <Text style={styles.sectionTitle}>{t('tools.fullView.error')}</Text>
                    </View>
                    <View style={styles.errorContainer}>
                        <Text style={styles.errorText}>{errorText}</Text>
                    </View>
                </View>
            )}

            {/* No Output Message */}
            {tool.state === 'completed' && !result && (
                <View style={styles.section}>
                    <View style={styles.emptyOutputContainer}>
                        <Ionicons name="checkmark-circle-outline" size={48} color="#34C759" />
                        <Text style={styles.emptyOutputText}>{t('tools.fullView.completed')}</Text>
                        <Text style={styles.emptyOutputSubtext}>{t('tools.fullView.noOutput')}</Text>
                    </View>
                </View>
            )}
        </>
    );
}

const styles = StyleSheet.create((theme) => ({
    lazyLoading: {
        marginVertical: 8,
        alignSelf: 'flex-start',
    },
    container: {
        flex: 1,
        backgroundColor: theme.colors.surface,
        paddingTop: 12,
    },
    contentWrapper: {
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        width: '100%',
    },
    section: {
        marginBottom: 28,
        paddingHorizontal: 4,
    },
    sectionFullWidth: {
        marginBottom: 28,
        paddingHorizontal: 0,
    },
    sectionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 12,
        gap: 8,
    },
    sectionTitle: {
        fontSize: 17,
        fontWeight: '600',
        color: theme.colors.text,
    },
    description: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
    },
    toolId: {
        fontSize: 12,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
        color: theme.colors.textSecondary,
    },
    errorContainer: {
        backgroundColor: theme.colors.box.error.background,
        borderRadius: 8,
        padding: 16,
        borderWidth: 1,
        borderColor: theme.colors.box.error.border,
    },
    errorText: {
        fontSize: 14,
        color: theme.colors.box.error.text,
        lineHeight: 20,
    },
    emptyOutputContainer: {
        alignItems: 'center',
        paddingVertical: 48,
        gap: 12,
    },
    emptyOutputText: {
        fontSize: 16,
        fontWeight: '600',
        color: theme.colors.text,
    },
    emptyOutputSubtext: {
        fontSize: 14,
        color: theme.colors.textSecondary,
    },
}));

// Export styles for use in specialized views
export const toolFullViewStyles = styles;
