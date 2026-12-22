import type { ReactNode } from 'react';

export type ContextActionAnchor = { x: number; y: number; width: number; height: number };

export type ContextActionItem =
    | {
        id: string;
        label: string;
        subtitle?: string;
        icon?: ReactNode;
        checked?: boolean;
        disabled?: boolean;
        destructive?: boolean;
        onSelect: () => void;
    }
    | { separator: true };

type MetricNode = {
    getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
};

/**
 * The pressed row, in window-content coordinates, for anchoring an action menu below it.
 *
 * Prefers the element rectangle (web/Tauri, where the responder event carries the node), and
 * falls back to pointer coordinates on native responders that carry no DOM node.
 */
export function contextActionAnchor(event: unknown): ContextActionAnchor | undefined {
    const candidate = event as {
        currentTarget?: MetricNode;
        target?: MetricNode;
        nativeEvent?: { target?: MetricNode; pageX?: number; pageY?: number };
    } | null;
    for (const node of [candidate?.currentTarget, candidate?.nativeEvent?.target, candidate?.target]) {
        const rect = node?.getBoundingClientRect?.();
        if (rect
            && Number.isFinite(rect.left)
            && Number.isFinite(rect.top)
            && Number.isFinite(rect.width)
            && Number.isFinite(rect.height)) {
            return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
        }
    }
    if (Number.isFinite(candidate?.nativeEvent?.pageX) && Number.isFinite(candidate?.nativeEvent?.pageY)) {
        return {
            x: candidate!.nativeEvent!.pageX as number,
            y: candidate!.nativeEvent!.pageY as number,
            width: 0,
            height: 0,
        };
    }
    return undefined;
}

export const CONTEXT_ACTION_MENU_WIDTH = 280;
export const CONTEXT_ACTION_MENU_PADDING_Y = 6;
export const CONTEXT_ACTION_MENU_SEPARATOR_HEIGHT = 18;
const ROW_HEIGHT = 48;
const ROW_HEIGHT_WITH_SUBTITLE = 64;
const EDGE_MARGIN = 12;
const TOP_PADDING = CONTEXT_ACTION_MENU_PADDING_Y;
const BOTTOM_PADDING = CONTEXT_ACTION_MENU_PADDING_Y;

export function contextActionRowHeight(item: Exclude<ContextActionItem, { separator: true }>): number {
    return item.subtitle ? ROW_HEIGHT_WITH_SUBTITLE : ROW_HEIGHT;
}

export function contextActionMenuHeight(items: readonly ContextActionItem[]): number {
    return TOP_PADDING + BOTTOM_PADDING + items.reduce(
        (total, item) => total + ('separator' in item ? CONTEXT_ACTION_MENU_SEPARATOR_HEIGHT : contextActionRowHeight(item)),
        0,
    );
}

/** Where the menu sits for a given anchor and viewport, preferring below the row. */
export function contextActionMenuLayout(
    anchor: ContextActionAnchor | undefined,
    viewport: { width: number; height: number },
    height: number,
): { left: number; top: number; width: number } {
    const width = Math.min(CONTEXT_ACTION_MENU_WIDTH, Math.max(0, viewport.width - EDGE_MARGIN * 2));
    const centerLeft = Math.max(EDGE_MARGIN, (viewport.width - width) / 2);
    if (!anchor) {
        return {
            left: centerLeft,
            top: Math.max(EDGE_MARGIN, (viewport.height - height) / 2),
            width,
        };
    }
    const left = Math.min(Math.max(EDGE_MARGIN, anchor.x), Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN));
    const below = anchor.y + anchor.height + 8;
    const top = below + height <= viewport.height - EDGE_MARGIN
        ? below
        : Math.max(EDGE_MARGIN, anchor.y - height - 8);
    return { left, top, width };
}
