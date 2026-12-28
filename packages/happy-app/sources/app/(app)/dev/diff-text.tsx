import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DiffText } from '@/components/diff/DiffText';

/** 12-row TypeScript hunk: exercises syntax colour, collapse and the show-more bar. */
const longPatch = [
    'diff --git a/src/long.ts b/src/long.ts',
    '--- a/src/long.ts',
    '+++ b/src/long.ts',
    '@@ -1,3 +1,12 @@',
    ' const kept = true;',
    '-const oldValue = 1;',
    '+const value = "hello";',
    '+function greet(name: string) {',
    '   return `Hi ${name}`;',
    '+}',
    ' const tail = 42;',
    '+// trailing comment',
    '+export { value, greet };',
    '+const extraOne = 1;',
    '+const extraTwo = 2;',
].join('\n');

/** A created file: no +/- markers or @@ bars in the listing. */
const newFilePatch = [
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/created.ts',
    '@@ -0,0 +1,2 @@',
    '+const first = 1;',
    '+const second = 2;',
].join('\n');

export default React.memo(function DiffTextDemo() {
    const { theme } = useUnistyles();
    const [expanded, setExpanded] = React.useState(false);
    return (
        <ScrollView testID="diff-text-demo" style={{ flex: 1, backgroundColor: theme.colors.surface }} contentContainerStyle={{ padding: 16, gap: 16 }}>
            <Text style={{ color: theme.colors.text, fontSize: 14 }}>Long diff, collapse after 5 rows and highlight TypeScript</Text>
            <DiffText
                testID="diff-text-long"
                diffContent={longPatch}
                language="typescript"
                hideFileHeaders
                collapseAfter={5}
            />
            <Pressable
                testID="diff-text-demo-toggle"
                onPress={() => setExpanded((value) => !value)}
                style={{ paddingVertical: 8 }}
            >
                <Text style={{ color: theme.colors.text }}>{expanded ? 'Single-hunk headers: on' : 'Single-hunk headers: off'}</Text>
            </Pressable>
            <DiffText
                testID="diff-text-single-hunk"
                diffContent={longPatch}
                language="typescript"
                hideFileHeaders
                showHunkHeaders={expanded}
                collapseAfter={50}
            />
            <Text style={{ color: theme.colors.text, fontSize: 14 }}>New file listing</Text>
            <DiffText
                testID="diff-text-new-file"
                diffContent={newFilePatch}
                language="typescript"
                newFile
            />
            <View style={{ height: 40 }} />
        </ScrollView>
    );
});
