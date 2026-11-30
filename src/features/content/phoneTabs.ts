// The tabs of a phone's navigation that show a Zone page: Home (the Zone's desktop, `/`), messages and
// the feed. Their view is the app's main window: an icon, a notification or a link that opens the app
// comes to the same one (TODO Q15).
import type { HeaderState } from "buckyos/app-frame";
import { appWindowId, parseAppWindowId } from "buckyos/open-app";

export type PhoneTab = "desktop" | "messagehub" | "homestation";

export const PHONE_TABS: readonly PhoneTab[] = ["desktop", "messagehub", "homestation"];

/** The tab a view belongs to; null for an app's own container. */
export function tabOfView(viewId: string): PhoneTab | null {
    const parts = parseAppWindowId(viewId);
    if (!parts || parts.windowPath !== "") return null;
    return PHONE_TABS.find((tab) => tab === parts.appInstance) ?? null;
}

export function tabViewId(zone: string, tab: PhoneTab): string {
    return appWindowId(zone, tab, "");
}

/** Message Hub went past its list (a conversation, what opens over it: its header has Back): the navigation steps
 * aside, and the page gets the bottom of the screen for its composer. Back on the list, the navigation returns. */
export function navStepsAside(tab: PhoneTab | null, header: HeaderState | undefined): boolean {
    return tab === "messagehub" && header?.back === true;
}
