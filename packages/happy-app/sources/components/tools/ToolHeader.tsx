import * as React from 'react';
import { Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ToolCall } from '@/sync/typesMessage';
import { Metadata } from '@/sync/storageTypes';
import { knownTools } from '@/components/tools/knownTools';
import { humanizeToolActivityName, toolActivityTerminalCommand } from '@/components/tools/toolActivity';
import { formatMCPTitle } from '@/components/tools/views/MCPToolView';
import { shellControlDetail } from '@/components/tools/shellControl';
import { t } from '@/text';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

interface ToolHeaderProps {
    tool: ToolCall;
    metadata?: Metadata | null;
}

export function ToolHeader({ tool, metadata = null }: ToolHeaderProps) {
    const { theme } = useUnistyles();
    const knownTool = knownTools[tool.name as keyof typeof knownTools] as any;

    // Official ToolFullPresentation.title: shell controls and terminal tools are titled by what
    // they control/ran, a provider that named the call keeps that name, and only otherwise does
    // the knownTools mapping supply the title.
    const shellControl = shellControlDetail(tool);
    const terminalCommand = shellControl ? null : toolActivityTerminalCommand(tool);
    const providerTitle = tool.title?.trim();
    const providerTitleIsUseful = !!providerTitle && providerTitle.toLowerCase() !== tool.name.toLowerCase();
    const titleInput = tool.input as Record<string, unknown> | undefined;
    const argTitle = typeof titleInput?.title === 'string' ? titleInput.title.trim() : '';
    const argDescription = typeof titleInput?.description === 'string' ? titleInput.description.trim() : '';

    let toolTitle: string;
    let subtitle: string | null = null;
    if (shellControl) {
        toolTitle = t(`tools.shellControl.${shellControl.kind}` as const, { target: shellControl.target });
    } else if (terminalCommand) {
        toolTitle = terminalCommand;
    } else if (providerTitleIsUseful) {
        toolTitle = providerTitle!;
    } else if (knownTool?.title) {
        toolTitle = typeof knownTool.title === 'function'
            ? knownTool.title({ tool, metadata })
            : knownTool.title;
    } else {
        const useful = (value: string | null | undefined): value is string => {
            const trimmed = value?.trim();
            return !!trimmed
                && trimmed.toLowerCase() !== tool.name.toLowerCase()
                && trimmed.toLowerCase() !== humanizeToolActivityName(tool.name).toLowerCase();
        };
        const fallback = [tool.title, tool.description, argTitle, argDescription].find(useful);
        toolTitle = fallback
            ? fallback.trim()
            : tool.name.startsWith('mcp__')
                ? formatMCPTitle(tool.name)
                : humanizeToolActivityName(tool.name);
    }

    const icon = knownTool?.icon
        ? knownTool.icon(18, theme.colors.header.tint)
        : tool.name.startsWith('mcp__')
            ? <Ionicons name="extension-puzzle-outline" size={18} color={theme.colors.header.tint} />
            : <Ionicons name="construct-outline" size={18} color={theme.colors.header.tint} />;

    if (!shellControl && !terminalCommand && knownTool && typeof knownTool.extractSubtitle === 'function') {
        const extractedSubtitle = knownTool.extractSubtitle({ tool, metadata });
        if (typeof extractedSubtitle === 'string' && extractedSubtitle) {
            subtitle = extractedSubtitle;
        }
    }

    return (
        <View style={styles.container}>
            <View style={styles.titleContainer}>
                <View style={styles.titleRow}>
                    {icon}
                    <Text testID="tool-header-title" style={styles.title} numberOfLines={1}>{toolTitle}</Text>
                </View>
                {subtitle && (
                    <Text testID="tool-header-subtitle" style={styles.subtitle} numberOfLines={1}>{subtitle}</Text>
                )}
            </View>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        flexGrow: 1,
        flexBasis: 0,
        paddingHorizontal: 4,
    },
    titleContainer: {
        flexDirection: 'column',
        alignItems: 'center',
        flexGrow: 1,
        flexBasis: 0
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    title: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
        textAlign: 'center',
    },
    subtitle: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginTop: 2,
    },
}));