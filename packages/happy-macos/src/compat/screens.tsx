import React from 'react';
import { View, type ViewProps } from 'react-native';

// react-native-screens does not ship a macOS pod. The JS navigator stack still
// works with these lightweight containers: only the focused scene is visible
// and transitions happen without native screen controllers.
const featureFlags = {
    experiment: {
        synchronousScreenUpdatesEnabled: false,
        synchronousHeaderConfigUpdatesEnabled: false,
        synchronousHeaderSubviewUpdatesEnabled: false,
        controlledBottomTabs: false,
        iosPreventReattachmentOfDismissedScreens: true,
    },
};
const compatibilityFlags: Record<string, unknown> = {};

type AnyProps = ViewProps & {
    children?: React.ReactNode;
    'aria-hidden'?: boolean;
    activityState?: number;
    contentStyle?: ViewProps['style'];
    onAppear?: () => void;
    onDisappear?: () => void;
    headerConfig?: unknown;
};

export function ScreenStackItem(props: AnyProps) {
    const { children, style, contentStyle, onAppear, onDisappear, ...rest } = props;
    const hidden = rest['aria-hidden'] === true || props.activityState === 0;
    React.useEffect(() => {
        if (!hidden) onAppear?.();
        return () => {
            if (!hidden) onDisappear?.();
        };
    }, [hidden, onAppear, onDisappear]);
    return React.createElement(
        View,
        {
            ...rest,
            style: [{ flex: 1 }, style, contentStyle, hidden ? { display: 'none' } : null],
        },
        children,
    );
}

function Container(props: AnyProps) {
    const { children, style, contentStyle, onAppear, onDisappear, ...rest } = props;
    return React.createElement(
        View,
        { ...rest, style: [{ flex: 1 }, style, contentStyle] },
        children,
    );
}

export function ScreenStack(props: AnyProps) {
    return React.createElement(View, { style: [{ flex: 1 }, props.style] }, props.children);
}

export function ScreenStackHeaderConfig() { return null; }
export function ScreenStackHeaderSubview() { return null; }
export function ScreenStackHeaderLeftView() { return null; }
export function ScreenStackHeaderCenterView() { return null; }
export function ScreenStackHeaderRightView() { return null; }
export function ScreenStackHeaderBackButtonImage() { return null; }
export function ScreenStackHeaderSearchBarView() { return null; }
export function SearchBar() { return null; }
export function FullWindowOverlay(props: AnyProps) { return React.createElement(View, { style: [{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }, props.style] }, props.children); }
export function ScreenFooter(props: AnyProps) { return React.createElement(View, props, props.children); }
export function ScreenContentWrapper(props: AnyProps) { return React.createElement(View, { style: [{ flex: 1 }, props.style] }, props.children); }
export function Screen(p: AnyProps) { return React.createElement(Container, p); }
export function InnerScreen(p: AnyProps) { return React.createElement(Container, p); }
export function ScreenContainer(p: AnyProps) { return React.createElement(Container, p); }
export const ScreenContext = React.createContext(null);


export function enableScreens() {}
export function enableFreeze() {}
export function screensEnabled() { return true; }
export function freezeEnabled() { return false; }
export function isSearchBarAvailableForCurrentPlatform() { return false; }
export function executeNativeBackPress() { return false; }
export function useTransitionProgress() { return { progress: { addListener: () => ({ remove: () => {} }), removeListener: () => {} }, closing: { addListener: () => ({ remove: () => {} }), removeListener: () => {} }, goingForward: { addListener: () => ({ remove: () => {} }), removeListener: () => {} } }; }
export function Tabs(props: AnyProps) { return React.createElement(View, props, props.children); }
export { featureFlags, compatibilityFlags };

export default {
    Screen,
    InnerScreen,
    ScreenContainer,
    ScreenStack,
    ScreenStackItem,
    ScreenFooter,
    ScreenContentWrapper,
    FullWindowOverlay,
    enableScreens,
    enableFreeze,
    screensEnabled,
    freezeEnabled,
    featureFlags,
    compatibilityFlags,
};
