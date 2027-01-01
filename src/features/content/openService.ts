// Opening apps, pages and content. Whatever asks — an icon, a notification, another app, a link —
// becomes one OpenAppRequest; the WebSDK's rules decide whether a window is made or found.
import { readAppWindowDeclaration, resolveOpenApp, type OpenAppRequest, type OpenAppWindow } from "buckyos/open-app";
import {
    contentDescriptor,
    contentRefString,
    emptyDefaults,
    expandOpenPath,
    resolveContentHandlers,
    systemOpenUrl,
    type ContentHints,
    type ContentDefaults,
    type ContentOpenTarget,
    type ContentRegistry,
    type HandlerPlan,
    type OpenRequest,
    type ShareMessage,
} from "buckyos/content";
import { notificationTarget } from "@buckyos/desktop-shared/activity/notifies";
import { msgCenterOf } from "@buckyos/desktop-shared/channel";
import { activityPath, notifyPath, type ActivityEntry } from "@buckyos/desktop-shared/activity/model";
import { workspaceTarget } from "@buckyos/desktop-shared/workspaceApps";
import { appName, appOfUrl, findApp, keepWorkspaces, pagePath, pageUrl, readCatalog, type AppCatalog, type AppEntry, type WorkspaceLoads } from "../apps/catalog";
import { zoneChannel, zoneClients } from "../zone/channel";
import { zoneIdentityKey, zoneTitle, type ZoneView } from "../zone/types";
import type { Alert } from "../notify/types";
import type { ShareTarget } from "../share/targets";
import type { ShareAnswer } from "./frameHosts";
import { readLink } from "./openUrl";
import { OpenError, type OpenViewRequest, type ViewInfo } from "./types";

const CATALOG_FRESH_MS = 60_000;
/** The window identity of a Zone's desktop shown as the phone's Home tab. */
export const HOME_APP = "desktop";

export interface HandlerChoice {
    zonePicker?: boolean;
    candidate?: string;
    zone: string;
    name: string;
    handlers: { key: string; label: string }[];
}

export interface OpenServiceOptions {
    account: () => string | null;
    zones: () => ZoneView[];
    formFactor: "desktop" | "mobile";
    locale: () => string;
    views: () => Promise<ViewInfo[]>;
    openView: (view: OpenViewRequest) => Promise<ViewInfo>;
    focusView: (id: string, url?: string) => Promise<ViewInfo>;
    /** Hands content to an app that is already running; false when it does not take it. */
    sendOpen: (viewId: string, request: OpenRequest) => Promise<"accepted" | "preview" | "refused">;
    /** The launch request a view about to open gets in its `frame.init`. */
    setLaunch: (viewId: string, request: OpenRequest) => void;
    /** Gives what the user shares to a view; with `nextPage` the page it goes to next gets it. */
    sendShare: (viewId: string, message: ShareMessage, nextPage?: boolean) => Promise<ShareAnswer>;
    /** Lets the user pick an app; null when they decided not to. */
    choose: (choice: HandlerChoice) => Promise<string | null>;
    /** A phone shows one Zone at a time: it goes to the Zone before something of it opens. */
    enterZone?: (zone: string) => Promise<boolean>;
    /** A window was made for the app (desktop: it gets the app's icon). */
    opened?: (view: ViewInfo, zone: ZoneView, entry: AppEntry) => void;
    readCatalog?: typeof readCatalog;
    openExternal?: (url: string) => Promise<void>;
    /** Opening a notice read it: the counts change now. */
    notifyChanged?: () => void;
}

export class OpenService {
    private catalogs = new Map<string, { catalog?: AppCatalog; loading?: Promise<AppCatalog>; workspaces?: WorkspaceLoads }>();
    private openingWorkspaces = new Map<string, Promise<ViewInfo>>();
    private listeners = new Set<() => void>();

    constructor(private options: OpenServiceOptions) {}

    private zone(did: string): ZoneView {
        const zone = this.options.zones().find((candidate) => candidate.did === did);
        if (!zone) throw new OpenError("zone_not_found", did);
        return zone;
    }

    /** Catalog changes, for `useSyncExternalStore`. */
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    cachedCatalog(zone: ZoneView): AppCatalog | undefined {
        return this.catalogs.get(this.catalogKey(zone))?.catalog;
    }

    private catalogKey(zone: ZoneView): string {
        return `${this.options.account()}|${zoneIdentityKey(zone)}|${this.options.formFactor}`;
    }

    private checkOwner(zone: ZoneView, key: string) {
        const current = this.zone(zone.did);
        if (current.signed_out || this.catalogKey(current) !== key) throw new OpenError("not_owner", zone.did);
    }

    syncCatalogs() {
        const keys = new Set(this.options.zones().filter((zone) => !zone.signed_out).map((zone) => this.catalogKey(zone)));
        const before = this.catalogs.size;
        for (const key of this.catalogs.keys()) {
            if (!keys.has(key)) this.catalogs.delete(key);
        }
        if (before !== this.catalogs.size) this.listeners.forEach((listener) => listener());
    }

    async catalog(zone: ZoneView, maxAge = CATALOG_FRESH_MS): Promise<AppCatalog> {
        const key = this.catalogKey(zone);
        const entry = this.catalogs.get(key) ?? {};
        this.catalogs.set(key, entry);
        if (entry.catalog && Date.now() - entry.catalog.readAt < maxAge) return entry.catalog;
        if (entry.loading) return entry.loading;
        let workspaces: WorkspaceLoads | undefined;
        entry.loading = (this.options.readCatalog ?? readCatalog)(zone, zoneChannel(zone), {
            formFactor: this.options.formFactor,
            isAdmin: zone.session.identity?.user_type === "admin" || zone.session.identity?.user_type === "root",
        }, (loads) => { workspaces = loads; })
            .then((catalog) => {
                if (this.catalogs.get(key) !== entry) throw new OpenError("not_owner", zone.did);
                entry.catalog = keepWorkspaces(catalog, entry.catalog);
                entry.workspaces = workspaces;
                if (workspaces) {
                    const update = () => {
                        if (!workspaces || this.catalogs.get(key) !== entry || entry.workspaces !== workspaces) return;
                        entry.catalog = workspaces.snapshot();
                        this.listeners.forEach((listener) => listener());
                    };
                    void workspaces.local.then(update);
                    void workspaces.joined.then(update);
                }
                this.listeners.forEach((listener) => listener());
                return catalog;
            })
            .finally(() => {
                entry.loading = undefined;
            });
        return entry.loading;
    }

    /** A catalog that knows `app`, read again once when the cached one does not. */
    private async lookup(zone: ZoneView, find: (catalog: AppCatalog) => AppEntry | undefined, app?: string): Promise<AppEntry> {
        const key = this.catalogKey(zone);
        const target = app && workspaceTarget(app);
        const read = async (maxAge?: number) => {
            const catalog = await this.catalog(zone, maxAge);
            const entry = this.catalogs.get(key);
            if (app && catalog.reservedWorkspaceIds?.has(app)) throw new OpenError("app_not_found", zone.did);
            if (target && entry?.workspaces) await (target.zoneHost ? entry.workspaces.joined : entry.workspaces.local);
            if (!entry || this.catalogs.get(key) !== entry) throw new OpenError("not_owner", zone.did);
            this.checkOwner(zone, key);
            return entry.catalog ?? catalog;
        };
        let catalog: AppCatalog;
        try {
            catalog = await read();
            const found = find(catalog);
            if (found) return found;
            catalog = await read(0);
        } catch (error) {
            if (error instanceof OpenError) throw error;
            console.warn("[Open] reading the apps failed", zone.host, error);
            throw new OpenError(zone.session.state === "need_password" ? "need_login" : "unreachable", zone.did);
        }
        const found = find(catalog);
        if (!found) throw new OpenError("app_not_found", zone.did);
        return found;
    }

    async open(request: OpenAppRequest): Promise<ViewInfo | null> {
        const zone = this.zone(request.zone);
        const owner = this.catalogKey(zone);
        const entry = await this.lookup(zone, (catalog) => findApp(catalog, request.app, zone.session.identity?.user_id), request.app).catch((error) => {
            throw error instanceof OpenError ? new OpenError(error.reason, zone.did, request.app) : error;
        });
        if (entry.workspace?.zoneHost) {
            this.checkOwner(zone, owner);
            const address = pageUrl(entry);
            if (this.options.zones().some((other) => other.host === entry.workspace?.zoneHost)) return this.openLink(address);
            if (!this.options.openExternal) throw new OpenError("unsupported", zone.did);
            await this.options.openExternal(address);
            return null;
        }
        return this.openEntry(zone, entry, request, owner);
    }

    /** Wait for a workspace's first window before deciding whether a second request needs to navigate it. */
    private openEntry(zone: ZoneView, entry: AppEntry, request: OpenAppRequest, owner = this.catalogKey(zone)): Promise<ViewInfo> {
        if (!entry.workspace) return this.showEntry(zone, entry, request);
        const key = `${owner}|${entry.instance}`;
        const previous = this.openingWorkspaces.get(key);
        const show = () => this.showEntry(zone, entry, request, owner);
        const pending = previous ? previous.then(show, show) : show();
        this.openingWorkspaces.set(key, pending);
        return pending.finally(() => {
            if (this.openingWorkspaces.get(key) === pending) this.openingWorkspaces.delete(key);
        });
    }

    private async showEntry(zone: ZoneView, entry: AppEntry, request: OpenAppRequest, owner?: string): Promise<ViewInfo> {
        if (owner) this.checkOwner(zone, owner);
        if (this.options.enterZone && !(await this.options.enterZone(zone.did))) throw new OpenError("canceled", zone.did, entry.id);
        const views = await this.options.views();
        if (owner) {
            this.checkOwner(zone, owner);
            if (views.some((view) => view.zone === zone.did && view.appInstance === entry.instance && view.account !== this.options.account())) {
                throw new OpenError("not_owner", zone.did);
            }
        }
        const windows: OpenAppWindow[] = views.map((view) => ({
            id: view.id,
            zone: view.zone,
            appInstance: view.appInstance,
            windowPath: view.windowPath,
            path: view.path ? pagePath(entry, view.path) : undefined,
            lastActive: view.lastActive,
        }));
        const decision = resolveOpenApp(request, entry.instance, entry.window, windows);
        if (entry.workspace && new URL(pageUrl(entry, request.path)).pathname === "/sso_callback") throw new OpenError("unsupported", zone.did);
        if (decision.action === "focus") {
            let navigate = decision.navigate ? pageUrl(entry, decision.navigate) : undefined;
            if (entry.workspace && navigate) {
                const url = new URL(navigate);
                url.searchParams.delete("lang");
                if (!url.search && !url.hash && url.pathname.split("/").filter(Boolean).length <= 1) navigate = undefined;
            }
            return this.options.focusView(decision.windowId, navigate);
        }
        const several = this.options.zones().length > 1;
        const view = await this.options.openView({
            id: decision.windowId,
            zone: zone.did,
            app: entry.id,
            appInstance: entry.instance,
            windowPath: decision.windowPath,
            url: pageUrl(entry, decision.path),
            title: appName(entry, this.options.locale()),
            window: { ...entry.window },
            ...(several ? { zoneLabel: zoneTitle(zone) } : {}),
            ...(zone.accent ? { accent: zone.accent } : {}),
        });
        this.options.opened?.(view, zone, entry);
        return view;
    }

    /** The Zone's desktop (`/`): the phone's Home tab. It is not one of the Zone's apps. */
    openHome(zoneDid: string): Promise<ViewInfo> {
        const zone = this.zone(zoneDid);
        const entry: AppEntry = {
            id: HOME_APP,
            instance: HOME_APP,
            names: {},
            name: zoneTitle(zone),
            icon: null,
            home: "/",
            host: zone.host,
            kind: "system",
            window: readAppWindowDeclaration({ instance: "single" }),
            launcher: false,
        };
        return this.openEntry(zone, entry, { zone: zone.did, app: HOME_APP });
    }

    async openLink(link: string): Promise<ViewInfo | null> {
        const zones = this.options.zones();
        let meaning = readLink(link, zones);
        if (meaning.kind === "choose-zone") {
            const selected = await this.options.choose({
                zonePicker: true, candidate: meaning.candidate, zone: "", name: "",
                handlers: zones.map((z) => ({ key: z.did, label: z.host })),
            });
            if (!selected) throw new OpenError("canceled");
            meaning = readLink(meaning.link, [this.zone(selected)]);
        }
        switch (meaning.kind) {
            case "app":
                return this.open(meaning.request);
            case "content":
                return this.openContent(meaning.zone, meaning.open.request, meaning.open.target, { hints: meaning.open.hints, from: meaning.open.from });
            case "registered": {
                const zone = this.zone(meaning.zone);
                const { hostname, pathname, search, hash } = meaning.url;
                const id = hostname.startsWith("share.") ? "share" : "sysdlg";
                const entry: AppEntry = {
                    id, instance: `${id}:${hostname}`, names: {}, name: zoneTitle(zone), icon: null,
                    home: "/", host: hostname, kind: "app", window: readAppWindowDeclaration({}), launcher: false,
                };
                return this.openEntry(zone, entry, { zone: zone.did, app: id, path: pathname + search + hash });
            }
            case "page": {
                const zone = this.zone(meaning.zone);
                const owner = this.catalogKey(zone);
                let path = "/";
                const entry = await this.lookup(zone, (catalog) => {
                    const found = appOfUrl(catalog, meaning.url);
                    if (found) path = found.path;
                    return found?.entry;
                });
                return this.openEntry(zone, entry, { zone: zone.did, app: entry.id, path }, owner);
            }
            case "unknown-zone":
                throw new OpenError("zone_not_found");
            default:
                throw new OpenError("unsupported");
        }
    }

    /** A page of a Zone by address or by path on its root. */
    private openPage(zone: ZoneView, link: string): Promise<ViewInfo | null> {
        const url = new URL(link, `https://${zone.host}/`);
        const host = url.hostname.toLowerCase();
        const own = url.protocol === "https:" && (host === zone.host || host.endsWith(`.${zone.host}`));
        if (!own) throw new OpenError("unsupported", zone.did);
        return this.openLink(url.href);
    }

    openActivity(zone: ZoneView, entry: ActivityEntry): Promise<ViewInfo | null> {
        if (this.zone(zone.did).session.identity?.did !== zone.session.identity?.did) return Promise.reject(new OpenError("not_owner", zone.did));
        if (entry.kind === "notify") return this.openNotification(zone, entry.item.notifyId);
        return this.openPage(zone, activityPath(entry));
    }

    /** Null: the alert is about several things, the Activity page shows them. */
    async openAlert(alert: Alert): Promise<ViewInfo | null> {
        if (this.options.account() !== alert.account) throw new OpenError("not_owner", alert.zone);
        const zone = this.zone(alert.zone);
        if (alert.zoneHost && alert.zoneHost !== zone.host) throw new OpenError("zone_not_found", alert.zone);
        const target = alert.target;
        switch (target.kind) {
            case "notify":
                return this.openNotification(zone, target.notify_id);
            case "message": {
                const params = new URLSearchParams();
                if (target.entity_id) params.set("entityId", target.entity_id);
                params.set("sessionId", target.session_id);
                if (target.msg_id) params.set("messageId", target.msg_id);
                return this.openPage(zone, `/messagehub?${params.toString()}`);
            }
            case "task":
                return this.openPage(zone, `/taskcenter?taskid=${encodeURIComponent(target.task_id)}`);
            default:
                return null;
        }
    }

    private async openNotification(zone: ZoneView, id: string): Promise<ViewInfo | null> {
        const identity = zone.session.identity;
        if (!identity) throw new OpenError("need_login", zone.did);
        const account = this.options.account();
        const msgCenter = msgCenterOf(zoneChannel(zone));
        const view = await msgCenter.notifyGet(id);
        const current = this.zone(zone.did);
        if (!account || account !== this.options.account() || current.host !== zone.host || current.session.identity?.did !== identity.did ||
            view.to_user !== identity.user_id || view.notify_id !== id) throw new OpenError("not_owner", zone.did);
        if (!["open", "read", "answered"].includes(view.status)) throw new OpenError("not_here", zone.did);
        // Opened is read: a notice leaves the list. A question stays until it is answered. Not read is no reason not to open.
        if (view.kind === "notice" && view.status === "open") await msgCenter.notifyAck(id).then(() => this.options.notifyChanged?.(), () => undefined);
        const target = notificationTarget(view);
        try {
            return await this.openPage(zone, target.href);
        } catch (error) {
            if (!(error instanceof OpenError) || !["unsupported", "app_not_found"].includes(error.reason) || target.href === notifyPath(id)) throw error;
            return this.openPage(zone, notifyPath(id));
        }
    }

    /** What the apps of a Zone do with content, and what the user decided about them. */
    async contentHandlers(zone: ZoneView): Promise<{ registry: ContentRegistry; defaults: ContentDefaults }> {
        const userId = zone.session.identity?.user_id;
        if (!userId) throw new OpenError("need_login", zone.did);
        const client = zoneClients(zone, zone.session.identity).contentRegistry(userId);
        await client.refresh();
        return { registry: client.registry, defaults: client.defaults };
    }

    private async handlers(zone: ZoneView, source: OpenRequest["source"], hints: ContentHints): Promise<{ plans: HandlerPlan[]; catalog: AppCatalog }> {
        const catalog = await this.catalog(zone);
        const content = await this.contentHandlers(zone).catch((error) => console.warn("[Open] content handlers", error));
        const plans = resolveContentHandlers(
            content?.registry ?? { schema_version: 1, handlers: {} },
            content?.defaults ?? emptyDefaults(),
            contentDescriptor(source, hints),
            "open",
            {},
            catalog.entries.filter((entry) => !entry.workspace).map((entry) => entry.instance)
        );
        return { plans, catalog };
    }

    /** Opens content with the app that handles it (TODO §3.2 `content.open`). */
    async openContent(
        zoneDid: string,
        request: Omit<OpenRequest, "requestId">,
        target: ContentOpenTarget,
        options: { newWindow?: boolean; hints?: ContentHints; from?: string } = {}
    ): Promise<ViewInfo> {
        const zone = this.zone(zoneDid);
        const hints = options.hints ?? {};
        const preview = () => this.openPreview(zone, request, hints, options.newWindow === true);
        if (target === "preview") return preview();
        const { plans, catalog } = await this.handlers(zone, request.source, hints);
        const from = options.from?.split("@")[0];
        const candidates = plans.filter((plan) => !from || plan.appInstanceId?.split("@")[0] !== from);
        let plan = candidates[0];
        if (target === "chooser") {
            const label = (candidate: HandlerPlan) => {
                const entry = candidate.appInstanceId ? findApp(catalog, candidate.appInstanceId) : findApp(catalog, "preview");
                return entry ? appName(entry, this.options.locale()) : candidate.handlerRef;
            };
            const key = await this.options.choose({
                zone: zone.did,
                name: hints.name ?? contentRefString(request.source),
                handlers: candidates.map((candidate) => ({ key: candidate.handlerKey, label: label(candidate) })),
            });
            if (key === null) throw new OpenError("canceled", zone.did);
            plan = candidates.find((candidate) => candidate.handlerKey === key) ?? plan;
        }
        const entry = plan?.appInstanceId ? findApp(catalog, plan.appInstanceId) : undefined;
        if (!plan || plan.binding.entry.type !== "web" || !entry || entry.workspace) return preview();
        const open: OpenRequest = {
            ...request,
            requestId: crypto.randomUUID(),
            mode: request.mode ?? (plan.binding.modes?.includes("edit") ? "edit" : "view"),
        };
        const fresh = entry.window.instance === "multi" && (plan.binding.window !== "reuse" || options.newWindow === true);
        if (!fresh) {
            const running = (await this.options.views())
                .filter((view) => view.zone === zone.did && view.appInstance === entry.instance)
                .sort((left, right) => right.lastActive - left.lastActive);
            for (const view of running) {
                const answer = await this.options.sendOpen(view.id, open);
                if (answer === "accepted") return this.options.focusView(view.id);
                if (answer === "preview") return preview();
            }
        }
        const view = await this.openEntry(zone, entry, {
            zone: zone.did,
            app: entry.id,
            path: expandOpenPath(plan.binding.entry.path, open, plan.binding.modes),
            ...(fresh ? { mode: "new" as const } : {}),
        });
        this.options.setLaunch(view.id, open);
        return view;
    }

    /** Brings the app or workspace that is to take a share to the front and gives it the content; what is typed in it
     * stays. The app shows the content to the user, who decides there. */
    async share(zoneDid: string, target: ShareTarget, message: ShareMessage): Promise<ViewInfo> {
        const zone = this.zone(zoneDid);
        const entry = target.app;
        if (!entry) throw new OpenError("app_not_found", zone.did);
        const owner = this.catalogKey(zone);
        if (this.options.enterZone && !(await this.options.enterZone(zone.did))) throw new OpenError("canceled", zone.did, entry.id);
        const send = async (viewId: string, nextPage?: boolean) => {
            const answer = await this.options.sendShare(viewId, message, nextPage);
            if (answer === "refused") throw new OpenError("failed", zone.did, entry.id);
            return answer === "accepted";
        };
        const fresh = entry.window.instance === "multi" && target.newWindow === true;
        const [running] = fresh ? [] : (await this.options.views())
            .filter((view) => view.zone === zone.did && view.appInstance === entry.instance)
            .sort((left, right) => right.lastActive - left.lastActive);
        this.checkOwner(zone, owner);
        if (!running) {
            const view = await this.openEntry(zone, entry, {
                zone: zone.did,
                app: entry.id,
                ...(target.path ? { path: target.path } : {}),
                ...(fresh ? { mode: "new" as const } : {}),
            }, owner);
            if (!(await send(view.id))) throw new OpenError("no_share", zone.did, entry.id);
            return view;
        }
        if (await send(running.id)) return this.options.focusView(running.id);
        // Another page of an installed app is open: its page for shares takes the place.
        if (!target.path) throw new OpenError("no_share", zone.did, entry.id);
        await send(running.id, true);
        return this.options.focusView(running.id, pageUrl(entry, target.path));
    }

    private async openPreview(zone: ZoneView, request: Omit<OpenRequest, "requestId">, hints: ContentHints, newWindow: boolean): Promise<ViewInfo> {
        const entry = await this.lookup(zone, (catalog) => findApp(catalog, "preview"));
        const url = new URL(systemOpenUrl(`https://${zone.host}/`, { request, target: "preview", hints }));
        // The Preview app's own address takes what the Zone's entry takes, without saying where to open.
        url.searchParams.delete("intent");
        return this.openEntry(zone, entry, {
            zone: zone.did,
            app: entry.id,
            path: `/${url.search}`,
            ...(newWindow ? { mode: "new" as const } : {}),
        });
    }
}
