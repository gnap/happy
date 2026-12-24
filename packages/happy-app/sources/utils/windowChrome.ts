import * as React from 'react';
import { Platform, useWindowDimensions } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

export type WindowChromeMetrics = {
    /** Space occupied above the content view by the titlebar/traffic lights; zero in fullscreen or on other platforms. */
    titlebarHeight: number;
    /** Right edge of the native traffic lights in content coordinates, useful when drawing into the titlebar. */
    trafficLightRight: number;
    fullScreen: boolean;
};

const ZERO: WindowChromeMetrics = { titlebarHeight: 0, trafficLightRight: 0, fullScreen: false };

export type TitlebarInteractiveRect = {
    x: number;
    y: number;
    width: number;
    height: number;
};

type NativeWindowChromeModule = {
    getWindowChrome?: () => WindowChromeMetrics;
    setTitlebarInteractiveRects?: (json: string) => void;
};

let nativeModule: NativeWindowChromeModule | null | undefined;

function getNativeModule(): NativeWindowChromeModule | null {
    if (nativeModule !== undefined) {
        return nativeModule;
    }
    try {
        nativeModule = requireOptionalNativeModule<NativeWindowChromeModule>('HappyMacOSNative');
    } catch {
        nativeModule = null;
    }
    return nativeModule;
}

function readWindowChrome(): WindowChromeMetrics {
    if (Platform.OS !== 'macos') {
        return ZERO;
    }
    try {
        const value = getNativeModule()?.getWindowChrome?.();
        if (!value) {
            return ZERO;
        }
        return {
            titlebarHeight: Math.max(0, Number(value.titlebarHeight) || 0),
            trafficLightRight: Math.max(0, Number(value.trafficLightRight) || 0),
            fullScreen: Boolean(value.fullScreen),
        };
    } catch {
        return ZERO;
    }
}

function sameChrome(a: WindowChromeMetrics, b: WindowChromeMetrics): boolean {
    return a.titlebarHeight === b.titlebarHeight
        && a.trafficLightRight === b.trafficLightRight
        && a.fullScreen === b.fullScreen;
}

/**
 * Native window chrome geometry for the macOS AppKit host.
 *
 * The hidden-titlebar window extends the RN root under the traffic lights; this reports the real
 * titlebar height and traffic-light bounds so shared layout can reserve the same space natively
 * without hard-coding a macOS version's titlebar height. Re-reads when the window resizes or
 * enters/leaves fullscreen.
 */
export function useWindowChrome(): WindowChromeMetrics {
    const { width, height } = useWindowDimensions();
    const [chrome, setChrome] = React.useState<WindowChromeMetrics>(readWindowChrome);

    React.useEffect(() => {
        if (Platform.OS !== 'macos') {
            return;
        }
        let cancelled = false;
        const refresh = () => {
            if (cancelled) return;
            const next = readWindowChrome();
            setChrome((previous) => (sameChrome(previous, next) ? previous : next));
        };
        refresh();
        const retry = setTimeout(refresh, 120);
        return () => {
            cancelled = true;
            clearTimeout(retry);
        };
    }, [width, height]);

    return chrome;
}

const interactiveRectsByOwner = new Map<symbol, readonly TitlebarInteractiveRect[]>();

/**
 * Tell the macOS host which titlebar rectangles belong to React controls. Clicks inside these
 * rectangles reach the App instead of starting a native window drag.
 */
export function setTitlebarInteractiveRects(owner: symbol, rects: readonly TitlebarInteractiveRect[]): void {
    if (Platform.OS !== 'macos') {
        return;
    }
    if (rects.length === 0) {
        interactiveRectsByOwner.delete(owner);
    } else {
        interactiveRectsByOwner.set(owner, rects);
    }
    publishTitlebarInteractiveRects();
}

export function clearTitlebarInteractiveRects(owner: symbol): void {
    if (Platform.OS !== 'macos') {
        return;
    }
    if (interactiveRectsByOwner.delete(owner)) {
        publishTitlebarInteractiveRects();
    }
}

function publishTitlebarInteractiveRects(): void {
    const rects: TitlebarInteractiveRect[] = [];
    for (const owned of interactiveRectsByOwner.values()) {
        rects.push(...owned);
    }
    try {
        getNativeModule()?.setTitlebarInteractiveRects?.(JSON.stringify(rects));
    } catch {
        // The drag region is a convenience; never break rendering if the host is unavailable.
    }
}

/** Happy desktop's integrated title/navigation band height. */
export const MAC_TITLEBAR_BAND_HEIGHT = 40;

/** Leading inset for the window chrome controls: clear of traffic lights, 12pt in full screen. */
export function macTitlebarLeadingInset(chrome: WindowChromeMetrics): number {
    if (chrome.fullScreen) {
        return 12;
    }
    return chrome.trafficLightRight > 0 ? Math.max(12, chrome.trafficLightRight + 15) : 84;
}

/** Width of the collapsed reveal surface: toggle + compose + trailing padding. */
export function macCollapsedRevealWidth(chrome: WindowChromeMetrics): number {
    return macTitlebarLeadingInset(chrome) + 28 + 4 + 28 + 12;
}
