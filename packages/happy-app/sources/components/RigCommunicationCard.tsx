import * as React from 'react';
import { ActivityIndicator, Pressable, TextInput, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { sessionAnswerCommunication, sessionDismissCommunication } from '@/sync/ops';
import {
    buildRigCommunicationAnswers,
    isRigCommunicationAnswerComplete,
    type PendingRigCommunication,
    type RigCommunicationDraftAnswer,
} from '@/sync/rigCommunications';
import type { RigCommunicationQuestion } from '@/sync/storageTypes';

/**
 * A Happy Agent question waiting for an answer.
 *
 * Happy Agent publishes these on `agentState.communications`, separate from the CLI permission
 * requests. They arrive with their own question ids and accept both offered labels and free-form
 * text; answering sends the `communication` session RPC instead of a chat message.
 */
export const RigCommunicationCard = React.memo(function RigCommunicationCard({
    sessionId,
    communications,
    onAnswer,
    onDismiss,
}: {
    sessionId?: string;
    communications: PendingRigCommunication[];
    /** Test fixtures can supply these instead of the session RPC. */
    onAnswer?: (id: string, answers: Record<string, { options?: string[]; custom?: string }>) => Promise<void>;
    onDismiss?: (id: string) => Promise<void>;
}) {
    if (communications.length === 0) {
        return null;
    }
    return (
        <View testID="rig-communication-card" style={styles.container}>
            {communications.map((communication) => (
                <RigCommunicationForm
                    key={communication.id}
                    sessionId={sessionId}
                    onAnswer={onAnswer}
                    onDismiss={onDismiss}
                    communication={communication}
                />
            ))}
        </View>
    );
});

function RigCommunicationForm({
    sessionId,
    communication,
    onAnswer,
    onDismiss,
}: {
    sessionId?: string;
    communication: PendingRigCommunication;
    onAnswer?: (id: string, answers: Record<string, { options?: string[]; custom?: string }>) => Promise<void>;
    onDismiss?: (id: string) => Promise<void>;
}) {
    const { theme } = useUnistyles();
    const [draft, setDraft] = React.useState<Record<string, RigCommunicationDraftAnswer>>({});
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const complete = isRigCommunicationAnswerComplete(communication, draft);

    const updateAnswer = React.useCallback(
        (questionId: string, updater: (previous: RigCommunicationDraftAnswer) => RigCommunicationDraftAnswer) => {
            setDraft((previous) => {
                const current: RigCommunicationDraftAnswer = previous[questionId] ?? { choices: [] };
                return { ...previous, [questionId]: updater(current) };
            });
            setError(null);
        },
        [],
    );

    const toggleChoice = React.useCallback((question: RigCommunicationQuestion, label: string) => {
        updateAnswer(question.id, (previous) => {
            const selected = previous.choices;
            if (question.multiSelect === true) {
                return {
                    ...previous,
                    choices: selected.includes(label)
                        ? selected.filter((choice) => choice !== label)
                        : [...selected, label],
                };
            }
            return {
                ...previous,
                choices: selected.includes(label) ? [] : [label],
            };
        });
    }, [updateAnswer]);

    const setCustom = React.useCallback((questionId: string, custom: string) => {
        updateAnswer(questionId, (previous) => ({ ...previous, custom }));
    }, [updateAnswer]);

    const handleSubmit = React.useCallback(async () => {
        if (!complete || submitting) {
            return;
        }
        setSubmitting(true);
        setError(null);
        try {
            const answers = buildRigCommunicationAnswers(communication, draft);
            if (onAnswer) {
                await onAnswer(communication.id, answers);
            } else if (sessionId) {
                await sessionAnswerCommunication(sessionId, communication.id, answers);
            }
        } catch (cause) {
            console.error('Failed to answer Happy Agent question:', cause);
            setError(t('errors.operationFailed'));
        } finally {
            setSubmitting(false);
        }
    }, [communication, complete, draft, onAnswer, sessionId, submitting]);

    const handleDismiss = React.useCallback(async () => {
        if (submitting) {
            return;
        }
        setSubmitting(true);
        setError(null);
        try {
            if (onDismiss) {
                await onDismiss(communication.id);
            } else if (sessionId) {
                await sessionDismissCommunication(sessionId, communication.id);
            }
        } catch (cause) {
            console.error('Failed to dismiss Happy Agent question:', cause);
            setError(t('errors.operationFailed'));
        } finally {
            setSubmitting(false);
        }
    }, [communication.id, onDismiss, sessionId, submitting]);

    const questions = communication.questions;

    return (
        <View style={styles.card}>
            <View style={styles.header}>
                <Ionicons name="chatbubble-ellipses-outline" size={15} color={theme.colors.textSecondary} />
                <Text style={styles.title} numberOfLines={1}>
                    {communication.title || t('tools.names.question')}
                </Text>
            </View>

            {questions.map((question) => {
                const answer = draft[question.id] ?? { choices: [] };
                const options = question.options ?? [];
                return (
                    <View key={question.id} style={styles.question} testID={`rig-communication-question-${question.id}`}>
                        {question.header ? (
                            <Text style={styles.questionHeader}>{question.header}</Text>
                        ) : null}
                        <Text style={styles.questionText}>{question.question}</Text>
                        {options.map((option, index) => {
                            const selected = answer.choices.includes(option.label);
                            return (
                                <Pressable
                                    key={option.label}
                                    testID={`rig-communication-option-${question.id}-${index}`}
                                    onPress={() => toggleChoice(question, option.label)}
                                    disabled={submitting}
                                    style={({ pressed }) => [
                                        styles.option,
                                        selected && styles.optionSelected,
                                        pressed && { opacity: 0.75 },
                                    ]}
                                >
                                    <Ionicons
                                        name={
                                            question.multiSelect
                                                ? (selected ? 'checkbox' : 'square-outline')
                                                : (selected ? 'radio-button-on' : 'radio-button-off')
                                        }
                                        size={17}
                                        color={selected ? theme.colors.radio.active : theme.colors.textSecondary}
                                    />
                                    <View style={styles.optionBody}>
                                        <Text style={styles.optionLabel}>{option.label}</Text>
                                        {option.description ? (
                                            <Text style={styles.optionDescription}>{option.description}</Text>
                                        ) : null}
                                    </View>
                                </Pressable>
                            );
                        })}
                        {question.allowCustom !== false ? (
                            <TextInput
                                testID={`rig-communication-custom-${question.id}`}
                                style={styles.customInput}
                                value={answer.custom ?? ''}
                                onChangeText={(text) => setCustom(question.id, text)}
                                placeholder={t('tools.askUserQuestion.otherPlaceholder')}
                                placeholderTextColor={theme.colors.textSecondary}
                                editable={!submitting}
                                multiline={false}
                            />
                        ) : null}
                    </View>
                );
            })}

            {error ? <Text style={styles.error}>{error}</Text> : null}

            <View style={styles.actions}>
                <Pressable
                    testID="rig-communication-dismiss"
                    onPress={handleDismiss}
                    disabled={submitting}
                    style={({ pressed }) => [styles.secondaryButton, pressed && { opacity: 0.7 }]}
                >
                    <Text style={styles.secondaryButtonText}>{t('common.cancel')}</Text>
                </Pressable>
                <Pressable
                    testID="rig-communication-submit"
                    onPress={handleSubmit}
                    disabled={!complete || submitting}
                    style={({ pressed }) => [
                        styles.submitButton,
                        (!complete || submitting) && styles.submitButtonDisabled,
                        pressed && { opacity: 0.8 },
                    ]}
                >
                    {submitting ? (
                        <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                    ) : (
                        <Text style={styles.submitButtonText}>{t('tools.askUserQuestion.submit')}</Text>
                    )}
                </Pressable>
            </View>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        paddingHorizontal: 8,
        paddingTop: 6,
        gap: 8,
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
    },
    card: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 14,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 10,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    title: {
        flex: 1,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
        textTransform: 'uppercase',
        letterSpacing: 0.3,
    },
    question: {
        gap: 6,
    },
    questionHeader: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    questionText: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    option: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    optionSelected: {
        borderColor: theme.colors.radio.active,
        backgroundColor: theme.colors.surface,
    },
    optionBody: {
        flex: 1,
        gap: 2,
    },
    optionLabel: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    optionDescription: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    customInput: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 13,
        color: theme.colors.text,
        backgroundColor: theme.colors.surface,
        ...Typography.default(),
    },
    error: {
        fontSize: 12,
        color: theme.colors.warningCritical,
        ...Typography.default(),
    },
    actions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 8,
    },
    secondaryButton: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        justifyContent: 'center',
    },
    secondaryButtonText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    submitButton: {
        minWidth: 92,
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderRadius: 10,
        backgroundColor: theme.colors.button.primary.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    submitButtonDisabled: {
        opacity: 0.45,
    },
    submitButtonText: {
        fontSize: 13,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
}));
