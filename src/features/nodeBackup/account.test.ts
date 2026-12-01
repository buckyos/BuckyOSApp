import { describe, expect, it } from "vitest";
import type { DidInfo } from "../did/types";
import { isOwner, matchAccount } from "./account";

const ALICE_X = "TFCczaH036J93MRNk0bMMy5zpAha29uNOO7WgcWnrWo";
const BOB_X = "Bob0000000000000000000000000000000000000000";

function identity(id: string, name: string, x: string, inDocument = x): DidInfo {
    return {
        id,
        nickname: name,
        btc_addresses: [],
        eth_addresses: [],
        bucky_wallets: [{ index: 0, did: `did:bns:${name}`, public_key: { kty: "OKP", crv: "Ed25519", x } }],
        owner_document: {
            "@context": [],
            id: `did:bns:${name}`,
            verificationMethod: [{ type: "Ed25519VerificationKey2020", id: "#main_key", controller: `did:bns:${name}`, publicKeyJwk: { kty: "OKP", crv: "Ed25519", x: inDocument } }],
            authentication: ["#main_key"],
            exp: 0,
            iat: 0,
            name,
            display_name: name,
            avatar: "dicebear:x",
            wallets: {},
        },
    };
}

const alice = identity("did:bk:1:a", "alice", ALICE_X);
const bob = identity("did:bk:1:b", "bob", BOB_X);
const aliceOwner = { did: "did:bns:alice", public_key: { kty: "OKP", crv: "Ed25519", x: ALICE_X } };

describe("whose backup it is", () => {
    it("is the active identity's when its DID and key are the owner's", () => {
        expect(matchAccount(aliceOwner, alice, [alice, bob])).toEqual({ kind: "match" });
    });

    it("asks to switch when another identity of the wallet is the owner", () => {
        expect(matchAccount(aliceOwner, bob, [alice, bob])).toEqual({ kind: "switch", identity: alice });
    });

    it("names the owner when nobody here is", () => {
        expect(matchAccount({ did: "did:bns:carol", public_key: { x: BOB_X } }, alice, [alice, bob])).toEqual({ kind: "foreign", owner: "did:bns:carol" });
        expect(matchAccount(aliceOwner, null, [])).toEqual({ kind: "foreign", owner: "did:bns:alice" });
    });

    it("needs the key as well as the name", () => {
        // the same name registered again with another key is someone else
        const renamed = identity("did:bk:1:c", "alice", BOB_X);
        expect(isOwner(renamed, aliceOwner)).toBe(false);
        expect(matchAccount(aliceOwner, renamed, [renamed])).toEqual({ kind: "foreign", owner: "did:bns:alice" });
        expect(isOwner(alice, { did: "did:bns:alice", public_key: null })).toBe(false);
        expect(isOwner(alice, { did: "did:bns:alice", public_key: { kty: "EC", crv: "P-256", x: ALICE_X } })).toBe(false);
    });

    it("takes the key the identity signs with", () => {
        // the wallet key decides even when the stored document says otherwise
        expect(isOwner(identity("did:bk:1:a", "alice", ALICE_X, BOB_X), aliceOwner)).toBe(true);
        const withoutWallet = { ...alice, bucky_wallets: [] };
        expect(isOwner(withoutWallet, aliceOwner)).toBe(true);
    });

    it("cannot tell without an owner", () => {
        expect(isOwner(alice, { did: null, public_key: null })).toBe(false);
        expect(isOwner(alice, { did: undefined, public_key: { x: ALICE_X } })).toBe(false);
    });
});
