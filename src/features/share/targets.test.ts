import { beforeEach, describe, expect, it, vi } from "vitest";
import { PLACE_SCHEMA, type ContentRegistry } from "buckyos/content";
import type { WorkspaceAppItem } from "@buckyos/desktop-shared/workspaceApps";
import { buildCatalog } from "../apps/catalog";
import { sharedItems } from "./content";
import { markUsed, shareTargets, shownTargets, usedTargets } from "./targets";

const zone = { did: "did:bns:bob", host: "bob.example" };
const system = {
    version: 1,
    apps: ["messagehub", "homestation", "files", "aiworkspace"].map((id) => ({ id, names: { en: id }, path: `/${id}`, window: { instance: "single" } })),
};
const installed = [
    { app_id: "editor", app_instance_id: "editor@bob", runtime_type: "web", show_name: "Editor", web_hosts: ["editor"], enable: true, app_icon_url: null, window: { instance: "multi" } },
];
const builtin = (handler_id: string, target: string, selectors: object[], priority: number) => ({
    provider: "system" as const, handler_id, handler_version: 1, selectors, enabled: true,
    intents: { share: { entry: { type: "builtin" as const, target }, window: "reuse" as const, multiSource: true, priority } },
});
const media = { mime: ["text/plain", "text/uri-list", "image/*", "video/*", "audio/*"] };
const file = { objType: "cyfile" };
const registry: ContentRegistry = {
    schema_version: 1,
    handlers: {
        "system#share-message": builtin("share-message", "messagehub", [media, file, { mime: "*/*" }], 90),
        "system#share-post": builtin("share-post", "homestation", [media], 85),
        "system#share-save": builtin("share-save", "files", [file], 80),
        "system#share-aiws": builtin("share-aiws", "aiworkspace", [file], 75),
        "editor@bob#share-text": {
            provider: "app", app_instance_id: "editor@bob", handler_id: "share-text", handler_version: 1, enabled: true,
            selectors: [{ mime: ["text/plain", "text/markdown"] }],
            intents: { share: { entry: { type: "web", path: "/share" }, window: "new" } },
        },
    },
};
const defaults = { schema_version: 1 as const, defaults: {}, disabled: [] as string[] };
const place = { id: "place", title: "Add to places", selectors: [{ schema: PLACE_SCHEMA }], to: "table" as const };
const photos = { id: "photos", title: "Upload to photos", selectors: [{ mime: ["image/*", "video/*"] }], to: "directory" as const };
const trip = (id: string, patch: Partial<WorkspaceAppItem> = {}): WorkspaceAppItem => ({
    workspace_id: `ws_2612${id}`, title: `Trip ${id}`, owner_principal: "bob", share_targets: [place, photos], opened_at: null, ...patch,
});

const catalog = (workspaces: WorkspaceAppItem[] = []) =>
    buildCatalog(zone, installed as never, system, { formFactor: "mobile", isAdmin: false }, 0, { local: workspaces });
const targets = (news: { text?: string; files?: string[] }, workspaces: WorkspaceAppItem[] = [], options = {}, disabled: string[] = []) =>
    shareTargets(
        catalog(workspaces),
        { registry, defaults: { ...defaults, disabled } },
        sharedItems({ id: "s", state: "ready", text: news.text, files: news.files?.map((mime, index) => ({ name: `f${index}`, mime, size: 1 })) }),
        { userId: "bob", ...options }
    );
const keys = (...args: Parameters<typeof targets>) => targets(...args).map((target) => target.key);

const PLACE = "Machu Picchu\nhttps://maps.app.goo.gl/abc";

describe("where a share can go", () => {
    it("a text goes to the apps that say they take it, a picture does not go to a text editor", () => {
        expect(keys({ text: "hello" })).toEqual(["system#share-message", "system#share-post", "editor@bob#share-text"]);
        expect(keys({ files: ["image/jpeg"] })).toEqual(["system#share-message", "system#share-post", "system#share-save", "system#share-aiws"]);
        expect(keys({ files: ["application/pdf"] })).toEqual(["system#share-message", "system#share-save", "system#share-aiws"]);
        const editor = targets({ text: "hello" })[2];
        expect(editor).toMatchObject({ handlerId: "share-text", path: "/share", newWindow: true, app: { instance: "editor@bob" } });
    });

    it("a workspace registered for places comes before the apps that take any link", () => {
        const found = targets({ text: PLACE }, [trip("a0b3")]);
        expect(found.map((target) => target.key)).toEqual(["aiws-2612a0b3#place", "system#share-message", "system#share-post"]);
        expect(found[0]).toMatchObject({ handlerId: "place", title: "Add to places", app: { id: "aiws-2612a0b3", share: { title: "Trip a0b3" } } });
        expect(keys({ text: "https://example.com" }, [trip("a0b3")])).toEqual(["system#share-message", "system#share-post"]);
    });

    it("several items only go where several are taken", () => {
        const images = { files: ["image/jpeg", "image/png"] };
        expect(keys(images, [trip("a0b3")])).toContain("aiws-2612a0b3#photos");
        expect(keys(images, [trip("a0b3", { share_targets: [{ ...photos, to: "table" }] })])).not.toContain("aiws-2612a0b3#photos");
        expect(keys({ files: ["image/jpeg", "application/pdf"] }, [trip("a0b3")])).not.toContain("aiws-2612a0b3#photos");
    });

    it("workspaces that are not registered, or not the user's to add to, are not there; hidden ones neither", () => {
        expect(keys({ text: PLACE }, [trip("a0b3", { share_targets: [] }), trip("k8r2", { share_targets: undefined })])).not.toContain("aiws-2612a0b3#place");
        expect(keys({ text: PLACE }, [trip("a0b3")], {}, ["aiws-2612a0b3#place", "system#share-post"])).toEqual(["system#share-message"]);
    });

    it("of those that fit equally the one used last comes first, then the workspace opened last", () => {
        const opened = [trip("a0b3", { opened_at: "2026-12-01T00:00:00Z" }), trip("k8r2", { opened_at: "2026-12-10T00:00:00Z" }), trip("zzzz")];
        const order = (used: Record<string, number>) => keys({ text: PLACE }, opened, { usedAt: (key: string) => used[key] ?? 0 });
        expect(order({}).slice(0, 3)).toEqual(["aiws-2612k8r2#place", "aiws-2612a0b3#place", "aiws-2612zzzz#place"]);
        expect(order({ "aiws-2612zzzz#place": 5, "system#share-post": 9 })).toEqual([
            "aiws-2612zzzz#place", "aiws-2612k8r2#place", "aiws-2612a0b3#place", "system#share-post", "system#share-message",
        ]);
    });

    it("three workspaces are shown at first", () => {
        const found = targets({ text: PLACE }, ["a0b3", "k8r2", "zzzz", "yyyy", "xxxx"].map((id) => trip(id)));
        expect(found.filter((target) => target.app?.workspace)).toHaveLength(5);
        const shown = shownTargets(found);
        expect(shown.filter((target) => target.app?.workspace)).toHaveLength(3);
        expect(shown.map((target) => target.key)).toContain("system#share-message");
    });

    it("workspaces of the same name say whose they are, or which", () => {
        const apart = (workspaces: WorkspaceAppItem[]) => targets({ text: PLACE }, workspaces).filter((target) => target.app?.workspace).map((target) => target.apart);
        expect(apart([trip("a0b3", { title: "Trip" }), trip("k8r2", { title: "Trip", owner_principal: "carol" }), trip("zzzz")])).toEqual(["bob", "carol", undefined]);
        expect(apart([trip("a0b3", { title: "Trip" }), trip("k8r2", { title: "Trip" })])).toEqual(["bob · aiws-2612a0b3", "bob · aiws-2612k8r2"]);
    });

    it("there are none while the Zone has not said what its apps take", () => {
        expect(shareTargets(catalog([trip("a0b3")]), null, sharedItems({ id: "s", state: "ready", text: PLACE }))).toEqual([]);
    });
});

describe("what was used before", () => {
    beforeEach(() => {
        const store = new Map<string, string>();
        vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
    });

    it("is remembered for each Zone", () => {
        markUsed("did:bns:bob", "system#share-post");
        expect(usedTargets("did:bns:bob")("system#share-post")).toBeGreaterThan(0);
        expect(usedTargets("did:bns:carol")("system#share-post")).toBe(0);
    });

    it("does not grow without end", () => {
        for (let index = 0; index < 130; index += 1) markUsed("z", `k${index}`);
        expect(Object.keys(JSON.parse(localStorage.getItem("buckyos.share.used")!))).toHaveLength(100);
    });
});
