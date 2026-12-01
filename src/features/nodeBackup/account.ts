// Only the owner of a Zone backs it up and restores it (§3.10): the identity's DID and its key both
// have to be the owner's.
import { getIdentityDid } from "../did/identityView";
import type { DidInfo } from "../did/types";
import type { PublicKeyJwk } from "./types";

export interface Owner {
    did: string | null | undefined;
    public_key: PublicKeyJwk | null | undefined;
}

export type AccountMatch =
    /** The active identity is the owner. */
    | { kind: "match" }
    /** Another identity of this wallet is: switch to it first. */
    | { kind: "switch"; identity: DidInfo }
    /** No identity here is: the backup is someone else's. */
    | { kind: "foreign"; owner: string };

/** The key the identity signs with. */
function identityKey(identity: DidInfo): PublicKeyJwk | null {
    const wallet = identity.bucky_wallets?.find((entry) => entry.index === 0) ?? identity.bucky_wallets?.[0];
    if (wallet?.public_key) return wallet.public_key as PublicKeyJwk;
    const method = identity.owner_document?.verificationMethod?.[0];
    return (method?.publicKeyJwk as PublicKeyJwk | undefined) ?? null;
}

function sameKey(left: PublicKeyJwk | null | undefined, right: PublicKeyJwk | null | undefined): boolean {
    if (!left?.x || !right?.x) return false;
    return left.x === right.x && (left.kty ?? "OKP") === (right.kty ?? "OKP") && (left.crv ?? "Ed25519") === (right.crv ?? "Ed25519");
}

export function isOwner(identity: DidInfo | null | undefined, owner: Owner): boolean {
    if (!identity || !owner.did) return false;
    return getIdentityDid(identity) === owner.did && sameKey(identityKey(identity), owner.public_key);
}

export function matchAccount(owner: Owner, active: DidInfo | null | undefined, identities: readonly DidInfo[]): AccountMatch {
    if (isOwner(active, owner)) return { kind: "match" };
    const other = identities.find((identity) => identity.id !== active?.id && isOwner(identity, owner));
    return other ? { kind: "switch", identity: other } : { kind: "foreign", owner: owner.did ?? "" };
}
