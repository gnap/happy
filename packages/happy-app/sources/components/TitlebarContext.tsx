import * as React from 'react';

export interface TitlebarContextValue {
    /** Whether the current window actually renders a titlebar slot (macOS hidden-titlebar window). */
    isAvailable: boolean;
    /**
     * Publish a tab strip (or any other React node) for the titlebar; null clears it.
     * Ownership prevents a screen losing focus from clearing a newer screen's tabs.
     */
    setTabs: (owner: symbol, content: React.ReactNode | null) => void;
    /** Publish controls for the right end of the titlebar. */
    setActions: (owner: symbol, content: React.ReactNode | null) => void;
}

const TitlebarContext = React.createContext<TitlebarContextValue | null>(null);

export const TitlebarProvider = TitlebarContext.Provider;

export function useTitlebar(): TitlebarContextValue | null {
    return React.useContext(TitlebarContext);
}

const NOOP = (_owner: symbol, _content: React.ReactNode | null) => undefined;

/**
 * Host state for the window titlebar slots (chat tabs + right actions). Only macOS with the
 * hidden-titlebar chrome exposes the slots; everywhere else screens keep their inline controls.
 */
export function useTitlebarHost(isAvailable: boolean) {
    const [tabs, setTabsState] = React.useState<React.ReactNode>(null);
    const [actions, setActionsState] = React.useState<React.ReactNode>(null);
    const tabsOwnerRef = React.useRef<symbol | null>(null);
    const actionsOwnerRef = React.useRef<symbol | null>(null);

    const setTabs = React.useCallback((owner: symbol, next: React.ReactNode | null) => {
        if (next === null) {
            if (tabsOwnerRef.current !== owner) return;
            tabsOwnerRef.current = null;
            setTabsState(null);
            return;
        }
        tabsOwnerRef.current = owner;
        setTabsState(next);
    }, []);

    const setActions = React.useCallback((owner: symbol, next: React.ReactNode | null) => {
        if (next === null) {
            if (actionsOwnerRef.current !== owner) return;
            actionsOwnerRef.current = null;
            setActionsState(null);
            return;
        }
        actionsOwnerRef.current = owner;
        setActionsState(next);
    }, []);

    React.useEffect(() => {
        if (!isAvailable) {
            tabsOwnerRef.current = null;
            actionsOwnerRef.current = null;
            setTabsState(null);
            setActionsState(null);
        }
    }, [isAvailable]);

    const value = React.useMemo<TitlebarContextValue>(() => ({
        isAvailable,
        setTabs: isAvailable ? setTabs : NOOP,
        setActions: isAvailable ? setActions : NOOP,
    }), [isAvailable, setTabs, setActions]);

    return {
        tabs: isAvailable ? tabs : null,
        actions: isAvailable ? actions : null,
        value,
    };
}
