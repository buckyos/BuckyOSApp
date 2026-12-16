// What another app of the device shared with the client, as the items an app of a Zone gets.
import {
    recognizeShare,
    SHARE_FILE_PREFIX,
    SHARE_LIMITS,
    type ShareFileInfo,
    type ShareLink,
    type ShareMessage,
    type ShareText,
} from "buckyos/content";

/** Why the client did not take something in. */
export type ShareRefusal = "refused" | "space" | "many" | "long" | "empty" | "unreadable";

/** `share://incoming`: the files are copied first (`reading`), then all of it is there. */
export interface ShareNews {
    id: string;
    state: "reading" | "ready" | "failed";
    /** The name of the app it comes from. */
    origin?: string | null;
    title?: string | null;
    text?: string | null;
    files?: { name: string; mime: string; size: number }[];
    /** A picture of the first file, as a data URL. */
    thumbnail?: string | null;
    reason?: ShareRefusal;
}

export type SharedItem = ShareText | ShareLink | ShareFileInfo;

/** Other apps give a file's name as the title too: without a text it says nothing the files do not. */
export function sharedItems(news: ShareNews): SharedItem[] {
    const files = (news.files ?? []).map((file): ShareFileInfo => ({ kind: "file", ...file }));
    const text = news.text || files.length === 0 ? recognizeShare({ title: news.title ?? undefined, text: news.text ?? undefined }) : undefined;
    return [...(text ? [text] : []), ...files];
}

export function refusalOf(items: SharedItem[]): ShareRefusal | null {
    if (items.length === 0) return "empty";
    return items.length > SHARE_LIMITS.items ? "many" : null;
}

export const filesOf = (items: SharedItem[]): ShareFileInfo[] => items.filter((item) => item.kind === "file");

export const bytesOf = (items: SharedItem[]): number => filesOf(items).reduce((sum, file) => sum + file.size, 0);

/** The files get addresses that only the window they are given to can read (`Shares.kt`). */
export function shareMessage(share: { id: string; items: SharedItem[]; origin: string | null }, handlerId: string): ShareMessage {
    let file = 0;
    return {
        requestId: crypto.randomUUID(),
        handlerId,
        items: share.items.map((item) => (item.kind === "file" ? { ...item, url: `${SHARE_FILE_PREFIX}${share.id}/${file++}` } : item)),
        ...(share.origin ? { origin: { app: share.origin } } : {}),
    };
}
