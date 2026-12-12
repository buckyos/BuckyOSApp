import { describe, expect, it } from "vitest";
import { formatAppOpenUrl } from "buckyos/open-app";
import { readLink, zoneOfHost } from "./openUrl";

const zones = [
    { did: "did:web:example.org", host: "example.org" },
    { did: "did:web:team.example.org", host: "team.example.org" },
];

describe("links", () => {
    it("belong to the Zone with the longest matching host", () => {
        expect(zoneOfHost(zones, "notes.team.example.org")?.did).toBe("did:web:team.example.org");
        expect(zoneOfHost(zones, "notes.example.org")?.did).toBe("did:web:example.org");
        expect(zoneOfHost(zones, "evilexample.org")).toBeUndefined();
    });

    it("to a page of a listed Zone stay a page", () => {
        expect(readLink("https://notes.example.org/a?b=1", zones)).toMatchObject({ kind: "page", zone: "did:web:example.org" });
        expect(readLink("https://evil.org/", zones)).toEqual({ kind: "unknown-zone" });
        expect(readLink("http://example.org/", zones)).toEqual({ kind: "unsupported" });
        expect(readLink("not a link", zones)).toEqual({ kind: "unsupported" });
    });

    it("to a Zone's own entries become requests", () => {
        expect(readLink("https://example.org/?open-app=files&path=%2Fapp%2Ffiles%2Fx", zones)).toEqual({
            kind: "app",
            request: { zone: "did:web:example.org", app: "files", path: "/app/files/x" },
        });
        expect(readLink("https://example.org/?open=cyfs%3A%2F%2F%2Fa.txt", zones)).toMatchObject({ kind: "content", zone: "did:web:example.org" });
        expect(readLink("https://example.org/", zones)).toMatchObject({ kind: "page" });
    });

    it("of the buckyos scheme open apps of listed Zones and nothing else", () => {
        const link = formatAppOpenUrl({ zoneHost: "team.example.org", app: "messagehub", path: "/?notify=1" });
        expect(readLink(link, zones)).toEqual({
            kind: "app",
            request: { zone: "did:web:team.example.org", app: "messagehub", path: "/?notify=1" },
        });
        expect(readLink(formatAppOpenUrl({ zoneHost: "other.org", app: "x" }), zones)).toEqual({ kind: "unknown-zone" });
        expect(readLink("buckyos://sign.payload?v=1&request_url=https%3A%2F%2Fa.b", zones)).toEqual({ kind: "unsupported" });
    });
});

import vectors from "buckyos/invoke-vectors";
import { jumpToInvoke } from "buckyos/invoke";

describe("external navigation", () => {
    const alice = { host: "alice.web3.buckyos.ai", did: "did:bns:alice" };
    const bob = { host: "bob.web3.buckyos.ai", did: "did:bns:bob" };
    it.each(vectors.valid)("matches %s", (jump, invoke, page) => {
        expect(jumpToInvoke(jump)).toBe(invoke);
        const publicLink = jump.startsWith("https://jump.buckyos.org/");
        const result = readLink(invoke, publicLink ? [alice] : [bob, alice, { host: "buckyos.ai", did: "did:web:buckyos.ai" }]);
        if (publicLink) expect(readLink(jump, [alice])).toEqual(result);
        if (invoke.includes("://owner.reset")) expect(result).toEqual({ kind: "reset-owner", zone: page.includes("sys.") ? "did:web:buckyos.ai" : alice.did });
        else if (invoke.includes("://app.open") && !page.startsWith("https://sys.")) {
            const params = new URL(invoke).searchParams;
            expect(result).toMatchObject({ kind: "app", request: { zone: alice.did, app: params.get("app"), path: params.get("path") } });
        }
        else {
            expect(result).toMatchObject({ kind: "registered", zone: alice.did });
            if (result.kind === "registered") expect(result.url.href).toBe(page);
        }
    });
    it.each(vectors.invalid)("refuses %s", (link) => {
        if (link.startsWith("https://")) expect(() => jumpToInvoke(link)).toThrow();
        else expect(readLink(link, [alice])).toEqual({ kind: "unsupported" });
    });
    it("does not guess a target or accept a suffix as a Zone", () => {
        const link = "https://jump.buckyos.org/go/app.install#v=1&zone=alice.web3.buckyos.ai&identifier=notes";
        expect(readLink(link, [])).toEqual({ kind: "unknown-zone" });
        expect(readLink(link, [bob, alice])).toMatchObject({ kind: "choose-zone", candidate: alice.did });
        expect(readLink("buckyos://owner.reset?v=1&zone=alice.web3.buckyos.ai", [bob])).toEqual({ kind: "unknown-zone" });
    });
});
