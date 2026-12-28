import React, { useState } from 'react';
import { View, Text, ScrollView } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Stack } from 'expo-router';
import { ToolView } from '@/components/tools/ToolView';
import { ItemGroup } from '@/components/ItemGroup';
import { Item } from '@/components/Item';

export default function Tools2Screen() {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const [selectedExample, setSelectedExample] = useState<string>('all');

    // Example tool calls data - matching ToolCall interface
    const examples = {
        read: {
            name: 'Read',
            state: 'completed' as const,
            input: {
                file_path: '/Users/steve/project/src/components/Header.tsx',
                offset: 100,
                limit: 50
            },
            createdAt: Date.now() - 2000,
            startedAt: Date.now() - 1900,
            completedAt: Date.now() - 1000,
            description: null,
            result: `import React from 'react';
import { View, Text, StyleSheet } from 'react-native';

export const Header = ({ title }) => {
    return (
        <View style={styles.container}>
            <Text style={styles.title}>{title}</Text>
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        height: 60,
        backgroundColor: '#fff',
        justifyContent: 'center',
        alignItems: 'center',
    },
    title: {
        fontSize: 18,
        fontWeight: 'bold',
    },
});`,
            children: []
        },
        readError: {
            name: 'Read',
            state: 'error' as const,
            input: {
                file_path: '/Users/steve/project/src/components/NotFound.tsx'
            },
            createdAt: Date.now() - 3000,
            startedAt: Date.now() - 2900,
            completedAt: Date.now() - 2000,
            description: null,
            result: 'File not found: /Users/steve/project/src/components/NotFound.tsx',
            children: []
        },
        edit: {
            name: 'Edit',
            state: 'completed' as const,
            input: {
                file_path: '/Users/steve/project/package.json',
                old_string: '"version": "1.0.0"',
                new_string: '"version": "1.0.1"',
                replace_all: false
            },
            createdAt: Date.now() - 4000,
            startedAt: Date.now() - 3900,
            completedAt: Date.now() - 3000,
            description: null,
            result: 'File updated successfully',
            children: []
        },
        bash: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'npm install react-native-reanimated',
                description: 'Install animation library',
                timeout: 60000
            },
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 4900,
            completedAt: Date.now() - 4000,
            description: 'Install animation library',
            result: `added 15 packages, and audited 1250 packages in 12s

125 packages are looking for funding
  run \`npm fund\` for details

found 0 vulnerabilities`,
            children: []
        },
        bashRunning: {
            name: 'Bash',
            state: 'running' as const,
            input: {
                command: 'npm run build',
                description: 'Building the application'
            },
            createdAt: Date.now() - 1000,
            startedAt: Date.now() - 900,
            completedAt: null,
            description: 'Building the application',
            children: []
        },
        bashError: {
            name: 'Bash',
            state: 'error' as const,
            input: {
                command: 'npm run nonexistent-script',
                description: 'Run a script that doesn\'t exist'
            },
            createdAt: Date.now() - 6000,
            startedAt: Date.now() - 5900,
            completedAt: Date.now() - 5000,
            description: 'Run a script that doesn\'t exist',
            result: `npm ERR! Missing script: "nonexistent-script"
npm ERR! 
npm ERR! Did you mean one of these?
npm ERR!     npm run test
npm ERR!     npm run build
npm ERR!     npm run start`,
            children: []
        },
        bashLongCommand: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'git log --pretty=format:"%h - %an, %ar : %s" --graph --since=2.weeks --author="John Doe" --grep="fix" --all',
                description: 'Search git history for fixes'
            },
            createdAt: Date.now() - 7000,
            startedAt: Date.now() - 6900,
            completedAt: Date.now() - 6000,
            description: 'Search git history for fixes',
            result: `* 3a4f5b6 - John Doe, 2 days ago : fix: resolve memory leak in worker threads
* 1c2d3e4 - John Doe, 5 days ago : fix: correct typo in documentation
* 9f8e7d6 - John Doe, 1 week ago : fix: handle edge case in data parser
* 5b4c3d2 - John Doe, 10 days ago : fix: update dependencies to patch vulnerabilities`,
            children: []
        },
        bashMultiline: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'echo "Starting deployment..." && npm run build && npm run test && echo "Deployment complete!"',
                description: 'Multi-step deployment process'
            },
            createdAt: Date.now() - 8000,
            startedAt: Date.now() - 7900,
            completedAt: Date.now() - 7000,
            description: 'Multi-step deployment process',
            result: `Starting deployment...

> myapp@1.0.0 build
> webpack --mode production

asset main.js 245 KiB [emitted] [minimized] (name: main)
asset index.html 1.2 KiB [emitted]
webpack compiled successfully in 3241 ms

> myapp@1.0.0 test
> jest

PASS  src/App.test.js
PASS  src/utils.test.js
PASS  src/components/Header.test.js

Test Suites: 3 passed, 3 total
Tests:       15 passed, 15 total
Time:        4.123s

Deployment complete!`,
            children: []
        },
        bashLargeOutput: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'ls -la node_modules/.bin',
                description: 'List all executable scripts'
            },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 8900,
            completedAt: Date.now() - 8000,
            description: 'List all executable scripts',
            result: `total 1864
drwxr-xr-x  234 user  staff   7488 Dec 15 14:32 .
drwxr-xr-x  782 user  staff  25024 Dec 15 14:32 ..
lrwxr-xr-x    1 user  staff     18 Dec 15 14:30 acorn -> ../acorn/bin/acorn
lrwxr-xr-x    1 user  staff     29 Dec 15 14:30 autoprefixer -> ../autoprefixer/bin/autoprefixer
lrwxr-xr-x    1 user  staff     25 Dec 15 14:30 browserslist -> ../browserslist/cli.js
lrwxr-xr-x    1 user  staff     26 Dec 15 14:30 css-blank-pseudo -> ../css-blank-pseudo/cli.js
lrwxr-xr-x    1 user  staff     26 Dec 15 14:30 css-has-pseudo -> ../css-has-pseudo/cli.js
lrwxr-xr-x    1 user  staff     29 Dec 15 14:30 css-prefers-color-scheme -> ../css-prefers-color-scheme/cli.js
lrwxr-xr-x    1 user  staff     17 Dec 15 14:30 cssesc -> ../cssesc/bin/cssesc
lrwxr-xr-x    1 user  staff     20 Dec 15 14:30 detective -> ../detective/bin/detective.js
lrwxr-xr-x    1 user  staff     16 Dec 15 14:30 esparse -> ../esprima/bin/esparse.js
lrwxr-xr-x    1 user  staff     18 Dec 15 14:30 esvalidate -> ../esprima/bin/esvalidate.js
lrwxr-xr-x    1 user  staff     20 Dec 15 14:30 he -> ../he/bin/he
lrwxr-xr-x    1 user  staff     23 Dec 15 14:30 html-minifier-terser -> ../html-minifier-terser/cli.js
lrwxr-xr-x    1 user  staff     19 Dec 15 14:30 import-local-fixture -> ../import-local/fixtures/cli.js
lrwxr-xr-x    1 user  staff     13 Dec 15 14:30 jest -> ../jest/bin/jest.js`,
            children: []
        },
        bashNoOutput: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'mkdir -p temp/test/dir',
                description: 'Create nested directories'
            },
            createdAt: Date.now() - 10000,
            startedAt: Date.now() - 9900,
            completedAt: Date.now() - 9000,
            description: 'Create nested directories',
            result: '',
            children: []
        },
        bashWithWarnings: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'npm audit',
                description: 'Check for security vulnerabilities',
                timeout: 30000
            },
            createdAt: Date.now() - 11000,
            startedAt: Date.now() - 10900,
            completedAt: Date.now() - 10000,
            description: 'Check for security vulnerabilities',
            result: `found 3 vulnerabilities (1 low, 2 moderate)

To address all issues, run:
  npm audit fix

To address issues that do not require attention, run:
  npm audit fix --force`,
            children: []
        },
        search: {
            name: 'Search',
            state: 'completed' as const,
            input: {
                query: 'useState',
                path: './src',
                include: '*.tsx'
            },
            createdAt: Date.now() - 12000,
            startedAt: Date.now() - 11900,
            completedAt: Date.now() - 11000,
            description: null,
            result: JSON.stringify({
                results: [
                    { file: 'App.tsx', line: 5, match: 'const [count, setCount] = useState(0);' },
                    { file: 'components/Counter.tsx', line: 3, match: 'const [value, setValue] = useState(props.initial);' }
                ],
                totalMatches: 2
            }, null, 2),
            children: []
        },
        write: {
            name: 'Write',
            state: 'completed' as const,
            input: {
                file_path: '/Users/steve/project/src/utils/helpers.ts',
                content: `export function formatDate(date: Date): string {
    return date.toLocaleDateString();
}

export function formatTime(date: Date): string {
    return date.toLocaleTimeString();
}`
            },
            createdAt: Date.now() - 13000,
            startedAt: Date.now() - 12900,
            completedAt: Date.now() - 12000,
            description: null,
            result: 'File created successfully',
            children: []
        },
        codexExecCommand: {
            name: 'exec_command',
            callId: 'codex-exec-1',
            state: 'completed' as const,
            input: {
                cmd: 'printf codex-ok',
                workdir: '/tmp',
                yield_time_ms: 2000,
            },
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 4900,
            completedAt: Date.now() - 4000,
            description: null,
            result: {
                output: 'codex-ok',
                exit_code: 0,
                wall_time_seconds: 0.12,
            },
            children: []
        },
        codexApplyPatch: {
            name: 'apply_patch',
            callId: 'codex-patch-1',
            state: 'completed' as const,
            input: {
                patch: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+b\n*** End Patch',
            },
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 4900,
            completedAt: Date.now() - 4000,
            description: null,
            result: {
                files: [
                    { path: 'src/a.ts', action: 'update' },
                    { path: 'src/b.ts', action: 'add' },
                ],
            },
            children: []
        },
        codexViewImage: {
            name: 'view_image',
            callId: 'codex-image-1',
            state: 'completed' as const,
            input: {
                path: '/tmp/pixel.png',
                detail: 'high',
            },
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 4900,
            completedAt: Date.now() - 4000,
            description: null,
            result: {
                path: '/tmp/pixel.png',
                mime_type: 'image/png',
                bytes: 448,
                data: 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAgklEQVR42q3VDQqAIAyG4feU0cm7jkWSiD9z7ksK08mDaE7SW87jEh/SV1ToeX+xyJVuUb5Ei7qhWDTtsEXfFbMY9gYsZoFdCyO2ZWGH/RbLEU4Lz7Q9Fs61XFr4N9i22PrrDIvdozCzCJzPoUUsafQW4UzWWCjptbYQc36x0C+iDN3cudBEn2JJPwAAAABJRU5ErkJggg==',
            },
            children: []
        },
        activityWaitRunning: {
            name: 'wait',
            callId: 'activity-wait',
            state: 'running' as const,
            input: { seconds: 30 },
            createdAt: Date.now() - 1000,
            startedAt: Date.now() - 1000,
            completedAt: null,
            description: null,
            children: []
        },
        activityTyped: {
            name: 'write_stdin',
            callId: 'activity-typed',
            state: 'completed' as const,
            input: { session_id: 7, chars: 'y\n' },
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 5000,
            completedAt: Date.now() - 4000,
            description: null,
            result: 'ok',
            children: []
        },
        activitySearched: {
            name: 'WebSearch',
            callId: 'activity-searched',
            state: 'completed' as const,
            input: { query: 'swift tool verbs' },
            createdAt: Date.now() - 6000,
            startedAt: Date.now() - 6000,
            completedAt: Date.now() - 5000,
            description: null,
            result: 'ok',
            children: []
        },
        activityFetched: {
            name: 'WebFetch',
            callId: 'activity-fetched',
            state: 'completed' as const,
            input: { url: 'https://example.com/docs' },
            createdAt: Date.now() - 7000,
            startedAt: Date.now() - 7000,
            completedAt: Date.now() - 6000,
            description: null,
            result: 'ok',
            children: []
        },
        activityStopped: {
            name: 'Read',
            callId: 'activity-stopped',
            state: 'error' as const,
            input: { file_path: '/demo/secret.txt' },
            createdAt: Date.now() - 8000,
            startedAt: Date.now() - 8000,
            completedAt: Date.now() - 7000,
            description: null,
            result: 'Permission denied by user',
            permission: {
                id: 'activity-perm-denied',
                status: 'denied' as const,
                reason: 'User denied access'
            },
            children: []
        },
        activitySpawned: {
            name: 'Task',
            callId: 'activity-spawn',
            state: 'completed' as const,
            input: { description: 'Explore the cache', subagent_type: 'Explore', model: 'claude-sonnet-4-6', prompt: 'Find the cache bug.' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'Found it.',
            children: []
        },
        activityCreateTask: {
            name: 'create_task',
            callId: 'activity-create-task',
            state: 'completed' as const,
            input: { subject: 'Fix cache', description: 'Track the cache fix' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'ok',
            children: []
        },
        activityListTasks: {
            name: 'list_tasks',
            callId: 'activity-list-tasks',
            state: 'completed' as const,
            input: {},
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'ok',
            children: []
        },
        activityImage: {
            name: 'codex_imagegen',
            callId: 'activity-image',
            state: 'completed' as const,
            input: { prompt: 'Draw a pixel' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: {
                path: '/tmp/generated.png',
                mime_type: 'image/png',
                bytes: 448,
                data: 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAgklEQVR42q3VDQqAIAyG4feU0cm7jkWSiD9z7ksK08mDaE7SW87jEh/SV1ToeX+xyJVuUb5Ei7qhWDTtsEXfFbMY9gYsZoFdCyO2ZWGH/RbLEU4Lz7Q9Fs61XFr4N9i22PrrDIvdozCzCJzPoUUsafQW4UzWWCjptbYQc36x0C+iDN3cudBEn2JJPwAAAABJRU5ErkJggg==' },
            children: []
        },
        activityCodexPatch: {
            name: 'CodexPatch',
            callId: 'activity-codex-patch',
            state: 'completed' as const,
            input: {
                changes: {
                    '/demo/a.ts': { modify: { old_content: 'old\nkeep', new_content: 'new\nkeep' } },
                    '/demo/b.ts': { add: { content: '# B\n' } },
                },
            },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: { status: 'completed' },
            children: []
        },
        activityMcp: {
            name: 'mcp__linear__create_issue',
            callId: 'activity-mcp',
            state: 'completed' as const,
            input: { team: 'core' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'ok',
            children: []
        },
        activitySendMessage: {
            name: 'send_agent_message',
            callId: 'activity-send-message',
            state: 'completed' as const,
            input: { explanation: 'Share findings', title: 'Ignored' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'ok',
            children: []
        },
        activityTextShort: {
            name: 'send_agent_message',
            callId: 'activity-text-short',
            state: 'completed' as const,
            input: { textShort: 'Share short', explanation: 'Share findings' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'ok',
            children: []
        },
        activityUnknown: {
            name: 'send_agent_message',
            callId: 'activity-unknown',
            state: 'completed' as const,
            input: { agent_id: 'reviewer', message: 'Please check CI' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'ok',
            children: []
        },
        activityWrite: {
            name: 'Write',
            callId: 'activity-write',
            sessionId: 'dev-tools2',
            state: 'completed' as const,
            input: { file_path: '/demo/new.ts', content: 'one\ntwo\n' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: 'File written successfully',
            children: []
        },
        activityEditMissing: {
            name: 'Edit',
            callId: 'activity-edit-missing',
            state: 'running' as const,
            input: {},
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: null,
            description: null,
            children: []
        },
        activityCreateArtifact: {
            name: 'create_artifact',
            callId: 'activity-create-artifact',
            state: 'completed' as const,
            input: { title: 'Voice waveform' },
            createdAt: Date.now() - 9000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: null,
            result: { artifactId: 'artifact-wave' },
            children: []
        },
        // Permission states examples
        toolPending: {
            name: 'Bash',
            state: 'running' as const,
            input: {
                command: 'rm -rf /important/directory',
                description: 'Delete important directory'
            },
            createdAt: Date.now(),
            startedAt: Date.now(),
            completedAt: null,
            description: 'Delete important directory',
            permission: {
                id: 'perm-1',
                status: 'pending' as const,
                reason: 'This action requires permission'
            }
        },
        toolApproved: {
            name: 'Bash',
            state: 'completed' as const,
            input: {
                command: 'npm install',
                description: 'Install dependencies'
            },
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 4000,
            completedAt: Date.now() - 1000,
            description: 'Install dependencies',
            result: 'Successfully installed 250 packages',
            permission: {
                id: 'perm-2',
                status: 'approved' as const
            }
        },
        toolDenied: {
            name: 'Write',
            state: 'error' as const,
            input: {
                file_path: '/etc/passwd',
                content: 'malicious content'
            },
            createdAt: Date.now() - 10000,
            startedAt: Date.now() - 9000,
            completedAt: Date.now() - 8000,
            description: 'Write to system file',
            result: 'Permission denied by user',
            permission: {
                id: 'perm-3',
                status: 'denied' as const,
                reason: 'User denied access to system files'
            }
        },
        toolPlanPending: {
            name: 'ExitPlanMode',
            callId: 'plan-perm',
            state: 'running' as const,
            input: { plan: '1. Update the schema\n2. Run the checks' },
            createdAt: Date.now(),
            startedAt: Date.now(),
            completedAt: null,
            description: null,
            permission: {
                id: 'plan-perm',
                status: 'pending' as const,
                reason: 'Approve the plan'
            }
        },
        fileImage: {
            name: 'file',
            callId: 'demo-image',
            sessionId: 'dev-tools2',
            state: 'completed' as const,
            input: {
                ref: 'demo-image-ref',
                name: 'photo.png',
                size: 4567,
                mimeType: 'image/png',
                image: { width: 160, height: 120 }
            },
            createdAt: Date.now() - 20000,
            startedAt: Date.now() - 20000,
            completedAt: Date.now() - 20000,
            description: 'Attached image: photo.png (160x120)',
            result: null,
            children: []
        },
        fileDocument: {
            name: 'file',
            callId: 'demo-doc',
            sessionId: 'dev-tools2',
            state: 'completed' as const,
            input: {
                ref: 'demo-doc-ref',
                name: 'report.pdf',
                size: 1234,
                mimeType: 'application/pdf'
            },
            createdAt: Date.now() - 21000,
            startedAt: Date.now() - 21000,
            completedAt: Date.now() - 21000,
            description: 'Attached file: report.pdf',
            result: null,
            children: []
        },
        toolCanceled: {
            name: 'Bash',
            state: 'error' as const,
            input: {
                command: 'curl https://suspicious-site.com/download',
                description: 'Download from suspicious site'
            },
            createdAt: Date.now() - 15000,
            startedAt: null,
            completedAt: Date.now() - 14000,
            description: 'Download from suspicious site',
            result: 'Operation canceled',
            permission: {
                id: 'perm-4',
                status: 'canceled' as const,
                reason: 'Operation was canceled by the system'
            }
        }
    };

    const renderExample = (key: string, example: any) => {
        const groupedSelection = (selectedExample === 'codex' && key.startsWith('codex'))
            || (selectedExample === 'activity' && key.startsWith('activity'))
            || (selectedExample === 'permissions' && key.startsWith('tool'))
            || (selectedExample === 'files' && key.startsWith('file'))
            || (selectedExample === 'other' && (key === 'search' || key === 'write'));
        if (selectedExample !== 'all' && selectedExample !== key && !groupedSelection) {
            return null;
        }

        return (
            <View key={key} style={styles.exampleContainer}>
                <Text style={styles.exampleTitle}>{key}</Text>
                <ToolView 
                    tool={example} 
                    metadata={null}
                    sessionId={example?.sessionId ?? (example?.permission ? 'dev-tools2' : undefined)}
                    onPress={() => console.log(`Pressed tool: ${key}`)}
                />
            </View>
        );
    };

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: 'Tool Views Demo',
                }}
            />
            
            <ScrollView style={styles.container} testID="tool-views-demo">
                <View style={styles.content}>
                    <Text style={styles.pageTitle}>Tool View Components</Text>
                    <Text style={styles.description}>
                        Examples of different tool calls and their visual representations
                    </Text>

                    <ItemGroup title="Filter Examples">
                        <Item
                            title="All Examples"
                            selected={selectedExample === 'all'}
                            onPress={() => setSelectedExample('all')}
                        />
                        <Item
                            title="Read Tool"
                            selected={selectedExample === 'read'}
                            onPress={() => setSelectedExample('read')}
                        />
                        <Item
                            title="Edit Tool"
                            selected={selectedExample === 'edit'}
                            onPress={() => setSelectedExample('edit')}
                        />
                        <Item
                            title="Bash Tool"
                            selected={selectedExample === 'bash'}
                            onPress={() => setSelectedExample('bash')}
                        />
                        <Item
                            title="Codex Tools"
                            selected={selectedExample === 'codex'}
                            onPress={() => setSelectedExample('codex')}
                        />
                        <Item
                            title="Other Tools"
                            selected={selectedExample === 'other'}
                            onPress={() => setSelectedExample('other')}
                        />
                        <Item
                            title="Activity Verbs"
                            testID="dev-tool-activity-verbs"
                            selected={selectedExample === 'activity'}
                            onPress={() => setSelectedExample('activity')}
                        />
                        <Item
                            title="Permission States"
                            testID="dev-tool-filter-permissions"
                            selected={selectedExample === 'permissions'}
                            onPress={() => setSelectedExample('permissions')}
                        />
                        <Item
                            title="Status Icons"
                            selected={selectedExample === 'status'}
                            onPress={() => setSelectedExample('status')}
                        />
                        <Item
                            title="File Attachments"
                            testID="dev-tool-filter-files"
                            selected={selectedExample === 'files'}
                            onPress={() => setSelectedExample('files')}
                        />
                    </ItemGroup>

                    <View style={styles.examplesSection}>
                        <Text style={styles.sectionTitle}>Examples</Text>
                        
                        {selectedExample === 'all' || selectedExample === 'read' ? (
                            <>
                                {renderExample('read', examples.read)}
                                {renderExample('readError', examples.readError)}
                            </>
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'edit' ? (
                            renderExample('edit', examples.edit)
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'bash' ? (
                            <>
                                {renderExample('bash', examples.bash)}
                                {renderExample('bashRunning', examples.bashRunning)}
                                {renderExample('bashError', examples.bashError)}
                                {renderExample('bashLongCommand', examples.bashLongCommand)}
                                {renderExample('bashMultiline', examples.bashMultiline)}
                                {renderExample('bashLargeOutput', examples.bashLargeOutput)}
                                {renderExample('bashNoOutput', examples.bashNoOutput)}
                                {renderExample('bashWithWarnings', examples.bashWithWarnings)}
                            </>
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'other' ? (
                            <>
                                {renderExample('search', examples.search)}
                                {renderExample('write', examples.write)}
                            </>
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'codex' ? (
                            <>
                                {renderExample('codexExecCommand', examples.codexExecCommand)}
                                {renderExample('codexApplyPatch', examples.codexApplyPatch)}
                                {renderExample('codexViewImage', examples.codexViewImage)}
                            </>
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'activity' ? (
                            <>
                                {renderExample('activityWaitRunning', examples.activityWaitRunning)}
                                {renderExample('activityTyped', examples.activityTyped)}
                                {renderExample('activitySearched', examples.activitySearched)}
                                {renderExample('activityFetched', examples.activityFetched)}
                                {renderExample('activityStopped', examples.activityStopped)}
                                {renderExample('activitySpawned', examples.activitySpawned)}
                                {renderExample('activityCreateTask', examples.activityCreateTask)}
                                {renderExample('activityListTasks', examples.activityListTasks)}
                                {renderExample('activityImage', examples.activityImage)}
                                {renderExample('activityCodexPatch', examples.activityCodexPatch)}
                                {renderExample('activityMcp', examples.activityMcp)}
                                {renderExample('activitySendMessage', examples.activitySendMessage)}
                                {renderExample('activityTextShort', examples.activityTextShort)}
                                {renderExample('activityUnknown', examples.activityUnknown)}
                                {renderExample('activityWrite', examples.activityWrite)}
                                {renderExample('activityEditMissing', examples.activityEditMissing)}
                                {renderExample('activityCreateArtifact', examples.activityCreateArtifact)}
                            </>
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'permissions' ? (
                            <>
                                <Text style={styles.subsectionTitle}>Permission States</Text>
                                {renderExample('toolPending', examples.toolPending)}
                                {renderExample('toolApproved', examples.toolApproved)}
                                {renderExample('toolDenied', examples.toolDenied)}
                                {renderExample('toolCanceled', examples.toolCanceled)}
                                {renderExample('toolPlanPending', examples.toolPlanPending)}
                            </>
                        ) : null}

                        {selectedExample === 'all' || selectedExample === 'files' ? (
                            <>
                                {renderExample('fileImage', examples.fileImage)}
                                {renderExample('fileDocument', examples.fileDocument)}
                            </>
                        ) : null}

                        {selectedExample === 'status' ? (
                            <>
                                <Text style={styles.subsectionTitle}>Status Icons Overview</Text>
                                <View style={styles.statusSection}>
                                    <Text style={styles.statusDescription}>
                                        The following status icons are used in tool views:
                                    </Text>
                                    {renderExample('bashRunning', { ...examples.bashRunning, name: 'Running State' })}
                                    {renderExample('bash', { ...examples.bash, name: 'Completed State' })}
                                    {renderExample('bashError', { ...examples.bashError, name: 'Error State (Warning Icon)' })}
                                    {renderExample('toolDenied', { ...examples.toolDenied, name: 'Denied State (Neutral Icon)' })}
                                    {renderExample('toolCanceled', { ...examples.toolCanceled, name: 'Canceled State (Neutral Icon)' })}
                                </View>
                            </>
                        ) : null}
                    </View>
                </View>
            </ScrollView>
        </>
    );
}

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    content: {
        flex: 1,
    },
    pageTitle: {
        fontSize: 28,
        fontWeight: 'bold',
        marginTop: 20,
        marginBottom: 8,
        paddingHorizontal: 16,
        color: theme.colors.text,
    },
    description: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        marginBottom: 20,
        paddingHorizontal: 16,
    },
    sectionTitle: {
        fontSize: 20,
        fontWeight: '600',
        marginTop: 24,
        marginBottom: 16,
        paddingHorizontal: 16,
        color: theme.colors.text,
    },
    examplesSection: {
        paddingBottom: 40,
    },
    exampleContainer: {
        marginBottom: 16,
        paddingHorizontal: 16,
    },
    exampleTitle: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.textSecondary,
        marginBottom: 8,
        textTransform: 'uppercase',
    },
    subsectionTitle: {
        fontSize: 18,
        fontWeight: '600',
        marginTop: 20,
        marginBottom: 12,
        paddingHorizontal: 16,
        color: theme.colors.text,
    },
    statusSection: {
        paddingHorizontal: 16,
    },
    statusDescription: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        marginBottom: 16,
        lineHeight: 20,
    },
}));