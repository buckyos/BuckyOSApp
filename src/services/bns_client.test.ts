import { describe, expect, it } from "vitest";
import { buildOwnerDocument } from "../features/did/ownerDocument";
import type { RegistrationMaterial } from "../features/did/types";
import {
    BnsIdentityUnusableError,
    findBnsIdentitiesForMaterialWithClient,
    queryAllNamesByAddressWithClient,
    resolveBnsOwnerDocumentWithClient,
    type BnsReadClient,
} from "./bns_client";

const EVM_ADDRESS = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
const OWNER_X = "TFCczaH036J93MRNk0bMMy5zpAha29uNOO7WgcWnrWo";
const material: RegistrationMaterial = {
    normalized_name: "imported",
    owner_did: "did:bns:imported",
    owner_public_jwk: { kty: "OKP", crv: "Ed25519", x: OWNER_X },
    owner_derivation: { index: 0, derivation_path: "m/9777'/0'/0'" },
    evm_address: EVM_ADDRESS,
    evm_derivation: { index: 0, derivation_path: "m/44'/60'/0'/0/0" },
};

function ownerBytes(name: string, x = OWNER_X): number[] {
    const document = buildOwnerDocument({
        normalizedName: name,
        displayName: name === "alice0001" ? "Alice" : "Bob",
        avatar: `dicebear:${name}`,
        ownerPublicJwk: { kty: "OKP", crv: "Ed25519", x },
        evmAddress: EVM_ADDRESS,
        now: 1_783_555_200,
    });
    return Array.from(new TextEncoder().encode(JSON.stringify(document)));
}

function clientFor(names: string[]): BnsReadClient {
    return {
        async queryNamesByAddress(_address, cursor) {
            if (names.length <= 1) return { names, next_cursor: null };
            if (cursor === null || cursor === undefined) {
                return { names: [names[0]], next_cursor: names[0] };
            }
            return { names: names.slice(1), next_cursor: null };
        },
        async resolveDocument(name) {
            return {
                document_state: {
                    document: {
                        storage_type: "inline",
                        inline_document: ownerBytes(
                            name,
                            name === "wrong0001" ? "QTDEn2PegzU07spmHCZaX-3vaDdX22U8kgBkK_IMTuE" : OWNER_X
                        ),
                    },
                },
            };
        },
    };
}

/** A client whose names hold the given documents, as the JSON text that is on BNS. */
function clientWithDocuments(documents: Record<string, string>): BnsReadClient {
    return {
        async queryNamesByAddress() {
            return { names: Object.keys(documents), next_cursor: null };
        },
        async resolveDocument(name) {
            return {
                document_state: {
                    document: {
                        storage_type: "inline",
                        inline_document: Array.from(new TextEncoder().encode(documents[name])),
                    },
                },
            };
        },
    };
}

function ownerJson(name: string, change: (document: Record<string, any>) => void): string {
    const document = JSON.parse(new TextDecoder().decode(Uint8Array.from(ownerBytes(name))));
    change(document);
    return JSON.stringify(document);
}

describe("BNS address recovery", () => {
    it("returns the exact inline OwnerDocument and projection version", async () => {
        const client = clientFor(["alice0001"]);
        const originalResolve = client.resolveDocument;
        client.resolveDocument = async (name, docType) => {
            const resolved = await originalResolve(name, docType);
            return { document_state: { ...resolved.document_state, version: 7 } };
        };

        const resolved = await resolveBnsOwnerDocumentWithClient(client, "Alice0001");

        expect(resolved.document.id).toBe("did:bns:alice0001");
        expect(resolved.version).toBe(7);
    });

    it("follows cursor pagination without taking only the first name", async () => {
        const client = clientFor(["alice0001", "bob00001"]);
        await expect(queryAllNamesByAddressWithClient(client, EVM_ADDRESS)).resolves.toEqual([
            "alice0001",
            "bob00001",
        ]);
    });

    it("supports zero, one, and multiple verified identities", async () => {
        await expect(findBnsIdentitiesForMaterialWithClient(clientFor([]), material)).resolves.toEqual([]);
        await expect(
            findBnsIdentitiesForMaterialWithClient(clientFor(["alice0001"]), material)
        ).resolves.toHaveLength(1);
        await expect(
            findBnsIdentitiesForMaterialWithClient(clientFor(["alice0001", "bob00001"]), material)
        ).resolves.toHaveLength(2);
    });

    it("rejects an OwnerDocument whose owner key does not match", async () => {
        await expect(
            findBnsIdentitiesForMaterialWithClient(clientFor(["wrong0001"]), material)
        ).resolves.toEqual([]);
    });

    it.each([
        ["no avatar", (document: Record<string, any>) => delete document.avatar],
        ["a null avatar", (document: Record<string, any>) => (document.avatar = null)],
        ["an avatar the App cannot show", (document: Record<string, any>) => (document.avatar = "object-id")],
    ])("finds an identity with %s and keeps its document as it is on BNS", async (_case, change) => {
        const json = ownerJson("alice0001", change);
        const found = await findBnsIdentitiesForMaterialWithClient(clientWithDocuments({ alice0001: json }), material);
        expect(found.map(({ name, ownerDocumentJson }) => ({ name, ownerDocumentJson }))).toEqual([
            { name: "alice0001", ownerDocumentJson: json },
        ]);
    });

    it("does not accept a document without an avatar whose keys do not match", async () => {
        const otherKey = ownerJson("alice0001", (document) => {
            delete document.avatar;
            document.verificationMethod[0].publicKeyJwk.x = "QTDEn2PegzU07spmHCZaX-3vaDdX22U8kgBkK_IMTuE";
        });
        await expect(
            findBnsIdentitiesForMaterialWithClient(clientWithDocuments({ alice0001: otherKey }), material)
        ).resolves.toEqual([]);

        const otherWallet = ownerJson("alice0001", (document) => {
            delete document.avatar;
            document.wallets.main.address = "0x1111111111111111111111111111111111111111";
        });
        await expect(
            findBnsIdentitiesForMaterialWithClient(clientWithDocuments({ alice0001: otherWallet }), material)
        ).rejects.toMatchObject({ rejected: [{ name: "alice0001", reason: "asset_owner_mismatch" }] });
    });

    it("says which document cannot be used, and why, when no identity is left", async () => {
        const noWallet = ownerJson("alice0001", (document) => delete document.wallets);
        const failed = findBnsIdentitiesForMaterialWithClient(clientWithDocuments({ alice0001: noWallet }), material);
        await expect(failed).rejects.toBeInstanceOf(BnsIdentityUnusableError);
        await expect(failed).rejects.toMatchObject({
            rejected: [{ name: "alice0001", reason: "invalid_owner_wallet" }],
        });

        // Another name of the same address can still be imported.
        await expect(
            findBnsIdentitiesForMaterialWithClient(
                clientWithDocuments({ alice0001: noWallet, bob00001: ownerJson("bob00001", () => {}) }),
                material
            )
        ).resolves.toMatchObject([{ name: "bob00001" }]);
    });
});
