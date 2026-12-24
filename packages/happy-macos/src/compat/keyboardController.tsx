import React from 'react';
import { View } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';

export function KeyboardProvider({ children }: { children: React.ReactNode }) {
    return React.createElement(React.Fragment, null, children);
}

export const KeyboardAvoidingView = React.forwardRef(function KeyboardAvoidingView(
    props: any,
    ref: any,
) {
    const { behavior, contentContainerStyle, keyboardVerticalOffset, ...rest } = props;
    return React.createElement(View, { ...rest, ref });
});

export const KeyboardStickyView = React.forwardRef(function KeyboardStickyView(
    props: any,
    ref: any,
) {
    const { offset, ...rest } = props;
    return React.createElement(View, { ...rest, ref });
});

export function useKeyboardState() {
    return React.useMemo(
        () => ({
            isVisible: false,
            height: 0,
            screenY: 0,
            target: 0,
            duration: 0,
            easing: 'linear',
            progress: 0,
        }),
        [],
    );
}

export function useKeyboardHandler(_handlers?: unknown): void {}

export function useReanimatedKeyboardAnimation() {
    const height = useSharedValue(0);
    const progress = useSharedValue(0);
    return { height, progress };
}

export const KeyboardController = {
    dismiss: () => {},
    setInputMode: () => {},
    setDefaultMode: () => {},
    addListener: () => ({ remove: () => {} }),
};

export default {
    KeyboardProvider,
    KeyboardAvoidingView,
    KeyboardStickyView,
    useKeyboardState,
    useKeyboardHandler,
    useReanimatedKeyboardAnimation,
    KeyboardController,
};
