import { describe, expect, it } from "vitest";
import { appWindowId } from "buckyos/open-app";
import { navStepsAside, tabOfView, tabViewId } from "./phoneTabs";

describe("the tabs of the phone that show a Zone page", () => {
    it("own the app's main window and nothing else", () => {
        expect(tabOfView(tabViewId("did:bns:a", "messagehub"))).toBe("messagehub");
        expect(tabOfView(tabViewId("did:bns:b", "homestation"))).toBe("homestation");
        expect(tabOfView(appWindowId("did:bns:a", "messagehub", "extra"))).toBeNull();
        expect(tabOfView(appWindowId("did:bns:a", "files", ""))).toBeNull();
        expect(tabOfView(appWindowId("did:bns:a", "messagehub@bob", ""))).toBeNull();
        expect(tabOfView("not an id")).toBeNull();
    });
});

describe("the navigation stepping aside", () => {
    it("does so while a tab's page is past its root (a conversation, a feed detail), and only then", () => {
        expect(navStepsAside("messagehub", { back: true })).toBe(true);
        expect(navStepsAside("homestation", { back: true })).toBe(true);
        expect(navStepsAside("messagehub", { back: false })).toBe(false);
        expect(navStepsAside("homestation", {})).toBe(false);
        expect(navStepsAside("messagehub", undefined)).toBe(false);
        expect(navStepsAside(null, { back: true })).toBe(false);
    });
});
