import * as React from 'react';
import { View, ActivityIndicator } from 'react-native';
import { ToolViewProps } from './_all';
import { knownTools } from '@/components/tools/knownTools';
import { toolFullViewStyles } from '../ToolFullView';
import { ToolDiffView } from '@/components/tools/ToolDiffView';
import { trimIdent } from '@/utils/trimIdent';
import { useLazyToolInput } from './useLazyToolInput';

export const EditViewFull = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    const { resolvedInput, loading } = useLazyToolInput(tool, sessionId, messageId);

    let oldString = '';
    let newString = '';
    const parsed = knownTools.Edit.input.safeParse(resolvedInput);
    if (parsed.success) {
        oldString = trimIdent(parsed.data.old_string || '');
        newString = trimIdent(parsed.data.new_string || '');
    } else {
        // Happy Harness's legacy snake_case surface uses `edit_file(path, old_string, new_string)`.
        const input = (resolvedInput ?? tool.input ?? {}) as Record<string, unknown>;
        if (typeof input.old_string === 'string') oldString = trimIdent(input.old_string);
        if (typeof input.new_string === 'string') newString = trimIdent(input.new_string);
    }

    return (
        <View testID="diff-detail" style={toolFullViewStyles.sectionFullWidth}>
            {loading && (
                <ActivityIndicator size="small" style={{ marginBottom: 8 }} />
            )}
            <ToolDiffView
                oldText={oldString}
                newText={newString}
                style={{ width: '100%' }}
                showLineNumbers={true}
                showPlusMinusSymbols={true}
            />
        </View>
    );
});
