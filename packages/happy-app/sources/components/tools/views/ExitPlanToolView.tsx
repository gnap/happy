import * as React from 'react';
import { ToolViewProps } from "./_all";
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { knownTools } from '../../tools/knownTools';
import { View } from 'react-native';
import { toolFullViewStyles } from '../ToolFullView';

export const ExitPlanToolView = React.memo<ToolViewProps>(({ tool, compact }) => {
    let plan = '<empty>'
    const parsed = knownTools.ExitPlanMode.input.safeParse(tool.input);
    if (parsed.success) {
        plan = parsed.data.plan ?? '<empty>';
    }
    return (
        <View testID="exit-plan-view" style={compact ? undefined : toolFullViewStyles.section}>
            <View style={{ paddingHorizontal: 8, marginTop: compact ? -10 : 0 }}>
                <MarkdownView markdown={plan} />
            </View>
        </View>
    );
});