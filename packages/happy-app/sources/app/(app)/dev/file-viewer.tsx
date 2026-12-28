import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { FileTextViewer } from '@/components/FileTextViewer';
import { useFileLineScroll } from '@/hooks/useFileLineScroll';
import { formatSessionFileHeaderPath } from '@/utils/sessionFileLinks';

/** Two thousand lines: the file viewer's gutter and wrap switch at the size the plan names. */
const code = Array.from(
    { length: 2_000 },
    (_, index) => `const value${index} = ${index}; // line ${index + 1}`,
).join('\n');

function parsePositive(value: string | string[] | undefined): number | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export default React.memo(function FileViewerDemo() {
    const { theme } = useUnistyles();
    const [wrap, setWrap] = React.useState(false);
    const searchParams = useLocalSearchParams<{ line?: string; column?: string }>();
    const requestedLine = parsePositive(searchParams.line);
    const requestedColumn = parsePositive(searchParams.column);
    const headerPath = formatSessionFileHeaderPath('demo.ts', requestedLine, requestedColumn);
    const scrollRef = useFileLineScroll({
        line: requestedLine,
        ready: true,
        contentKey: String(code.length),
    });
    return (
        <View testID="file-viewer-demo" style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <View style={{ padding: 16 }}>
                <Pressable testID="file-viewer-demo-wrap" onPress={() => setWrap((value) => !value)}>
                    <Text testID="file-viewer-demo-wrap-state" style={{ color: theme.colors.text }}>
                        {wrap ? 'Wrap: on' : 'Wrap: off'}
                    </Text>
                </Pressable>
                <Text testID="file-viewer-demo-header" style={{ color: theme.colors.textSecondary }}>
                    {headerPath}
                </Text>
            </View>
            <ScrollView
                ref={scrollRef}
                testID="file-viewer-demo-scroll"
                style={{ flex: 1 }}
                contentContainerStyle={{ padding: 16 }}
            >
                <FileTextViewer code={code} language="typescript" wrap={wrap} selectable={false} />
            </ScrollView>
        </View>
    );
});
