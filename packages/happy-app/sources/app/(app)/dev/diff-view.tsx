import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DiffView } from '@/components/diff/DiffView';

/**
 * The tool-diff renderer's fixed gutter, at a size where its geometry is stable.
 *
 * The chat draws its tool diffs through this component; the fixture is the surface the web loop
 * measures the old/new number columns and the wrap switch against.
 */
const oldText = ['line one', 'line two', 'line three'].join('\n');
const newText = ['line one', 'line two changed', 'line three', 'line four'].join('\n');

export default React.memo(function DiffViewDemo() {
    const { theme } = useUnistyles();
    const [wrap, setWrap] = React.useState(false);
    return (
        <View testID="diff-view-demo" style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <Pressable
                testID="diff-view-demo-wrap"
                onPress={() => setWrap((value) => !value)}
                style={{ padding: 16 }}
            >
                <Text style={{ color: theme.colors.text }}>
                    {wrap ? 'Wrap: on' : 'Wrap: off'}
                </Text>
            </Pressable>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }}>
                <DiffView oldText={oldText} newText={newText} wrapLines={wrap} />
            </ScrollView>
        </View>
    );
});
