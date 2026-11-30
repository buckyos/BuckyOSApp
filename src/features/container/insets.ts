// The phone's system bars in CSS px (`--mobile-system-top/bottom` are expressions of env() and the
// insets Android injects): what a content view's page is told it is covered by.
import React from "react";
import { INSETS_EVENT } from "../../utils/platform";

function measure(variable: string): number {
    const probe = document.createElement("div");
    probe.style.cssText = `position:fixed;left:0;top:0;width:0;height:var(${variable});visibility:hidden;pointer-events:none;`;
    document.body.appendChild(probe);
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    return Math.round(height);
}

export function useSystemInset(side: "top" | "bottom"): number {
    const variable = side === "top" ? "--mobile-system-top" : "--mobile-system-bottom";
    const [value, setValue] = React.useState(() => measure(variable));
    React.useEffect(() => {
        const update = () => setValue(measure(variable));
        update();
        window.addEventListener("resize", update);
        window.addEventListener(INSETS_EVENT, update);
        return () => {
            window.removeEventListener("resize", update);
            window.removeEventListener(INSETS_EVENT, update);
        };
    }, [variable]);
    return value;
}

/** The keyboard is up, for this page or for a content view (`--content-keyboard-inset-bottom`, iOS; Android tells both). */
export function useKeyboardOpen(): boolean {
    const read = () => {
        const style = getComputedStyle(document.documentElement);
        const px = (name: string) => Number.parseFloat(style.getPropertyValue(name)) || 0;
        return px("--keyboard-inset-bottom") > 0 || px("--content-keyboard-inset-bottom") > 0;
    };
    const [open, setOpen] = React.useState(read);
    React.useEffect(() => {
        const update = () => setOpen(read());
        window.addEventListener(INSETS_EVENT, update);
        return () => window.removeEventListener(INSETS_EVENT, update);
    }, []);
    return open;
}
