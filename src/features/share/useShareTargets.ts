import React from "react";
import type { ContentDefaults, ContentRegistry } from "buckyos/content";
import { useCatalog } from "../apps/useCatalog";
import { clientRuntime } from "../content/clientRuntime";
import { zoneIdentityKey, type ZoneView } from "../zone/types";
import type { SharedItem } from "./content";
import { shareTargets, usedTargets, type ShareTarget } from "./targets";

interface Handlers {
    key: string;
    content: { registry: ContentRegistry; defaults: ContentDefaults } | null;
    failed: boolean;
}

export interface ShareTargets {
    targets: ShareTarget[];
    /** Nothing is known of the Zone yet. */
    loading: boolean;
    failed: boolean;
    /** The workspaces are on their way, or could not be read; the other targets are there. */
    workspaces?: "loading" | "failed";
    reload: () => void;
}

/** What in a signed-in Zone can take these items, read again each time the panel opens. */
export function useShareTargets(zone: ZoneView | null, items: SharedItem[]): ShareTargets {
    const { catalog, failed: catalogFailed } = useCatalog(zone);
    const key = zone?.session.state === "signed_in" ? zoneIdentityKey(zone) : "";
    const latest = React.useRef(zone);
    latest.current = zone;
    const [handlers, setHandlers] = React.useState<Handlers>({ key: "", content: null, failed: false });
    const [attempt, setAttempt] = React.useState(0);

    React.useEffect(() => {
        const target = latest.current;
        if (!key || !target) return;
        let stopped = false;
        const tell = (next: Omit<Handlers, "key">) => {
            if (!stopped) setHandlers({ key, ...next });
        };
        tell({ content: null, failed: false });
        // `useCatalog` says how this went.
        clientRuntime.open.catalog(target, 0).catch(() => undefined);
        clientRuntime.open.contentHandlers(target).then(
            (content) => tell({ content, failed: false }),
            (error) => {
                console.warn("[Share] reading the handlers failed", target.host, error);
                tell({ content: null, failed: true });
            }
        );
        return () => {
            stopped = true;
        };
    }, [key, attempt]);

    const { content, failed } = handlers.key === key ? handlers : { content: null, failed: false };
    const did = zone?.did;
    const userId = zone?.session.identity?.user_id;
    const targets = React.useMemo(
        () => (catalog && content && did ? shareTargets(catalog, content, items, { userId, usedAt: usedTargets(did) }) : []),
        [catalog, content, items, did, userId]
    );
    const broken = Boolean(key) && (failed || (catalogFailed && !catalog));
    return {
        targets,
        loading: Boolean(key) && !broken && !(catalog && content),
        failed: broken,
        workspaces: catalog?.entries.some((entry) => entry.share) ? undefined : catalog?.workspaces,
        reload: React.useCallback(() => setAttempt((count) => count + 1), []),
    };
}
