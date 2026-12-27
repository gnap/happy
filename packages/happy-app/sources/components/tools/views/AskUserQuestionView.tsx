import * as React from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { ToolSectionView } from '../ToolSectionView';
import { sessionAllow } from '@/sync/ops';
import { sync } from '@/sync/sync';
import { askUserQuestionQuestions, askUserQuestionAnswers, answerLabels } from '../askUserQuestionResult';
import { t } from '@/text';
import { Ionicons } from '@expo/vector-icons';

interface QuestionOption {
    label: string;
    description: string;
}

interface Question {
    question: string;
    header: string;
    options: QuestionOption[];
    multiSelect: boolean;
}

interface AskUserQuestionInput {
    questions: Question[];
}

// Styles MUST be defined outside the component to prevent infinite re-renders
// with react-native-unistyles. The theme is passed as a function parameter.
const styles = StyleSheet.create((theme) => ({
    container: {
        gap: 16,
    },
    questionSection: {
        gap: 8,
    },
    headerChip: {
        alignSelf: 'flex-start',
        backgroundColor: theme.colors.surfaceHighest,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
        marginBottom: 4,
    },
    headerText: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
    },
    ruleText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginBottom: 4,
    },
    questionText: {
        fontSize: 15,
        fontWeight: '500',
        color: theme.colors.text,
        marginBottom: 8,
    },
    optionsContainer: {
        gap: 4,
    },
    optionButton: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        alignSelf: 'stretch',
        width: '100%',
        paddingVertical: 12,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: 'transparent',
        borderWidth: 1,
        borderColor: theme.colors.divider,
        gap: 10,
        minHeight: 44, // Minimum touch target for mobile
    },
    optionButtonSelected: {
        backgroundColor: theme.colors.surfaceHigh,
        borderColor: theme.colors.radio.active,
    },
    radioOuter: {
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: 2,
        borderColor: theme.colors.textSecondary,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    radioOuterSelected: {
        borderColor: theme.colors.radio.active,
    },
    radioInner: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: theme.colors.radio.dot,
    },
    checkboxOuter: {
        width: 20,
        height: 20,
        borderRadius: 4,
        borderWidth: 2,
        borderColor: theme.colors.textSecondary,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    checkboxOuterSelected: {
        borderColor: theme.colors.radio.active,
        backgroundColor: theme.colors.radio.active,
    },
    optionContent: {
        flex: 1,
        minWidth: 0,
    },
    optionLabel: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
        flexShrink: 1,
    },
    optionDescription: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginTop: 2,
        flexShrink: 1,
    },
    actionsContainer: {
        flexDirection: 'row',
        gap: 12,
        marginTop: 8,
        justifyContent: 'flex-end',
    },
    submitButton: {
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 20,
        paddingVertical: 12,
        borderRadius: 8,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minHeight: 44, // Minimum touch target for mobile
    },
    submitButtonDisabled: {
        opacity: 0.5,
    },
    submitButtonText: {
        color: theme.colors.button.primary.tint,
        fontSize: 14,
        fontWeight: '600',
    },
    submittedContainer: {
        gap: 8,
    },
    submittedItem: {
        flexDirection: 'row',
        gap: 8,
    },
    submittedHeader: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    submittedValue: {
        fontSize: 13,
        color: theme.colors.text,
        flex: 1,
    },
    submittedValueMuted: {
        color: theme.colors.textSecondary,
    },
}));

/** Whether two restored selection maps would render the same chosen options. */
function selectionsEqual(a: Map<number, Set<number>>, b: Map<number, Set<number>>): boolean {
    if (a.size !== b.size) return false;
    for (const [question, selected] of a) {
        const other = b.get(question);
        if (!other || other.size !== selected.size) return false;
        for (const option of selected) {
            if (!other.has(option)) return false;
        }
    }
    return true;
}

export const AskUserQuestionView = React.memo<ToolViewProps>(({ tool, sessionId, metadata }) => {
    const { theme } = useUnistyles();
    const [selections, setSelections] = React.useState<Map<number, Set<number>>>(() => new Map());
    const [isSubmitting, setIsSubmitting] = React.useState(false);
    const [isSubmitted, setIsSubmitted] = React.useState(false);

    // Parse input. The questions can also arrive in the result: the answer is the permission
    // response (`{ questions, answers }`), and a completed request need not repeat the form in
    // its `arguments` as well.
    const input = tool.input as AskUserQuestionInput | undefined;
    const resultQuestions = (tool.result as { questions?: unknown } | undefined)?.questions;
    const inputQuestions = askUserQuestionQuestions(input);
    const questions: Question[] | undefined = inputQuestions
        ? inputQuestions as Question[]
        : Array.isArray(resultQuestions)
            ? resultQuestions as Question[]
            : undefined;

    // When tool.result arrives after mount (e.g. from synced message stream),
    // restore selections so the submitted view shows the answer.
    //
    // The dependencies are content signatures, not the result/question objects: the message
    // reducer rebuilds those on a streamed update, so object identity changes even when the
    // answer did not — and `setSelections(new Map())` on every such change turned a busy turn
    // into a render loop. The update is also skipped when the selections already say the same
    // thing, which is what keeps this effect from scheduling a render of its own.
    const questionsSignature = React.useMemo(
        () => questions?.map((q) => `${q.header ?? ''}\u0000${q.question ?? ''}`).join('\u0001') ?? '',
        [questions],
    );
    const answersSignature = React.useMemo(
        () => JSON.stringify(askUserQuestionAnswers(tool.result) ?? null),
        [tool.result],
    );
    React.useEffect(() => {
        const answers = askUserQuestionAnswers(tool.result);
        if (!answers || !questions) {
            return;
        }
        const map = new Map<number, Set<number>>();
        questions.forEach((q, qIndex) => {
            const labels = answerLabels(answers[q.question]);
            const indices = new Set<number>();
            labels.forEach(label => {
                const optIdx = Array.isArray(q.options)
                    ? q.options.findIndex(o => o.label === label)
                    : -1;
                if (optIdx >= 0) indices.add(optIdx);
            });
            if (indices.size > 0) map.set(qIndex, indices);
        });
        if (map.size === 0) {
            return;
        }
        setSelections((previous) => selectionsEqual(previous, map) ? previous : map);
        // `tool.result`/`questions` are read through their signatures; see above.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [answersSignature, questionsSignature]);

    if (!questions || !Array.isArray(questions) || questions.length === 0) {
        return null;
    }

    // Allow interaction if:
    // 1. No actual answers in the result yet (result may be a legacy string
    //    like "Approved" from the old permission flow — that's NOT an answer).
    // 2. It wasn't already submitted locally
    // 3. Either has a permission id (CLI flow) or the tool is still running
    //    (Cursor / agent-state flow where permission may not be set).
    const storedAnswers = askUserQuestionAnswers(tool.result);
    const hasAnswers = storedAnswers !== null;
    const canInteract = !isSubmitted && !hasAnswers && (!!tool.permission?.id || tool.state === 'running');
    const isAnsweredView = isSubmitted || hasAnswers;

    // Check if all questions have at least one selection
    const allQuestionsAnswered = questions.every((_, qIndex) => {
        const selected = selections.get(qIndex);
        return selected && selected.size > 0;
    });

    const handleOptionToggle = React.useCallback((questionIndex: number, optionIndex: number, multiSelect: boolean) => {
        if (!canInteract) return;

        setSelections(prev => {
            const newMap = new Map(prev);
            const currentSet = newMap.get(questionIndex) || new Set();

            if (multiSelect) {
                // Toggle for multi-select
                const newSet = new Set(currentSet);
                if (newSet.has(optionIndex)) {
                    newSet.delete(optionIndex);
                } else {
                    newSet.add(optionIndex);
                }
                newMap.set(questionIndex, newSet);
            } else {
                // Replace for single-select
                newMap.set(questionIndex, new Set([optionIndex]));
            }

            return newMap;
        });
    }, [canInteract]);

    const handleSubmit = React.useCallback(async () => {
        if (!sessionId || !allQuestionsAnswered || isSubmitting) return;

        setIsSubmitting(true);

        // Capture selections immediately — subsequent changes are discarded.
        setIsSubmitted(true);

        // Build the answer in AskUserQuestionOutput format:
        // { answers: { "question text": "comma-separated labels" } }
        // This is what the SDK expects as updatedInput.
        const responseLines: string[] = [];
        const answers: Record<string, string> = {};
        questions.forEach((q, qIndex) => {
            const selected = selections.get(qIndex);
            const selectedLabels = (selected && selected.size > 0 && Array.isArray(q.options))
                ? Array.from(selected)
                    .map(optIndex => q.options[optIndex]?.label)
                    .filter(Boolean)
                : [];
            const answer = selectedLabels.join(', ');
            answers[q.question] = answer;
            responseLines.push(`${q.header}: ${answer || '-'}`);
        });

        try {
            // Send the answers through the permission response so the SDK
            // receives them as the tool result.
            if (tool.permission?.id) {
                await sessionAllow(
                    sessionId,
                    tool.permission.id,
                    undefined,  // mode
                    undefined,  // allowedTools
                    undefined,  // decision
                    { questions, answers } as Record<string, unknown>,
                );
            } else {
                await sync.sendMessage(sessionId, responseLines.join('\n'));
            }
        } catch (error) {
            console.error('Failed to submit answer:', error);
            // Allow retry on failure
            setIsSubmitted(false);
        } finally {
            setIsSubmitting(false);
        }
    }, [sessionId, questions, selections, allQuestionsAnswered, isSubmitting, tool.permission?.id]);

    // A question that was canceled before any answer is still readable as an unanswered note.
    // Questions that were answered keep the filled-in form, read-only, as the official client does.
    if (!canInteract && !isAnsweredView) {
        const unanswered = t('tools.askUserQuestion.notAnswered');
        return (
            <ToolSectionView>
                <View testID="ask-user-question-answers" style={styles.submittedContainer}>
                    {questions.map((q, qIndex) => (
                        <View key={qIndex} style={styles.submittedItem}>
                            <Text style={styles.submittedHeader}>{q.header || q.question}:</Text>
                            <Text style={styles.submittedValueMuted}>{unanswered}</Text>
                        </View>
                    ))}
                </View>
            </ToolSectionView>
        );
    }

    return (
        <ToolSectionView>
            <View testID={isAnsweredView ? 'ask-user-question-answers' : undefined} style={styles.container}>
                {questions.map((question, qIndex) => {
                    const localSelection = selections.get(qIndex);
                    let selectedOptions = localSelection && localSelection.size > 0 ? localSelection : new Set<number>();
                    if (selectedOptions.size === 0 && hasAnswers && Array.isArray(question.options)) {
                        const labels = answerLabels(storedAnswers?.[question.question]);
                        question.options.forEach((option, optionIndex) => {
                            if (labels.includes(option.label)) selectedOptions.add(optionIndex);
                        });
                    }
                    const firstSelected = Array.from(selectedOptions).sort((a, b) => a - b)[0];

                    return (
                        <View key={qIndex} style={styles.questionSection}>
                            <View style={styles.headerChip}>
                                <Text style={styles.headerText}>{question.header}</Text>
                            </View>
                            <Text testID={`ask-user-question-rule-${qIndex}`} style={styles.ruleText}>
                                {question.multiSelect
                                    ? t('tools.askUserQuestion.chooseAny')
                                    : t('tools.askUserQuestion.chooseOne')}
                            </Text>
                            <Text style={styles.questionText}>{question.question}</Text>
                            <View style={styles.optionsContainer}>
                                {question.options.map((option, oIndex) => {
                                    const isSelected = selectedOptions.has(oIndex);

                                    return (
                                        <TouchableOpacity
                                            key={oIndex}
                                            testID={`ask-user-question-option-${qIndex}-${oIndex}`}
                                            style={[
                                                styles.optionButton,
                                                isSelected && styles.optionButtonSelected,
                                            ]}
                                            onPress={() => handleOptionToggle(qIndex, oIndex, question.multiSelect)}
                                            disabled={!canInteract}
                                            activeOpacity={0.7}
                                        >
                                            {question.multiSelect ? (
                                                <View style={[
                                                    styles.checkboxOuter,
                                                    isSelected && styles.checkboxOuterSelected,
                                                ]}>
                                                    {isSelected && (
                                                        <Ionicons name="checkmark" size={14} color="#fff" />
                                                    )}
                                                </View>
                                            ) : (
                                                <View style={[
                                                    styles.radioOuter,
                                                    isSelected && styles.radioOuterSelected,
                                                ]}>
                                                    {isSelected && <View style={styles.radioInner} />}
                                                </View>
                                            )}
                                            <View style={styles.optionContent}>
                                                <Text
                                                    testID={isAnsweredView && oIndex === firstSelected
                                                        ? `ask-user-question-answer-${qIndex}`
                                                        : undefined}
                                                    style={styles.optionLabel}
                                                >
                                                    {option.label}
                                                </Text>
                                                {option.description && (
                                                    <Text style={styles.optionDescription}>{option.description}</Text>
                                                )}
                                            </View>
                                        </TouchableOpacity>
                                    );
                                })}
                            </View>
                        </View>
                    );
                })}

                {(canInteract || isAnsweredView) && (
                    <View style={styles.actionsContainer}>
                        <TouchableOpacity
                            testID="ask-user-question-submit"
                            style={[
                                styles.submitButton,
                                (!canInteract || !allQuestionsAnswered || isSubmitting) && styles.submitButtonDisabled,
                            ]}
                            onPress={handleSubmit}
                            disabled={!canInteract || !allQuestionsAnswered || isSubmitting}
                            activeOpacity={0.7}
                        >
                            {isSubmitting ? (
                                <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                            ) : (
                                <Text style={styles.submitButtonText}>{t('tools.askUserQuestion.submit')}</Text>
                            )}
                        </TouchableOpacity>
                    </View>
                )}
            </View>
        </ToolSectionView>
    );
});
