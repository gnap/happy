import * as React from 'react';
import { Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ToolCall } from '@/sync/typesMessage';
import { Metadata } from '@/sync/storageTypes';
import { knownTools } from '@/components/tools/knownTools';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

interface ToolHeaderProps {
    tool: ToolCall;
    metadata?: Metadata | null;
}

export function ToolHeader({ tool, metadata = null }: ToolHeaderProps) {
    const { theme } = useUnistyles();
    const knownTool = knownTools[tool.name as keyof typeof knownTools] as any;

    // Extract status first for Bash tool to potentially use as title
    let status: string | null = null;
    if (knownTool && typeof knownTool.extractStatus === 'function') {
        const extractedStatus = knownTool.extractStatus({ tool, metadata });
        if (typeof extractedStatus === 'string' && extractedStatus) {
            status = extractedStatus;
        }
    }

    // A harness's own display title/description is friendlier than the
    // internal tool name; the known-tool mapping below still wins. MCP calls
    // sometimes carry the friendly name in their arguments.
    const titleInput = tool.input as Record<string, unknown> | undefined;
    const argTitle = typeof titleInput?.title === 'string' ? titleInput.title.trim() : '';
    const argDescription = typeof titleInput?.description === 'string' ? titleInput.description.trim() : '';
    let toolTitle = tool.title?.trim() || tool.description?.trim() || argTitle || argDescription || tool.name;
    if (knownTool?.title) {
        if (typeof knownTool.title === 'function') {
            toolTitle = knownTool.title({ tool, metadata });
        } else {
            toolTitle = knownTool.title;
        }
    }

    const icon = knownTool?.icon ? knownTool.icon(18, theme.colors.header.tint) : <Ionicons name="construct-outline" size={18} color={theme.colors.header.tint} />;

    // Extract subtitle using the same logic as ToolView
    let subtitle = null;
    if (knownTool && typeof knownTool.extractSubtitle === 'function') {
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