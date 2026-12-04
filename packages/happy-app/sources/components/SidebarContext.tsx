import * as React from 'react';

interface SidebarContextValue {
    isCollapsed: boolean;
    setIsCollapsed: (value: boolean) => void;
    toggleSidebar: () => void;
    /** The reader's chosen width; null keeps the layout's own default. */
    width: number | null;
    setWidth: (value: number) => void;
}

const SidebarContext = React.createContext<SidebarContextValue | null>(null);

export const SidebarProvider = ({ children }: { children: React.ReactNode }) => {
    const [isCollapsed, setIsCollapsed] = React.useState(false);
    const [width, setWidth] = React.useState<number | null>(null);
    const toggleSidebar = React.useCallback(() => setIsCollapsed(v => !v), []);
    return (
        <SidebarContext.Provider value={{ isCollapsed, setIsCollapsed, toggleSidebar, width, setWidth }}>
            {children}
        </SidebarContext.Provider>
    );
};

export function useSidebar() {
    return React.useContext(SidebarContext);
}
