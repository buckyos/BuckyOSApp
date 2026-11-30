// Whether the phone's system drawer is out: the avatar of any title row opens it.
import React from "react";

let open = false;
const listeners = new Set<() => void>();
const set = (next: boolean) => {
    if (open === next) return;
    open = next;
    listeners.forEach((listener) => listener());
};

export const systemDrawer = {
    open: () => set(true),
    close: () => set(false),
    subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    },
    isOpen: () => open,
};

export function useSystemDrawer(): boolean {
    return React.useSyncExternalStore(systemDrawer.subscribe, systemDrawer.isOpen);
}
