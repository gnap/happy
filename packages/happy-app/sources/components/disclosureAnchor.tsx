import * as React from 'react';

/**
 * A row that opens or folds content can ask the transcript list to hold its place while the
 * rows around it change height. The transcript owns the scroll position; the row only supplies
 * the node to keep steady and its top before the toggle.
 */
export type DisclosureAnchor = (node: unknown, top: number) => void;

export const DisclosureAnchorContext = React.createContext<DisclosureAnchor | undefined>(undefined);

export function useDisclosureAnchor(): DisclosureAnchor | undefined {
    return React.useContext(DisclosureAnchorContext);
}

type Measurable = {
    measureInWindow?: (callback: (x: number, y: number, width: number, height: number) => void) => void;
    isConnected?: boolean;
};

/**
 * Read a React Native view's visual top before changing transcript heights. Web reports it on
 * the next tick; a node that is already gone cannot hold a place, so callers toggle normally.
 */
export function measureDisclosureTop(node: unknown, callback: (top: number | null) => void): void {
    const measurable = node as Measurable | null | undefined;
    if (!measurable || typeof measurable.measureInWindow !== 'function') {
        callback(null);
        return;
    }
    if (measurable.isConnected === false) {
        callback(null);
        return;
    }
    measurable.measureInWindow((_x, y) => {
        callback(Number.isFinite(y) && (measurable.isConnected === undefined || measurable.isConnected !== false) ? y : null);
    });
}
