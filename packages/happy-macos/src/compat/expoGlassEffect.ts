import React from 'react';
import { View } from 'react-native';

export function isLiquidGlassAvailable(): boolean {
    return false;
}

export function isGlassEffectAPIAvailable(): boolean {
    return false;
}

export function GlassView(props: any) {
    const { children, glassEffectStyle, tintColor, isInteractive, colorScheme, ...rest } = props;
    return React.createElement(View, rest, children);
}

export function GlassContainer(props: any) {
    const { children, spacing, ...rest } = props;
    return React.createElement(View, rest, children);
}

export default { GlassView, GlassContainer, isLiquidGlassAvailable, isGlassEffectAPIAvailable };
