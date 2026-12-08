import * as React from 'react';
import {
    Platform,
    View,
    Text,
    StyleProp,
    ViewStyle,
    TextStyle
} from 'react-native';
import { Typography } from '@/constants/Typography';
import { layout } from './layout';
import { StyleSheet } from 'react-native-unistyles';

interface ItemChildProps {
    showDivider?: boolean;
    [key: string]: any;
}

export interface ItemGroupProps {
    title?: string | React.ReactNode;
    footer?: string;
    children: React.ReactNode;
    style?: StyleProp<ViewStyle>;
    headerStyle?: StyleProp<ViewStyle>;
    footerStyle?: StyleProp<ViewStyle>;
    titleStyle?: StyleProp<TextStyle>;
    footerTextStyle?: StyleProp<TextStyle>;
    containerStyle?: StyleProp<ViewStyle>;
}

const isIOS = Platform.OS === 'ios';

const stylesheet = StyleSheet.create((theme, runtime) => ({
    wrapper: {
        alignItems: 'center',
        /**
         * The new iOS settings card is inset from the screen, not a full-width
         * band. The padding lives on the wrapper so the heading, the card and
         * its footer all share one measure; the card itself is full width of
         * what remains.
         */
        ...(isIOS ? { paddingHorizontal: 16 } : {}),
    },
    container: {
        width: '100%',
        maxWidth: layout.maxWidth,
    },
    header: {
        ...(isIOS
            ? { paddingTop: 24, paddingBottom: 8, paddingHorizontal: 0 }
            : { paddingTop: 22, paddingBottom: 7, paddingHorizontal: 20 }),
    },
    headerNoTitle: {
        paddingTop: isIOS ? 24 : 16,
    },
    headerText: {
        color: theme.colors.groupped.sectionTitle,
        textTransform: 'uppercase',
        ...(isIOS
            ? {
                ...Typography.ui('regular'),
                fontSize: 13,
                lineHeight: 18,
                letterSpacing: 0,
            }
            : {
                ...Typography.default('semiBold'),
                fontSize: 11,
                lineHeight: 16,
                letterSpacing: 0.7,
                fontWeight: '600',
            }),
    },
    contentContainer: {
        backgroundColor: theme.colors.surface,
        overflow: 'hidden',
        /** Telegram's inset card, the new iOS settings and detail language. */
        ...(isIOS ? { borderRadius: 26 } : {}),
    },
    footer: {
        ...(isIOS
            ? { paddingTop: 8, paddingBottom: 0, paddingHorizontal: 0 }
            : { paddingTop: 8, paddingBottom: 16, paddingHorizontal: 20 }),
    },
    footerText: {
        color: theme.colors.groupped.sectionTitle,
        ...(isIOS
            ? { ...Typography.ui('regular'), fontSize: 13, lineHeight: 18 }
            : { ...Typography.default(), fontSize: 12, lineHeight: 17, letterSpacing: 0 }),
    },
}));

export const ItemGroup = React.memo<ItemGroupProps>((props) => {
    const styles = stylesheet;

    const {
        title,
        footer,
        children,
        style,
        headerStyle,
        footerStyle,
        titleStyle,
        footerTextStyle,
        containerStyle
    } = props;

    return (
        <View style={[styles.wrapper, style]}>
            <View style={styles.container}>
                {/* Header */}
                {title ? (
                    <View style={[styles.header, headerStyle]}>
                        {typeof title === 'string' ? (
                            <Text style={[styles.headerText, titleStyle]}>
                                {title}
                            </Text>
                        ) : (
                            title
                        )}
                    </View>
                ) : (
                    // Add top margin when there's no title
                    <View style={styles.headerNoTitle} />
                )}

                {/* Content Container */}
                <View testID="item-group" style={[styles.contentContainer, containerStyle]}>
                    {React.Children.map(children, (child, index) => {
                        if (React.isValidElement<ItemChildProps>(child)) {
                            // Don't add props to React.Fragment
                            if (child.type === React.Fragment) {
                                return child;
                            }
                            const isLast = index === React.Children.count(children) - 1;
                            const childProps = child.props as ItemChildProps;
                            return React.cloneElement(child, {
                                ...childProps,
                                showDivider: !isLast && childProps.showDivider !== false
                            });
                        }
                        return child;
                    })}
                </View>

                {/* Footer */}
                {footer && (
                    <View style={[styles.footer, footerStyle]}>
                        <Text style={[styles.footerText, footerTextStyle]}>
                            {footer}
                        </Text>
                    </View>
                )}
            </View>
        </View>
    );
});