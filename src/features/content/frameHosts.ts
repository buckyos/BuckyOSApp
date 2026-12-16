// The app-frame host side of every content view, with the WebSDK's AppFrameHost over the native
// bridge: a view's page posts with `BuckyApi.call("frame.post")`, the client answers with a
// `frame.message` event.
import {
    AppFrameHost,
    HEADER_V2_CAPABILITY,
    HEADER_V3_CAPABILITY,
    type AppFrameMessage,
    type AppOpenReply,
    type FrameInit,
    type FrameInsets,
    type FrameScroll,
    type HeaderEvent,
    type HeaderState,
    type ShareResult,
} from "buckyos/app-frame";
import { ShareError, type ContentHints, type ContentOpenTarget, type OpenRequest, type ShareMessage } from "buckyos/content";
import type { AppOpenRequest } from "buckyos/open-app";

export interface HostedView {
    id: string;
    zone: string;
    app: string;
    appInstance: string;
}

export interface FrameLook {
    mode: "light" | "dark";
    locale: string;
}

export interface FrameHostsOptions {
    formFactor: "desktop" | "mobile";
    container: "desktop-app" | "mobile-app";
    emit: (viewId: string, event: string, payload: unknown) => Promise<void>;
    look: () => FrameLook;
    /** The Zone's accent color, when the account chose one. */
    accent: (zone: string) => string | undefined;
    presentation: (viewId: string) => "window" | "tab";
    onAppOpen: (view: HostedView, request: AppOpenRequest) => Promise<AppOpenReply>;
    onContentOpen: (
        view: HostedView,
        request: OpenRequest,
        target: ContentOpenTarget,
        options: { newWindow: boolean; hints: ContentHints }
    ) => void;
    onTitle: (view: HostedView, title: string, dirty: boolean) => void;
    onRequestClose: (view: HostedView) => void;
    onHeader?: (view: HostedView, header: HeaderState) => void;
    /** Where the page's main scroller is (`frame.scroll`): the bars that hide while it scrolls on follow it. */
    onScroll?: (view: HostedView, scroll: FrameScroll) => void;
    /** The page is finished with a share, or opened without taking it. */
    onShareEnd?: (view: HostedView, requestId: string, status: ShareResult["status"] | "unsupported") => void;
}

export type ShareAnswer = "accepted" | "refused" | "unsupported";

interface Hosted {
    view: HostedView;
    host: AppFrameHost;
    deliver: (message: unknown) => void;
    focused: boolean;
}

/** An app that does not answer is taken to agree. */
const CLOSE_ANSWER_MS = 5000;
/** How long a message waits for the one before it to reach the page before it goes anyway. */
const IN_ORDER_WAIT_MS = 1000;

export class FrameHosts {
    private hosts = new Map<string, Hosted>();
    private launches = new Map<string, OpenRequest>();
    private shares = new Map<string, ShareMessage>();
    private insets = new Map<string, FrameInsets>();
    private outbox = new Map<string, Promise<void>>();

    constructor(private options: FrameHostsOptions) {}

    private init(view: HostedView): Omit<FrameInit, "nonce"> {
        const look = this.options.look();
        const launch = this.launches.get(view.id);
        const share = this.shares.get(view.id);
        const insets = this.insets.get(view.id);
        return {
            windowId: view.id,
            formFactor: this.options.formFactor,
            theme: { mode: look.mode, accent: this.options.accent(view.zone) },
            locale: look.locale,
            container: this.options.container,
            presentation: this.options.presentation(view.id),
            shellCapabilities: [
                "content.open",
                "app.open",
                "beforeClose",
                "back",
                ...(this.options.formFactor === "mobile" ? ["header", HEADER_V2_CAPABILITY, HEADER_V3_CAPABILITY] : []),
            ],
            ...(launch ? { launch } : {}),
            ...(share ? { share } : {}),
            ...(insets ? { insets } : {}),
        };
    }

    open(view: HostedView): void {
        if (this.hosts.has(view.id)) return;
        let deliver: (message: unknown) => void = () => undefined;
        const host = new AppFrameHost({
            transport: {
                post: (message: AppFrameMessage) => this.post(view.id, message),
                onMessage: (callback: (message: unknown) => void) => {
                    deliver = callback;
                    return () => {
                        deliver = () => undefined;
                    };
                },
            },
            init: this.init(view),
            onAppOpen: (request) => this.options.onAppOpen(view, request),
            onContentOpen: (request, target, options) => this.options.onContentOpen(view, request, target, options),
            onTitle: (title, dirty) => this.options.onTitle(view, title, dirty),
            onRequestClose: () => this.options.onRequestClose(view),
            onHeader: (header) => this.options.onHeader?.(view, header),
            onScroll: (scroll) => this.options.onScroll?.(view, scroll),
            onShareResult: ({ requestId, status }) => this.shareEnded(view, requestId, status),
            onShareUnsupported: (requestId) => this.shareEnded(view, requestId, "unsupported"),
        });
        this.hosts.set(view.id, { view, host, deliver: (message) => deliver(message), focused: false });
    }

    close(viewId: string): void {
        this.hosts.get(viewId)?.host.dispose();
        this.hosts.delete(viewId);
        this.launches.delete(viewId);
        this.shares.delete(viewId);
        this.insets.delete(viewId);
        this.outbox.delete(viewId);
    }

    /** A view's messages reach its page one after another. Each is a command of its own, and two sent together
     *  could arrive swapped: a `frame.insets` of 0 after the real one left the page under the title row. */
    private post(viewId: string, message: AppFrameMessage): void {
        const send = () =>
            this.options.emit(viewId, "frame.message", message).catch((error) => {
                console.info("[Frame] the view is gone", viewId, error);
            });
        const before = this.outbox.get(viewId);
        const sending = before
            ? new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, IN_ORDER_WAIT_MS);
                  void before.then(() => {
                      clearTimeout(timer);
                      resolve();
                  });
              }).then(send)
            : send();
        this.outbox.set(viewId, sending);
        void sending.then(() => {
            if (this.outbox.get(viewId) === sending) this.outbox.delete(viewId);
        });
    }

    /** How much of the view's page the client's header and bars cover (`frame.insets`); only a change is sent. */
    setInsets(viewId: string, insets: FrameInsets): void {
        const known = this.insets.get(viewId);
        if (known?.top === insets.top && known.bottom === insets.bottom) return;
        this.insets.set(viewId, insets);
        this.hosts.get(viewId)?.host.setInsets(insets);
    }

    /** Another document took the view over: the view starts again as one just opened, keeping its launch.
     *  A page that never says hello is then not asked before closing; what was asked of the page before
     *  gets no answer and counts as unanswered. */
    reset(viewId: string): void {
        const hosted = this.hosts.get(viewId);
        if (!hosted) return;
        hosted.host.dispose();
        this.hosts.delete(viewId);
        this.open(hosted.view);
        if (hosted.focused) this.setFocused(viewId, true);
        if (Object.keys(hosted.host.header).length) this.options.onHeader?.(hosted.view, {});
    }

    receive(viewId: string, message: unknown): void {
        const hosted = this.hosts.get(viewId);
        // The page may have been reloaded: it gets the look of now.
        hosted?.host.update(this.init(hosted.view));
        hosted?.deliver(message);
    }

    setFocused(viewId: string, focused: boolean): void {
        const hosted = this.hosts.get(viewId);
        if (!hosted) return;
        hosted.focused = focused;
        hosted.host.setFocused(focused);
    }

    /** Theme, accent or language changed. */
    lookChanged(): void {
        const look = this.options.look();
        for (const { view, host } of this.hosts.values()) {
            const init = this.init(view);
            host.update(init);
            host.send("frame.themeChanged", init.theme);
            host.send("frame.localeChanged", { locale: look.locale });
        }
    }

    setLaunch(viewId: string, request: OpenRequest): void {
        this.launches.set(viewId, request);
        const hosted = this.hosts.get(viewId);
        hosted?.host.update(this.init(hosted.view));
    }

    async sendOpen(viewId: string, request: OpenRequest): Promise<"accepted" | "preview" | "refused"> {
        const hosted = this.hosts.get(viewId);
        if (!hosted?.host.ready) return "refused";
        try {
            const answer = await hosted.host.open(request);
            if (answer.accepted) return "accepted";
            return answer.fallback === "preview" ? "preview" : "refused";
        } catch {
            return "refused";
        }
    }

    private shareEnded(view: HostedView, requestId: string, status: ShareResult["status"] | "unsupported"): void {
        if (this.shares.get(view.id)?.requestId === requestId) this.shares.delete(view.id);
        this.options.onShareEnd?.(view, requestId, status);
    }

    /** Gives a share to a view's page: at once, or when the page starts if it has not yet (`nextPage`: the page there
     *  now is not meant). A page that starts and takes none is told with `onShareEnd`. */
    async share(viewId: string, message: ShareMessage, nextPage = false): Promise<ShareAnswer> {
        if (nextPage) this.reset(viewId);
        this.shares.set(viewId, message);
        const hosted = this.hosts.get(viewId);
        if (!hosted?.host.ready) {
            hosted?.host.update(this.init(hosted.view));
            return "accepted";
        }
        let answer: ShareAnswer = "refused";
        try {
            if (await hosted.host.share(message)) return "accepted";
        } catch (error) {
            if (error instanceof ShareError && error.code === "unsupported") answer = "unsupported";
        }
        if (this.shares.get(viewId) === message) this.shares.delete(viewId);
        return answer;
    }

    /** Whether the app agrees to close. `pending`: it is asking its user. */
    async mayClose(viewId: string, reason: "user" | "logout" | "shell" = "user"): Promise<boolean> {
        const hosted = this.hosts.get(viewId);
        if (!hosted?.host.ready) return true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const silent = new Promise<"allow">((resolve) => {
            timer = setTimeout(() => resolve("allow"), CLOSE_ANSWER_MS);
        });
        try {
            return (await Promise.race([hosted.host.beforeClose(reason), silent])) === "allow";
        } catch {
            return true;
        } finally {
            clearTimeout(timer);
        }
    }

    /** True when the app went back by itself. */
    async back(viewId: string): Promise<boolean> {
        const hosted = this.hosts.get(viewId);
        if (!hosted?.host.ready) return false;
        return hosted.host.back().catch(() => false);
    }

    header(viewId: string): HeaderState {
        return this.hosts.get(viewId)?.host.header ?? {};
    }

    headerEvent(viewId: string, event: HeaderEvent): void {
        this.hosts.get(viewId)?.host.headerEvent(event);
    }
}
