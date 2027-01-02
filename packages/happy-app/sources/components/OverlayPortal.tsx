import * as React from 'react';
import { StyleSheet, View } from 'react-native';

/**
 * A minimal root-level overlay host.
 *
 * react-native-macos' new architecture build does not implement `Modal`
 * (`RCTModalHostView` fails to create a native node), so macOS renders modal
 * content through `PlatformModal` -> `OverlayPortal` instead. Entries live in a
 * small external store and are mounted at the root above navigation, so
 * menus/modals keep window coordinates and are not clipped by their launcher's
 * layout.
 */

type OverlayEntry = {
    id: number;
    node: React.ReactNode;
};

let nextEntryId = 1;
let entries: OverlayEntry[] = [];
const listeners = new Set<() => void>();

function emit(): void {
    for (const listener of listeners) {
        listener();
    }
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot(): OverlayEntry[] {
    return entries;
}

function setEntry(id: number, node: React.ReactNode): void {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index === -1) {
        entries = [...entries, { id, node }];
    } else {
        entries = entries.map((entry) => (entry.id === id ? { id, node } : entry));
    }
    emit();
}

function removeEntry(id: number): void {
    if (!entries.some((entry) => entry.id === id)) {
        return;
    }
    entries = entries.filter((entry) => entry.id !== id);
    emit();
}

export const OverlayPortal = React.memo(function OverlayPortal({ children }: { children: React.ReactNode }) {
    const idRef = React.useRef<number | null>(null);
    if (idRef.current === null) {
        idRef.current = nextEntryId++;
    }
    const id = idRef.current;

    React.useLayoutEffect(() => {
        setEntry(id, children);
    }, [id, children]);

    React.useLayoutEffect(() => {
        return () => {
            removeEntry(id);
        };
    }, [id]);

    return null;
});

export const OverlayHost = React.memo(function OverlayHost() {
    const current = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    if (current.length === 0) {
        return null;
    }
    return (
        <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
            {current.map((entry) => (
                <View key={entry.id} style={StyleSheet.absoluteFill}>
                    {entry.node}
                </View>
            ))}
        </View>
    );
});
