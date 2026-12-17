import * as React from 'react';
import { View, ActivityIndicator } from 'react-native';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { ToolDiffView } from '@/components/tools/ToolDiffView';
import { useLazyToolInput } from './useLazyToolInput';
import { unwrapToolResult } from './toolResult';

export const CursorWriteViewFull = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    // Fetches full args and/or full result via RPC when either tool.lazyContent or
    // result.success._lazyResult is set. Resolved copies stay in this view, not in the store.
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);

    // Prefer afterFullFileContent from the resolved result. Fall back to input fields for
    // in-progress tools.
    const input = resolvedInput as any;
    const result = (resolvedResult !== undefined ? resolvedResult : tool.result) as any;
    const successResult = unwrapToolResult(result);
    const contents = typeof successResult?.afterFullFileContent === 'string'
        ? successResult.afterFullFileContent
        : typeof input?.content === 'string' ? input.content
        : typeof input?.streamContent === 'string' ? input.streamContent
        : '';

    return (
        <View style={toolFullViewStyles.sectionFullWidth}>
            {loading && (
                <ActivityIndicator size="small" style={{ marginBottom: 8 }} />
            )}
            <ToolDiffView
                oldText={''}
                newText={contents}
                style={{ width: '100%' }}
                showLineNumbers={true}
                showPlusMinusSymbols={true}
            />
        </View>
    );
});
