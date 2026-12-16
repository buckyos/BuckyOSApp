import { describe, expect, it, vi } from "vitest";
import { FrameHosts, type FrameHostsOptions } from "./frameHosts";

const view = { id: "v1", zone: "did:bns:bob", app: "notes", appInstance: "notes@bob" };
/** A view's messages go out one after another: what was sent after the first has reached the page by then. */
const delivered = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(patch: Partial<FrameHostsOptions> = {}) {
    const sent: { view: string; event: string; payload: { type: string; payload: any; id?: string } }[] = [];
    const options: FrameHostsOptions = {
        formFactor: "desktop",
        container: "desktop-app",
        emit: async (viewId, event, payload) => {
            sent.push({ view: viewId, event, payload: payload as any });
        },
        look: () => ({ mode: "dark", locale: "zh" }),
        accent: () => "#112233",
        presentation: () => "window",
        onAppOpen: vi.fn(async () => ({ ok: true as const })),
        onContentOpen: vi.fn(),
        onTitle: vi.fn(),
        onRequestClose: vi.fn(),
        ...patch,
    };
    const hosts = new FrameHosts(options);
    hosts.open(view);
    const message = (type: string, payload: unknown, extra: object = {}) =>
        hosts.receive(view.id, { protocol: "buckyos.app-frame", version: 1, type, payload, ...extra });
    const hello = () => message("frame.hello", { nonce: "n1", appCapabilities: ["open", "beforeClose", "back"] });
    return { hosts, sent, options, message, hello };
}

describe("frame hosts", () => {
    it("on a phone draw the header of this version: they tell the page what covers it and hear where it scrolled", async () => {
        const onScroll = vi.fn();
        const { hosts, sent, message, hello } = setup({ formFactor: "mobile", container: "mobile-app", onScroll });
        hosts.setInsets(view.id, { top: 104, bottom: 110 });
        hello();
        const init = sent[0].payload.payload;
        expect(init.shellCapabilities).toEqual(expect.arrayContaining(["header", "header.v2", "header.v3"]));
        expect(init.insets).toEqual({ top: 104, bottom: 110 });
        hosts.setInsets(view.id, { top: 104, bottom: 110 });
        hosts.setInsets(view.id, { top: 52, bottom: 110 });
        await delivered();
        expect(sent.filter((entry) => entry.payload.type === "frame.insets").map((entry) => entry.payload.payload)).toEqual([{ top: 52, bottom: 110 }]);
        message("frame.scroll", { top: 300, end: false });
        expect(onScroll).toHaveBeenCalledWith(view, { top: 300, end: false });
        hosts.headerEvent(view.id, { kind: "address", value: "example.org" });
        await delivered();
        expect(sent.at(-1)?.payload).toMatchObject({ type: "header.event", payload: { kind: "address", value: "example.org" } });
    });

    it("on a phone take a title panel and an address row's action, and tell the page when they are pressed", async () => {
        const onHeader = vi.fn();
        const { hosts, sent, message, hello } = setup({ formFactor: "mobile", container: "mobile-app", onHeader });
        hello();
        const action = { id: "add", label: "Give a task", icon: "plus" };
        message("header.set", { title: "Agent", title_panel: { open: true }, second_row: { kind: "address", value: "a.example", action } });
        expect(onHeader).toHaveBeenLastCalledWith(view, { title: "Agent", title_panel: { open: true }, second_row: { kind: "address", value: "a.example", action } });
        hosts.headerEvent(view.id, { kind: "title" });
        hosts.headerEvent(view.id, { kind: "address_action", id: "add" });
        await delivered();
        await delivered();
        expect(sent.filter((entry) => entry.payload.type === "header.event").map((entry) => entry.payload.payload)).toEqual([
            { kind: "title" },
            { kind: "address_action", id: "add" },
        ]);
    });

    it("answer a page's hello with what the client knows about the view", () => {
        const { sent, hello } = setup();
        hello();
        expect(sent[0]).toMatchObject({
            view: "v1",
            event: "frame.message",
            payload: {
                type: "frame.init",
                payload: {
                    nonce: "n1",
                    windowId: "v1",
                    container: "desktop-app",
                    theme: { mode: "dark", accent: "#112233" },
                    locale: "zh",
                },
            },
        });
        expect(sent[0].payload.payload.shellCapabilities).toContain("app.open");
        expect(sent[0].payload.payload.shellCapabilities).not.toContain("sysdlg/select");
    });

    it("pass an app's open request on and answer it", async () => {
        const { sent, options, message, hello } = setup();
        hello();
        message("app.open", { app: "files", path: "/a" }, { id: "r1" });
        await vi.waitFor(() => expect(sent.some((entry) => entry.payload.type === "app.openResult")).toBe(true));
        expect(options.onAppOpen).toHaveBeenCalledWith(view, expect.objectContaining({ app: "files", path: "/a" }));
    });

    it("say nothing to a page before its hello", () => {
        const { hosts, sent } = setup();
        hosts.lookChanged();
        expect(sent).toEqual([]);
    });

    it("tell running pages about a new theme", async () => {
        const { hosts, sent, hello } = setup();
        hello();
        hosts.lookChanged();
        await delivered();
        expect(sent.map((entry) => entry.payload.type)).toEqual(["frame.init", "frame.themeChanged", "frame.localeChanged"]);
        expect(sent[1].payload.payload).toEqual({ mode: "dark", accent: "#112233" });
    });

    it("let a view close that does not care, and ask one that does", async () => {
        const { hosts, sent, message, hello } = setup();
        expect(await hosts.mayClose("v1")).toBe(true);
        expect(await hosts.mayClose("nobody")).toBe(true);
        hello();
        const answer = hosts.mayClose("v1");
        await delivered();
        const asked = sent.find((entry) => entry.payload.type === "frame.beforeClose")!;
        message("frame.beforeCloseResult", { decision: "deny" }, { replyTo: asked.payload.id });
        expect(await answer).toBe(false);
    });

    it("keep a view open while its page asks its user, and close it when the page asks", async () => {
        const { hosts, sent, options, message, hello } = setup();
        hello();
        const answer = hosts.mayClose("v1");
        await delivered();
        const asked = sent.find((entry) => entry.payload.type === "frame.beforeClose")!;
        message("frame.beforeCloseResult", { decision: "pending" }, { replyTo: asked.payload.id });
        expect(await answer).toBe(false);
        message("window.requestClose", {});
        expect(options.onRequestClose).toHaveBeenCalledWith(view);
    });

    it("do not ask a new document that never said hello whether it may close", async () => {
        const { hosts, sent, hello } = setup();
        hello();
        hosts.reset("v1");
        expect(await hosts.mayClose("v1")).toBe(true);
        expect(sent.filter((entry) => entry.payload.type === "frame.beforeClose")).toEqual([]);
    });

    it("let a view close whose page went away while it was asked", async () => {
        const { hosts, hello } = setup();
        hello();
        const answer = hosts.mayClose("v1");
        hosts.reset("v1");
        expect(await answer).toBe(true);
    });

    it("give the next document of a view its launch and focus", async () => {
        const { hosts, sent, message, hello } = setup();
        const launch = { requestId: "q", source: { kind: "cyfs-path" as const, path: "cyfs:///a.txt" } };
        hosts.setLaunch("v1", launch);
        hello();
        hosts.setFocused("v1", true);
        hosts.reset("v1");
        await delivered();
        sent.length = 0;
        message("frame.hello", { nonce: "n2", appCapabilities: ["beforeClose"] });
        await delivered();
        expect(sent.map((entry) => entry.payload.type)).toEqual(["frame.init", "frame.focusChanged"]);
        expect(sent[0].payload.payload).toMatchObject({ nonce: "n2", launch });
        expect(sent[1].payload.payload).toEqual({ focused: true });
    });

    it("hand content to a running page and take its answer", async () => {
        const { hosts, sent, message, hello } = setup();
        const request = { requestId: "q", source: { kind: "cyfs-path" as const, path: "cyfs:///a.txt" } };
        expect(await hosts.sendOpen("v1", request)).toBe("refused");
        hello();
        const answer = hosts.sendOpen("v1", request);
        await delivered();
        const asked = sent.find((entry) => entry.payload.type === "frame.open")!;
        message("frame.openResult", { accepted: true }, { replyTo: asked.payload.id });
        expect(await answer).toBe("accepted");
    });

    it("hand a view's messages to its page in the order they were sent, one reaching it before the next goes", async () => {
        const reached: string[] = [];
        let finish: () => void = () => undefined;
        const { hosts, hello } = setup({
            formFactor: "mobile",
            container: "mobile-app",
            emit: (_viewId, _event, payload) => {
                const { type, payload: body } = payload as { type: string; payload: { top?: number } };
                const name = type === "frame.insets" ? `insets ${body.top}` : type;
                // The first takes its time; nothing after it may overtake it.
                if (name === "insets 0") return new Promise<void>((resolve) => (finish = () => (reached.push(name), resolve())));
                reached.push(name);
                return Promise.resolve();
            },
        });
        hello();
        hosts.setInsets(view.id, { top: 0, bottom: 110 });
        hosts.setInsets(view.id, { top: 166, bottom: 110 });
        await delivered();
        expect(reached).toEqual(["frame.init"]);
        finish();
        await delivered();
        expect(reached).toEqual(["frame.init", "insets 0", "insets 166"]);
    });

    describe("shares", () => {
        const share = { requestId: "request-1", handlerId: "share-message", items: [{ kind: "text" as const, text: "hi" }] };
        const takes = (message: ReturnType<typeof setup>["message"]) => message("frame.hello", { nonce: "n1", appCapabilities: ["share"] });

        it("wait for a page that has not started, and end when it says so", async () => {
            const onShareEnd = vi.fn();
            const { hosts, sent, message } = setup({ onShareEnd });
            expect(await hosts.share(view.id, share)).toBe("accepted");
            takes(message);
            expect(sent[0].payload.payload.share).toEqual(share);
            message("share.result", { requestId: "request-1", status: "done" });
            expect(onShareEnd).toHaveBeenCalledWith(view, "request-1", "done");
            hosts.reset(view.id);
            takes(message);
            await delivered();
            expect(sent.at(-1)?.payload.payload.share).toBeUndefined();
        });

        it("go to the open page, which may refuse them", async () => {
            const { hosts, sent, message } = setup();
            takes(message);
            const answer = async (accepted: boolean) => {
                const asked = hosts.share(view.id, share);
                await vi.waitFor(() => expect(sent.at(-1)?.payload.type).toBe("frame.share"));
                message("frame.shareResult", { accepted }, { replyTo: sent.at(-1)!.payload.id });
                sent.push({ view: "", event: "", payload: { type: "", payload: null } });
                return asked;
            };
            expect(await answer(true)).toBe("accepted");
            expect(await answer(false)).toBe("refused");
        });

        it("are not sent to a page that takes none; its next page may", async () => {
            const onShareEnd = vi.fn();
            const { hosts, sent, message, hello } = setup({ onShareEnd });
            hello();
            expect(await hosts.share(view.id, share)).toBe("unsupported");
            expect(await hosts.share(view.id, share, true)).toBe("accepted");
            takes(message);
            await delivered();
            expect(sent.at(-1)?.payload).toMatchObject({ type: "frame.init", payload: { share } });
            hosts.reset(view.id);
            hello();
            expect(onShareEnd).toHaveBeenCalledWith(view, "request-1", "unsupported");
        });
    });
});
