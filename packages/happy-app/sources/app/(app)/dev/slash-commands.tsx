import type { AgentWireSlashCommand } from '@slopus/happy-wire';
import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AgentInput } from '@/components/AgentInput';
import { AgentContentView } from '@/components/AgentContentView';
import { CommandSuggestion } from '@/components/AgentInputSuggestionView';
import { commandItemsFromSlashCatalog } from '@/sync/agentApi/slashCommandItems';
import {
    happyHarnessSlashText,
    happyHarnessSlashToolRequest,
    parseHappyHarnessSlashInvocation,
} from '@/sync/agentApi/slashCommands';

const CATALOG: AgentWireSlashCommand[] = [
    { name: 'compact', hasArguments: false, description: 'Compact the conversation history', kind: 'compaction' },
    { name: 'goal', hasArguments: true, description: 'Set or view the long-running goal' },
    { name: 'code-review', hasArguments: true, description: 'Review changes carefully', kind: 'skill' },
];

/**
 * Happy Harness slash palette and composer contract: no-argument commands run on selection,
 * argument-taking commands insert `/name `, and a skill send carries its read_skill request.
 * A development page, not a product surface.
 */
export default function SlashCommandsDemo() {
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const [value, setValue] = React.useState('');
    const [status, setStatus] = React.useState('No command run');
    const commands = React.useMemo(() => commandItemsFromSlashCatalog(CATALOG), []);

    const suggestions = React.useCallback(async (query: string) => {
        const term = query.slice(1).trim().toLowerCase();
        return commands
            .filter((command) =>
                term.length === 0
                || command.command.toLowerCase().includes(term)
                || (command.description ?? '').toLowerCase().includes(term))
            .slice(0, 5)
            .map((command) => ({
                key: `cmd-${command.command}`,
                text: `/${command.command}`,
                ...(command.runOnSelect ? { run: true } : {}),
                command: command.command,
                component: () => (
                    <CommandSuggestion
                        command={command.command}
                        description={command.description}
                    />
                ),
            }));
    }, [commands]);

    const send = React.useCallback(() => {
        const invocation = parseHappyHarnessSlashInvocation(value, CATALOG);
        const toolRequest = invocation ? happyHarnessSlashToolRequest(invocation.command) : null;
        const outgoingText = invocation?.command.kind === 'skill'
            ? happyHarnessSlashText(invocation.command, invocation.arguments)
            : value;
        setStatus(invocation
            ? `Sent "${outgoingText}"${toolRequest
                ? ` · read_skill(${String(toolRequest.arguments.name)})`
                : ' · no tool request'}`
            : `Sent "${value}" · plain message`);
        setValue('');
    }, [value]);

    return (
        <View
            testID="slash-command-demo"
            style={{ flex: 1, backgroundColor: theme.colors.groupped.background, paddingBottom: safeArea.bottom }}
        >
            <AgentContentView
                placeholder={(
                    <View style={{ alignItems: 'center' }}>
                        <Text
                            testID="slash-command-status"
                            style={{ marginBottom: 6, color: theme.colors.text, fontSize: 14 }}
                        >
                            {status}
                        </Text>
                        <Text
                            testID="slash-command-value"
                            style={{ color: theme.colors.textSecondary, fontSize: 13 }}
                        >
                            {`Value: ${value}`}
                        </Text>
                    </View>
                )}
                input={(
                    <AgentInput
                        value={value}
                        onChangeText={setValue}
                        onSend={send}
                        onSuggestionRun={(suggestion) => {
                            setValue('');
                            setStatus(`Ran ${suggestion.text} immediately`);
                        }}
                        placeholder="Type a message ..."
                        sessionId="dev-slash-commands"
                        autocompletePrefixes={['/']}
                        autocompleteSuggestions={suggestions}
                    />
                )}
            />
        </View>
    );
}
