import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { ZoneView } from "../zone/types";
import { ClientRuntime } from "./clientRuntime";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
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
