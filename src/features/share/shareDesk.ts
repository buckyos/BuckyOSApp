// What other apps of the phone share with the client, from the moment it comes in until an app of a
// Zone has sent or written it, or the client has saved it. The panel (`SharePanel`) shows `current`.
import type { ShareMessage } from "buckyos/content";
import type { ShareAnswer } from "../content/frameHosts";
import { openErrorOf } from "../content/openFailure";
import type { OpenFailure } from "../content/types";
import * as api from "./api";
import { bytesOf, filesOf, refusalOf, shareMessage, sharedItems, type SharedItem, type ShareNews, type ShareRefusal } from "./content";
import { markUsed, SAVE_HANDLER, type ShareTarget } from "./targets";

export interface ShareSave {
    zone: string;
    state: "running" | "failed" | "done";
    /** Bytes. */
    done: number;
    total: number;
    /** Where the files are in the Zone. */
    paths: string[];
    failure: ShareFailure | null;
}

export interface ShareFailure {
    reason: OpenFailure;
    zone?: string;
    app?: string;
    detail?: string;
}

export interface Share {
    id: string;
    state: "reading" | "ready" | "refused";
    refusal: ShareRefusal | null;
    origin: string | null;
    items: SharedItem[];
    thumbnail: string | null;
    /** The target that is being opened for it. */
    giving: string | null;
    /** Why it did not reach the target. */
    failure: ShareFailure | null;
    save: ShareSave | null;
    /** The user is on the way to an account or a Zone; the panel comes back when there is one. */
    aside: boolean;
}

export interface ShareState {
    current: Share | null;
    /** Saved while the panel was closed or showed another share; told once. */
    saved: Share[];
}

export interface ShareDeskOptions {
    /** Opens the app or workspace and gives it the message with `send`. */
    open: (zone: string, target: ShareTarget, message: ShareMessage) => Promise<unknown>;
    send: (viewId: string, message: ShareMessage, nextPage: boolean) => Promise<ShareAnswer>;
    isShown: (viewId: string) => boolean;
    /** Back to the app it came from. */
    leave: () => void;
    changed: (state: ShareState) => void;
}

export class ShareDesk {
    private state: ShareState = { current: null, saved: [] };
    /** Being saved without the panel. */
    private behind = new Map<string, Share>();
    /** With an app that has not said yet how it ended, by the request. */
    private given = new Map<string, { share: Share; view: string | null }>();
    private ended = new Set<string>();

    constructor(private options: ShareDeskOptions) {}

    private patch(next: Partial<ShareState>) {
        this.state = { ...this.state, ...next };
        this.options.changed(this.state);
    }

    /** Changes a share wherever it is; nothing when it is over. */
    private update(id: string, change: (share: Share) => Partial<Share>) {
        const { current } = this.state;
        if (current?.id === id) this.patch({ current: { ...current, ...change(current) } });
        const behind = this.behind.get(id);
        if (behind) this.behind.set(id, { ...behind, ...change(behind) });
    }

    private drop(id: string) {
        this.ended.add(id);
        this.behind.delete(id);
        void api.dropShare(id).catch((error) => console.info("[Share] dropping", error));
    }

    /** The panel shows nothing any more: what is being opened or saved goes on, the rest is over. */
    private close() {
        const { current } = this.state;
        if (!current) return;
        this.patch({ current: null });
        if (current.save && current.save.state !== "done") this.behind.set(current.id, { ...current, aside: false });
        else if (!current.giving) this.drop(current.id);
    }

    /** A save that did not work out waits for the panel to be free. */
    private bringBack() {
        if (this.state.current) return;
        const failed = [...this.behind.values()].find((share) => share.save?.state === "failed");
        if (!failed) return;
        this.behind.delete(failed.id);
        this.patch({ current: failed });
    }

    // ---- coming in ----

    receive(news: ShareNews) {
        if (this.ended.has(news.id)) return this.drop(news.id);
        if (this.state.current?.id !== news.id) this.close();
        const items = news.state === "ready" ? sharedItems(news) : [];
        const refusal = news.state === "failed" ? news.reason ?? "unreadable" : news.state === "ready" ? refusalOf(items) : null;
        this.patch({
            current: {
                id: news.id,
                state: refusal ? "refused" : news.state === "ready" ? "ready" : "reading",
                refusal,
                origin: news.origin ?? null,
                items: refusal ? [] : items,
                thumbnail: news.thumbnail ?? null,
                giving: null,
                failure: null,
                save: null,
                aside: false,
            },
        });
    }

    /** Out of the way while the user signs in or adds a Zone. */
    setAside(aside: boolean) {
        const { current } = this.state;
        if (current && current.aside !== aside) this.patch({ current: { ...current, aside } });
    }

    /** The user closed the panel. */
    dismiss() {
        const { current } = this.state;
        if (!current || current.giving) return;
        this.close();
        if (!this.behind.has(current.id)) this.options.leave();
        this.bringBack();
    }

    // ---- to an app ----

    async give(zone: string, target: ShareTarget): Promise<void> {
        const share = this.state.current;
        if (share?.state !== "ready" || share.giving) return;
        if (target.key === SAVE_HANDLER) return this.save(zone);
        const message = shareMessage(share, target.handlerId);
        this.update(share.id, () => ({ giving: target.key, failure: null }));
        this.given.set(message.requestId, { share, view: null });
        try {
            await this.options.open(zone, target, message);
            markUsed(zone, target.key);
            // The app may have finished with it, or turned it down, before its window was in front.
            if (this.given.has(message.requestId) && this.state.current?.id === share.id) this.patch({ current: null });
        } catch (error) {
            this.given.delete(message.requestId);
            if (this.state.current?.id === share.id) this.failed(share.id, error, zone);
            else this.drop(share.id);
        } finally {
            this.update(share.id, () => ({ giving: null }));
        }
        this.bringBack();
    }

    private failed(id: string, error: unknown, zone: string) {
        const { reason, detail, app } = openErrorOf(error);
        if (reason === "canceled") return;
        console.warn("[Share] not given", error);
        this.update(id, () => ({ failure: { reason, detail, app, zone } }));
    }

    /** `OpenServiceOptions.sendShare`: the files are the view's to read before it hears of them. */
    async send(viewId: string, message: ShareMessage, nextPage = false): Promise<ShareAnswer> {
        const given = this.given.get(message.requestId);
        if (!given) return "refused";
        if (filesOf(given.share.items).length > 0 && !(await api.giveShare(given.share.id, viewId))) return "refused";
        given.view = viewId;
        return this.options.send(viewId, message, nextPage);
    }

    /** An app is finished with a share, or took none after all. */
    settled(viewId: string, requestId: string, status: "done" | "canceled" | "unsupported", zone: string, app: string) {
        const given = this.given.get(requestId);
        if (given?.view !== viewId) return;
        this.given.delete(requestId);
        const { share } = given;
        if (status === "unsupported") {
            const failure = { reason: "no_share" as const, zone, app };
            if (this.state.current?.id === share.id) this.update(share.id, () => ({ giving: null, failure }));
            else if (this.state.current) this.drop(share.id);
            else this.patch({ current: { ...share, giving: null, failure } });
            return;
        }
        if (this.state.current?.id === share.id) this.patch({ current: null });
        this.drop(share.id);
        if (status === "done" && !this.state.current && this.options.isShown(viewId)) this.options.leave();
    }

    viewClosed(viewId: string) {
        for (const [requestId, { share, view }] of this.given) {
            if (view !== viewId) continue;
            this.given.delete(requestId);
            this.drop(share.id);
        }
    }

    // ---- to the user's files ----

    async save(zone: string): Promise<void> {
        const share = this.state.current;
        if (share?.state !== "ready" || share.giving || share.save?.state === "running") return;
        const total = bytesOf(share.items);
        // What had arrived before a failure is not sent again.
        const done = share.save?.zone === zone ? share.save.done : 0;
        this.update(share.id, () => ({ failure: null, save: { zone, state: "running", done, total, paths: [], failure: null } }));
        try {
            const paths = await api.saveShare(share.id, zone);
            markUsed(zone, SAVE_HANDLER);
            this.update(share.id, ({ save }) => ({ save: save && { ...save, state: "done", done: total, paths } }));
        } catch (error) {
            const { reason, detail } = openErrorOf(error);
            if (reason !== "canceled") console.warn("[Share] not saved", error);
            this.update(share.id, ({ save }) => ({
                save: reason === "canceled" ? null : save && { ...save, state: "failed", failure: { reason, detail, zone } },
            }));
        }
        const behind = this.behind.get(share.id);
        if (behind?.save?.state === "done") {
            this.drop(share.id);
            this.patch({ saved: [...this.state.saved, behind] });
        }
        this.bringBack();
    }

    progress(id: string, done: number) {
        this.update(id, ({ save }) => (save?.state === "running" ? { save: { ...save, done } } : {}));
    }

    stopSaving() {
        const { current } = this.state;
        if (current?.save?.state === "running") void api.stopSaving(current.id).catch((error) => console.warn("[Share] stopping", error));
    }

    /** Back from a save that failed to the list of targets. */
    giveUpSaving() {
        const { current } = this.state;
        if (current?.save?.state === "failed") this.update(current.id, () => ({ save: null }));
    }

    /** The share is over: it was saved, or opened as a link. */
    finish(leave: boolean) {
        const { current } = this.state;
        if (!current) return;
        this.patch({ current: null });
        this.drop(current.id);
        if (leave) this.options.leave();
        this.bringBack();
    }

    tellSaved(id: string) {
        this.patch({ saved: this.state.saved.filter((share) => share.id !== id) });
    }
}
