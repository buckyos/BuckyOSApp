import { describe, expect, it } from "vitest";
import { PLACE_SCHEMA, readShareMessage } from "buckyos/content";
import { refusalOf, shareMessage, sharedItems } from "./content";

const photo = { name: "IMG_1.jpg", mime: "image/jpeg", size: 100 };
const id = "0123456789abcdef0123456789abcdef";

describe("what another app shared", () => {
    it("is a place, a link or a text, with its files", () => {
        const place = { id, state: "ready" as const, text: "Machu Picchu\nAguas Calientes, Peru\nhttps://maps.app.goo.gl/abc" };
        expect(sharedItems(place)).toMatchObject([{ kind: "link", url: "https://maps.app.goo.gl/abc", data: { schema: PLACE_SCHEMA, value: { name: "Machu Picchu" } } }]);
        expect(sharedItems({ id, state: "ready", text: "Look", files: [photo, photo] }).map((item) => item.kind)).toEqual(["text", "file", "file"]);
        expect(sharedItems({ id, state: "ready", title: "Only a subject", files: [] })).toEqual([{ kind: "text", text: "Only a subject" }]);
    });

    it("is not taken for a text when the title only names the file", () => {
        expect(sharedItems({ id, state: "ready", title: "IMG_1.jpg", files: [photo] })).toEqual([{ kind: "file", ...photo }]);
    });

    it("is turned down when it is nothing or too much", () => {
        expect(refusalOf([])).toBe("empty");
        expect(refusalOf(sharedItems({ id, state: "ready", text: "x", files: Array(20).fill(photo) }))).toBe("many");
        expect(refusalOf(sharedItems({ id, state: "ready", files: Array(20).fill(photo) }))).toBeNull();
    });

    it("travels as a message apps accept, every time with another request and the same files", () => {
        const items = sharedItems({ id, state: "ready", text: "Two pictures", files: [photo, { ...photo, name: "b.png" }] });
        const first = shareMessage({ id, items, origin: "Gallery" }, "share-message");
        const second = shareMessage({ id, items, origin: null }, "share-message");
        expect(readShareMessage(first)).toEqual(first);
        expect(first.items.map((item) => (item.kind === "file" ? item.url : null))).toEqual([null, `/.buckyos/share/${id}/0`, `/.buckyos/share/${id}/1`]);
        expect(first).toMatchObject({ handlerId: "share-message", origin: { app: "Gallery" } });
        expect(second.requestId).not.toBe(first.requestId);
        expect(second.origin).toBeUndefined();
    });
});
