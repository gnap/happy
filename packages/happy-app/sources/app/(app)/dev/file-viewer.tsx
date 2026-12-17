import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { FileTextViewer } from '@/components/FileTextViewer';

/** Two thousand lines: the file viewer's gutter and wrap switch at the size the plan names. */
const code = Array.from(
    { length: 2_000 },
    (_, index) => `const value${index} = ${index}; // line ${index + 1}`,
).join('\n');

export default React.memo(function FileViewerDemo() {
    const { theme } = useUnistyles();
    const [wrap, setWrap] = React.useState(false);
    return (
        <View testID="file-viewer-demo" style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <Pressable
                testID="file-viewer-demo-wrap"
                onPress={() => setWrap((value) => !value)}
                style={{ padding: 16 }}
            >
                <Text style={{ color: theme.colors.text }}>
                    {wrap ? 'Wrap: on' : 'Wrap: off'}
                </Text>
            </Pressable>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }}>
                <FileTextViewer code={code} language="typescript" wrap={wrap} selectable={false} />
            </ScrollView>
        </View>
    );
});
