import React from 'react';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

export type UsageTone = 'ample' | 'low' | 'critical';

/** Matches the native menu ring: yellow under 25% left, red under 10% or while blocked. */
export function usageTone(left: number, blocked = false): UsageTone {
    if (blocked || left < 10) return 'critical';
    return left < 25 ? 'low' : 'ample';
}

const STROKE = 2;

const styles = StyleSheet.create(() => ({
    box: {
        flexShrink: 0,
    },
}));

export const UsageRing = React.memo(function UsageRing(props: {
    left?: number;
    tone?: UsageTone;
    size?: number;
}) {
    const { theme } = useUnistyles();
    const size = props.size ?? 12;
    const left = props.left === undefined ? undefined : Math.max(0, Math.min(100, props.left));
    const tone = props.tone ?? 'ample';
    const radius = (size - STROKE) / 2;
    const circumference = 2 * Math.PI * radius;
    const center = size / 2;

    const trackColor = tone === 'critical' && left === 0
        ? theme.colors.warningCritical
        : theme.colors.surfaceSelected;
    const arcColor = tone === 'critical'
        ? theme.colors.warningCritical
        : tone === 'low'
            ? theme.colors.box.warning.text
            : theme.colors.textSecondary;

    return (
        <View style={[styles.box, { width: size, height: size }]}>
            <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
                <Circle
                    cx={center}
                    cy={center}
                    r={radius}
                    fill="none"
                    stroke={trackColor}
                    strokeWidth={STROKE}
                />
                {left !== undefined && left > 0 ? (
                    <Circle
                        cx={center}
                        cy={center}
                        r={radius}
                        fill="none"
                        stroke={arcColor}
                        strokeWidth={STROKE}
                        strokeDasharray={`${circumference} ${circumference}`}
                        strokeDashoffset={circumference * (1 - left / 100)}
                        strokeLinecap={left < 100 ? 'round' : 'butt'}
                        transform={`rotate(-90 ${center} ${center})`}
                    />
                ) : null}
            </Svg>
        </View>
    );
});
