import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRegistrationUsername, snUsernameField } from "@buckyos/desktop-shared/snUsername";
import { setServiceEndpointsForTests } from "../../services/endpoints";
import { checkSnUsername, setSnApiUrl, SnServiceError } from "../../services/sn_client";

describe("SN registration username checks", () => {
    afterEach(() => {
        setServiceEndpointsForTests(null);
        vi.unstubAllGlobals();
    });

    it("does not silently lowercase, trim or send invalid names to SN", async () => {
        const fetcher = vi.fn();
        vi.stubGlobal("fetch", fetcher);
        setSnApiUrl("https://sn.example.test");
        for (const name of ["", "MiXed-7", " abcdefg ", "1abcdef", "abcdef-"]) {
            expect((await checkSnUsername(name)).valid).toBe(false);
        }
        expect(fetcher).not.toHaveBeenCalled();
    });

    it("submits every well-formed name unchanged and follows SN's allowlist", async () => {
        const checked: string[] = [];
        setSnApiUrl("https://sn.example.test");
        vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
            const { params, sys } = JSON.parse(String(init.body));
            checked.push(params.name);
            const valid = params.name !== "denied";
            return Response.json({
                sys,
                result: { valid, reason: valid ? "ok" : "invalid_username", normalized_name: params.name, message: "" },
            });
        });
        const names = ["a", "x-man", "a".repeat(64)];
        for (const name of names) {
            expect(snUsernameField(name, null).status).toBe("checking");
            expect(await checkRegistrationUsername(name, checkSnUsername)).toBe("ok");
        }
        expect(await checkRegistrationUsername("denied", checkSnUsername)).toBe("unavailable");
        expect(checked).toEqual([...names, "denied"]);
    });

    it("never approves another name and allows retry after failed checks", async () => {
        const name = "x-man77";
        expect(snUsernameField(name, { name: "previous", result: "ok" }).status).toBe("checking");
        const result = await checkRegistrationUsername(name, async () => ({
            valid: true, normalized_name: "another", reason: "ok", message: "",
        }));
        expect(result).toBe("check_failed");
        expect(snUsernameField(name, { name, result }).canRetry).toBe(true);
        const timeout = await checkRegistrationUsername(name, async () => { throw new SnServiceError("sn_check_timeout"); });
        expect(timeout).toBe("check_timeout");
        expect(snUsernameField(name, { name, result: timeout }).canRetry).toBe(true);
        expect(snUsernameField(name, null).checking).toBe(true);
    });
});
