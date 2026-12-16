import { isRunningInTauri } from '@/utils/platform';

/**
 * One entry in a desktop popup menu, drawn by the OS instead of the WebView.
 *
 * Only Tauri windows use this: the browser, iOS and Android keep their React
 * Native menus. A check item is an entry with `checked` set; a submenu carries
 * `submenu`; a separator is `{ separator: true }`.
 */
export type NativeMenuItem = {
    id?: string;
    label?: string;
    enabled?: boolean;
    checked?: boolean;
    separator?: boolean;
    submenu?: NativeMenuItem[];
    onSelect?: () => void;
};

export type NativeMenuPosition = { x: number; y: number };

type MetricNode = {
    getBoundingClientRect?: () => { left: number; bottom: number; top: number; height: number };
};

/**
 * Where a press happened, in window-content coordinates, so the native menu
 * opens under the control that was pressed rather than at a stale pointer
 * position (or the origin for a programmatic press). Returns undefined when
 * the event carries no geometry; the native menu then opens at the cursor.
 */
export function nativeMenuAnchor(event: unknown): NativeMenuPosition | undefined {
    const candidate = event as {
        currentTarget?: MetricNode;
        target?: MetricNode;
        nativeEvent?: { target?: MetricNode; pageX?: number; pageY?: number };
    } | null;
    for (const node of [candidate?.currentTarget, candidate?.nativeEvent?.target, candidate?.target]) {
        if (node && typeof node.getBoundingClientRect === 'function') {
            const rect = node.getBoundingClientRect();
            if (Number.isFinite(rect.left) && Number.isFinite(rect.bottom)) {
                return { x: rect.left, y: rect.bottom + 4 };
            }
        }
    }
    if (
        candidate?.nativeEvent
        && Number.isFinite(candidate.nativeEvent.pageX)
        && Number.isFinite(candidate.nativeEvent.pageY)
    ) {
        return {
            x: candidate.nativeEvent.pageX as number,
            y: candidate.nativeEvent.pageY as number,
        };
    }
    return undefined;
}

type RustMenuItem = Record<string, unknown>;

function toRustItem(item: NativeMenuItem, index: number, prefix: string): RustMenuItem {
    if (item.separator) {
        return { item: 'Separator' };
    }
    const id = item.id ?? `${prefix}-${index}`;
    const text = item.label ?? '';
    const enabled = item.enabled !== false;
    if (item.submenu) {
        return {
            id,
            text,
            enabled,
            items: item.submenu.map((child, childIndex) => toRustItem(child, childIndex, id)),
        };
    }
    const base: RustMenuItem = {
        id,
        text,
        enabled,
    };
    if (item.checked !== undefined) {
        base.checked = item.checked;
    }
    if (item.onSelect) {
        const onSelect = item.onSelect;
        base.action = () => { onSelect(); };
    }
    return base;
}

/**
 * Opens a native OS context menu, under `at` when given or at the current
 * pointer position otherwise.
 *
 * Returns false when the window is not a Tauri desktop window or the native
 * menu could not be created, so callers can fall back to their in-page menu.
 * On macOS the NSMenu tracking loop keeps the promise pending until the menu
 * closes.
 */
export async function showNativeMenu(
    items: readonly NativeMenuItem[],
    at?: NativeMenuPosition,
): Promise<boolean> {
    if (!isRunningInTauri()) {
        return false;
    }
    if (items.length === 0) {
        return true;
    }
    try {
        const [{ Menu }, { getCurrentWindow }, { LogicalPosition }] = await Promise.all([
            import('@tauri-apps/api/menu'),
            import('@tauri-apps/api/window'),
            import('@tauri-apps/api/dpi'),
        ]);
        const menu = await Menu.new({
            items: items.map((item, index) => toRustItem(item, index, 'menu')) as never,
        });
        // The popup promise resolves once the OS closes the menu; release the
        // resource after that, so a long-lived window does not keep one native
        // menu per opening in Tauri's resource table.
        const position = at ? new LogicalPosition(at.x, at.y) : undefined;
        await menu.popup(position, getCurrentWindow());
        await menu.close().catch(() => {});
        return true;
    } catch (error) {
        console.warn('[nativeMenu] native menu failed, falling back to the in-page menu', error);
        return false;
    }
}

/**
 * Opens a native menu on Tauri and runs `fallback` when the platform keeps its own
 * in-page menu (web, iOS, Android) or when the OS menu could not be created.
 */
export function showNativeMenuOrFallback(
    items: readonly NativeMenuItem[],
    at: NativeMenuPosition | undefined,
    fallback: () => void,
): void {
    void showNativeMenu(items, at).then((shown) => {
        if (!shown) {
            fallback();
        }
    });
}
