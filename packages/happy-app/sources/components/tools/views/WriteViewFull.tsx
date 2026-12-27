import * as React from 'react';
import { View, ActivityIndicator } from 'react-native';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { ToolDiffView } from '@/components/tools/ToolDiffView';
import { knownTools } from '@/components/tools/knownTools';
import { useLazyToolInput } from './useLazyToolInput';

export const WriteViewFull = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    const { resolvedInput, loading } = useLazyToolInput(tool, sessionId, messageId);

    let contents = '';
    let isNewFile = false;
    const parsed = knownTools.Write.input.safeParse(resolvedInput);
    if (parsed.success && typeof parsed.data.content === 'string') {
        contents = parsed.data.content;
        isNewFile = true;
    } else {
        // Happy Harness's legacy snake_case surface uses `write_file(path, content)`.
        const input = (resolvedInput ?? tool.input ?? {}) as Record<string, unknown>;
        if (typeof input.content === 'string') {
            contents = input.content;
            isNewFile = true;
        }
    }

    return (
        <View testID="diff-detail" style={toolFullViewStyles.sectionFullWidth}>
            {loading && (
                <ActivityIndicator size="small" style={{ marginBottom: 8 }} />
            )}
            <ToolDiffView
                oldText={''}
                newText={contents}
                style={{ width: '100%' }}
                showLineNumbers={true}
                showPlusMinusSymbols={true}
                newFile={isNewFile}
            />
        </View>
    );
});
