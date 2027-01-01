import { describe, expect, it, vi, beforeEach } from "vitest";
import { buildCatalog, findApp, readCatalog } from "../apps/catalog";
import type { ZoneChannel } from "@buckyos/desktop-shared/channel";
import type { ZoneView } from "../zone/types";
import { OpenService, type OpenServiceOptions } from "./openService";
import { OpenError, type OpenViewRequest, type ViewInfo } from "./types";
import type { ShareTarget } from "../share/targets";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const registry = vi.hoisted(() => ({ handlers: {} as Record<string, unknown> }));
const acked = vi.hoisted(() => [] as string[]);
vi.mock("../zone/channel", () => ({
    zoneChannel: () => ({ rpc: async (_: string, method: string, params: { notify_id: string }) => {
        if (method === "notify.ack") {
            if (params.notify_id === "nt-3") throw Error("offline");
            acked.push(params.notify_id);
            return { notify_id: params.notify_id, status: "read", to_user: "bob", kind: "notice", prompt: {}, source: {} };
        }
        if (method !== "notify.get") throw Error(method);
        if (params.notify_id === "aiws") return {
            notify_id: "aiws", url: "https://bob.example/messagehub", status: "open", to_user: "bob", kind: "notice", prompt: {},
            source: {
                app_id: "system:aiworkspace", event_type: "aiws.comment.direct",
                link: "https://aiws-2612k8r2.bob.example/trip/map?id=canvas&annotation=note&record=record",
            },
        };
        return { notify_id: params.notify_id, url: "/messagehub",
            status: params.notify_id === "gone" ? "dismissed" : params.notify_id === "seen" ? "read" : "open",
            to_user: "bob", kind: params.notify_id === "ask" ? "input" : "notice", prompt: {}, source: params.notify_id === "nt-1"
                ? { app_id: "system:control-panel", event_type: "task.failed", subject_task_id: "t-42", link: "/taskcenter?taskid=t-42" }
                : {} };
    } }),
    zoneClients: () => ({
        contentRegistry: () => ({
            registry: { schema_version: 1, handlers: registry.handlers },
            defaults: { schema_version: 1, defaults: {}, disabled: [] },
            refresh: async () => undefined,
        }),
    }),
}));

const zoneView = (did: string, host: string, patch: Partial<ZoneView> = {}): ZoneView => ({
    did,
    host,
    name: null,
    icon: null,
    accent: "#112233",
    source: "manual",
    notify: true,
    signed_out: false,
    session: { state: "signed_in", username: "bob", identity: { user_id: "bob", did, user_type: "user" }, reason: null },
    line: null,
    route: { mode: "auto" },
    ...patch,
});
const bob = zoneView("did:bns:bob", "bob.example");
const carol = zoneView("did:bns:carol", "carol.example");
const system = {
    version: 1,
    apps: [
        { id: "messagehub", names: { en: "Message Hub" }, path: "/messagehub", window: { instance: "single" } },
        { id: "task-center", names: { en: "Tasks" }, path: "/taskcenter", window: { instance: "single" } },
        { id: "preview", names: { en: "Preview" }, path: "/app/preview", window: { instance: "multi" } },
    ],
};
const installed = [
    { app_id: "notes", app_instance_id: "notes@bob", runtime_type: "web", show_name: "Notes", web_hosts: ["notes"], enable: true, app_icon_url: null, window: { instance: "multi" } },
    { app_id: "wiki", app_instance_id: "wiki@bob", runtime_type: "web", show_name: "Wiki", web_hosts: ["wiki"], enable: true, app_icon_url: null, window: null },
];

let views: ViewInfo[];
let opened: OpenViewRequest[];
let options: OpenServiceOptions;

function service(patch: Partial<OpenServiceOptions> = {}) {
    views = [];
    opened = [];
    options = {
        account: () => "did:bns:me",
        zones: () => [bob, carol],
        formFactor: "desktop",
        locale: () => "en",
        views: async () => views,
        openView: vi.fn(async (view: OpenViewRequest) => {
            const url = new URL(view.url);
            opened.push(view);
            const info: ViewInfo = {
                id: view.id,
                account: "did:bns:me",
                zone: view.zone,
                app: view.app,
                appInstance: view.appInstance,
                windowPath: view.windowPath,
                path: `${url.pathname}${url.search}`,
                title: view.title,
                lastActive: views.length + 1,
                focused: true,
                minimized: false,
            };
            views.push(info);
            return info;
        }),
        focusView: vi.fn(async (id: string) => views.find((view) => view.id === id)!),
        sendOpen: vi.fn(async () => "refused" as const),
        sendShare: vi.fn(async () => "accepted" as const),
        setLaunch: vi.fn(),
        choose: vi.fn(async () => null),
        readCatalog: async (zone) => buildCatalog(zone, zone.did === bob.did ? (installed as any) : [], system, { formFactor: "desktop", isAdmin: false }),
        ...patch,
    };
    return new OpenService(options);
}

beforeEach(() => {
    registry.handlers = {};
});

describe("opening", () => {
    it("makes one window for a single-window app and goes to pages in it", async () => {
        const open = service();
        await open.open({ zone: bob.did, app: "messagehub" });
        await open.open({ zone: bob.did, app: "messagehub", path: "/?notify=1" });
        await open.open({ zone: bob.did, app: "messagehub" });
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ url: "https://bob.example/messagehub", zoneLabel: "bob.example", accent: "#112233", title: "Message Hub" });
        expect(options.focusView).toHaveBeenNthCalledWith(1, views[0].id, "https://bob.example/messagehub?notify=1");
        expect(options.focusView).toHaveBeenNthCalledWith(2, views[0].id, undefined);
    });

    it("tells which app a new window is for, and not again when it is only brought forward", async () => {
        const made = vi.fn();
        const open = service({ opened: made });
        await open.open({ zone: bob.did, app: "notes", window: "a" });
        await open.open({ zone: bob.did, app: "notes", window: "a" });
        expect(made).toHaveBeenCalledTimes(1);
        const [view, zone, entry] = made.mock.calls[0];
        expect(view).toMatchObject({ id: views[0].id, app: "notes" });
        expect(zone).toBe(bob);
        expect(entry).toMatchObject({ id: "notes", instance: "notes@bob", kind: "app" });
    });

    it("keeps Zones apart", async () => {
        const open = service();
        await open.open({ zone: bob.did, app: "messagehub" });
        await open.open({ zone: carol.did, app: "messagehub" });
        expect(opened.map((view) => view.url)).toEqual(["https://bob.example/messagehub", "https://carol.example/messagehub"]);
        expect(new Set(opened.map((view) => view.id)).size).toBe(2);
    });

    it("reuses windows of a multi-window app by their path", async () => {
        const open = service();
        await open.open({ zone: bob.did, app: "notes", window: "a" });
        await open.open({ zone: bob.did, app: "notes", window: "b" });
        await open.open({ zone: bob.did, app: "notes", window: "a" });
        await open.open({ zone: bob.did, app: "notes", mode: "new" });
        expect(opened.map((view) => view.windowPath)).toEqual(["a", "b", ""]);
    });

    it("says why it cannot", async () => {
        const open = service();
        await expect(open.open({ zone: "did:bns:nobody", app: "x" })).rejects.toMatchObject({ reason: "zone_not_found" });
        await expect(open.open({ zone: bob.did, app: "nope" })).rejects.toMatchObject({ reason: "app_not_found", app: "nope" });
        const offline = service({ readCatalog: async () => Promise.reject(new Error("down")) });
        await expect(offline.open({ zone: bob.did, app: "notes" })).rejects.toBeInstanceOf(OpenError);
        await expect(offline.open({ zone: bob.did, app: "notes" })).rejects.toMatchObject({ reason: "unreachable" });
    });

    it("finds the app of a link", async () => {
        const open = service();
        await open.openLink("https://notes.bob.example/a?b=1");
        await open.openLink("https://bob.example/taskcenter?taskid=7");
        await open.openLink("buckyos://app.open?v=1&zone=carol.example&app=messagehub&path=%2F%3Fnotify%3D2");
        expect(opened.map((view) => view.url)).toEqual([
            "https://notes.bob.example/a?b=1",
            "https://bob.example/taskcenter?taskid=7",
            "https://carol.example/messagehub?notify=2",
        ]);
        await expect(open.openLink("https://evil.example/")).rejects.toMatchObject({ reason: "zone_not_found" });
        await expect(open.openLink("buckyos://sign.payload?v=1")).rejects.toMatchObject({ reason: "unsupported" });
    });

    it("takes a notification to the app's own page, else to its card", async () => {
        const open = service();
        const alert = (target: any) => ({ tag: "t", account: "did:bns:me", zone: bob.did, zoneLabel: "", title: "", body: "", level: "sound" as const, target, atMs: 0 });
        await expect(open.openAlert(alert({ kind: "notify", notify_id: "gone" }))).rejects.toMatchObject({ reason: "not_here" });
        await expect(open.openAlert({ ...alert({ kind: "activity" }), account: "wrong" })).rejects.toMatchObject({ reason: "not_owner" });
        await open.openAlert(alert({ kind: "notify", notify_id: "nt-1", link: "https://wiki.bob.example/page" }));
        await open.openAlert(alert({ kind: "notify", notify_id: "nt-2", link: "https://evil.example/" }));
        await open.openAlert(alert({ kind: "notify", notify_id: "nt-3", link: null }));
        await open.openAlert(alert({ kind: "message", msg_id: "msg-A", session_id: "dm:1", entity_id: "did:bns:x" }));
        await open.openAlert(alert({ kind: "task", task_id: "t1" }));
        expect(await open.openAlert(alert({ kind: "activity" }))).toBeNull();
        expect(opened.map((view) => view.url)).toEqual([
            "https://bob.example/taskcenter?taskid=t-42",
            "https://bob.example/messagehub?notify=nt-2",
        ]);
        expect(options.focusView).toHaveBeenCalledWith(expect.any(String), "https://bob.example/messagehub?notify=nt-3");
        expect(options.focusView).toHaveBeenCalledWith(expect.any(String), "https://bob.example/messagehub?entityId=did%3Abns%3Ax&sessionId=dm%3A1&messageId=msg-A");
    });

    it("reads an unread notice it opens, from an alert or a row; a question stays, and a read that fails still opens", async () => {
        acked.length = 0;
        const notifyChanged = vi.fn();
        const open = service({ notifyChanged });
        const alert = (target: any) => ({ tag: "t", account: "did:bns:me", zone: bob.did, zoneLabel: "", title: "", body: "", level: "sound" as const, target, atMs: 0 });
        await open.openAlert(alert({ kind: "notify", notify_id: "nt-2", link: null }));
        await open.openActivity(bob, { kind: "notify", item: { notifyId: "nt-4" } } as any);
        expect(acked).toEqual(["nt-2", "nt-4"]);
        expect(notifyChanged).toHaveBeenCalledTimes(2);
        // A question is read by answering it; one read already is not read again; one that is gone is not read.
        await open.openAlert(alert({ kind: "notify", notify_id: "ask", link: null }));
        await open.openAlert(alert({ kind: "notify", notify_id: "seen", link: null }));
        await expect(open.openAlert(alert({ kind: "notify", notify_id: "gone" }))).rejects.toMatchObject({ reason: "not_here" });
        // What an alert about several things opens is the list: nothing is read.
        expect(await open.openAlert(alert({ kind: "activity" }))).toBeNull();
        expect(acked).toEqual(["nt-2", "nt-4"]);
        // The Zone does not take the read: the card opens all the same.
        await open.openAlert(alert({ kind: "notify", notify_id: "nt-3", link: null }));
        expect(options.focusView).toHaveBeenLastCalledWith(expect.any(String), "https://bob.example/messagehub?notify=nt-3");
        expect(acked).toEqual(["nt-2", "nt-4"]);
        expect(notifyChanged).toHaveBeenCalledTimes(2);
    });

    it("asks a phone to enter the Zone first", async () => {
        const enterZone = vi.fn(async () => false);
        const open = service({ formFactor: "mobile", enterZone });
        await expect(open.open({ zone: carol.did, app: "messagehub" })).rejects.toMatchObject({ reason: "canceled" });
        expect(enterZone).toHaveBeenCalledWith(carol.did);
        expect(opened).toHaveLength(0);
    });
});

describe("opening content", () => {
    const source = { kind: "cyfs-path" as const, path: "cyfs:///home/bob/a.txt" };
    const handler = (window: "reuse" | "new") => ({
        provider: "app",
        app_instance_id: "notes@bob",
        handler_id: "edit",
        handler_version: 1,
        selectors: [{ mime: "text/*" }],
        intents: { open: { entry: { type: "web", path: "/edit?src={source}" }, modes: ["edit"], window, priority: 50 } },
        enabled: true,
    });

    it("goes to the app that handles it", async () => {
        registry.handlers = { "notes@bob#edit": handler("reuse") };
        const open = service();
        const view = await open.openContent(bob.did, { source }, "default");
        expect(opened[0].url).toMatch(/^https:\/\/notes\.bob\.example\/edit\?src=cyfs%3A%2F%2F%2Fhome%2Fbob%2Fa\.txt&requestId=/);
        expect(options.setLaunch).toHaveBeenCalledWith(view.id, expect.objectContaining({ source, mode: "edit" }));
    });

    it("hands it to a running app first", async () => {
        registry.handlers = { "notes@bob#edit": handler("reuse") };
        const open = service({ sendOpen: vi.fn(async () => "accepted" as const) });
        await open.open({ zone: bob.did, app: "notes" });
        await open.openContent(bob.did, { source }, "default");
        expect(opened).toHaveLength(1);
        expect(options.focusView).toHaveBeenCalledWith(views[0].id);
    });

    it("falls back to Preview, and never gives it back to the app that asked", async () => {
        registry.handlers = { "notes@bob#edit": handler("new") };
        const open = service();
        await open.openContent(bob.did, { source }, "default", { from: "notes@bob", hints: { name: "a.txt" } });
        await open.openContent(bob.did, { source }, "preview", { newWindow: true });
        expect(opened.map((view) => view.app)).toEqual(["preview", "preview"]);
        expect(opened[0].url).toBe("https://bob.example/app/preview?open=cyfs%3A%2F%2F%2Fhome%2Fbob%2Fa.txt&name=a.txt");
    });

    it("lets the user choose", async () => {
        registry.handlers = { "notes@bob#edit": handler("new") };
        const choose = vi.fn(async () => "notes@bob#edit");
        const open = service({ choose });
        await open.openContent(bob.did, { source }, "chooser");
        expect(choose).toHaveBeenCalledWith(expect.objectContaining({ handlers: expect.arrayContaining([{ key: "notes@bob#edit", label: "Notes" }]) }));
        expect(opened[0].app).toBe("notes");
        const canceled = service({ choose: async () => null });
        await expect(canceled.openContent(bob.did, { source }, "chooser")).rejects.toBeInstanceOf(OpenError);
    });
});

it("opens registered pages without an app catalog, asking only for an unbound intent", async () => {
    const choose = vi.fn(async () => carol.did);
    const open = service({ choose, readCatalog: vi.fn() });
    await open.openLink("https://jump.buckyos.org/go/app.install#v=1&identifier=notes&zone=bob.example");
    await open.openLink("buckyos://dialog.open?v=1&zone=bob.example&intent=file.saveas&url=https%3A%2F%2Fcdn.example%2Ffile");
    await open.openLink("buckyos://share.open?v=1&zone=carol.example&token=abc");
    expect(choose).toHaveBeenCalledTimes(1);
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ candidate: bob.did }));
    expect(opened.map(v => v.url)).toEqual([
        "https://carol.example/sysdlg/app_installer?identifier=notes",
        "https://bob.example/sysdlg/saveas?url=https%3A%2F%2Fcdn.example%2Ffile",
        "https://share.carol.example/s/abc",
    ]);
});

describe("workspace views", () => {
    const a = "aiws-2612a0b3";
    const b = "aiws-2612k8r2";
    const local = [{ workspace_id: "ws_2612a0b3", title: "Trip" }, { workspace_id: "ws_2612k8r2", title: "Trip" }];
    const catalogFor: typeof readCatalog = async (zone, _channel, viewer) =>
        buildCatalog(zone, [], null, viewer, Date.now(), {
            local,
            joined: ["carol.example", "away.example"].map((zone_host) => ({ ...local[0], zone_host })),
        });

    it("focuses the same view from a launcher, a page, app.open and a notification, separately from the list", async () => {
        const open = service({ readCatalog: catalogFor });
        await open.open({ zone: bob.did, app: "aiworkspace" });
        await open.open({ zone: bob.did, app: a });
        await open.openLink(`https://${b}.bob.example/trip?lang=zh`);
        expect(opened.map((view) => view.appInstance)).toEqual(["aiworkspace", a, b]);
        expect(new Set(opened.map((view) => view.id)).size).toBe(3);
        views[1].path = "/trip/map?id=original";
        views[1].minimized = true;
        await open.openLink(`https://${a}.bob.example/trip?lang=en`);
        await open.openLink(`buckyos://app.open?v=1&zone=bob.example&app=${a}`);
        await open.open({ zone: bob.did, app: b, mode: "new", window: "other" });
        await open.openLink(`https://bob.example/?open-app=${b}&path=%2F%3Fid%3Dcanvas%26block%3Ditem%26p.date%3Dtoday`);
        await open.openAlert({
            account: "did:bns:me", zone: bob.did, tag: "t", zoneLabel: "Bob", title: "", body: "", atMs: 0, level: "sound",
            target: { kind: "notify", notify_id: "aiws", link: null },
        });
        expect(options.focusView).toHaveBeenNthCalledWith(1, views[1].id, undefined);
        expect(options.focusView).toHaveBeenNthCalledWith(2, views[1].id, undefined);
        expect(options.focusView).toHaveBeenNthCalledWith(3, views[2].id, undefined);
        expect(options.focusView).toHaveBeenNthCalledWith(4, views[2].id, `https://${b}.bob.example/?id=canvas&block=item&p.date=today`);
        expect(options.focusView).toHaveBeenNthCalledWith(5, views[2].id, `https://${b}.bob.example/trip/map?id=canvas&annotation=note&record=record`);
        expect(opened).toHaveLength(3);
        await expect(open.open({ zone: bob.did, app: b, path: "/sso_callback?nonce=bad" })).rejects.toMatchObject({ reason: "unsupported" });
    });

    it("opens unlisted direct pages but never derives a host from an unknown launcher id", async () => {
        const open = service({ readCatalog: catalogFor });
        await open.openLink("https://aiws-2612else.bob.example/trip/map?id=shared");
        expect(opened[0]).toMatchObject({ app: "aiws-2612else", appInstance: "aiws-2612else" });
        await expect(open.open({ zone: bob.did, app: "aiws-2612else" })).rejects.toMatchObject({ reason: "app_not_found" });
        expect(opened).toHaveLength(1);
    });

    it("preserves a deep page when another open arrives while its window is being created", async () => {
        let ready!: () => void;
        const pending = new Promise<void>((resolve) => { ready = resolve; });
        const open = service({ readCatalog: catalogFor });
        const create = options.openView;
        options.openView = vi.fn(async (request) => {
            await pending;
            return create(request);
        });
        const link = open.openLink(`https://${a}.bob.example/trip/map?id=canvas`);
        await vi.waitFor(() => expect(options.openView).toHaveBeenCalledOnce());
        const icon = open.open({ zone: bob.did, app: a });
        await new Promise((resolve) => setTimeout(resolve, 0));
        ready();
        const [first, second] = await Promise.all([link, icon]);
        expect(first?.id).toBe(second?.id);
        expect(opened).toHaveLength(1);
        expect(options.focusView).toHaveBeenCalledWith(first?.id, undefined);
    });

    it("keeps the same short label in different Zones separate and never sends a local launch callback abroad", async () => {
        const openExternal = vi.fn(async () => undefined);
        const open = service({ readCatalog: catalogFor, openExternal });
        await open.open({ zone: bob.did, app: a });
        await open.open({ zone: bob.did, app: a + ".carol.example" });
        await open.open({ zone: carol.did, app: a });
        await open.open({ zone: bob.did, app: a + ".away.example", path: "/sso_callback?nonce=unsafe" });
        expect(opened.map((view) => view.zone)).toEqual([bob.did, carol.did]);
        expect(new Set(opened.map((view) => view.id)).size).toBe(2);
        expect(options.focusView).toHaveBeenCalledWith(views[1].id, undefined);
        expect(openExternal).toHaveBeenCalledWith("https://aiws-2612a0b3.away.example/");
        await expect(open.open({ zone: bob.did, app: a + ".unknown.example" })).rejects.toMatchObject({ reason: "app_not_found" });
        expect(openExternal).toHaveBeenCalledTimes(1);
    });

    function delayedCatalog(apps: typeof installed = []) {
        let finish!: (items: typeof local) => void;
        const rows = new Promise<typeof local>((resolve) => { finish = resolve; });
        const channel: ZoneChannel = {
            fetch: async () => new Response(null, { status: 404 }),
            rpc: async <T,>(_service: string, method: string, params?: Record<string, unknown>) => {
                if (method === "apps.list") return { apps } as T;
                if (params?.joined_zones) return new Promise<T>(() => undefined);
                return { ok: true, workspaces: await rows } as T;
            },
        };
        const loader: typeof readCatalog = (zone, _channel, viewer, defer) => readCatalog(zone, channel, viewer, defer);
        return { finish, loader };
    }

    it("never resolves a stale workspace reference to an installed app sharing its id", async () => {
        const instance = a + "@bob";
        const { loader } = delayedCatalog([{ ...installed[0], app_id: a, app_instance_id: instance }]);
        const open = service({ readCatalog: loader });
        await open.open({ zone: bob.did, app: instance });
        await expect(open.open({ zone: bob.did, app: a })).rejects.toMatchObject({ reason: "app_not_found" });
        await expect(open.openLink(`https://${a}.bob.example/`)).rejects.toMatchObject({ reason: "app_not_found" });
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ appInstance: instance, url: "https://notes.bob.example/" });
        expect(options.focusView).not.toHaveBeenCalled();
    });

    it("does not wait for the local directory to open regular apps or for remote Zones to open local workspaces", async () => {
        const { finish, loader } = delayedCatalog();
        const open = service({ readCatalog: loader });
        const cold = open.open({ zone: bob.did, app: a });
        await open.open({ zone: bob.did, app: "messagehub" });
        expect(opened.map((view) => view.app)).toEqual(["messagehub"]);
        finish(local);
        await cold;
        expect(opened.map((view) => view.app)).toEqual(["messagehub", a]);
    });

    it("drops a late workspace list and open request when the account changes", async () => {
        const { finish, loader } = delayedCatalog();
        let account = "first";
        const open = service({ readCatalog: loader, account: () => account });
        await open.catalog(bob);
        const cold = open.open({ zone: bob.did, app: a });
        account = "second";
        open.syncCatalogs();
        finish(local);
        await expect(cold).rejects.toMatchObject({ reason: "not_owner" });
        expect(open.cachedCatalog(bob)).toBeUndefined();
        expect(opened).toHaveLength(0);
    });

    it("does not focus a view left over from a different account", async () => {
        const open = service({ readCatalog: catalogFor });
        await open.open({ zone: bob.did, app: a });
        views[0].account = "former";
        await expect(open.openLink(`https://${a}.bob.example/`)).rejects.toMatchObject({ reason: "not_owner" });
        expect(options.focusView).not.toHaveBeenCalled();
        expect(opened).toHaveLength(1);
    });

    it("ignores an older response after a refresh confirmed revocation", async () => {
        const old = delayedCatalog();
        const latest = delayedCatalog();
        const loaders = [old.loader, latest.loader];
        const open = service({ readCatalog: (...args) => loaders.shift()!(...args) });
        await open.catalog(bob);
        await open.catalog(bob, 0);
        latest.finish([local[1]]);
        await vi.waitFor(() => expect(findApp(open.cachedCatalog(bob)!, b)).toBeDefined());
        old.finish([local[0]]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(findApp(open.cachedCatalog(bob)!, a)).toBeUndefined();
        expect(findApp(open.cachedCatalog(bob)!, b)).toBeDefined();
    });
});

describe("shares", () => {
    const message = { requestId: "request-1", handlerId: "share-message", items: [{ kind: "text" as const, text: "hi" }] };
    const catalog = buildCatalog(bob, installed as any, system, { formFactor: "desktop", isAdmin: false });
    const target = (app: string, patch: Partial<ShareTarget> = {}): ShareTarget => ({
        key: `k#${app}`, handlerId: "share", app: findApp(catalog, app) ?? null, specificity: 1, priority: 1, ...patch,
    });

    it("open the app and wait for its page", async () => {
        const open = service();
        const view = await open.share(bob.did, target("wiki", { path: "/share" }), message);
        expect(opened[0].url).toBe("https://wiki.bob.example/share");
        expect(options.sendShare).toHaveBeenCalledWith(view.id, message, undefined);
    });

    it("go to the window used last without moving it, then bring it to the front", async () => {
        const open = service();
        await open.open({ zone: bob.did, app: "messagehub", path: "/?entityId=x" });
        const view = await open.share(bob.did, target("messagehub"), message);
        expect(opened).toHaveLength(1);
        expect(options.sendShare).toHaveBeenCalledWith(view.id, message, undefined);
        expect(options.focusView).toHaveBeenLastCalledWith(view.id);
    });

    it("go to the page for shares when an app shows another one", async () => {
        const sendShare = vi.fn(async (_view: string, _message: unknown, nextPage?: boolean) => (nextPage ? ("accepted" as const) : ("unsupported" as const)));
        const open = service({ sendShare });
        await open.open({ zone: bob.did, app: "wiki", path: "/page" });
        const view = await open.share(bob.did, target("wiki", { path: "/share" }), message);
        expect(sendShare.mock.calls.map((call) => call[2])).toEqual([undefined, true]);
        expect(options.focusView).toHaveBeenLastCalledWith(view.id, "https://wiki.bob.example/share");
    });

    it("say that a system app takes none yet, and that one was refused", async () => {
        const sendShare = vi.fn(async () => "unsupported" as "unsupported" | "refused");
        const open = service({ sendShare });
        await open.open({ zone: bob.did, app: "messagehub" });
        await expect(open.share(bob.did, target("messagehub"), message)).rejects.toMatchObject({ reason: "no_share", app: "messagehub" });
        sendShare.mockResolvedValue("refused");
        await expect(open.share(bob.did, target("messagehub"), message)).rejects.toMatchObject({ reason: "failed" });
    });

    it("make another window of an app that wants one for each", async () => {
        const open = service();
        await open.open({ zone: bob.did, app: "notes" });
        await open.share(bob.did, target("notes", { path: "/share", newWindow: true }), message);
        expect(opened).toHaveLength(2);
        await open.share(bob.did, target("notes", { path: "/share" }), message);
        expect(opened).toHaveLength(2);
    });

    it("stay in the panel when the user does not go to the other Zone", async () => {
        const open = service({ enterZone: async () => false });
        await expect(open.share(bob.did, target("messagehub"), message)).rejects.toMatchObject({ reason: "canceled" });
        expect(opened).toHaveLength(0);
        expect(options.sendShare).not.toHaveBeenCalled();
    });
});
