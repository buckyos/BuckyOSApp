import type { ViewInfo } from "../content/types";
import { tabOfView } from "../content/phoneTabs";

/** The open apps of a Zone, the last used first: the tabs' views among them, but not Home's (the desktop),
 * which the drawer has as Home. */
export function openApps(views: readonly ViewInfo[], zone: string): ViewInfo[] {
    return views.filter((view) => view.zone === zone && tabOfView(view.id) !== "desktop").sort((left, right) => right.lastActive - left.lastActive);
}
