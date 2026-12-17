import * as React from 'react';
import { Image } from 'expo-image';
import { useUnistyles } from 'react-native-unistyles';

import { harnessMark } from '@/utils/harnessIcon';

interface HarnessIconProps {
    flavor?: string | null;
    size?: number;
    muted?: boolean;
    testID?: string;
}

/** The harness mark shown beside a chat title; always visible, independent of avatar settings. */
export const HarnessIcon = React.memo(({ flavor, size = 14, muted = false, testID }: HarnessIconProps) => {
    const { theme } = useUnistyles();
    const mark = harnessMark(flavor);
    if (!mark) return null;
    return (
        <Image
            testID={testID ?? `session-harness-${mark.effectiveFlavor}`}
            source={mark.icon}
            style={{ width: size, height: size, opacity: muted ? 0.55 : 1 }}
            contentFit="contain"
            tintColor={mark.tinted ? (muted ? theme.colors.textSecondary : theme.colors.text) : undefined}
        />
    );
});
