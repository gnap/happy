import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { RigCommunicationCard } from '@/components/RigCommunicationCard';
import type { PendingRigCommunication } from '@/sync/rigCommunications';

const COMMUNICATION: PendingRigCommunication = {
    id: 'question-1',
    title: 'Deploy?',
    createdAt: 1,
    communication: {
        createdAt: 1,
        kind: 'form',
        title: 'Deploy?',
        toolUseId: 'tool-1',
        form: {
            questions: [
                {
                    allowCustom: true,
                    header: 'Target',
                    id: 'target',
                    multiSelect: false,
                    options: [
                        { label: 'Staging', description: 'Staging environment' },
                        { label: 'Production', description: 'Production environment' },
                    ],
                    question: 'Where should this go?',
                    required: true,
                },
                {
                    allowCustom: true,
                    header: 'Features',
                    id: 'features',
                    multiSelect: true,
                    options: [{ label: 'Docs' }, { label: 'API' }],
                    question: 'Which parts?',
                    required: false,
                },
            ],
        },
    },
    questions: [
        {
            allowCustom: true,
            header: 'Target',
            id: 'target',
            multiSelect: false,
            options: [
                { label: 'Staging', description: 'Staging environment' },
                { label: 'Production', description: 'Production environment' },
            ],
            question: 'Where should this go?',
            required: true,
        },
        {
            allowCustom: true,
            header: 'Features',
            id: 'features',
            multiSelect: true,
            options: [{ label: 'Docs' }, { label: 'API' }],
            question: 'Which parts?',
            required: false,
        },
    ],
};

export default React.memo(function RigQuestionFixture() {
    const [result, setResult] = React.useState('pending');

    return (
        <View style={styles.screen} testID="rig-question-fixture">
            <Text style={styles.result} testID="rig-question-result">{result}</Text>
            <RigCommunicationCard
                communications={[COMMUNICATION]}
                onAnswer={async (id, answers) => {
                    setResult(`answered ${id}: ${JSON.stringify(answers)}`);
                }}
                onDismiss={async (id) => {
                    setResult(`dismissed ${id}`);
                }}
            />
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    screen: {
        flex: 1,
        justifyContent: 'flex-end',
        backgroundColor: theme.colors.surface,
    },
    result: {
        padding: 16,
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
}));
