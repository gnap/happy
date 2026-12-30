import * as React from 'react';
import type { View } from 'react-native';
import { clearTitlebarInteractiveRects, setTitlebarInteractiveRects } from '@/utils/windowChrome';

/**
 * Registers a React control's window rectangle with the macOS titlebar drag monitor so clicks on
 * it reach the App instead of starting a window drag. Re-measure on layout and when `refreshKey`
 * changes (for example when the sidebar folds and the pane moves).
 */
export function useTitlebarInteractiveRect(
    active: boolean,
    ref: React.RefObject<View | null>,
    refreshKey?: unknown,
) {
    const owner = React.useState(() => Symbol('titlebar-interactive'))[0];
    const lastKey = React.useRef('');
    const generation = React.useRef(0);

    const publish = React.useCallback(() => {
        if (!active) return;
        const node = ref.current;
        if (!node) return;
        // `measureInWindow` is asynchronous. Overlapping layout/refresh measurements can resolve
        // out of order; only the latest request may publish, or a stale rect overwrites the move
        // that just happened and clicks fall through to a window drag.
        const requested = ++generation.current;
        node.measureInWindow((x, y, width, height) => {
            if (requested !== generation.current) return;
            const key = width > 0 && height > 0 ? `${x},${y},${width},${height}` : '';
            if (key === lastKey.current) return;
            lastKey.current = key;
            if (key) {
                setTitlebarInteractiveRects(owner, [{ x, y, width, height }]);
            } else {
                clearTitlebarInteractiveRects(owner);
            }
        });
    }, [active, owner, ref]);

    React.useLayoutEffect(() => {
        if (!active) return;
        publish();
        return () => {
            generation.current += 1;
            lastKey.current = '';
            clearTitlebarInteractiveRects(owner);
        };
    }, [active, owner, publish]);

    React.useEffect(() => {
        if (!active) return;
        const timer = setTimeout(publish, 32);
        return () => clearTimeout(timer);
    }, [active, publish, refreshKey]);

    return publish;
}
