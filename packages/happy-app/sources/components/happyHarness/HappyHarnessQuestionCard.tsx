import * as React from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { AgentWireQuestion } from '@slopus/happy-wire';
import { sync } from '@/sync/sync';
import type { AgentApiSessionController } from '@/sync/agentApi/controller';
import { storage } from '@/sync/storage';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/**
 * Pending Agent API question card for the Happy Harness transcript.
 *
 * Selections are submitted through the session's Agent API controller; the CLI resolves the
 * question through its permission handler and emits `question.updated`, closing the card.
 */
function questionOptionLabel(label: string, isPermission: boolean): string {
    if (!isPermission) return label;
    switch (label) {
        case 'Allow': return t('common.yes');
        case 'Allow for session': return t('claude.permissions.yesForTool');
        case 'Allow all edits': return t('claude.permissions.yesAllowAllEdits');
        case 'Allow everything': return t('claude.permissions.yesAllowEverything');
        case 'Deny': return t('claude.permissions.noTellClaude');
        default: return label;
    }
}

export const HappyHarnessQuestionCard = React.memo(function HappyHarnessQuestionCard(props: {
    question: AgentWireQuestion;
    sessionId: string;
    /** The controller for the agent that owns this question (main or a child transcript). */
    controller?: AgentApiSessionController | null;
}) {
    const { theme } = useUnistyles();
    const [selected, setSelected] = React.useState<Record<string, string[]>>(() => {
        const initial: Record<string, string[]> = {};
        for (const prompt of props.question.questions) {
            const answer = props.question.answers?.[prompt.id];
            if (answer && answer.length > 0) initial[prompt.id] = [...answer];
        }
        return initial;
    });
    const [freeText, setFreeText] = React.useState<Record<string, string>>({});
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const pending = props.question.status === 'pending';
    const answered = props.question.status === 'answered';
    const isPermission = !!props.question.permission;

    const toggleOption = React.useCallback((promptId: string, label: string, multiSelect: boolean) => {
        if (!pending || submitting) return;
        setSelected((previous) => {
            const current = previous[promptId] ?? [];
            const next = multiSelect
                ? current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label]
                : [label];
            return { ...previous, [promptId]: next };
        });
    }, [pending, submitting]);

    const allAnswered = props.question.questions.every((prompt) => {
        const options = prompt.options ?? [];
        if (isPermission) return (selected[prompt.id]?.length ?? 0) > 0;
        if (options.length === 0) return (freeText[prompt.id] ?? '').trim().length > 0;
        return (selected[prompt.id]?.length ?? 0) > 0 || (freeText[prompt.id] ?? '').trim().length > 0;
    });

    const handleSubmit = React.useCallback(async () => {
        if (!pending || !allAnswered || submitting) return;
        setSubmitting(true);
        setError(null);
        const answers: Record<string, string[]> = {};
        for (const prompt of props.question.questions) {
            const chosen = [...(selected[prompt.id] ?? [])];
            const other = (freeText[prompt.id] ?? '').trim();
            if (other.length > 0) chosen.push(other);
            answers[prompt.id] = chosen;
        }
        try {
            const controller = props.controller ?? sync.getAgentApiSession(props.sessionId);
            if (!controller) throw new Error('Agent API session is not available');
            await controller.answerQuestion(props.question.id, answers);
            if (isPermission) {
                const choice = answers.permission?.[0];
                if (choice === 'Allow all edits') {
                    storage.getState().updateSessionPermissionMode(props.sessionId, 'acceptEdits');
                } else if (choice === 'Allow everything') {
                    storage.getState().updateSessionPermissionMode(props.sessionId, 'bypassPermissions');
                }
            }
        } catch (submitError) {
            setError(submitError instanceof Error ? submitError.message : String(submitError));
        } finally {
            setSubmitting(false);
        }
    }, [pending, allAnswered, submitting, props.question, props.sessionId, props.controller, selected, freeText, isPermission]);

    if (!pending && !answered) return null;

    return (
        <View
            testID={`happy-harness-question-${props.question.id}`}
            style={[styles.container, { borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh }]}
        >
            <View style={styles.titleRow}>
                <Ionicons name="help-circle-outline" size={16} color={theme.colors.textSecondary} />
                <Text style={[styles.title, { color: theme.colors.textSecondary }]}>
                    {isPermission
                        ? t('status.permissionRequired')
                        : props.question.questions.length > 1
                            ? t('tools.askUserQuestion.multipleQuestions', { count: props.question.questions.length })
                            : t('tools.names.question')}
                </Text>
                {submitting && <ActivityIndicator size="small" color={theme.colors.textSecondary} />}
            </View>
            {props.question.context ? (
                <Text testID="happy-harness-question-context" style={[styles.context, { color: theme.colors.textSecondary }]}>
                    {props.question.context}
                </Text>
            ) : null}
            {props.question.questions.map((prompt) => {
                const options = prompt.options ?? [];
                const chosen = selected[prompt.id] ?? [];
                return (
                    <View key={prompt.id} style={styles.prompt}>
                        {prompt.header && (
                            <View style={[styles.headerChip, { backgroundColor: theme.colors.surfaceHighest }]}>
                                <Text style={[styles.headerChipText, { color: theme.colors.textSecondary }]}>{prompt.header}</Text>
                            </View>
                        )}
                        {!isPermission && (
                            <Text style={[styles.rule, { color: theme.colors.textSecondary }]}>
                                {prompt.multiSelect ? t('tools.askUserQuestion.chooseAny') : t('tools.askUserQuestion.chooseOne')}
                            </Text>
                        )}
                        <Text style={[styles.promptText, { color: theme.colors.text }]}>{prompt.question}</Text>
                        {options.map((option, index) => {
                            const isSelected = chosen.includes(option.label);
                            return (
                                <Pressable
                                    key={option.label}
                                    testID={`happy-harness-question-option-${prompt.id}-${index}`}
                                    onPress={() => toggleOption(prompt.id, option.label, prompt.multiSelect === true)}
                                    disabled={!pending || submitting}
                                    accessibilityRole={prompt.multiSelect ? 'checkbox' : 'radio'}
                                    accessibilityLabel={questionOptionLabel(option.label, isPermission)}
                                    accessibilityState={{ selected: isSelected, disabled: !pending || submitting }}
                                    style={[
                                        styles.option,
                                        {
                                            borderColor: isSelected ? theme.colors.radio.active : theme.colors.divider,
                                            backgroundColor: isSelected ? theme.colors.surface : 'transparent',
                                        },
                                    ]}
                                >
                                    <View
                                        style={[
                                            prompt.multiSelect ? styles.checkbox : styles.radio,
                                            { borderColor: isSelected ? theme.colors.radio.active : theme.colors.textSecondary },
                                            isSelected && prompt.multiSelect ? { backgroundColor: theme.colors.radio.active } : null,
                                        ]}
                                    >
                                        {isSelected && (prompt.multiSelect
                                            ? <Ionicons name="checkmark" size={13} color={theme.colors.radio.dot} />
                                            : <View style={[styles.radioDot, { backgroundColor: theme.colors.radio.dot }]} />)}
                                    </View>
                                    <View style={styles.optionText}>
                                        <Text style={[styles.optionLabel, { color: theme.colors.text }]}>
                                            {questionOptionLabel(option.label, isPermission)}
                                        </Text>
                                        {option.description ? (
                                            <Text style={[styles.optionDescription, { color: theme.colors.textSecondary }]}>{option.description}</Text>
                                        ) : null}
                                    </View>
                                </Pressable>
                            );
                        })}
                        {pending && !isPermission && (
                            <TextInput
                                testID={`happy-harness-question-other-${prompt.id}`}
                                value={freeText[prompt.id] ?? ''}
                                onChangeText={(value) => setFreeText((previous) => ({ ...previous, [prompt.id]: value }))}
                                placeholder={t('tools.askUserQuestion.otherPlaceholder')}
                                placeholderTextColor={theme.colors.textSecondary}
                                editable={!submitting}
                                style={[
                                    styles.otherInput,
                                    { color: theme.colors.text, borderColor: theme.colors.divider, backgroundColor: theme.colors.surface },
                                ]}
                            />
                        )}
                        {!pending && (
                            <Text style={[styles.answerText, { color: theme.colors.text }]}>
                                {chosen.length > 0
                                    ? chosen.join(', ')
                                    : (props.question.answers?.[prompt.id]?.join(', ') || t('tools.askUserQuestion.notAnswered'))}
                            </Text>
                        )}
                    </View>
                );
            })}
            {pending && (
                <Pressable
                    testID="happy-harness-question-submit"
                    onPress={() => { void handleSubmit(); }}
                    disabled={!allAnswered || submitting}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                        styles.submit,
                        { backgroundColor: theme.colors.button.primary.background, opacity: !allAnswered || submitting ? 0.5 : pressed ? 0.75 : 1 },
                    ]}
                >
                    <Text style={[styles.submitText, { color: theme.colors.button.primary.tint }]}>{t('tools.askUserQuestion.submit')}</Text>
                </Pressable>
            )}
            {error && (
                <Text testID="happy-harness-question-error" style={[styles.error, { color: theme.colors.textDestructive }]}>{error}</Text>
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        marginHorizontal: 8,
        marginBottom: 10,
        padding: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 12,
        gap: 10,
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    title: {
        flex: 1,
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('medium'),
    },
    context: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    prompt: {
        gap: 6,
    },
    headerChip: {
        alignSelf: 'flex-start',
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 4,
    },
    headerChipText: {
        fontSize: 11,
        lineHeight: 14,
        textTransform: 'uppercase',
        ...Typography.ui('semiBold'),
    },
    rule: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('regular'),
    },
    promptText: {
        fontSize: 15,
        lineHeight: 21,
        ...Typography.ui('medium'),
    },
    option: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        minHeight: 44,
    },
    radio: {
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: 2,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    radioDot: {
        width: 10,
        height: 10,
        borderRadius: 5,
    },
    checkbox: {
        width: 20,
        height: 20,
        borderRadius: 4,
        borderWidth: 2,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    optionText: {
        flex: 1,
        minWidth: 0,
    },
    optionLabel: {
        fontSize: 14,
        lineHeight: 20,
        ...Typography.ui('medium'),
    },
    optionDescription: {
        marginTop: 2,
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    otherInput: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 14,
        ...Typography.ui('regular'),
    },
    answerText: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('medium'),
    },
    submit: {
        alignSelf: 'flex-end',
        paddingHorizontal: 18,
        paddingVertical: 10,
        borderRadius: 8,
        minHeight: 40,
        alignItems: 'center',
        justifyContent: 'center',
    },
    submitText: {
        fontSize: 14,
        ...Typography.ui('semiBold'),
    },
    error: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('regular'),
    },
}));
