import React from "react";
import { isIosShell, isMobileShell } from "../../utils/platform";
import { backStack, overlays } from "./mobileViews";

/** The phone's back button while `active`; `handler` answers whether it did something (no answer: it did). */
export function useBack(active: boolean, handler: () => void | boolean | Promise<boolean>): void {
    const latest = React.useRef(handler);
    latest.current = handler;
    React.useEffect(() => {
        if (!active || !isMobileShell()) return;
        return backStack.push(async () => (await latest.current()) !== false);
    }, [active]);
}

/** Something drawn over everything: on a phone a content view below must not get the touches. */
export function useOverlay(active: boolean, onBack: () => void): void {
    React.useEffect(() => {
        if (!active || !isMobileShell()) return;
        return overlays.open();
    }, [active]);
    useBack(active, onBack);
}

/** An element over a content view that keeps its touches while the rest goes through. The element is the
 * ref's after each render: a component that stays may draw another one (another tag, or reused by React
 * for another part), and the one gone must not keep the place. */
export function useBlock(ref: React.RefObject<Element | null>, active = true): void {
    const blocked = React.useRef<{ element: Element; release: () => void } | null>(null);
    React.useEffect(() => {
        const element = active && isMobileShell() ? ref.current : null;
        if (blocked.current?.element === element) return;
        blocked.current?.release();
        blocked.current = null;
        if (!element) return;
        const release = overlays.block(element);
        const observer = new ResizeObserver(() => overlays.update());
        observer.observe(element);
        blocked.current = {
            element,
            release: () => {
                observer.disconnect();
                release();
            },
        };
    });
    React.useEffect(
        () => () => {
            blocked.current?.release();
            blocked.current = null;
        },
        []
    );
}

/** Glass under an element over a content view (iOS draws it natively: a CSS blur cannot see the view below).
 * `id` names the part; the element is the ref's after each render, as with `useBlock`. */
export function useGlass(ref: React.RefObject<Element | null>, id: string, active = true): void {
    const glass = React.useRef<{ element: Element; id: string; release: () => void } | null>(null);
    React.useEffect(() => {
        const element = active && isIosShell() ? ref.current : null;
        if (glass.current?.element === element && glass.current?.id === id) return;
        glass.current?.release();
        glass.current = null;
        if (!element) return;
        const release = overlays.glass(element, id);
        const observer = new ResizeObserver(() => overlays.update());
        observer.observe(element);
        glass.current = {
            element,
            id,
            release: () => {
                observer.disconnect();
                release();
            },
        };
    });
    React.useEffect(
        () => () => {
            glass.current?.release();
            glass.current = null;
        },
        []
    );
}

/** The fade under a title row over a content view (iOS draws it natively, below the glass of the row). The
 * element gives its place. */
export function useFade(ref: React.RefObject<Element | null>, active: boolean): void {
    React.useEffect(() => {
        if (!active || !ref.current || !isIosShell()) return;
        return overlays.fade(ref.current);
    }, [ref, active]);
}
