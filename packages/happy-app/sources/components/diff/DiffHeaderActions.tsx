import * as React from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '@/components/StyledText';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';
import { diffChangeStateLetter, type DiffChangeState } from './annotateDiff';

/**
 * The controls and facts a diff frame carries, shared by the full file screen and the inspector.
 *
 * One row, same order and same colours in both: change state, `+n/-m`, wrap, expand. The page
 * around it differs (a path header versus a 280pt pane), but a reader moving between them should
 * not have to learn a second control row.
 */
export const DiffHeaderActions = React.memo(function DiffHeaderActions(props: {
    /** Prefix for the children's testIDs, e.g. `inspector-diff` or `file`. */
    prefix: string;
    changeState: DiffChangeState | null;
    stats?: { added: number; removed: number } | null;
    wrapLines: boolean;
    /** Omit to hide the wrap control (nothing to wrap). */
    onToggleWrap?: () => void;
    /** Omit to hide the expand control. */
    onToggleExpand?: () => void;
    /** `screen` is the file screen's enter/leave full-screen pair; the default is a pane expand. */
    expandStyle?: 'screen' | 'outline';
    expanded?: boolean;
}) {
    const { theme } = useUnistyles();
    const changeStateColor = props.changeState === 'added'
        ? theme.colors.gitAddedText
        : props.changeState === 'removed'
            ? theme.colors.gitRemovedText
            : props.changeState === 'renamed'
                ? theme.colors.textLink
                : theme.colors.textSecondary;

    return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginLeft: 8 }}>
            {props.changeState && (
                <Text
                    testID={`${props.prefix}-state`}
                    style={{ fontSize: 12, color: changeStateColor, ...Typography.mono() }}
                >
                    {diffChangeStateLetter(props.changeState)}
                </Text>
            )}
            {props.stats && (props.stats.added > 0 || props.stats.removed > 0) && (
                <View testID={`${props.prefix}-stats`} style={{ flexDirection: 'row', gap: 6 }}>
                    <Text style={{ fontSize: 11, color: theme.colors.gitAddedText, ...Typography.mono() }}>
                        +{props.stats.added}
                    </Text>
                    <Text style={{ fontSize: 11, color: theme.colors.gitRemovedText, ...Typography.mono() }}>
                        -{props.stats.removed}
                    </Text>
                </View>
            )}
            {props.onToggleWrap && (
                <Pressable
                    testID={`${props.prefix}-wrap`}
                    onPress={props.onToggleWrap}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('files.wrapLines')}
                >
                    <Ionicons
                        name="swap-horizontal-outline"
                        size={17}
                        color={props.wrapLines ? theme.colors.textLink : theme.colors.textSecondary}
                    />
                </Pressable>
            )}
            {props.onToggleExpand && (
                <Pressable
                    testID={`${props.prefix}-expand`}
                    onPress={props.onToggleExpand}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={props.expanded ? t('files.collapse') : t('files.expand')}
                >
                    {props.expandStyle === 'screen' ? (
                        <Octicons
                            name={props.expanded ? 'screen-normal' : 'screen-full'}
                            size={16}
                            color={theme.colors.textSecondary}
                        />
                    ) : (
                        <Ionicons name="expand-outline" size={16} color={theme.colors.textSecondary} />
                    )}
                </Pressable>
            )}
        </View>
    );
});
