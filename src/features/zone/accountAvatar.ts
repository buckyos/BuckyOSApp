// The signed-in user's picture: once the client is signed in to the Zone, the one the Zone keeps in their
// profile (what the Zone's own pages show); the identity's own picture before that and without a Zone.
import React from "react";
import { callControlPanel } from "@buckyos/desktop-shared/controlPanel/call";
import { presentUser, textValue } from "@buckyos/desktop-shared/presentation/model";
import { useI18n } from "../../i18n";
import { useDidContext } from "../did/DidContext";
import { getIdentityAvatar, getIdentityDid, getIdentityDisplayName } from "../did/identityView";
import { avatarDisplayUrl } from "../did/ownerDocument";
import { zoneChannel } from "./channel";
import { useZoneImage } from "./images";
import type { ZoneView } from "./types";
import { useZones } from "./ZoneContext";

interface UserDetail {
    profile?: unknown;
    local_profile?: { did?: unknown } | null;
    did_document?: { id?: unknown } | null;
}

/** How long a picture read from a Zone stands before it is read again (the user may change it there). */
const FRESH_MS = 5 * 60_000;
const known = new Map<string, { picture: string | null; at: number }>();
const reading = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function read(zone: ZoneView, userId: string, key: string) {
    const entry = known.get(key);
    if (reading.has(key) || (entry && Date.now() - entry.at < FRESH_MS)) return;
    reading.add(key);
    void callControlPanel<UserDetail>(zoneChannel(zone), "user.get", { user_id: userId })
        .then((detail) => {
            const user = presentUser({
                userId,
                did: textValue(detail.local_profile?.did) ?? textValue(detail.did_document?.id),
                profile: detail.profile,
                document: detail.did_document,
            });
            known.set(key, { picture: user.icons[0] ?? null, at: Date.now() });
            listeners.forEach((listener) => listener());
        })
        .catch((error) => console.info("[Zone] user.get", zone.host, error))
        .finally(() => reading.delete(key));
}

/** The picture of the user signed in to `zone`, as that Zone keeps it; null while not known and when it has none. */
export function useZoneUserPicture(zone: ZoneView | null): string | null {
    const userId = zone?.session.identity?.user_id ?? null;
    const signedIn = zone?.session.state === "signed_in";
    const key = zone && userId ? `${zone.did}|${userId}` : "";
    const reference = React.useSyncExternalStore(subscribe, () => (key ? (known.get(key)?.picture ?? null) : null));
    React.useEffect(() => {
        if (zone && userId && signedIn) read(zone, userId, key);
    }, [zone, userId, signedIn, key]);
    return useZoneImage(zone?.did, zone?.host, reference);
}

/** The account as the title rows and the system drawer show it. */
export function useAccountAvatar(): { src: string | null; name: string; id: string } {
    const { t } = useI18n();
    const { activeDid } = useDidContext();
    const { current } = useZones();
    const zonePicture = useZoneUserPicture(current);
    return {
        src: zonePicture ?? avatarDisplayUrl(getIdentityAvatar(activeDid)),
        name: getIdentityDisplayName(activeDid) || t("common.account.unnamed"),
        id: getIdentityDid(activeDid),
    };
}
