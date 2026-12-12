import { DEFAULT_JUMP_BASE_URL, invokeToZoneUrl, jumpToInvoke, parseInvokeUrl } from "buckyos/invoke";
import { parseSystemOpenApp, type OpenAppRequest } from "buckyos/open-app";
import { parseSystemOpen, type SystemOpenRequest } from "buckyos/content";

export interface ListedZone {
    did: string;
    host: string;
}

export type LinkMeaning =
    | { kind: "choose-zone"; link: string; candidate?: string }
    | { kind: "reset-owner"; zone: string }
    | { kind: "registered"; zone: string; url: URL }
    | { kind: "page"; zone: string; url: URL }
    | { kind: "app"; request: OpenAppRequest }
    | { kind: "content"; zone: string; open: SystemOpenRequest }
    | { kind: "unknown-zone" }
    | { kind: "unsupported" };

/** The longest matching Zone host wins. */
export function zoneOfHost<Z extends ListedZone>(zones: readonly Z[], host: string): Z | undefined {
    const name = host.toLowerCase();
    return zones
        .filter((zone) => name === zone.host || name.endsWith(`.${zone.host}`))
        .sort((left, right) => right.host.length - left.host.length)[0];
}

export function readLink(link: string, zones: readonly ListedZone[]): LinkMeaning {
    if (link.startsWith(DEFAULT_JUMP_BASE_URL + "/")) {
        try { link = jumpToInvoke(link); } catch { return { kind: "unsupported" }; }
    }
    if (/^buckyos:/i.test(link)) {
        const call = parseInvokeUrl(link);
        if (!call) return { kind: "unsupported" };
        const { targetHost, action, params } = call;
        if (!targetHost) {
            if (!zones.length) return { kind: "unknown-zone" };
            if (zones.length > 1) {
                const candidate = zones.find((z) => z.host === params.zone || `sys.${z.host}` === params.zone)?.did;
                return { kind: "choose-zone", link, candidate };
            }
            return { kind: "registered", zone: zones[0].did, url: new URL(invokeToZoneUrl(link, zones[0].host)) };
        }
        const zone = zones.find((z) => z.host === targetHost.replace(/^sys\./, ""));
        if (!zone) return { kind: "unknown-zone" };
        if (action === "owner.reset") return { kind: "reset-owner", zone: zone.did };
        if (action !== "app.open" || targetHost.startsWith("sys.")) {
            return { kind: "registered", zone: zone.did, url: new URL(invokeToZoneUrl(link)) };
        }
        return {
            kind: "app",
            request: {
                zone: zone.did,
                app: params.app,
                ...(params.path !== undefined ? { path: params.path } : {}),
                ...(params.window !== undefined ? { window: params.window } : {}),
            },
        };
    }
    let url: URL;
    try {
        url = new URL(link);
    } catch {
        return { kind: "unsupported" };
    }
    if (url.protocol !== "https:") return { kind: "unsupported" };
    const zone = zoneOfHost(zones, url.host);
    if (!zone) return { kind: "unknown-zone" };
    if (url.host.toLowerCase() === zone.host && url.pathname === "/") {
        const app = parseSystemOpenApp(url.searchParams);
        if (app) return { kind: "app", request: { ...app, zone: zone.did } };
        const open = parseSystemOpen(url.searchParams);
        if (open) return { kind: "content", zone: zone.did, open };
    }
    return { kind: "page", zone: zone.did, url };
}
