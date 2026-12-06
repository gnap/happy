import * as React from 'react';
import { View } from 'react-native';
import { Text } from '@/components/StyledText';
import { SessionInspector } from '@/components/SessionInspector';
import type { GitStatusFiles } from '@/sync/gitStatusFiles';
import type { FileItem } from '@/sync/suggestionFile';
import type { Session } from '@/sync/storageTypes';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';

/**
 * Development fixture for the tabbed session inspector.
 *
 * The Files and Diff panes normally ask the session's machine; a server-only fixture has no
 * machine to answer, so this page supplies the data the inspector would have received. It is the
 * stable surface the web loop asserts the pane layout and diff rendering against.
 */
const files: GitStatusFiles = {
    branch: 'fixture/inspector',
    totalStaged: 1,
    totalUnstaged: 1,
    stagedFiles: [{
        fileName: 'app.tsx',
        filePath: 'src',
        fullPath: 'src/app.tsx',
        status: 'modified',
        isStaged: true,
        linesAdded: 3,
        linesRemoved: 1,
    }],
    unstagedFiles: [{
        fileName: 'README.md',
        filePath: '',
        fullPath: 'README.md',
        status: 'untracked',
        isStaged: false,
        linesAdded: 0,
        linesRemoved: 0,
    }],
};

const diff = [
    'diff --git a/src/app.tsx b/src/app.tsx',
    '--- a/src/app.tsx',
    '+++ b/src/app.tsx',
    '@@ -1,2 +1,3 @@',
    '+added from the inspector fixture',
    ' context line',
    '-removed line',
    '',
].join('\n');

const allFiles: FileItem[] = [
    { fileName: 'app.tsx', filePath: 'src/', fullPath: 'src/app.tsx', fileType: 'file' },
    { fileName: 'deep.ts', filePath: 'src/nested/', fullPath: 'src/nested/deep.ts', fileType: 'file' },
    { fileName: 'README.md', filePath: '', fullPath: 'README.md', fileType: 'file' },
    { fileName: 'notes.md', filePath: 'docs/', fullPath: 'docs/notes.md', fileType: 'file' },
];

const session = {
    id: 'dev-inspector-fixture',
    metadata: {
        path: '/tmp/dev-inspector-fixture',
        host: 'dev-loop',
        version: 'dev-loop',
        flavor: 'claude',
    },
    agentState: null,
    agentStateVersion: 0,
    metadataVersion: 0,
} as unknown as Session;

export default function InspectorFixtureScreen() {
    return (
        <View style={styles.screen}>
            <View style={styles.label}>
                <Text style={styles.title}>Session inspector fixture</Text>
                <Text style={styles.subtitle}>Files and Diff filled from fixture data</Text>
            </View>
            <SessionInspector
                sessionId={session.id}
                session={session}
                width={280}
                initialTab="files"
                fixture={{ files, allFiles, diff }}
            />
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    screen: {
        flex: 1,
        flexDirection: 'row',
        backgroundColor: theme.colors.surface,
    },
    label: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        padding: 24,
    },
    title: {
        fontSize: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subtitle: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));
