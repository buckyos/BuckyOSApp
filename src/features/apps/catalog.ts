import { readAppWindowDeclaration, type AppWindowDeclaration } from "buckyos";
import { listApps, type AppSummary } from "@buckyos/desktop-shared/controlPanel/apps";
import type { ZoneChannel } from "@buckyos/desktop-shared/channel";
import { pickLocalized } from "@buckyos/desktop-shared/presentation/model";
import {
    isWorkspaceAppId,
    normalizeZoneHost,
    workspaceApps,
    workspaceCoverPreview,
    workspaceIdFromAppId,
    type WorkspaceApp,
    type WorkspaceAppItem,
    type WorkspaceShareTarget,
    type WorkspaceTarget,
} from "@buckyos/desktop-shared/workspaceApps";

/** What can be shared with a workspace from other apps of the device. */
export interface WorkspaceShare {
    targets: WorkspaceShareTarget[];
    /** Its title without what keeps two of the same apart. */
    title: string;
    owner: string | null;
    openedAt: number;
}

export interface AppEntry {
    /** `OpenAppRequest.app`. */
    id: string;
    /** The window identity: an app instance id, or the system app's own id. */
    instance: string;
    names: Record<string, string>;
    name: string;
    icon: string | null;
    workspace?: WorkspaceTarget;
    workspaceColor?: string;
    share?: WorkspaceShare;
    fallbackIcon?: string | null;
    /** The page opened without a path. */
    home: string;
    host: string;
    kind: "system" | "app";
    window: AppWindowDeclaration;
    launcher: boolean;
}

export interface AppCatalog {
    zone: string;
    zoneHost: string;
    entries: AppEntry[];
    /** Null when the Zone is too old to list its system apps. */
    systemApps: "listed" | "unavailable";
    readAt: number;
    reservedWorkspaceIds?: ReadonlySet<string>;
    unavailableZones?: number;
    /** Why workspaces of this Zone may be missing from `entries`. */
    workspaces?: "loading" | "failed";
}

interface WorkspaceDirectory {
    local?: WorkspaceAppItem[];
    localFailed?: boolean;
    joined?: WorkspaceAppItem[];
    unavailableZones?: number;
}

export interface WorkspaceLoads {
    local: Promise<void>;
    joined: Promise<void>;
    snapshot: () => AppCatalog;
}

interface SystemAppEntry {
    id: string;
    names?: Record<string, string>;
    icon?: string;
    path: string;
    show_in_launcher?: boolean;
    audience?: "all" | "admin" | "agent_user" | "sn_owner";
    form_factors?: string[];
    window?: unknown;
}

export interface CatalogViewer {
    formFactor: "desktop" | "mobile";
    /** `user_type` of the session: administrators also see the apps meant for them. */
    isAdmin: boolean;
    isSnOwner?: boolean;
}

/** System apps with their own pages on Zones that do not list them yet (TODO R13). */
const FALLBACK_SYSTEM_APPS: SystemAppEntry[] = [
    { id: "messagehub", names: { en: "Message Hub" }, path: "/messagehub", window: { instance: "single" } },
    { id: "homestation", names: { en: "Home Station" }, path: "/homestation", window: { instance: "single" } },
    { id: "aiworkspace", names: { en: "AI Workspace" }, path: "/workspace", window: { instance: "single" } },
    { id: "task-center", names: { en: "Task Center" }, path: "/taskcenter", window: { instance: "single" } },
];

function absolute(value: unknown, base: string): string | null {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value, base);
        return url.protocol === "https:" ? url.href : null;
    } catch {
        return null;
    }
}

function isPath(value: unknown): value is string {
    return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\");
}

function systemEntry(app: SystemAppEntry, zoneHost: string): AppEntry | null {
    if (typeof app.id !== "string" || !app.id || !isPath(app.path)) return null;
    const names = app.names && typeof app.names === "object" ? app.names : {};
    return {
        id: app.id,
        instance: app.id,
        names,
        name: names.en ?? Object.values(names)[0] ?? app.id,
        icon: absolute(app.icon, `https://${zoneHost}/`),
        home: app.path,
        host: zoneHost,
        kind: "system",
        window: readAppWindowDeclaration(app.window),
        launcher: app.audience === "sn_owner" || app.show_in_launcher !== false,
    };
}

function installedEntry(app: AppSummary, zoneHost: string): AppEntry | null {
    const label = app.web_hosts?.[0]?.trim().toLowerCase();
    // Without a web page there is nothing a window could show.
    if (!label || app.enable === false) return null;
    const host = `${label}.${zoneHost}`;
    const names: Record<string, string> = {};
    const title = app.presentation?.title;
    if (title) Object.assign(names, title);
    const fallback = app.show_name?.trim() || app.name?.trim() || app.app_id;
    return {
        id: app.app_id,
        instance: app.app_instance_id,
        names,
        name: fallback,
        icon: absolute(app.app_icon_url, `https://${host}/`),
        home: "/",
        host,
        kind: "app",
        window: readAppWindowDeclaration(app.window),
        // An Agent's App is its home page: the Agent's own entries open it, the launcher does not show it.
        launcher: app.runtime_type !== "agent",
    };
}

function workspaceEntry(parent: AppEntry, app: WorkspaceApp): AppEntry {
    const { id, workspace, item } = app;
    const cover = item.cover;
    const preview = workspaceCoverPreview(item);
    const localCover = !workspace.zoneHost && cover?.workspace_id === workspace.workspaceId
        && typeof cover.object_id === "string" && /^[a-zA-Z0-9_:-]+$/.test(cover.object_id)
        ? `https://${parent.host}/kapi/aiworkspace/repr/${workspace.workspaceId}/${cover.object_id}?edge=320` : null;
    const targets = workspace.zoneHost || !Array.isArray(item.share_targets) ? [] : item.share_targets;
    return {
        id, instance: id, names: {}, name: app.title, workspace, workspaceColor: app.color,
        ...(targets.length > 0 ? {
            share: { targets, title: item.title.trim() || id, owner: item.owner_principal ?? null, openedAt: Date.parse(item.opened_at ?? "") || 0 },
        } : {}),
        icon: preview ?? localCover,
        fallbackIcon: parent.icon,
        home: "/", host: workspace.zoneHost ? id : `${id}.${parent.host}`,
        kind: "app", window: { ...parent.window, instance: "single" }, launcher: parent.launcher,
    };
}

function workspaceParent(catalog: AppCatalog) {
    return catalog.entries.find((entry) => entry.id === "aiworkspace" && entry.kind === "system");
}

function withWorkspaces(base: AppCatalog, directory: WorkspaceDirectory): AppCatalog {
    const parent = workspaceParent(base);
    if (!parent) return base;
    const joined = directory.joined?.filter((item) => normalizeZoneHost(item?.zone_host ?? "") !== base.zoneHost) ?? [];
    const apps = workspaceApps(directory.local ?? [], joined, base.reservedWorkspaceIds ?? []);
    return {
        ...base,
        entries: [...base.entries, ...apps.map((app) => workspaceEntry(parent, app))],
        unavailableZones: directory.unavailableZones,
        workspaces: directory.local ? undefined : directory.localFailed ? "failed" : "loading",
    };
}

/** Until a catalog that was read again knows its workspaces, it has those of the one before. */
export function keepWorkspaces(next: AppCatalog, before: AppCatalog | undefined): AppCatalog {
    if (next.workspaces !== "loading" || !before) return next;
    const kept = before.entries.filter((entry) => entry.workspace && !next.reservedWorkspaceIds?.has(entry.id));
    return { ...next, entries: [...next.entries, ...kept] };
}

export function buildCatalog(
    zone: { did: string; host: string },
    installed: AppSummary[],
    system: unknown,
    viewer: CatalogViewer,
    readAt = Date.now(),
    workspaces?: WorkspaceDirectory
): AppCatalog {
    const listed =
        system && typeof system === "object" && Array.isArray((system as { apps?: unknown }).apps)
            ? ((system as { apps: SystemAppEntry[] }).apps)
            : null;
    const entries: AppEntry[] = [];
    const taken = new Set<string>();
    for (const app of listed ?? FALLBACK_SYSTEM_APPS) {
        if (!app || typeof app !== "object") continue;
        if (app.audience === "admin" && !viewer.isAdmin) continue;
        if (app.audience === "sn_owner" && !viewer.isSnOwner) continue;
        if (Array.isArray(app.form_factors) && !app.form_factors.includes(viewer.formFactor)) continue;
        const entry = systemEntry(app, zone.host);
        if (!entry || taken.has(entry.id)) continue;
        taken.add(entry.id);
        entries.push(entry);
    }
    for (const app of installed) {
        const entry = installedEntry(app, zone.host);
        if (!entry || taken.has(entry.instance)) continue;
        taken.add(entry.instance);
        entries.push(entry);
    }
    const reservedWorkspaceIds = new Set([
        ...(listed ?? FALLBACK_SYSTEM_APPS).map((app) => app?.id),
        ...installed.flatMap((app) => [app.app_id, app.app_instance_id, ...(app.web_hosts ?? []).map((host) => host.trim().toLowerCase())]),
    ].filter((id) => typeof id === "string" && isWorkspaceAppId(id)));
    const catalog: AppCatalog = {
        zone: zone.did, zoneHost: zone.host, entries, systemApps: listed ? "listed" : "unavailable", readAt, reservedWorkspaceIds,
    };
    return workspaces ? withWorkspaces(catalog, workspaces) : catalog;
}

async function listWorkspaces(channel: ZoneChannel, directory: WorkspaceDirectory, joined: boolean): Promise<void> {
    try {
        const response = await channel.rpc<{ ok: boolean; workspaces?: WorkspaceAppItem[]; joined?: WorkspaceAppItem[]; unavailable_zones?: number }>(
            "aiworkspace", "ws.list", joined ? { joined_zones: true } : {}
        );
        if (response?.ok !== true) return;
        if (joined) {
            if (Array.isArray(response.joined)) directory.joined = response.joined;
            if (typeof response.unavailable_zones === "number") directory.unavailableZones = response.unavailable_zones;
        } else if (Array.isArray(response.workspaces)) directory.local = response.workspaces;
    } catch {
        return;
    } finally {
        if (!joined) directory.localFailed = !directory.local;
    }
}

export async function readCatalog(
    zone: { did: string; host: string },
    channel: ZoneChannel,
    viewer: CatalogViewer,
    defer?: (loads: WorkspaceLoads) => void
): Promise<AppCatalog> {
    const [installed, system] = await Promise.all([
        listApps(channel),
        channel
            .fetch("/system-apps.json")
            .then((response) => {
                const json = response.headers.get("content-type")?.includes("json");
                // An older Zone answers every unknown path with the Desktop page.
                return response.ok && json ? (response.json() as Promise<unknown>) : null;
            })
            .catch(() => null),
    ]);
    const catalog = buildCatalog(zone, installed.apps, system, {
        ...viewer,
        isSnOwner: installed.is_zone_owner === true && "has_sn" in installed && installed.has_sn === true,
    });
    if (!workspaceParent(catalog)) return catalog;
    const directory: WorkspaceDirectory = {};
    const local = listWorkspaces(channel, directory, false);
    const joined = listWorkspaces(channel, directory, true);
    const snapshot = () => withWorkspaces(catalog, directory);
    if (defer) {
        defer({ local, joined, snapshot });
        return snapshot();
    }
    await Promise.all([local, joined]);
    return snapshot();
}

/** The client says `zh` for what Zones call `zh-CN`. */
export function zoneLocale(locale: string): string {
    return locale === "zh" ? "zh-CN" : locale;
}

export function appName(entry: AppEntry, locale: string): string {
    return pickLocalized(entry.names, zoneLocale(locale)) || pickLocalized(entry.names, locale) || entry.name;
}

/** `messagehub`, an app id, or an app instance id. An instance of the user's own comes first. */
export function findApp(catalog: AppCatalog, app: string, userId?: string | null): AppEntry | undefined {
    const exact = catalog.entries.find((entry) => entry.instance === app);
    if (exact) return exact;
    const matches = catalog.entries.filter((entry) => entry.id === app);
    return matches.find((entry) => userId && entry.instance.endsWith(`@${userId}`)) ?? matches[0];
}

/**
 * `OpenAppRequest.path` as an address. An installed app's path starts at its own origin; a system
 * app's is appended to the address of the app (`/?taskid=1` of `/taskcenter` is
 * `/taskcenter?taskid=1`), as the Shell does.
 */
export function pageUrl(entry: AppEntry, path?: string): string {
    const origin = `https://${entry.host}`;
    const home = `${origin}${entry.home}`;
    if (!path || path === "/" || !isPath(path)) return home;
    const full = entry.kind !== "system" ? path : /^\/[?#]/.test(path) ? `${entry.home}${path.slice(1)}` : `${entry.home}${path}`;
    const url = new URL(full, `${origin}/`);
    // A path can never leave the app's own origin.
    return url.origin === origin ? url.href : home;
}

/** The inverse: the page a window shows, as `OpenAppRequest.path`. */
export function pagePath(entry: AppEntry, path: string): string {
    if (entry.kind !== "system" || !path.startsWith(entry.home)) return path;
    const rest = path.slice(entry.home.length);
    const name = rest.split(/[?#]/, 1)[0].replace(/\/+$/, "");
    const tail = rest.slice(rest.split(/[?#]/, 1)[0].length);
    return `${name || "/"}${tail}`;
}

function underPath(path: string, base: string): boolean {
    return path === base || path.startsWith(base.endsWith("/") ? base : `${base}/`);
}

/** Which app a page address of this Zone belongs to. */
export function appOfUrl(catalog: AppCatalog, url: URL): { entry: AppEntry; path: string } | undefined {
    if (url.protocol !== "https:" || url.username || url.password || url.pathname === "/sso_callback") return undefined;
    const path = `${url.pathname}${url.search}${url.hash}`;
    const host = url.host.toLowerCase();
    if (host !== catalog.zoneHost) {
        if (!host.endsWith(`.${catalog.zoneHost}`)) return undefined;
        const id = host.slice(0, -catalog.zoneHost.length - 1);
        const workspaceId = workspaceIdFromAppId(id);
        if (workspaceId && catalog.reservedWorkspaceIds?.has(id)) return undefined;
        const entry = catalog.entries.find((candidate) => candidate.kind === "app" && candidate.host === host && !candidate.workspace?.zoneHost);
        if (entry) return { entry, path };
        const parent = workspaceParent(catalog);
        if (!workspaceId || !parent) return undefined;
        const [app] = workspaceApps([{ workspace_id: workspaceId, title: id }], [], []);
        return { entry: { ...workspaceEntry(parent, app), launcher: false }, path };
    }
    const owners = catalog.entries
        .filter((entry) => entry.kind === "system" && underPath(url.pathname, entry.home))
        .sort((left, right) => right.home.length - left.home.length);
    return owners[0] ? { entry: owners[0], path: pagePath(owners[0], path) } : undefined;
}
