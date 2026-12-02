import { beforeEach, describe, expect, it, vi } from "vitest";

const status = vi.hoisted(() => ({ resolve: null as null | ((value: unknown) => void) }));

vi.mock("./api", () => ({
    nodeStatus: vi.fn(() => new Promise((resolve) => (status.resolve = resolve))),
    onProgress: vi.fn(() => Promise.resolve(() => undefined)),
    cancelOperation: vi.fn(() => Promise.resolve(true)),
}));

import { refreshStatus, runOperation } from "./session";

describe("one node_updater at a time", () => {
    beforeEach(() => {
        status.resolve = null;
    });

    it("lets a status read the page started finish before an operation starts", async () => {
        const read = refreshStatus();
        const started: string[] = [];
        const verify = runOperation("verify", async () => {
            started.push("verify");
            return "verified";
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(started).toEqual([]);
        status.resolve?.({ kind: "done", exit_code: 0, result: { status: "success" }, last_backup: null });
        await read;
        await expect(verify).resolves.toBe("verified");
        expect(started).toEqual(["verify"]);
    });

    it("starts at once when no status read is on its way", async () => {
        await expect(runOperation("inspect", async () => "inspected")).resolves.toBe("inspected");
    });
});
