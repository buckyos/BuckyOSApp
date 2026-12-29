import { describe, expect, it } from "vitest";
import type { ZoneChannel } from "@buckyos/desktop-shared/channel";
import type { AppSummary } from "@buckyos/desktop-shared/controlPanel/apps";
import { appName, appOfUrl, buildCatalog, findApp, keepWorkspaces, pagePath, pageUrl, readCatalog } from "./catalog";

const zone = { did: "did:bns:bob", host: "bob.example" };
const summary = (patch: Partial<Record<keyof AppSummary, unknown>>) =>
    ({
        app_id: "notes.example",
        app_instance_id: "notes.example@bob",
        runtime_type: "web",
        show_name: "Notes",
        web_hosts: ["notes"],
        enable: true,
        app_icon_url: "/icon.png",
        window: null,
        ...patch,
    }) as unknown as AppSummary;
const system = {
    version: 1,
    apps: [
        { id: "messagehub", names: { en: "Message Hub", zh: "消息" }, icon: "/system-apps/messagehub.svg", path: "/messagehub", window: { instance: "single" } },
        { id: "files", names: { en: "Files" }, path: "/app/files", window: { instance: "multi" } },
        { id: "users-agents", names: { en: "Users" }, path: "/app/users-agents", audience: "admin" },
        { id: "wide", names: { en: "Wide" }, path: "/app/wide", form_factors: ["desktop"] },
        { id: "evil", path: "//evil.example/x" },
    ],
};
const viewer = { formFactor: "desktop" as const, isAdmin: false };

describe("the app catalog of a Zone", () => {
    const catalog = buildCatalog(
        zone,
        [
            summary({}),
            summary({ app_instance_id: "notes.example@alice", web_hosts: ["notes-alice"] }),
            summary({ app_id: "svc", app_instance_id: "svc@bob", web_hosts: [] }),
            summary({ app_id: "jarvis", app_instance_id: "jarvis@bob", runtime_type: "agent", web_hosts: ["jarvis-bob"] }),
        ],
        system,
        viewer
    );

    it("joins the system apps and what is installed", () => {
        expect(catalog.entries.map((entry) => entry.instance)).toEqual([
            "messagehub",
            "files",
            "wide",
            "notes.example@bob",
            "notes.example@alice",
            "jarvis@bob",
        ]);
        expect(buildCatalog(zone, [], system, { formFactor: "mobile", isAdmin: true }).entries.map((entry) => entry.id)).toEqual([
            "messagehub",
            "files",
            "users-agents",
        ]);
    });

    it("offers My SN Account only to the owner of a Zone with an SN", async () => {
        const app = { id: "my-sn-account", audience: "sn_owner", show_in_launcher: false, path: "/app/my-sn-account" };
        const list = async (is_zone_owner: boolean, has_sn?: boolean) => {
            const channel: ZoneChannel = {
                fetch: async () => Response.json({ apps: [app] }),
                rpc: async <T,>() => ({ apps: [], is_zone_owner, has_sn }) as T,
            };
            return readCatalog(zone, channel, { formFactor: "mobile", isAdmin: true });
        };
        expect((await list(false, true)).entries).toEqual([]);
        expect((await list(true, false)).entries).toEqual([]);
        expect((await list(true)).entries).toEqual([]);
        const [account] = (await list(true, true)).entries;
        expect(account).toMatchObject({ id: app.id, launcher: true, kind: "system" });
        expect(pageUrl(account)).toBe("https://bob.example/app/my-sn-account");
    });

    it("opens an Agent's home page but does not launch it", () => {
        // The desktop's My Agent entry asks for it by its AppId (`app.open`).
        const jarvis = findApp(catalog, "jarvis", "bob");
        expect(jarvis).toMatchObject({ instance: "jarvis@bob", kind: "app", launcher: false });
        expect(pageUrl(jarvis!)).toBe("https://jarvis-bob.bob.example/");
        expect(findApp(catalog, "notes.example")?.launcher).toBe(true);
    });

    it("still offers the pages an older Zone has", () => {
        const old = buildCatalog(zone, [], null, viewer);
        expect(old.systemApps).toBe("unavailable");
        expect(old.entries.map((entry) => entry.home)).toEqual(["/messagehub", "/homestation", "/workspace", "/taskcenter"]);
    });

    it("reads window declarations and images", () => {
        expect(findApp(catalog, "messagehub")?.window.instance).toBe("single");
        expect(findApp(catalog, "files")?.window.instance).toBe("multi");
        expect(findApp(catalog, "messagehub")?.icon).toBe("https://bob.example/system-apps/messagehub.svg");
        expect(findApp(catalog, "notes.example")?.icon).toBe("https://notes.bob.example/icon.png");
    });

    it("prefers the user's own instance", () => {
        expect(findApp(catalog, "notes.example", "alice")?.instance).toBe("notes.example@alice");
        expect(findApp(catalog, "notes.example@bob", "alice")?.instance).toBe("notes.example@bob");
        expect(findApp(catalog, "nope")).toBeUndefined();
    });

    it("keeps a page on the app's own origin", () => {
        const notes = findApp(catalog, "notes.example")!;
        expect(pageUrl(notes)).toBe("https://notes.bob.example/");
        expect(pageUrl(notes, "/a?b=1#c")).toBe("https://notes.bob.example/a?b=1#c");
        expect(pageUrl(notes, "//evil.example/")).toBe("https://notes.bob.example/");
        expect(pageUrl(notes, "https://evil.example/")).toBe("https://notes.bob.example/");
        const files = findApp(catalog, "files")!;
        expect(pageUrl(files)).toBe("https://bob.example/app/files");
        expect(pageUrl(files, "/recent?x=1")).toBe("https://bob.example/app/files/recent?x=1");
        expect(pageUrl(files, "/?path=%2Fa")).toBe("https://bob.example/app/files?path=%2Fa");
        expect(pageUrl(files, "/@evil.example/")).toBe("https://bob.example/app/files/@evil.example/");
    });

    it("reads a system page back as a path inside the app", () => {
        const files = findApp(catalog, "files")!;
        for (const path of ["/recent?x=1", "/?path=%2Fa", "/#top"]) {
            expect(pagePath(files, pageUrl(files, path).slice("https://bob.example".length))).toBe(path);
        }
        expect(pagePath(files, "/app/files")).toBe("/");
        expect(pagePath(findApp(catalog, "notes.example")!, "/a?b=1")).toBe("/a?b=1");
    });

    it("finds the app of a page", () => {
        expect(appOfUrl(catalog, new URL("https://notes-alice.bob.example/x?y=1"))).toMatchObject({ entry: { instance: "notes.example@alice" }, path: "/x?y=1" });
        expect(appOfUrl(catalog, new URL("https://bob.example/app/files/a"))).toMatchObject({ entry: { id: "files" }, path: "/a" });
        expect(appOfUrl(catalog, new URL("https://bob.example/messagehub?notify=1"))).toMatchObject({ entry: { id: "messagehub" }, path: "/?notify=1" });
        expect(appOfUrl(catalog, new URL("https://bob.example/messagehubs"))).toBeUndefined();
        expect(appOfUrl(catalog, new URL("https://unknown.bob.example/"))).toBeUndefined();
    });

    it("names an app in the viewer's language", () => {
        expect(appName(findApp(catalog, "messagehub")!, "zh")).toBe("消息");
        expect(appName(findApp(catalog, "files")!, "ja")).toBe("Files");
        const listed = buildCatalog(zone, [], { version: 1, apps: [{ id: "settings", names: { en: "Settings", "zh-CN": "设置", "zh-TW": "設定" }, path: "/app/settings" }] }, viewer);
        expect(appName(findApp(listed, "settings")!, "zh")).toBe("设置");
        expect(appName(findApp(listed, "settings")!, "zh-TW")).toBe("設定");
    });
});

describe("AI Workspace directory", () => {
    const aiws = { apps: [{ id: "aiworkspace", path: "/workspace", icon: "/system-apps/aiworkspace.svg", window: { instance: "multi", width: 1100 } }] };
    const first = { workspace_id: "ws_2612a0b3", title: "Trip", cover: { workspace_id: "ws_2612a0b3", object_id: "sha256:abc", media_type: "image/jpeg" } };
    const shared = { workspace_id: "ws_2612k8r2", title: "Trip", owner_principal: "alice" };

    it("lists visible local and joined workspaces separately without opening sessions", async () => {
        const calls: unknown[] = [];
        const channel: ZoneChannel = {
            fetch: async () => Response.json(aiws),
            rpc: async <T,>(service: string, method: string, params?: Record<string, unknown>) => {
                calls.push([service, method, params]);
                if (method === "apps.list") return { apps: [] } as T;
                if (params?.joined_zones) return {
                    ok: true, joined: [
                        { ...first, zone_host: "Carol.Example.", cover_preview: "data:image/png;base64,AA==" },
                        { ...first, zone_host: zone.host }, { ...first, zone_host: "carol.example/user" },
                    ], unavailable_zones: 2,
                } as T;
                return { ok: true, workspaces: [first, shared, first, { ...shared, workspace_id: "ws_2613xxxx" }] } as T;
            },
        };
        const catalog = await readCatalog(zone, channel, viewer);
        expect(calls).toEqual([
            ["control-panel", "apps.list", {}],
            ["aiworkspace", "ws.list", {}],
            ["aiworkspace", "ws.list", { joined_zones: true }],
        ]);
        expect(catalog.unavailableZones).toBe(2);
        expect(catalog.entries.map((entry) => entry.id)).toEqual(["aiworkspace", "aiws-2612a0b3", "aiws-2612k8r2", "aiws-2612a0b3.carol.example"]);
        const [list, a, b, remote] = catalog.entries;
        expect(pageUrl(list)).toBe("https://bob.example/workspace");
        expect(a).toMatchObject({
            instance: a.id, name: "Trip · aiws-2612a0b3", workspace: { workspaceId: first.workspace_id },
            window: { instance: "single", width: 1100 }, icon: "https://bob.example/kapi/aiworkspace/repr/ws_2612a0b3/sha256:abc?edge=320",
        });
        expect(b.name).not.toBe(a.name);
        expect(pageUrl(a)).toBe("https://aiws-2612a0b3.bob.example/");
        expect(pageUrl(remote)).toBe("https://aiws-2612a0b3.carol.example/");
        expect(remote.workspace?.zoneHost).toBe("carol.example");
        expect(remote.icon).toBe("data:image/png;base64,AA==");
        expect(appOfUrl(catalog, new URL(pageUrl(remote)))).toBeUndefined();
        const path = "/trip/map?id=1&block=x&annotation=a&record=r&occ=123&page=control&p.x=34";
        expect(appOfUrl(catalog, new URL(pageUrl(a, path)))).toEqual({ entry: a, path });
    });

    it("keeps unlisted direct links out of the launcher and rejects missing or invalid short labels", () => {
        const catalog = buildCatalog(zone, [], aiws, viewer);
        const link = appOfUrl(catalog, new URL("https://aiws-2612a0b3.bob.example/trip/map?id=1"));
        expect(link).toMatchObject({ entry: { launcher: false, instance: "aiws-2612a0b3" }, path: "/trip/map?id=1" });
        expect(findApp(catalog, "aiws-2612a0b3")).toBeUndefined();
        for (const host of ["aiws-2613abcd.bob.example", "aiws-2612a0b3.alias.bob.example", "aiws-2612a0b3.bob.example.evil", "x@aiws-2612a0b3.bob.example"]) {
            expect(appOfUrl(catalog, new URL(`https://${host}/`))).toBeUndefined();
        }
        expect(appOfUrl(catalog, new URL("https://aiws-2612a0b3.bob.example/sso_callback?nonce=abc"))).toBeUndefined();
    });

    it("does not shadow a system id, an installed app id or instance, even if hidden", () => {
        const a = "aiws-2612a0b3";
        for (const catalog of [
            buildCatalog(zone, [], { apps: [...aiws.apps, { id: a, path: "/test", audience: "admin" }] }, viewer, 0, { local: [first] }),
            buildCatalog(zone, [summary({ app_id: a })], aiws, viewer, 0, { local: [first] }),
            buildCatalog(zone, [summary({ app_instance_id: a })], aiws, viewer, 0, { local: [first] }),
            buildCatalog(zone, [summary({ web_hosts: [a] })], aiws, viewer, 0, { local: [first] }),
        ]) {
            expect(catalog.entries.some((entry) => entry.workspace)).toBe(false);
            expect(appOfUrl(catalog, new URL(`https://${a}.bob.example/`))).toBeUndefined();
        }
    });

    it("keeps regular apps on business or transport failure", async () => {
        const channel: ZoneChannel = {
            fetch: async () => Response.json(aiws),
            rpc: async <T,>(_service: string, method: string, params?: Record<string, unknown>) => {
                if (method === "apps.list") return { apps: [summary({})] } as T;
                if (params?.joined_zones) throw Error("offline");
                return { ok: false, workspaces: [first] } as T;
            },
        };
        expect((await readCatalog(zone, channel, viewer)).entries.map((entry) => entry.id)).toEqual(["aiworkspace", "notes.example"]);
    });

    it("knows what may be shared with the workspaces of this Zone only", () => {
        const share_targets = [{ id: "place", title: "Add to places", selectors: [{ schema: "google.maps.place" }], to: "table" as const }];
        const catalog = buildCatalog(zone, [], aiws, viewer, 0, {
            local: [{ ...first, share_targets, owner_principal: "bob", opened_at: "2026-12-01T00:00:00Z" }, { ...shared, share_targets: [] }],
            joined: [{ ...first, share_targets, zone_host: "carol.example" }],
        });
        expect(catalog.entries.map((entry) => entry.share)).toEqual([
            undefined,
            { targets: share_targets, title: "Trip", owner: "bob", openedAt: Date.parse("2026-12-01T00:00:00Z") },
            undefined,
            undefined,
        ]);
    });

    it("tells workspaces on their way from those that could not be read, and keeps the ones it knew", async () => {
        let ok = true;
        const channel: ZoneChannel = {
            fetch: async () => Response.json(aiws),
            rpc: async <T,>(_service: string, method: string, params?: Record<string, unknown>) => {
                if (method === "apps.list") return { apps: [] } as T;
                if (params?.joined_zones) return { ok: true, joined: [] } as T;
                return { ok, workspaces: [first] } as T;
            },
        };
        const read = async () => {
            let rest: { local: Promise<void>; snapshot: () => ReturnType<typeof buildCatalog> } | undefined;
            const now = await readCatalog(zone, channel, viewer, (value) => (rest = value as typeof rest));
            await rest!.local;
            return { now, then: rest!.snapshot() };
        };
        const good = await read();
        expect(good.now.workspaces).toBe("loading");
        expect(good.then).toMatchObject({ workspaces: undefined, entries: [{ id: "aiworkspace" }, { id: "aiws-2612a0b3" }] });
        ok = false;
        const bad = await read();
        expect(keepWorkspaces(bad.now, good.then).entries.map((entry) => entry.id)).toEqual(["aiworkspace", "aiws-2612a0b3"]);
        expect(bad.then.workspaces).toBe("failed");
        expect(keepWorkspaces(bad.then, good.then).entries.map((entry) => entry.id)).toEqual(["aiworkspace"]);
    });
});
