import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import type { AgentWireReview } from '@slopus/happy-wire';
import { CommandView } from '@/components/CommandView';
import { DiffText } from '@/components/diff/DiffText';
import { diffLanguageForPath } from '@/components/diff/diffLanguage';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { ToolDiffView } from '@/components/tools/ToolDiffView';
import { useLazyToolInput } from '@/components/tools/views/useLazyToolInput';
import { sessionFileHref } from '@/utils/filePathParam';
import { parseSessionFileReference } from '@/utils/sessionFileLinks';
import { openExternalUrl } from '@/utils/openExternalUrl';
import { layout } from '@/components/layout';
import { Typography } from '@/constants/Typography';
import { t, type TranslationKey } from '@/text';
import type { HappyHarnessToolCallMessage } from './adapter';
import { HappyHarnessToolGlyph, toolDetailKindGlyph } from './HappyHarnessToolGlyph';
import {
    buildHappyHarnessToolDetail,
    toolDetailStatus,
    type HappyHarnessToolDetailField,
    type HappyHarnessToolDetailFieldKey,
    type HappyHarnessToolDetailFieldLabel,
    type HappyHarnessToolDetailHeading,
    type HappyHarnessToolDetailKind,
    type HappyHarnessToolDetailOperation,
    type HappyHarnessToolDetailQuestion,
    type HappyHarnessToolDetailSection,
    type HappyHarnessToolDetailTodo,
    type HappyHarnessToolDetailValue,
} from './toolDetail';
import { happyHarnessFileName } from './toolWords';

const KIND_KEYS: Record<HappyHarnessToolDetailKind, TranslationKey> = {
    terminal: 'tools.names.terminal',
    file_edit: 'tools.detail.kind.fileEdit',
    exploration: 'tools.detail.kind.exploration',
    search: 'tools.names.search',
    web: 'tools.detail.kind.web',
    subagent: 'tools.detail.kind.subagent',
    plan: 'tools.detail.section.plan',
    message: 'common.message',
    question: 'tools.names.question',
    compaction: 'tools.compactionDetail.title',
    media: 'tools.detail.kind.media',
    artifact: 'tools.detail.kind.artifact',
    tool_call: 'tools.detail.kind.toolCall',
};

const HEADING_KEYS: Record<HappyHarnessToolDetailHeading, TranslationKey> = {
    command: 'tools.detail.section.command',
    input: 'tools.fullView.input',
    output: 'tools.fullView.output',
    result: 'tools.detail.section.result',
    error: 'tools.fullView.error',
    arguments: 'tools.detail.section.arguments',
    prompt: 'tools.agentView.prompt',
    message: 'common.message',
    description: 'tools.fullView.description',
    content: 'tools.fullView.content',
    plan: 'tools.detail.section.plan',
    explanation: 'tools.detail.section.explanation',
    sources: 'tools.detail.section.sources',
    operations: 'tools.detail.section.operations',
    questions: 'tools.detail.section.questions',
    patch: 'tools.detail.section.patch',
    files: 'common.files',
    review: 'tools.detail.section.review',
};

const FIELD_KEYS: Record<HappyHarnessToolDetailFieldKey, TranslationKey> = {
    command: 'tools.detail.section.command',
    file: 'tools.detail.field.file',
    folder: 'tools.detail.field.folder',
    path: 'tools.detail.field.path',
    workingDirectory: 'tools.detail.field.workingDirectory',
    url: 'tools.detail.field.url',
    query: 'tools.detail.field.query',
    searched: 'tools.detail.field.searched',
    before: 'tools.compactionDetail.before',
    after: 'tools.compactionDetail.after',
    title: 'tools.detail.field.title',
    type: 'tools.detail.field.type',
    version: 'tools.detail.field.version',
    model: 'tools.detail.field.model',
    to: 'tools.detail.field.to',
    summary: 'tools.detail.field.summary',
    terminal: 'tools.names.terminal',
    running: 'session.subagentStatusRunning',
    files: 'common.files',
    task: 'tools.names.task',
};

const OP_KEYS: Record<HappyHarnessToolDetailOperation['kind'], TranslationKey> = {
    list: 'tools.detail.op.list',
    read: 'tools.activity.read',
    search: 'tools.names.search',
};

const REVIEW_KEYS: Record<string, TranslationKey> = {
    allowed: 'tools.detail.review.allowed',
    denied: 'tools.detail.review.denied',
    unproven: 'tools.detail.review.unproven',
    decision: 'tools.detail.review.decision',
    risk: 'tools.detail.review.risk',
    askedFor: 'tools.detail.review.askedFor',
    access: 'tools.detail.review.access',
    fullAccess: 'tools.detail.review.fullAccess',
    sandboxed: 'tools.detail.review.sandboxed',
    reason: 'tools.detail.review.reason',
    timedOut: 'tools.detail.review.timedOut',
    unavailable: 'tools.detail.review.unavailable',
    low: 'tools.detail.review.low',
    medium: 'tools.detail.review.medium',
    high: 'tools.detail.review.high',
    critical: 'tools.detail.review.critical',
    unknown: 'tools.detail.review.unknown',
};

function reviewText(key: unknown): string {
    if (typeof key !== 'string') return '';
    const translation = REVIEW_KEYS[key];
    return translation ? t(translation) : key;
}

function fieldLabelText(label: HappyHarnessToolDetailFieldLabel): string {
    return 'key' in label ? t(FIELD_KEYS[label.key]) : label.text;
}

function SectionHeading(props: { title: string; testID?: string }) {
    const { theme } = useUnistyles();
    return (
        <Text testID={props.testID} accessibilityRole="header" style={[styles.sectionHeading, { color: theme.colors.textSecondary }]}>
            {props.title}
        </Text>
    );
}

function FieldValue(props: { value: HappyHarnessToolDetailValue; depth?: number }): React.ReactElement | null {
    const { theme } = useUnistyles();
    const value = props.value;
    if (value.type === 'text') {
        return <Text selectable style={[styles.valueText, { color: theme.colors.text }]}>{value.text}</Text>;
    }
    if (value.type === 'mono') {
        return <Text selectable style={[styles.valueMono, { color: theme.colors.text }]}>{value.text}</Text>;
    }
    if (value.type === 'scalar') {
        return <Text selectable style={[styles.valueText, { color: theme.colors.textSecondary }]}>{value.text}</Text>;
    }
    if (value.type === 'link') {
        return (
            <Pressable accessibilityRole="link" onPress={() => { void openExternalUrl(value.text); }}>
                <Text selectable style={[styles.valueText, styles.link, { color: theme.colors.textLink }]}>{value.text}</Text>
            </Pressable>
        );
    }
    if (value.type === 'block') {
        return (
            <Text selectable style={[styles.blockText, { color: theme.colors.text }]}>{value.text}</Text>
        );
    }
    if (value.type === 'json') {
        return (
            <View style={[styles.nestedCode, { backgroundColor: theme.colors.surface }]}>
                <Text selectable style={[styles.jsonText, { color: theme.colors.text }]}>{value.text}</Text>
            </View>
        );
    }
    if (value.type === 'fields') {
        return <FieldsCard fields={value.fields} nested />;
    }
    return (
        <View style={styles.list}>
            {value.items.map((item, index) => (
                <View key={index} style={styles.listRow}>
                    <Text style={[styles.bullet, { color: theme.colors.textSecondary }]}>•</Text>
                    <View style={styles.listText}>
                        <FieldValue value={item} depth={(props.depth ?? 0) + 1} />
                    </View>
                </View>
            ))}
        </View>
    );
}

function FieldsCard(props: { fields: HappyHarnessToolDetailField[]; nested?: boolean }) {
    const { theme } = useUnistyles();
    return (
        <View
            style={[
                props.nested ? styles.nestedCard : styles.card,
                { backgroundColor: props.nested ? theme.colors.surface : theme.colors.surfaceHigh, borderColor: theme.colors.divider },
            ]}
        >
            {props.fields.map((field, index) => (
                <View
                    key={index}
                    style={[
                        styles.fieldRow,
                        index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider },
                    ]}
                >
                    <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]} numberOfLines={2}>
                        {fieldLabelText(field.label)}
                    </Text>
                    <FieldValue value={field.value} />
                </View>
            ))}
        </View>
    );
}

function OperationRow(props: { operation: HappyHarnessToolDetailOperation }) {
    const { theme } = useUnistyles();
    const { operation } = props;
    const icon = operation.kind === 'list'
        ? 'folder-outline'
        : operation.kind === 'read' ? 'document-text-outline' : 'search-outline';
    return (
        <View style={styles.row}>
            <Ionicons name={icon} size={16} color={theme.colors.textSecondary} />
            <View style={styles.rowText}>
                <Text style={[styles.opVerb, { color: theme.colors.textSecondary }]}>{t(OP_KEYS[operation.kind])}</Text>
                <Text selectable style={[styles.opSubject, { color: theme.colors.text }]}>{operation.subject}</Text>
                {operation.detail ? (
                    <Text style={[styles.note, { color: theme.colors.textSecondary }]}>{operation.detail}</Text>
                ) : null}
            </View>
        </View>
    );
}

function TodoRow(props: { todo: HappyHarnessToolDetailTodo }) {
    const { theme } = useUnistyles();
    const { todo } = props;
    const settled = todo.state === 'done' || todo.state === 'cancelled';
    const icon: React.ComponentProps<typeof Ionicons>['name'] = todo.state === 'done'
        ? 'checkmark-circle'
        : todo.state === 'active'
            ? 'time-outline'
            : todo.state === 'cancelled'
                ? 'remove-circle-outline'
                : 'ellipse-outline';
    const tone = todo.state === 'done'
        ? theme.colors.success
        : todo.state === 'active'
            ? theme.colors.textLink
            : theme.colors.textSecondary;
    return (
        <View style={styles.row}>
            <Ionicons name={icon} size={18} color={tone} />
            <Text
                selectable
                style={[
                    styles.todoText,
                    { color: settled ? theme.colors.textSecondary : theme.colors.text },
                    settled ? styles.strikethrough : null,
                ]}
            >
                {todo.text}
            </Text>
        </View>
    );
}

function QuestionBlock(props: { question: HappyHarnessToolDetailQuestion }) {
    const { theme } = useUnistyles();
    const { question } = props;
    return (
        <View style={styles.question}>
            {question.header ? (
                <Text style={[styles.note, { color: theme.colors.textSecondary }]}>{question.header}</Text>
            ) : null}
            <Text selectable style={[styles.questionPrompt, { color: theme.colors.text }]}>{question.question}</Text>
            {question.answers.length === 0 ? (
                <View style={styles.row}>
                    <Ionicons name="remove-circle-outline" size={16} color={theme.colors.textSecondary} />
                    <Text style={[styles.valueText, { color: theme.colors.textSecondary }]}>
                        {t('tools.askUserQuestion.notAnswered')}
                    </Text>
                </View>
            ) : question.answers.map((answer, answerIndex) => (
                <View key={answerIndex} style={styles.row}>
                    <Ionicons name="checkmark-circle" size={16} color={theme.colors.success} />
                    <Text selectable style={[styles.valueText, { color: theme.colors.text }]}>{answer}</Text>
                </View>
            ))}
        </View>
    );
}

/**
 * One untyped Happy Harness tool call's own screen, following official ToolDetail
 * and AgentToolRenderer: a header card with the call's kind, tool name and status, then
 * sections built from the typed presentation or the call's own arguments and result.
 */
export const HappyHarnessToolDetail = React.memo(function HappyHarnessToolDetail(props: {
    message: HappyHarnessToolCallMessage;
    sessionId?: string;
    subagentId?: string;
}) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const lazy = useLazyToolInput(props.message.tool, props.sessionId, props.message.id);
    const effectiveTool = React.useMemo(() => ({
        ...props.message.tool,
        input: lazy.resolvedInput,
        result: lazy.resolvedResult !== undefined ? lazy.resolvedResult : props.message.tool.result,
    }), [props.message.tool, lazy.resolvedInput, lazy.resolvedResult]);
    const detail = React.useMemo(() => buildHappyHarnessToolDetail({
        name: effectiveTool.name,
        status: toolDetailStatus(effectiveTool.state),
        arguments: effectiveTool.input,
        result: effectiveTool.result,
        presentation: props.message.presentation,
        review: props.message.review,
        elevated: props.message.elevated,
    }), [effectiveTool, props.message.presentation, props.message.review, props.message.elevated]);
    const kindTitle = t(KIND_KEYS[detail.kind]);
    const showToolName = detail.toolName.toLowerCase() !== kindTitle.toLowerCase();
    const statusText = detail.status === 'running'
        ? t('session.subagentStatusRunning')
        : detail.status === 'failed'
            ? t('session.subagentStatusFailed')
            : t('session.subagentStatusCompleted');
    const statusColor = detail.status === 'running'
        ? theme.colors.textLink
        : detail.status === 'failed'
            ? theme.colors.textDestructive
            : theme.colors.success;
    const openFile = React.useCallback((event: { stopPropagation?: () => void }, path: string) => {
        event.stopPropagation?.();
        if (!props.sessionId || !path) return;
        const reference = parseSessionFileReference(path);
        router.push(sessionFileHref(props.sessionId, reference.path, {
            line: reference.line,
            column: reference.column,
            subagentId: props.subagentId,
        }) as any);
    }, [props.sessionId, props.subagentId, router]);

    const renderSection = (section: HappyHarnessToolDetailSection, index: number): React.ReactElement => {
        if (section.type === 'terminal') {
            const heading = t(section.prompt ? 'tools.detail.section.command' : 'tools.fullView.input');
            const emptyOutput = detail.status === 'completed' && section.prompt && !section.output && !section.stderr;
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={heading} />
                    <View testID={`happy-harness-tool-detail-terminal-${index}`}>
                        <CommandView
                            command={section.command || ' '}
                            prompt={section.prompt ? '$' : '>'}
                            stdout={section.output ?? (emptyOutput ? t('tools.detail.value.noOutput') : undefined)}
                            stderr={section.stderr}
                            hideEmptyOutput
                            fullWidth
                        />
                    </View>
                </View>
            );
        }
        if (section.type === 'files') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t('common.files')} />
                    <View testID={`happy-harness-tool-detail-files-${index}`}>
                        {section.files.map((file, fileIndex) => {
                            const badge = file.kind === 'add' ? 'A' : file.kind === 'delete' ? 'D' : 'M';
                            const header = (
                                <>
                                    <Text style={[styles.fileBadge, { color: theme.colors.textSecondary }]}>{badge}</Text>
                                    <Text style={[styles.filePath, { color: theme.colors.text }]} numberOfLines={1}>{file.path}</Text>
                                    {file.added > 0 ? <Text style={[styles.count, { color: theme.colors.gitAddedText }]}>{`+${file.added}`}</Text> : null}
                                    {file.deleted > 0 ? <Text style={[styles.count, { color: theme.colors.gitRemovedText }]}>{`−${file.deleted}`}</Text> : null}
                                </>
                            );
                            return (
                                <View
                                    key={`${file.path}-${fileIndex}`}
                                    testID={`happy-harness-tool-detail-diff-file-${index}-${fileIndex}`}
                                    style={[styles.fileCard, { borderColor: theme.colors.divider, backgroundColor: theme.colors.surface }]}
                                >
                                    {props.sessionId ? (
                                        <Pressable
                                            accessibilityRole="button"
                                            accessibilityLabel={`${t('session.openFile')}: ${file.path}`}
                                            onPress={(event) => openFile(event, file.path)}
                                            style={[styles.fileHeader, { borderBottomColor: theme.colors.divider }]}
                                        >
                                            {header}
                                            <Ionicons name="open-outline" size={13} color={theme.colors.textLink} />
                                        </Pressable>
                                    ) : (
                                        <View style={[styles.fileHeader, { borderBottomColor: theme.colors.divider }]}>{header}</View>
                                    )}
                                    {file.source?.type === 'patch' ? (
                                        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                                            <DiffText
                                                diffContent={file.source.patch}
                                                language={diffLanguageForPath(file.path)}
                                                hideFileHeaders
                                                newFile={file.kind === 'add'}
                                                showHunkHeaders={file.source.patch.split('\n').filter((line) => line.startsWith('@@')).length > 1}
                                                collapseAfter={400}
                                            />
                                        </ScrollView>
                                    ) : file.source?.type === 'pair' ? (
                                        <ToolDiffView
                                            oldText={file.source.oldText}
                                            newText={file.source.newText}
                                            showLineNumbers
                                            showPlusMinusSymbols
                                            newFile={file.kind === 'add'}
                                        />
                                    ) : null}
                                    {file.omittedLines > 0 ? (
                                        <Text testID="happy-harness-tool-detail-omitted-lines" style={[styles.note, styles.fileNote, { color: theme.colors.textSecondary }]}>
                                            {t('session.omittedLines', { count: file.omittedLines })}
                                        </Text>
                                    ) : null}
                                </View>
                            );
                        })}
                        {section.omittedFiles > 0 ? (
                            <Text testID="happy-harness-tool-detail-omitted-files" style={[styles.note, { color: theme.colors.textSecondary }]}>
                                {t('session.omittedFiles', { count: section.omittedFiles })}
                            </Text>
                        ) : null}
                    </View>
                </View>
            );
        }
        if (section.type === 'operations') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t('tools.detail.section.operations')} />
                    <View testID={`happy-harness-tool-detail-operations-${index}`} style={[styles.card, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                        {section.operations.map((operation, operationIndex) => (
                            <View
                                key={operationIndex}
                                style={[
                                    styles.operationRow,
                                    operationIndex > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider },
                                ]}
                            >
                                <OperationRow operation={operation} />
                            </View>
                        ))}
                    </View>
                </View>
            );
        }
        if (section.type === 'fields') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    {section.title ? <SectionHeading title={t(HEADING_KEYS[section.title])} /> : null}
                    <FieldsCard fields={section.fields} />
                </View>
            );
        }
        if (section.type === 'text') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t(HEADING_KEYS[section.title])} />
                    <View testID={`happy-harness-tool-detail-text-${index}`} style={[styles.card, styles.textCard, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                        <MarkdownView markdown={section.body} selectable />
                    </View>
                </View>
            );
        }
        if (section.type === 'code') {
            const title = `${t(HEADING_KEYS[section.title])}${section.path ? ` · ${happyHarnessFileName(section.path)}` : ''}`;
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={title} />
                    <View testID={`happy-harness-tool-detail-code-${index}`} style={[styles.codeCard, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                            <Text selectable style={[styles.codeText, { color: theme.colors.text }]}>{section.text}</Text>
                        </ScrollView>
                    </View>
                </View>
            );
        }
        if (section.type === 'checklist') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t(HEADING_KEYS[section.title])} />
                    <View testID={`happy-harness-tool-detail-checklist-${index}`} style={[styles.card, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                        {section.todos.map((todo, todoIndex) => (
                            <View
                                key={todoIndex}
                                testID={`happy-harness-tool-detail-todo-${index}-${todoIndex}`}
                                style={[
                                    styles.operationRow,
                                    todoIndex > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider },
                                ]}
                            >
                                <TodoRow todo={todo} />
                            </View>
                        ))}
                    </View>
                </View>
            );
        }
        if (section.type === 'links') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t('tools.detail.section.sources')} />
                    <View testID={`happy-harness-tool-detail-links-${index}`} style={[styles.card, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                        {section.links.map((link, linkIndex) => (
                            <Pressable
                                key={linkIndex}
                                testID={`happy-harness-tool-detail-link-${index}-${linkIndex}`}
                                accessibilityRole="link"
                                onPress={() => { void openExternalUrl(link.url); }}
                                style={[
                                    styles.linkRow,
                                    linkIndex > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider },
                                ]}
                            >
                                <Ionicons name="globe-outline" size={16} color={theme.colors.textSecondary} />
                                <View style={styles.rowText}>
                                    <Text style={[styles.valueText, styles.link, { color: theme.colors.textLink }]} numberOfLines={1}>{link.title}</Text>
                                    <Text style={[styles.note, { color: theme.colors.textSecondary }]} numberOfLines={1}>{link.url}</Text>
                                </View>
                            </Pressable>
                        ))}
                    </View>
                </View>
            );
        }
        if (section.type === 'questions') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t('tools.detail.section.questions')} />
                    <View testID={`happy-harness-tool-detail-questions-${index}`} style={[styles.card, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                        {section.questions.map((question, questionIndex) => (
                            <View
                                key={questionIndex}
                                testID={`happy-harness-tool-detail-question-${index}-${questionIndex}`}
                                style={[
                                    styles.fieldRow,
                                    questionIndex > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider },
                                ]}
                            >
                                <QuestionBlock question={question} />
                            </View>
                        ))}
                    </View>
                </View>
            );
        }
        if (section.type === 'error') {
            return (
                <View key={index} testID={`happy-harness-tool-detail-section-${index}`} style={styles.section}>
                    <SectionHeading title={t('tools.fullView.error')} />
                    <View
                        testID={`happy-harness-tool-detail-error-${index}`}
                        style={[styles.errorBox, { backgroundColor: theme.colors.box.error.background, borderColor: theme.colors.box.error.border }]}
                    >
                        <Text selectable style={[styles.errorText, { color: theme.colors.box.error.text }]}>{section.message}</Text>
                    </View>
                </View>
            );
        }
        return renderReview(section.review, section.elevated, index);
    };

    const renderReview = (review: AgentWireReview, elevated: boolean | undefined, index: number): React.ReactElement => {
        const fields: Array<{ label: string; value: string; color?: string }> = [];
        const decision = review.outcome === 'allowed'
            ? reviewText('allowed')
            : review.outcome === 'denied'
                ? reviewText('denied')
                : reviewText('unproven');
        fields.push({
            label: reviewText('decision'),
            value: decision,
            color: review.outcome === 'allowed'
                ? theme.colors.success
                : review.outcome === 'denied'
                    ? theme.colors.textDestructive
                    : theme.colors.textSecondary,
        });
        if (review.outcome === 'unproven') {
            fields.push({
                label: reviewText('reason'),
                value: reviewText(review.kind === 'timed_out' ? 'timedOut' : 'unavailable'),
            });
        }
        if ('risk' in review) {
            fields.push({
                label: reviewText('risk'),
                value: reviewText(review.risk),
                color: review.risk === 'high' || review.risk === 'critical' ? theme.colors.textDestructive : undefined,
            });
        }
        if ('userAuthorization' in review) {
            fields.push({
                label: reviewText('askedFor'),
                value: reviewText(review.userAuthorization),
            });
        }
        if (typeof elevated === 'boolean') {
            fields.push({
                label: reviewText('access'),
                value: reviewText(elevated ? 'fullAccess' : 'sandboxed'),
            });
        }
        return (
            <View key={index} testID="happy-harness-tool-detail-review" style={styles.section}>
                <SectionHeading title={t('tools.detail.section.review')} />
                <View style={[styles.card, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                    {fields.map((field, fieldIndex) => (
                        <View
                            key={field.label}
                            style={[
                                styles.fieldRow,
                                fieldIndex > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider },
                            ]}
                        >
                            <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>{field.label}</Text>
                            <Text selectable style={[styles.valueText, { color: field.color ?? theme.colors.text }]}>{field.value}</Text>
                        </View>
                    ))}
                    {review.reason ? (
                        <View style={[styles.fieldRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider }]}>
                            <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>{reviewText('reason')}</Text>
                            <Text selectable style={[styles.valueText, { color: theme.colors.text }]}>{review.reason}</Text>
                        </View>
                    ) : null}
                </View>
            </View>
        );
    };

    return (
        <ScrollView
            testID="happy-harness-tool-detail"
            style={[styles.root, { backgroundColor: theme.colors.surface }]}
            contentContainerStyle={styles.contentContainer}
        >
            <View style={[styles.content, { maxWidth: layout.maxWidth }]}>
                <View
                    testID="happy-harness-tool-detail-header"
                    style={[
                        styles.headerCard,
                        { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider },
                    ]}
                >
                    <View style={[styles.headerTile, { backgroundColor: theme.colors.surfaceHighest }]}>
                        <HappyHarnessToolGlyph glyph={toolDetailKindGlyph(detail.kind)} size={18} color={theme.colors.textSecondary} />
                    </View>
                    <View style={styles.headerText}>
                        <Text testID="happy-harness-tool-detail-kind" accessibilityRole="header" style={[styles.headerKind, { color: theme.colors.text }]} numberOfLines={2}>
                            {kindTitle}
                        </Text>
                        {showToolName ? (
                            <Text testID="happy-harness-tool-detail-name" style={[styles.headerName, { color: theme.colors.textSecondary }]} numberOfLines={2}>
                                {detail.toolName}
                            </Text>
                        ) : null}
                    </View>
                    <View
                        testID="happy-harness-tool-detail-status"
                        style={[styles.statusPill, { borderColor: statusColor, backgroundColor: theme.colors.surfaceHighest }]}
                    >
                        {detail.status === 'running' ? (
                            <ActivityIndicator size="small" color={statusColor} style={styles.statusSpinner} />
                        ) : null}
                        <Text style={[styles.statusText, { color: statusColor }]}>{statusText}</Text>
                    </View>
                </View>
                {lazy.loading ? (
                    <ActivityIndicator
                        testID="happy-harness-tool-detail-loading"
                        size="small"
                        color={theme.colors.textSecondary}
                        style={styles.loading}
                    />
                ) : null}
                {detail.sections.map((section, index) => renderSection(section, index))}
            </View>
        </ScrollView>
    );
});

const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
    },
    contentContainer: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 32,
    },
    content: {
        width: '100%',
        alignSelf: 'center',
    },
    headerCard: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        padding: 14,
        borderRadius: 16,
        borderWidth: StyleSheet.hairlineWidth,
    },
    headerTile: {
        width: 36,
        height: 36,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerText: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    headerKind: {
        fontSize: 17,
        lineHeight: 22,
        ...Typography.ui('semiBold'),
    },
    headerName: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    statusPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        minHeight: 24,
        paddingHorizontal: 10,
        borderRadius: 12,
        borderWidth: 1,
    },
    statusSpinner: {
        transform: [{ scaleX: 0.6 }, { scaleY: 0.6 }],
    },
    statusText: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('semiBold'),
    },
    loading: {
        marginTop: 12,
        alignSelf: 'flex-start',
    },
    section: {
        marginTop: 24,
    },
    sectionHeading: {
        fontSize: 12,
        lineHeight: 16,
        letterSpacing: 0.4,
        textTransform: 'uppercase',
        marginLeft: 4,
        marginBottom: 8,
        ...Typography.ui('semiBold'),
    },
    card: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 12,
        overflow: 'hidden',
    },
    nestedCard: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 10,
        overflow: 'hidden',
        marginTop: 4,
    },
    fieldRow: {
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 2,
    },
    fieldLabel: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    valueText: {
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('regular'),
    },
    valueMono: {
        fontSize: 13,
        lineHeight: 20,
        ...Typography.mono('regular'),
    },
    blockText: {
        fontSize: 13,
        lineHeight: 18,
        marginTop: 4,
        ...Typography.ui('regular'),
    },
    nestedCode: {
        borderRadius: 10,
        padding: 10,
        marginTop: 4,
    },
    jsonText: {
        fontSize: 12,
        lineHeight: 16,
        fontFamily: mono,
    },
    link: {
        textDecorationLine: 'underline',
    },
    list: {
        gap: 4,
        marginTop: 2,
    },
    listRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
    },
    bullet: {
        fontSize: 15,
        lineHeight: 20,
    },
    listText: {
        flex: 1,
        minWidth: 0,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
    },
    rowText: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    operationRow: {
        paddingHorizontal: 14,
        paddingVertical: 10,
    },
    opVerb: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    opSubject: {
        fontSize: 13,
        lineHeight: 20,
        ...Typography.mono('regular'),
    },
    note: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    todoText: {
        flex: 1,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('regular'),
    },
    strikethrough: {
        textDecorationLine: 'line-through',
    },
    question: {
        gap: 6,
    },
    questionPrompt: {
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('medium'),
    },
    textCard: {
        paddingHorizontal: 14,
        paddingVertical: 10,
    },
    codeCard: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 12,
        padding: 12,
    },
    codeText: {
        fontSize: 13,
        lineHeight: 18,
        fontFamily: mono,
    },
    linkRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 10,
    },
    fileCard: {
        borderWidth: 1,
        borderRadius: 12,
        overflow: 'hidden',
        marginBottom: 12,
    },
    fileHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    fileBadge: {
        fontSize: 12,
        fontFamily: mono,
        fontWeight: '600',
    },
    filePath: {
        flex: 1,
        minWidth: 0,
        fontSize: 13,
        lineHeight: 18,
        fontFamily: mono,
    },
    count: {
        fontSize: 12,
        lineHeight: 18,
        fontFamily: mono,
    },
    fileNote: {
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    errorBox: {
        borderRadius: 10,
        borderWidth: 1,
        padding: 12,
    },
    errorText: {
        fontSize: 13,
        lineHeight: 18,
        fontFamily: mono,
    },
}));
