import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ShareMessage } from "buckyos/content";
import { OpenError } from "../content/types";
import { ShareDesk, type ShareDeskOptions, type ShareState } from "./shareDesk";
import type { ShareTarget } from "./targets";

const native = vi.hoisted(() => ({
    giveShare: vi.fn(async (_id: string, _view: string) => true),
    dropShare: vi.fn(async (_id: string) => undefined),
    saveShare: vi.fn(async (_id: string, _zone: string) => ["/home/bob/Downloads/a.jpg"]),
    stopSaving: vi.fn(async (_id: string) => undefined),
}));
vi.mock("./api", () => native);
vi.mock("../../utils/platform", () => ({ isIosShell: () => false }));

const ZONE = "did:bns:bob";
const target = (key: string): ShareTarget => ({ key, handlerId: key.split("#")[1], app: null, specificity: 1, priority: 1 });
const MESSAGE = target("system#share-message");
const photo = { name: "a.jpg", mime: "image/jpeg", size: 100 };

let state: ShareState;
let options: ShareDeskOptions;
let desk: ShareDesk;
let sent: ShareMessage[];
let shown: boolean;

beforeEach(() => {
    Object.values(native).forEach((mock) => mock.mockClear());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    sent = [];
    shown = true;
    options = {
        open: vi.fn(async (_zone, _target, message) => {
            sent.push(message);
            await desk.send("v1", message);
        }),
        send: vi.fn(async () => "accepted" as const),
        isShown: () => shown,
        leave: vi.fn(),
        changed: (next) => {
            state = next;
        },
    };
    desk = new ShareDesk(options);
});

const photos = (id: string) => desk.receive({ id, state: "ready", files: [photo] });
const settle = (status: "done" | "canceled" | "unsupported") => desk.settled("v1", sent.at(-1)!.requestId, status, ZONE, "messagehub");

describe("a share", () => {
    it("shows that it is read, then what it is", () => {
        desk.receive({ id: "s1", state: "reading", origin: "Gallery" });
        expect(state.current).toMatchObject({ state: "reading", origin: "Gallery" });
        desk.receive({ id: "s1", state: "ready", origin: "Gallery", files: [photo] });
        expect(state.current).toMatchObject({ state: "ready", items: [{ kind: "file", name: "a.jpg" }] });
        expect(native.dropShare).not.toHaveBeenCalled();
    });

    it("says why it was not taken", () => {
        desk.receive({ id: "s1", state: "failed", reason: "space" });
        expect(state.current).toMatchObject({ state: "refused", refusal: "space" });
        desk.receive({ id: "s2", state: "ready", files: [] });
        expect(state.current).toMatchObject({ state: "refused", refusal: "empty" });
    });

    it("takes the place of the one before, whose files are removed", () => {
        photos("s1");
        photos("s2");
        expect(state.current?.id).toBe("s2");
        expect(native.dropShare.mock.calls).toEqual([["s1"]]);
    });

    it("closed by the user is over, also when its files were still on their way; the app it came from is next", () => {
        desk.receive({ id: "s1", state: "reading" });
        desk.dismiss();
        expect(state.current).toBeNull();
        expect(options.leave).toHaveBeenCalledTimes(1);
        photos("s1");
        expect(state.current).toBeNull();
        expect(native.dropShare).toHaveBeenLastCalledWith("s1");
    });
});

describe("giving it to an app", () => {
    it("lets the window read the files before it hears of them; done removes them and goes back to the other app", async () => {
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        expect(native.giveShare).toHaveBeenCalledWith("s1", "v1");
        expect(native.giveShare.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(options.send).mock.invocationCallOrder[0]);
        expect(state.current).toBeNull();
        expect(native.dropShare).not.toHaveBeenCalled();
        settle("done");
        expect(native.dropShare).toHaveBeenCalledWith("s1");
        expect(options.leave).toHaveBeenCalledTimes(1);
    });

    it("stays in the client when the app was left without sending, or is not on screen any more", async () => {
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        settle("canceled");
        expect(native.dropShare).toHaveBeenCalledWith("s1");
        photos("s2");
        await desk.give(ZONE, MESSAGE);
        shown = false;
        settle("done");
        expect(native.dropShare).toHaveBeenCalledWith("s2");
        expect(options.leave).not.toHaveBeenCalled();
    });

    it("believes only the window that got it", async () => {
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        desk.settled("v2", sent[0].requestId, "done", ZONE, "messagehub");
        expect(native.dropShare).not.toHaveBeenCalled();
    });

    it("is over when the window closes", async () => {
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        desk.viewClosed("v2");
        expect(native.dropShare).not.toHaveBeenCalled();
        desk.viewClosed("v1");
        expect(native.dropShare).toHaveBeenCalledWith("s1");
    });

    it("keeps the panel with the reason when the app could not be opened, and can go elsewhere", async () => {
        vi.mocked(options.open).mockRejectedValueOnce(new OpenError("unreachable", ZONE, "messagehub"));
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        expect(state.current).toMatchObject({ id: "s1", giving: null, failure: { reason: "unreachable", zone: ZONE, app: "messagehub" } });
        await desk.give(ZONE, target("system#share-post"));
        expect(state.current).toBeNull();
    });

    it("says nothing when the user decided against it", async () => {
        vi.mocked(options.open).mockRejectedValueOnce(new OpenError("canceled"));
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        expect(state.current).toMatchObject({ id: "s1", giving: null, failure: null });
    });

    it("comes back when the page that opened turns out not to take shares", async () => {
        photos("s1");
        await desk.give(ZONE, MESSAGE);
        settle("unsupported");
        expect(state.current).toMatchObject({ id: "s1", items: [{ kind: "file" }], failure: { reason: "no_share", app: "messagehub" } });
        expect(native.dropShare).not.toHaveBeenCalled();
    });

    it("a share that comes meanwhile leaves it with the app", async () => {
        let opened = () => undefined as void;
        vi.mocked(options.open).mockImplementationOnce(async (_zone, _target, message) => {
            sent.push(message);
            await desk.send("v1", message);
            await new Promise<void>((resolve) => (opened = resolve));
        });
        photos("s1");
        const giving = desk.give(ZONE, MESSAGE);
        await vi.waitFor(() => expect(options.send).toHaveBeenCalled());
        photos("s2");
        opened();
        await giving;
        expect(state.current).toMatchObject({ id: "s2", giving: null });
        expect(native.dropShare).not.toHaveBeenCalled();
        settle("done");
        expect(native.dropShare.mock.calls).toEqual([["s1"]]);
        expect(options.leave).not.toHaveBeenCalled();
    });
});

describe("saving it", () => {
    const SAVE = target("system#share-save");

    it("shows how far it is and where it went", async () => {
        let arrived = (_: string[]) => undefined as void;
        native.saveShare.mockImplementationOnce(() => new Promise((resolve) => (arrived = resolve)));
        photos("s1");
        const saving = desk.give(ZONE, SAVE);
        desk.progress("s1", 40);
        expect(state.current?.save).toMatchObject({ state: "running", done: 40, total: 100 });
        arrived(["/home/bob/Downloads/a (1).jpg"]);
        await saving;
        expect(state.current?.save).toMatchObject({ state: "done", paths: ["/home/bob/Downloads/a (1).jpg"] });
        expect(options.open).not.toHaveBeenCalled();
        desk.finish(true);
        expect(native.dropShare).toHaveBeenCalledWith("s1");
        expect(options.leave).toHaveBeenCalledTimes(1);
    });

    it("can be tried again after a failure, and stopped", async () => {
        native.saveShare.mockRejectedValueOnce({ code: 1503, message: "offline" });
        photos("s1");
        await desk.give(ZONE, SAVE);
        expect(state.current?.save).toMatchObject({ state: "failed" });
        native.saveShare.mockRejectedValueOnce(new OpenError("canceled"));
        await desk.save(ZONE);
        expect(state.current).toMatchObject({ id: "s1", save: null });
    });

    it("goes on when the panel closes, and tells when it is done", async () => {
        let arrived = (_: string[]) => undefined as void;
        native.saveShare.mockImplementationOnce(() => new Promise((resolve) => (arrived = resolve)));
        photos("s1");
        const saving = desk.give(ZONE, SAVE);
        desk.dismiss();
        expect(state.current).toBeNull();
        expect(options.leave).not.toHaveBeenCalled();
        expect(native.dropShare).not.toHaveBeenCalled();
        arrived(["/home/bob/Downloads/a.jpg"]);
        await saving;
        expect(native.dropShare).toHaveBeenCalledWith("s1");
        expect(state.saved).toMatchObject([{ id: "s1", save: { paths: ["/home/bob/Downloads/a.jpg"] } }]);
        desk.tellSaved("s1");
        expect(state.saved).toEqual([]);
    });

    it("that failed behind another share comes back after it", async () => {
        let failed = (_: unknown) => undefined as void;
        native.saveShare.mockImplementationOnce(() => new Promise((_, reject) => (failed = reject)));
        photos("s1");
        const saving = desk.give(ZONE, SAVE);
        photos("s2");
        failed(new OpenError("unreachable"));
        await saving;
        expect(state.current?.id).toBe("s2");
        await desk.give(ZONE, MESSAGE);
        expect(state.current).toMatchObject({ id: "s1", save: { state: "failed", failure: { reason: "unreachable" } } });
    });
});
