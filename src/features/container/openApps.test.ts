import { describe, expect, it } from "vitest";
import { tabViewId } from "../content/phoneTabs";
import type { ViewInfo } from "../content/types";
import { openApps } from "./openApps";

const ZONE = "did:web:zone.example";
const view = (id: string, app: string, lastActive: number, zone = ZONE): ViewInfo => ({
    id,
    account: "alice",
    zone,
    app,
    appInstance: app,
    windowPath: "",
    path: null,
    title: app,
    lastActive,
    focused: false,
    minimized: false,
});

describe("openApps", () => {
    it("lists the Zone's apps, the last used first, without Home's desktop", () => {
        const views = [
            view(tabViewId(ZONE, "desktop"), "desktop", 9),
            view(tabViewId(ZONE, "messagehub"), "messagehub", 2),
            view("settings-view", "settings", 5),
            view("other-zone", "files", 7, "did:web:other.example"),
        ];
        expect(openApps(views, ZONE).map((entry) => entry.app)).toEqual(["settings", "messagehub"]);
    });
});
