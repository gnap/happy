import * as React from 'react';
import { AccessibilityInfo } from 'react-native';

/**
 * Whether the system asks for less transparency. Glass must fall back to the
 * tonal surface instead of ignoring the setting.
 *
 * The initial read is async; the listener keeps it current while a chat is open.
 */
export function useReduceTransparency(): boolean {
    const [enabled, setEnabled] = React.useState(false);

    React.useEffect(() => {
        let mounted = true;
        const api = AccessibilityInfo as unknown as {
            isReduceTransparencyEnabled?: () => Promise<boolean>;
            addEventListener?: (
                event: 'reduceTransparencyChanged',
                listener: (value: boolean) => void,
            ) => { remove: () => void } | undefined;
        };

        if (typeof api.isReduceTransparencyEnabled === 'function') {
            api.isReduceTransparencyEnabled()
                .then((value) => {
                    if (mounted) {
                        setEnabled(value);
                    }
                })
                .catch(() => {
                    // A platform without the API keeps the default (transparency allowed).
                });
        }

        const subscription = typeof api.addEventListener === 'function'
            ? api.addEventListener('reduceTransparencyChanged', setEnabled)
            : undefined;

        return () => {
            mounted = false;
            subscription?.remove();
        };
    }, []);

    return enabled;
}
