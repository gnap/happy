import * as React from 'react';
import type { ScrollView } from 'react-native';
import { sessionFileLineScrollOffset } from '@/utils/sessionFileLinks';

/**
 * Keep a file viewer's scroll view focused on the line a `path:line` reference
 * named. The source rows are fixed-height, so the target is computed from the
 * line number and the content's top padding rather than measured; a line is
 * placed two rows below the top, as the official iOS and Android viewers do.
 *
 * Returns the ref to attach to the vertical ScrollView. The ref scrolls once
 * per `(line, contentKey)` pair, so a re-render or a wrap toggle does not yank
 * the reader back after they scroll away.
 */
export function useFileLineScroll(options: {
    line: number | undefined;
    ready: boolean;
    contentKey: string;
    contentTop?: number;
    lineHeight?: number;
}): React.RefObject<ScrollView | null> {
    const scrollRef = React.useRef<ScrollView>(null);
    const lastKey = React.useRef<string | null>(null);
    const { line, ready, contentKey, contentTop = 16, lineHeight = 20 } = options;

    React.useEffect(() => {
        if (!line || line <= 0 || !ready) {
            return;
        }
        const key = `${line}\u0000${contentKey}`;
        if (lastKey.current === key) {
            return;
        }
        lastKey.current = key;
        const y = sessionFileLineScrollOffset(line, contentTop, lineHeight);
        const timer = setTimeout(() => {
            scrollRef.current?.scrollTo({ y, animated: false });
        }, 0);
        return () => clearTimeout(timer);
    }, [line, ready, contentKey, contentTop, lineHeight]);

    return scrollRef;
}
