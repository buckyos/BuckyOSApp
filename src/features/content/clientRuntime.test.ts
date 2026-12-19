import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { ZoneView } from "../zone/types";
import { ClientRuntime } from "./clientRuntime";

const listeners = new Map<string, (event: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
    listen: async (event: string, handle: (event: { payload: unknown }) => void) => {
        listeners.set(event, handle);
        return () => listeners.delete(event);
    },
}));
vi.mock("../../utils/platform", () => ({ isMobileShell: () => false, isIosShell: () => false }));
vi.mock("../../theme", () => ({ getTheme: () => "light" }));

const alice: ZoneView = {
    host: "alice.web3.buckyos.ai",
    did: "did:bns:alice",
    name: null,
    icon: null,
    accent: null,
    source: "owner",
    signed_out: true,
    notify: true,
    session: { state: "signed_out", username: null, identity: null, reason: null },
    line: null,
    route: { mode: "auto" },
};
const bob = { ...alice, host: "bob.web3.buckyos.ai", did: "did:bns:bob" };
const link = "buckyos://owner.reset?v=1&zone=alice.web3.buckyos.ai";

describe("owner reset navigation", () => {
    afterEach(() => vi.restoreAllMocks());
    it("only displays the listed owner's dialog even when signed out, on replay and on dismissal", async () => {
        const runtime = new ClientRuntime();
        runtime.setZones([bob, alice]);
        await runtime.openLink(link);
        await runtime.openLink(link);
        expect(runtime.getSnapshot().resetOwner).toBe(alice.did);
        expect(runtime.getSnapshot().signIn).toBeNull();
        runtime.dismissReset();
        expect(runtime.getSnapshot().resetOwner).toBeUndefined();
        expect(invoke).not.toHaveBeenCalled();
    });

    it("never substitutes another owned Zone when Alice is a manual entry", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const runtime = new ClientRuntime();
        runtime.setZones([bob, { ...alice, source: "manual" }]);
        await runtime.openLink(link);
        expect(runtime.getSnapshot().failure?.reason).toBe("not_owner");
        expect(runtime.getSnapshot().resetOwner).toBeUndefined();
        expect(invoke).not.toHaveBeenCalled();
    });
});

describe("a start with views already there", () => {
    afterEach(() => vi.mocked(invoke).mockReset());

    it("connects with their pages again, which said hello to the client's page before this one", async () => {
        const frame = (type: string, payload: unknown) => ({ protocol: "buckyos.app-frame", version: 1, type, payload });
        const tell = (view: string, message: unknown) => listeners.get("content://frame")!({ payload: { view, message } });
        const home = { id: "home", account: "me", zone: alice.did, app: "desktop", appInstance: "desktop", windowPath: "", path: "/", title: "", lastActive: 1, focused: true, minimized: false };
        const files = { ...home, id: "files", app: "files", appInstance: "files", focused: false };
        vi.mocked(invoke).mockImplementation(async (command) => (command === "content_list" ? [home, files] : undefined));
        const runtime = new ClientRuntime();
        await runtime.start();
        const emitted = () =>
            vi.mocked(invoke).mock.calls.filter(([command]) => command === "content_emit").map(([, args]) => args as { id: string; event: string; payload: { type: string } | null });
        expect(emitted().map(({ id, event }) => [id, event])).toEqual([["home", "frame.hello"], ["files", "frame.hello"]]);
        // Until then the page is not heard.
        tell("home", frame("header.set", { search: { placeholder: "Search" } }));
        expect(runtime.getSnapshot().headers).toEqual({});
        tell("home", frame("frame.hello", { nonce: "n1", appCapabilities: [] }));
        await vi.waitFor(() => expect(emitted().slice(2).map(({ id, payload }) => [id, payload?.type])).toEqual([["home", "frame.init"], ["home", "frame.focusChanged"]]));
        tell("home", frame("header.set", { search: { placeholder: "Search" } }));
        expect(runtime.getSnapshot().headers).toEqual({ home: { search: { placeholder: "Search" } } });
    });
});

describe("the bridge of a view's page", () => {
    const run = (window: object) => new Function("window", "document", readFileSync("public/bucky-api.js", "utf8"))(window, {});

    it("says the page's hello again when the client asks, and nothing for a page that said none", () => {
        const sent: { name: string; payload: unknown }[] = [];
        const page = {
            __BUCKY_ENV__: { container: "mobile-app" },
            __buckyPort: { postMessage: (text: string) => sent.push(JSON.parse(text)) },
            addEventListener: () => undefined,
        } as Record<string, any>;
        page.top = page;
        run(page);
        page.__buckyEmit("frame.hello", null);
        expect(sent).toEqual([]);
        const hello = { type: "frame.hello", payload: { nonce: "n1" } };
        void page.BuckyApi.call("frame.post", hello);
        void page.BuckyApi.call("frame.post", { type: "header.set", payload: {} });
        page.__buckyEmit("frame.hello", null);
        expect(sent.map(({ name, payload }) => [name, payload])).toEqual([["frame.post", hello], ["frame.post", { type: "header.set", payload: {} }], ["frame.post", hello]]);
    });
});
